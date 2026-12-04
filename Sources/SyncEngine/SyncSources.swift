import Foundation
import GRDB
import Observation

/// One server a database syncs: `id` is the value its rows carry in their source column.
public struct SyncSource: Sendable, Hashable {
    public let id: String
    public let endpoint: URL

    public init(id: String, endpoint: URL) {
        self.id = id
        self.endpoint = endpoint
    }
}

/// Several servers synced into one database, one `SyncClient` each, so a server that is down or refuses this device
/// holds up only its own rows. The app says which servers with `set`, whenever it learns them.
@MainActor @Observable
public final class SyncSources {
    /// The client of each source being synced, by source id.
    public private(set) var clients: [String: SyncClient] = [:]

    @ObservationIgnored private var sources: [String: SyncSource] = [:]
    @ObservationIgnored private let database: DatabasePool
    @ObservationIgnored private let schema: SyncSchema
    @ObservationIgnored private let token: @Sendable (SyncSource) async -> String?
    @ObservationIgnored private let session: URLSession
    @ObservationIgnored private let headers: [String: String]
    @ObservationIgnored private let beforePush: (@Sendable (SyncSource) async throws -> Void)?
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let cooldownJitter: @Sendable () -> TimeInterval
    @ObservationIgnored private let pingInterval: Duration
    @ObservationIgnored private var migrated = false
    @ObservationIgnored private var running = false
    // `set` and `reset` wait for syncs in flight, so they run one after another.
    @ObservationIgnored private var changing: Task<Void, any Error>?

    /// `schema` has sources. `token` answers the bearer for one source's requests and is asked before each one; nil
    /// means signed out. `beforePush` runs before a sync that sends writes to a source.
    public init(
        database: DatabasePool,
        schema: SyncSchema,
        token: @escaping @Sendable (SyncSource) async -> String?,
        session: URLSession = .shared,
        headers: [String: String] = [:],
        beforePush: (@Sendable (SyncSource) async throws -> Void)? = nil,
        now: @escaping @Sendable () -> Date = Date.init,
        cooldownJitter: @escaping @Sendable () -> TimeInterval = { Double.random(in: 0..<60) },
        pingInterval: Duration = .seconds(30)
    ) {
        precondition(schema.sourced, "SyncSources needs a schema with sources")
        self.database = database
        self.schema = schema
        self.token = token
        self.session = session
        self.headers = headers
        self.beforePush = beforePush
        self.now = now
        self.cooldownJitter = cooldownJitter
        self.pingInterval = pingInterval
    }

    /// Outbox rows of every source not yet acked by its server.
    public var pending: Int { clients.values.reduce(0) { $0 + $1.pending } }

    /// Brings the database up to the schema. Needs no source, so the app can read and write before it knows one.
    public func migrate() throws {
        let schema = schema
        try database.write { try SyncStore.migrate(schema, $0) }
        migrated = true
    }

    /// The servers to sync from now on. A new one starts at a snapshot, one whose endpoint changed restarts against
    /// the new endpoint with its cursor, which the server's space id then accepts or answers with a snapshot, and one
    /// no longer listed is forgotten: its rows, queued writes and cursor go. Pass only a list known to be whole.
    public func set(_ wanted: [SyncSource]) async throws {
        precondition(migrated, "call migrate() before set()")
        try await serial { try await $0.apply(wanted) }
    }

    private func apply(_ wanted: [SyncSource]) async throws {
        let byID = Dictionary(wanted.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for (id, client) in clients where byID[id] != sources[id] {
            client.stop()
            if byID[id] == nil {
                try await client.forget()
            } else {
                await client.drain()
                // A moved source targets a new server, so the old endpoint's quota cooldown does not apply to it.
                let store = SyncStore(schema: schema, source: id)
                try await database.write { try store.setNotBefore(nil, $0) }
            }
            clients[id] = nil
            sources[id] = nil
        }
        // Reconcile sources stored from before a restart that are absent from the complete list.
        let schema = schema
        let kept = Set(byID.keys)
        try await database.write { db in
            for id in try SyncStore.persistedSources(db) where !kept.contains(id) {
                try SyncStore(schema: schema, source: id).forget(db)
            }
        }
        for source in byID.values where clients[source.id] == nil {
            let client = try open(source)
            clients[source.id] = client
            sources[source.id] = source
            if running { client.start() }
        }
    }

    private func open(_ source: SyncSource) throws -> SyncClient {
        let token = token
        var push: (@Sendable () async throws -> Void)?
        if let beforePush { push = { try await beforePush(source) } }
        let client = SyncClient(
            database: database, schema: schema, endpoint: source.endpoint, source: source.id,
            token: { await token(source) }, session: session, headers: headers, beforePush: push,
            now: now, cooldownJitter: cooldownJitter, pingInterval: pingInterval
        )
        try client.migrate()
        return client
    }

    /// Starts every source's loop, and those of sources set later.
    public func start() {
        running = true
        for client in clients.values { client.start() }
    }

    public func stop() {
        running = false
        for client in clients.values { client.stop() }
    }

    /// One sync of every source, at once. Also the only call that tries a refused token again.
    public func sync() async {
        await withTaskGroup(of: Void.self) { group in
            for client in clients.values { group.addTask { await client.sync() } }
        }
    }

    /// Stops and forgets every source and empties the database as a fresh one: for an app that signs another user in
    /// on the same device.
    public func reset() async throws {
        precondition(migrated, "call migrate() before reset()")
        stop()
        try await serial { try await $0.empty() }
    }

    private func empty() async throws {
        // Waits out a sync in flight before the rows under it go.
        for client in clients.values { try await client.forget() }
        clients = [:]
        sources = [:]
        let schema = schema
        try await database.write { try SyncStore.reset(schema, $0) }
    }

    private func serial(_ work: @escaping @MainActor (SyncSources) async throws -> Void) async throws {
        let previous = changing
        let task = Task { [weak self] in
            _ = await previous?.result
            guard let self else { return }
            try await work(self)
        }
        changing = task
        try await task.value
    }
}
