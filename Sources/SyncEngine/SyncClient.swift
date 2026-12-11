import Foundation
import GRDB
import Network
import Observation
import os
#if os(iOS)
import UIKit
#endif

@MainActor @Observable
public final class SyncClient {
    public private(set) var status: SyncStatus = .idle
    /// Outbox rows not yet acked by the server.
    public private(set) var pending = 0
    public private(set) var lastSyncAt: Date?
    public private(set) var head = 0
    /// What the server refused, newest first, at most 20. A rejected write is dropped, so this is the only trace of it.
    public private(set) var rejected: [SyncRejection] = []
    /// Rows this run has applied of a paged snapshot in progress, else nil. A snapshot interrupted by a restart
    /// reads 0 until its next page lands.
    public private(set) var snapshotRows: Int?
    /// When set and in the future, sync and live reconnects are paused until this instant after a quota `Retry-After`.
    public private(set) var pausedUntil: Date?

    @ObservationIgnored private let database: DatabasePool
    @ObservationIgnored private let store: SyncStore
    @ObservationIgnored private let endpoint: URL
    @ObservationIgnored private let token: @Sendable () async -> String?
    @ObservationIgnored private let session: URLSession
    @ObservationIgnored private let headers: [String: String]
    @ObservationIgnored private let beforePush: (@Sendable () async throws -> Void)?
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let cooldownJitter: @Sendable () -> TimeInterval
    @ObservationIgnored private let pingInterval: Duration
    @ObservationIgnored private let log = Logger(subsystem: "sync-engine", category: "client")
    @ObservationIgnored private var clientID = ""
    @ObservationIgnored private var spaceID = ""
    @ObservationIgnored private var needsRefresh = false
    @ObservationIgnored private var outbox: AnyDatabaseCancellable?
    @ObservationIgnored private var highestOutboxSeq = 0
    @ObservationIgnored private var liveHead = 0
    @ObservationIgnored private var liveWaiting = 0
    @ObservationIgnored private var running = false
    @ObservationIgnored private var foreground = true
    @ObservationIgnored private var authorized = true
    @ObservationIgnored private var plain = false
    @ObservationIgnored private var online = true
    @ObservationIgnored private var failures = 0
    @ObservationIgnored private var chain: Task<Void, Never>?
    @ObservationIgnored private var scheduled: Task<Void, Never>?
    @ObservationIgnored private var openSync: Task<Void, Never>?
    @ObservationIgnored private var cooldownTask: Task<Void, Never>?
    @ObservationIgnored private var due: ContinuousClock.Instant?
    @ObservationIgnored private var live: Task<Void, Never>?
    @ObservationIgnored private var triggers: [Task<Void, Never>] = []
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var monitor: NWPathMonitor?

    /// `source` is the source this client syncs, which a schema with sources requires: the rows whose source column
    /// holds it go to and come from `endpoint`, and other clients over the same database sync the rest. `token` is
    /// asked before each request, so it can answer a short-lived token it renews; nil means signed out. `headers` go
    /// on every sync request, such as the app's own client header. `beforePush` runs before a sync that sends writes,
    /// such as to upload files the rows name, so a reader never sees a row before what it points at; a throw fails the
    /// sync, which retries like any other failure, and the writes wait.
    public init(
        database: DatabasePool,
        schema: SyncSchema,
        endpoint: URL,
        source: String? = nil,
        token: @escaping @Sendable () async -> String?,
        session: URLSession = .shared,
        headers: [String: String] = [:],
        beforePush: (@Sendable () async throws -> Void)? = nil,
        now: @escaping @Sendable () -> Date = Date.init,
        cooldownJitter: @escaping @Sendable () -> TimeInterval = { Double.random(in: 0..<60) },
        pingInterval: Duration = .seconds(30)
    ) {
        self.database = database
        store = SyncStore(schema: schema, source: source)
        self.endpoint = endpoint
        self.token = token
        self.session = session
        self.headers = headers
        self.beforePush = beforePush
        self.now = now
        self.cooldownJitter = cooldownJitter
        self.pingInterval = pingInterval
    }

    isolated deinit {
        stop()
    }

    private struct Outbox: Equatable, Sendable {
        let count: Int
        let top: Int
    }

    public func migrate() throws {
        let store = store
        let currentNow = now()
        let (client, cursor, space, paging, refreshing, notBefore) = try database.write { db in
            try store.migrate(db)
            let stored = try store.notBefore(db)
            let active: Date?
            if let stored, stored > currentNow {
                active = stored
            } else {
                if stored != nil { try store.setNotBefore(nil, db) }
                active = nil
            }
            return (
                try store.clientID(db),
                try store.cursor(db),
                try store.meta("space", db) ?? "",
                try store.snapshot(db) != nil,
                try store.refresh(db) != nil,
                active
            )
        }
        clientID = client
        head = cursor
        spaceID = space
        snapshotRows = paging ? 0 : nil
        needsRefresh = refreshing
        pausedUntil = notBefore
        guard outbox == nil else { return }
        outbox = ValueObservation
            .tracking { db in
                let (count, top) = try store.outbox(db)
                return Outbox(count: count, top: top)
            }
            .removeDuplicates()
            .start(in: database, scheduling: .immediate) { [log] error in
                log.error("Outbox observation failed: \(String(describing: error))")
            } onChange: { [weak self] outbox in
                guard let self else { return }
                pending = outbox.count
                if outbox.top > highestOutboxSeq {
                    highestOutboxSeq = outbox.top
                    localWrite()
                }
            }
    }

    /// One `POST /sync`. Calls run one after another; a call made during a sync runs after it. This is also the only
    /// call that tries a token again after a 401.
    public func sync() async {
        precondition(outbox != nil, "call migrate() before sync()")
        authorized = true
        reconcileLoops()
        await enqueue()
    }

    public func start() {
        precondition(outbox != nil, "call migrate() before start()")
        guard !running else { return }
        running = true
        startTriggers()
        if let paused = activeCooldown() {
            scheduleCooldownWake(until: paused)
            reconcileLoops()
        } else {
            reconcileLoops()
            if needsLocalSync { schedule(after: .zero) }
        }
    }

    /// Waits for a sync in flight, then empties every app table and the outbox and starts over under a new client id at
    /// cursor 0, as a fresh database would: for an app that signs another user in on the same device. Call it stopped.
    public func reset() async throws {
        guard !running else { throw SyncSchemaError(description: "stop() the sync client before reset(): a running loop would pull the old rows back") }
        await chain?.value
        let store = store
        let client = try await database.write { db in
            try store.reset(db)
            return try store.clientID(db)
        }
        clientID = client
        cleared()
    }

    /// Waits for any sync in flight to settle without touching database state. Call it stopped before replacing a
    /// source's endpoint so the old client cannot overwrite rows pulled by the new one.
    public func drain() async {
        precondition(!running, "stop() the sync client before drain()")
        await chain?.value
    }

    /// Waits for a sync in flight, then drops this client's source from the database: its rows, its queued writes and
    /// its cursor, as when the source stops sharing with this device. Call it stopped.
    public func forget() async throws {
        guard !running else { throw SyncSchemaError(description: "stop() the sync client before forget(): a running loop would pull the rows back") }
        await chain?.value
        let store = store
        try await database.write { try store.forget($0) }
        cleared()
    }

    private func cleared() {
        head = 0
        spaceID = ""
        liveHead = 0
        rejected = []
        snapshotRows = nil
        needsRefresh = false
        pausedUntil = nil
        openSync?.cancel()
        openSync = nil
        cooldownTask?.cancel()
        cooldownTask = nil
        status = .idle
    }

    public func stop() {
        running = false
        reconcileLoops()
        scheduled?.cancel()
        scheduled = nil
        due = nil
        cooldownTask?.cancel()
        cooldownTask = nil
        for trigger in triggers { trigger.cancel() }
        triggers = []
        monitor?.cancel()
        monitor = nil
    }

    private func activeCooldown() -> Date? {
        guard let until = pausedUntil else { return nil }
        if until <= now() {
            pausedUntil = nil
            cooldownTask?.cancel()
            cooldownTask = nil
            let store = store
            let db = database
            Task { try? await db.write { try store.setNotBefore(nil, $0) } }
            return nil
        }
        return until
    }

    private func scheduleCooldownWake(until: Date) {
        cooldownTask?.cancel()
        guard running else { return }
        let delay = max(0, until.timeIntervalSince(now()))
        cooldownTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            cooldownTask = nil
            if let remaining = activeCooldown() {
                scheduleCooldownWake(until: remaining)
                return
            }
            failures = 0
            reconcileLoops()
            schedule(after: .zero)
        }
    }

    private func enterCooldown(until: Date) async {
        pausedUntil = until
        scheduled?.cancel()
        scheduled = nil
        due = nil
        let store = store
        try? await database.write { try store.setNotBefore(until, $0) }
        reconcileLoops()
        scheduleCooldownWake(until: until)
    }

    private func enqueue() async {
        let previous = chain
        let task = Task { [weak self] in
            await previous?.value
            await self?.performSync()
        }
        chain = task
        await task.value
    }

    private func performSync() async {
        if let paused = activeCooldown() {
            status = .failed("Paused until \(paused.ISO8601Format()) (quota)")
            return
        }
        let clearStore = store
        try? await database.write { try clearStore.setNotBefore(nil, $0) }
        guard let token = await token() else {
            unauthorized()
            return
        }
        status = .syncing
        do {
            let store = store
            var collected = try await database.read { try store.collect($0) }
            if !collected.writes.isEmpty, let beforePush { try await beforePush() }
            while true {
                let writes = collected.writes
                // Read with the request: another source's client over this database may have minted a new id.
                let (client, request) = try await database.read { db in
                    let client = try store.clientID(db)
                    return (client, try store.request(client: client, writes: writes, db))
                }
                clientID = client
                let response = try await post(request, token: token)
                if !collected.writes.isEmpty, response.acked > collected.sent {
                    try await adoptNewClientID(acked: response.acked, sent: collected.sent)
                    return
                }
                let acked = response.acked >= collected.sent ? max(response.acked, collected.highest) : response.acked
                let (more, applied, appliedSpace, paging, refreshing, unsent) = try await database.write { db in
                    (
                        try store.apply(response, acked: acked, db),
                        try store.cursor(db),
                        try store.meta("space", db) ?? "",
                        try store.snapshot(db) != nil,
                        try store.refresh(db) != nil,
                        try store.outbox(db).count
                    )
                }
                // The observation reports the same count a moment later, after whatever waits on this sync has
                // already decided from it whether another one is needed.
                pending = unsent
                let refused = response.rejected.map { SyncRejection(table: $0.table, id: $0.id, reason: $0.reason) }
                if !refused.isEmpty { rejected = Array((refused + rejected).prefix(20)) }
                snapshotRows = paging ? (snapshotRows ?? 0) + response.rows.count + (response.held ?? []).reduce(0) { $0 + $1.ids.count } : nil
                needsRefresh = refreshing
                if appliedSpace != spaceID { liveHead = 0 }
                spaceID = appliedSpace
                head = applied
                guard more else { break }
                collected = Collected(writes: [], highest: 0)
            }
            lastSyncAt = .now
            failures = 0
            status = .idle
            if liveHead > head { schedule(after: .zero) }
        } catch is URLError {
            status = .offline
            retryLater()
        } catch Refusal.unauthorized {
            unauthorized()
        } catch let Refusal.cooldown(until) {
            await enterCooldown(until: until)
            status = .failed("Paused until \(until.ISO8601Format()) (quota)")
        } catch let Refusal.status(code) {
            fail("HTTP \(code)")
        } catch let error as SyncSchemaError {
            log.fault("Sync stopped on a schema misuse: \(error.description)")
            status = .failed(error.description)
            assertionFailure(error.description)
        } catch {
            fail(String(describing: error))
        }
    }

    private enum Refusal: Error {
        case unauthorized
        case cooldown(Date)
        case status(Int)
    }

    private static func parseCooldownUntil(_ response: HTTPURLResponse?, now: Date, jitter: TimeInterval) -> Date? {
        guard let response, response.statusCode == 503 || response.statusCode == 429 else { return nil }
        let tripped = response.value(forHTTPHeaderField: "X-Quota-Tripped")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let retryAfter = response.value(forHTTPHeaderField: "Retry-After")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !tripped.isEmpty || !retryAfter.isEmpty else { return nil }
        let safeJitter = max(0, jitter)
        if !retryAfter.isEmpty, retryAfter.allSatisfy(\.isASCII), let seconds = UInt64(retryAfter) {
            return now.addingTimeInterval(Double(seconds) + safeJitter)
        }
        if !retryAfter.isEmpty, let date = parseHTTPDate(retryAfter), date > now {
            return date.addingTimeInterval(safeJitter)
        }
        if !tripped.isEmpty {
            let daySeconds = 86_400.0
            let nextMidnight = (floor(now.timeIntervalSince1970 / daySeconds) + 1.0) * daySeconds
            return Date(timeIntervalSince1970: nextMidnight + safeJitter)
        }
        return nil
    }

    private static func parseHTTPDate(_ value: String) -> Date? {
        let formats = [
            "EEE',' dd MMM yyyy HH':'mm':'ss zzz",
            "EEEE',' dd-MMM-yy HH':'mm':'ss zzz",
            "EEE MMM d HH':'mm':'ss yyyy",
        ]
        for format in formats {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(secondsFromGMT: 0)
            formatter.dateFormat = format
            if let date = formatter.date(from: value) { return date }
        }
        return nil
    }

    private func post(_ body: SyncRequest, token: String) async throws -> SyncResponse {
        var request = URLRequest(url: endpoint.appending(path: "sync"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        let json = try JSONEncoder().encode(body)
        let (data, response) = try await send(json, in: request)
        let http = response as? HTTPURLResponse
        switch http?.statusCode ?? 0 {
        case 200: return try JSONDecoder().decode(SyncResponse.self, from: data)
        case 401: throw Refusal.unauthorized
        case 429, 503:
            if let until = Self.parseCooldownUntil(http, now: now(), jitter: cooldownJitter()) {
                throw Refusal.cooldown(until)
            }
            throw Refusal.status(http?.statusCode ?? 503)
        case let code: throw Refusal.status(code)
        }
    }

    /// A long push goes up gzipped. A server from before it read those answers 400 or 415: it is sent the push again
    /// as it is, and nothing gzipped for the rest of the run once that works.
    private func send(_ json: Data, in request: URLRequest) async throws -> (Data, URLResponse) {
        var request = request
        if !plain, json.count >= gzipMinBytes, let zipped = gzipped(json) {
            var packed = request
            packed.setValue("gzip", forHTTPHeaderField: "Content-Encoding")
            packed.httpBody = zipped
            let reply = try await session.data(for: packed)
            let status = (reply.1 as? HTTPURLResponse)?.statusCode
            guard status == 400 || status == 415 else { return reply }
        }
        request.httpBody = json
        let reply = try await session.data(for: request)
        if (reply.1 as? HTTPURLResponse)?.statusCode == 200, json.count >= gzipMinBytes { plain = true }
        return reply
    }

    /// An ack above the largest seq sent means the server knows this client id with a higher sequence: the database
    /// is a restored backup or a copy. The response is discarded and the outbox re-sent under a fresh id.
    private func adoptNewClientID(acked: Int, sent: Int) async throws {
        let fresh = UUID().uuidString.lowercased()
        try await database.write { db in try db.execute(sql: "UPDATE _meta SET value = ? WHERE key = 'client'", arguments: [fresh]) }
        log.notice("acked \(acked) is above the largest seq sent \(sent); continuing as client \(fresh)")
        clientID = fresh
        status = .idle
        schedule(after: .zero)
    }

    private func unauthorized() {
        status = .unauthorized
        authorized = false
        reconcileLoops()
    }

    private func fail(_ reason: String) {
        log.error("Sync failed: \(reason)")
        status = .failed(reason)
        retryLater()
    }

    private func retryLater() {
        failures += 1
        schedule(after: .seconds(min(15, 1 << min(failures, 6))))
    }

    /// Writes within 100 ms of the first share its sync; a write during a long backoff pulls the sync forward.
    private func localWrite() {
        if let due, due <= .now + .milliseconds(100) { return }
        schedule(after: .milliseconds(100))
    }

    private func schedule(after delay: Duration) {
        guard running, authorized, activeCooldown() == nil else { return }
        scheduled?.cancel()
        due = .now + delay
        scheduled = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self else { return }
            due = nil
            await enqueue()
        }
    }

    /// A refused token is tried again only by the public `sync()`, never by a retry, a local write or a trigger.
    private var wantsLoops: Bool { running && foreground && authorized && activeCooldown() == nil }

    private var needsLocalSync: Bool {
        head == 0 || spaceID.isEmpty || pending > 0 || snapshotRows != nil || needsRefresh
    }

    private func reconcileLoops() {
        if wantsLoops, live == nil {
            live = liveLoop()
        } else if !wantsLoops {
            haltLoops()
        }
    }

    private func haltLoops() {
        live?.cancel()
        live = nil
        openSync?.cancel()
        openSync = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
    }

    private func reconnect() {
        haltLoops()
        reconcileLoops()
    }

    private func liveLoop() -> Task<Void, Never> {
        let pingInterval = pingInterval
        let onOpen: @Sendable () async -> Void = { [weak self] in
            await self?.socketOpened()
        }
        let onMessage: @Sendable (LiveMessage) async -> Void = { [weak self] message in
            await self?.received(message: message)
        }
        return Task { [weak self] in
            var attempt = 0
            while !Task.isCancelled {
                guard let socket = await self?.openSocket() else { return }
                let connected = await Self.listen(to: socket, pingInterval: pingInterval, onOpen: onOpen, onMessage: onMessage)
                do {
                    guard let self else { return }
                    openSync?.cancel()
                    openSync = nil
                    let http = socket.response as? HTTPURLResponse
                    if http?.statusCode == 401 {
                        unauthorized()
                        return
                    }
                    if let until = Self.parseCooldownUntil(http, now: now(), jitter: cooldownJitter()) {
                        self.socket = nil
                        await enterCooldown(until: until)
                        return
                    }
                    self.socket = nil
                }
                guard !Task.isCancelled else { return }
                attempt = connected ? 1 : attempt + 1
                try? await Task.sleep(for: .seconds(min(15, 1 << min(attempt, 6))))
                guard !Task.isCancelled, let self else { return }
                // HTTP often answers while the socket still fails after an outage (-1009), so an attempt pulls
                // unless a retry or a write is about to.
                if due == nil { schedule(after: .zero) }
            }
        }
    }

    /// What the server needs to send changes instead of nudges: the revision, the client id so this client's own
    /// writes are not sent back to it, and the cursor so the greeting brings what was missed. With something to push or
    /// to pull the client syncs anyway, and that response brings it.
    var liveQuery: [URLQueryItem] {
        var query = [URLQueryItem(name: "rev", value: String(clientRev)), URLQueryItem(name: "client", value: clientID)]
        if !needsLocalSync {
            query += [URLQueryItem(name: "cursor", value: String(head)), URLQueryItem(name: "space", value: spaceID)]
        }
        return query
    }

    private func openSocket() async -> URLSessionWebSocketTask? {
        var components = URLComponents(url: endpoint.appending(path: "live"), resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "http" ? "ws" : "wss"
        components.queryItems = liveQuery
        var request = URLRequest(url: components.url!)
        if let token = await token() { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        guard !Task.isCancelled, wantsLoops else { return nil }
        let task = session.webSocketTask(with: request)
        socket = task
        task.resume()
        return task
    }

    /// Receives until the socket fails. Pings keep NAT and proxy idle timeouts from dropping it, and the first pong
    /// or message counts as connected so the backoff resets and a sync covers nudges missed while disconnected.
    /// Holds no reference to the client.
    private nonisolated static func listen(
        to socket: URLSessionWebSocketTask,
        pingInterval: Duration,
        onOpen: @escaping @Sendable () async -> Void,
        onMessage: @escaping @Sendable (LiveMessage) async -> Void
    ) async -> Bool {
        let connected = OSAllocatedUnfairLock(initialState: false)
        let opened: @Sendable () async -> Void = {
            let first = connected.withLock { connected in
                defer { connected = true }
                return !connected
            }
            if first { await onOpen() }
        }
        // URLSession hands over a pong only once the frames ahead of it were received, and the server's greeting is
        // ahead of the first one, so the first ping never waits in front of the receive loop.
        let pinger = Task {
            while !Task.isCancelled {
                do {
                    try await socket.ping()
                } catch {
                    socket.cancel(with: .goingAway, reason: nil)
                    return
                }
                await opened()
                try? await Task.sleep(for: pingInterval)
            }
        }
        defer { pinger.cancel() }
        do {
            while true {
                let data = switch try await socket.receive() {
                case let .string(text): Data(text.utf8)
                case let .data(data): data
                @unknown default: Data()
                }
                await opened()
                if let message = Self.liveMessage(data) { await onMessage(message) }
            }
        } catch {
            return connected.withLock { $0 }
        }
    }

    /// What a socket frame says. Rows that cannot be read leave the head, which the client pulls for.
    nonisolated static func liveMessage(_ data: Data) -> LiveMessage? {
        struct Head: Decodable { let head: Int }
        if let message = try? JSONDecoder().decode(LiveMessage.self, from: data) { return message }
        return (try? JSONDecoder().decode(Head.self, from: data)).map { LiveMessage(head: $0.head) }
    }

    func socketOpened() {
        openSync?.cancel()
        openSync = nil
        // A sync in flight already pushes and pulls, and the greeting says whether anything came after it.
        if needsLocalSync, status != .syncing {
            schedule(after: .zero)
            return
        }
        // Servers greet with `{ head, space }` on accept; fall back to a pull for older servers.
        openSync = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, let self else { return }
            openSync = nil
            schedule(after: .zero)
        }
    }

    /// Changes that start at the cursor are applied without a request. They take their turn behind a sync in flight,
    /// which often ends where they start, and so does a greeting, which that sync may already have answered. Anything
    /// that does not fit is pulled. Answers the task a message waits in, nil for one handled at once.
    @discardableResult
    func received(message: LiveMessage) -> Task<Void, Never>? {
        if message.space != nil {
            openSync?.cancel()
            openSync = nil
        }
        let waits = message.from != nil ? liveWaiting < Self.liveWaitingKept : message.space != nil && status == .syncing
        guard waits else {
            receivedHead(message)
            return nil
        }
        liveWaiting += 1
        let previous = chain
        let task = Task { [weak self] in
            await previous?.value
            await self?.settle(message)
        }
        chain = task
        return task
    }

    private static let liveWaitingKept = 32

    private func settle(_ message: LiveMessage) async {
        liveWaiting -= 1
        if message.from != nil {
            let store = store
            let cursor = try? await database.write { db in try store.live(message, db) ? try store.cursor(db) : nil }
            if let cursor {
                head = cursor
                liveHead = max(liveHead, cursor)
                lastSyncAt = .now
                return
            }
        }
        receivedHead(message, waited: true)
    }

    /// An older server tells the writer too, usually before its own response is applied, so a head seen during a sync
    /// is checked again after that sync instead of pulled at once. A message that `waited` behind a sync is older than
    /// what that sync brought, so a head below the cursor says nothing about the server.
    private func receivedHead(_ message: LiveMessage, waited: Bool = false) {
        if let space = message.space {
            openSync?.cancel()
            openSync = nil
            if space != spaceID {
                liveHead = 0
                schedule(after: .zero)
                return
            }
            if message.head == head && !needsLocalSync { return }
            if message.head < head, !waited {
                liveHead = 0
                schedule(after: .zero)
                return
            }
        }
        liveHead = max(liveHead, message.head)
        if message.head > head {
            openSync?.cancel()
            openSync = nil
            if status != .syncing { schedule(after: .zero) }
        }
    }

    var hasOpenSyncFallback: Bool { openSync != nil }
    var hasScheduledSync: Bool { scheduled != nil }

    private func startTriggers() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor in self?.pathChanged(satisfied: satisfied) }
        }
        monitor.start(queue: .main)
        self.monitor = monitor
        #if os(iOS)
        triggers = [
            Task { [weak self] in
                for await _ in NotificationCenter.default.notifications(named: UIApplication.willEnterForegroundNotification).map({ _ in true }) {
                    guard let self else { return }
                    await enteredForeground()
                }
            },
            Task { [weak self] in
                for await _ in NotificationCenter.default.notifications(named: UIApplication.didEnterBackgroundNotification).map({ _ in true }) {
                    guard let self else { return }
                    foreground = false
                    reconcileLoops()
                    let assertion = UIApplication.shared.beginBackgroundTask()
                    defer { UIApplication.shared.endBackgroundTask(assertion) }
                    let store = store
                    let hasPending = (try? await database.read {
                        try store.outbox($0).count > 0
                    }) ?? (pending > 0)
                    if hasPending {
                        await enqueue()
                    } else {
                        await chain?.value
                    }
                }
            },
        ]
        #endif
    }

    func enteredForeground() async {
        foreground = true
        if let paused = activeCooldown() {
            scheduleCooldownWake(until: paused)
            reconcileLoops()
            return
        }
        failures = 0
        reconnect()
        if needsLocalSync { await enqueue() }
    }

    private func pathChanged(satisfied: Bool) {
        defer { online = satisfied }
        guard satisfied, !online else { return }
        if let paused = activeCooldown() {
            scheduleCooldownWake(until: paused)
            reconcileLoops()
            return
        }
        failures = 0
        reconnect()
        if needsLocalSync { schedule(after: .zero) }
    }
}

extension URLSessionWebSocketTask {
    func ping() async throws {
        try await firstAnswer(to: sendPing)
    }
}

/// URLSession can call a ping's handler a second time, with ECONNABORTED, when the connection aborts around the pong,
/// and resuming a continuation twice traps (PROCRASTIMATE-IOS-A). Only the first answer counts.
func firstAnswer(to send: (@escaping @Sendable ((any Error)?) -> Void) -> Void) async throws {
    let answered = OSAllocatedUnfairLock(initialState: false)
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
        send { error in
            let first = answered.withLock { answered in
                defer { answered = true }
                return !answered
            }
            guard first else { return }
            if let error { continuation.resume(throwing: error) } else { continuation.resume() }
        }
    }
}
