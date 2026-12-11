import Foundation
import GRDB
import Synchronization
import Testing
@testable import SyncEngine

/// A schema with sources, written out by hand as `docs/protocol.md` states it.
private enum Sourced {
    static let outbox = "CREATE TABLE IF NOT EXISTS _outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, \"table\" TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL, col TEXT)"
    static let notes = "CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL)"
    static let meta = "CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)"
    static let applying = "coalesce((SELECT value FROM _meta WHERE key = 'applying'), 0) = 0"

    /// The same table before its schema had sources, with the triggers of that time.
    static let plain = SyncSchema(
        tables: [SyncTable(name: "notes", columns: ["owner", "title"])],
        statements: [notes, outbox, meta] + ["i": ("INSERT", "NEW", "'insert', NULL"), "d": ("DELETE", "OLD", "'delete', NULL")].map { key, parts in
            "CREATE TRIGGER IF NOT EXISTS _ob_\(key)_notes AFTER \(parts.0) ON notes WHEN \(applying) BEGIN INSERT INTO _outbox (\"table\", id, op, col) VALUES ('notes', \(parts.1).id, \(parts.2)); END"
        } + ["CREATE TRIGGER IF NOT EXISTS _ob_u_notes_title AFTER UPDATE OF title ON notes WHEN \(applying) AND OLD.title IS NOT NEW.title BEGIN INSERT INTO _outbox (\"table\", id, op, col) VALUES ('notes', NEW.id, 'update', 'title'); END"]
    )

    static let schema = SyncSchema(
        tables: [SyncTable(name: "notes", columns: ["owner", "title"], source: "owner")],
        statements: [
            notes, outbox, meta,
            "ALTER TABLE _outbox ADD COLUMN source TEXT NOT NULL DEFAULT ''",
            "DROP TRIGGER IF EXISTS _ob_i_notes", "DROP TRIGGER IF EXISTS _ob_d_notes", "DROP TRIGGER IF EXISTS _ob_u_notes_title",
            "CREATE TRIGGER IF NOT EXISTS _os_i_notes AFTER INSERT ON notes WHEN \(applying) BEGIN INSERT INTO _outbox (\"table\", id, op, col, source) VALUES ('notes', NEW.id, 'insert', NULL, NEW.owner); END",
            "CREATE TRIGGER IF NOT EXISTS _os_d_notes AFTER DELETE ON notes WHEN \(applying) BEGIN INSERT INTO _outbox (\"table\", id, op, col, source) VALUES ('notes', OLD.id, 'delete', NULL, OLD.owner); END",
            "CREATE TRIGGER IF NOT EXISTS _os_u_notes_title AFTER UPDATE OF title ON notes WHEN \(applying) AND OLD.title IS NOT NEW.title BEGIN INSERT INTO _outbox (\"table\", id, op, col, source) VALUES ('notes', NEW.id, 'update', 'title', NEW.owner); END",
        ]
    )

    static func device() throws -> (DatabasePool, ann: SyncStore, bob: SyncStore) {
        let pool = try Fixture.pool()
        let (ann, bob) = (SyncStore(schema: schema, source: "ann"), SyncStore(schema: schema, source: "bob"))
        try pool.write { db in
            try ann.migrate(db)
            try bob.migrate(db)
        }
        return (pool, ann, bob)
    }

    static func note(_ id: String, owner: String, title: String? = nil) -> PulledRow {
        PulledRow(table: "notes", id: id, deleted: 0, values: ["id": .string(id), "owner": .string(owner), "title": .string(title ?? id)])
    }
}

private extension DatabasePool {
    func notes() throws -> [String] { try strings("SELECT owner || '/' || title FROM notes ORDER BY id") }

    func sent(_ store: SyncStore) throws -> [String] { try read { try store.collect($0) }.writes.map(\.id) }
}

private final class RoutedStub: URLProtocol {
    static let handler = Mutex<(@Sendable (URLRequest) -> StubServer.Reply)?>(nil)

    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [RoutedStub.self]
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.scheme?.hasPrefix("http") == true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let reply = Self.handler.withLock { $0 }?(request) ?? .http(404, Data())
        switch reply {
        case let .http(status, data, extraHeaders):
            var headers = ["Content-Type": "application/json"]
            for (k, v) in extraHeaders { headers[k] = v }
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        case let .failure(code):
            client?.urlProtocol(self, didFailWithError: URLError(code))
        }
    }

    override func stopLoading() {}
}

@MainActor
@Suite(.serialized)
struct SourcesTests {
    @Test func aWriteGoesToTheServerItsRowsSourceColumnNamesAndToNoOther() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.sql("INSERT INTO notes (id, owner, title) VALUES ('a1', 'ann', 'a1'), ('b1', 'bob', 'b1')")
        #expect(try pool.sent(ann) == ["a1"])
        #expect(try pool.sent(bob) == ["b1"])

        let acked = try pool.read { try ann.collect($0) }.sent
        try pool.apply(Fixture.response(head: 1, acked: acked), ann)
        #expect(try pool.sent(ann) == [])
        #expect(try pool.sent(bob) == ["b1"])
    }

    @Test func aSnapshotThatEndsDeletesTheRowsItsOwnServerNoLongerHasAndLeavesAnotherSources() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.apply(Fixture.response(head: 2, snapshot: true, rows: [Sourced.note("a1", owner: "ann"), Sourced.note("a2", owner: "ann")]), ann)
        try pool.apply(Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("b1", owner: "bob")]), bob)

        try pool.apply(Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("a1", owner: "ann")], space: "another"), ann)
        #expect(try pool.notes() == ["ann/a1", "bob/b1"])
    }

    @Test func aRowThatNamesAnotherSourceIsNotStoredAndAnIdAnotherSourceHoldsIsNeitherOverwrittenNorDeleted() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.apply(Fixture.response(head: 1, rows: [Sourced.note("n1", owner: "bob", title: "real")]), bob)

        try pool.apply(Fixture.response(head: 2, rows: [Sourced.note("x1", owner: "bob", title: "planted"), Sourced.note("n1", owner: "ann", title: "taken")]), ann)
        #expect(try pool.notes() == ["bob/real"])

        try pool.apply(Fixture.response(head: 3, rows: [Fixture.tombstone("notes", "n1")]), ann)
        #expect(try pool.notes() == ["bob/real"])

        // A patch or live delta from Ann targeting Bob's row id neither modifies Bob's row nor passes strict live mode.
        try pool.apply(Fixture.response(head: 4, patches: [PatchedRow(table: "notes", id: "n1", values: ["title": .string("patched")])]), ann)
        #expect(try pool.notes() == ["bob/real"])
        let appliedLive = try pool.write {
            try ann.live(LiveMessage(head: 5, space: "s", from: 4, patches: [PatchedRow(table: "notes", id: "n1", values: ["title": .string("live")])]), $0)
        }
        #expect(appliedLive == false)
        #expect(try pool.notes() == ["bob/real"])
    }

    @Test func eachSourceKeepsItsOwnCursor() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.apply(Fixture.response(head: 7, snapshot: true, rows: [Sourced.note("a1", owner: "ann")]), ann)
        #expect(try pool.read { try [ann.cursor($0), bob.cursor($0)] } == [7, 0])
        #expect(try pool.read { try bob.request(client: "c", writes: [], $0) }.cursor == 0)
    }

    @Test func forgettingASourceDropsItsRowsItsQueuedWritesAndItsCursorAndLeavesTheOthers() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.apply(Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("a1", owner: "ann")]), ann)
        try pool.apply(Fixture.response(head: 4, snapshot: true, rows: [Sourced.note("b1", owner: "bob")]), bob)
        try pool.sql("INSERT INTO notes (id, owner, title) VALUES ('a2', 'ann', 'a2'), ('b2', 'bob', 'b2')")

        try pool.write { try bob.forget($0) }
        #expect(try pool.notes() == ["ann/a1", "ann/a2"])
        #expect(try pool.sent(ann) == ["a2"])
        // The deletes were not captured, so nothing asks Bob's server to delete his rows.
        #expect(try pool.sent(bob) == [])
        #expect(try pool.read { try bob.cursor($0) } == 0)
    }

    @Test func aDatabaseThatSyncedOneServerKeepsItsQueuedWritesWhenItsSchemaGainsSources() throws {
        let pool = try Fixture.pool()
        let before = SyncStore(schema: Sourced.plain)
        try pool.write { try before.migrate($0) }
        try pool.apply(Fixture.response(head: 5, rows: [Sourced.note("a1", owner: "ann")]), before)
        try pool.sql("UPDATE notes SET title = 'edited' WHERE id = 'a1'")
        try pool.sql("INSERT INTO notes (id, owner, title) VALUES ('b1', 'bob', 'b1')")

        let (ann, bob) = (SyncStore(schema: Sourced.schema, source: "ann"), SyncStore(schema: Sourced.schema, source: "bob"))
        try pool.write { db in
            try ann.migrate(db)
            try bob.migrate(db)
        }
        #expect(try pool.read { try ann.collect($0) }.writes.map { "\($0.op):\($0.id)" } == ["patch:a1"])
        #expect(try pool.sent(bob) == ["b1"])
        #expect(try pool.read { try ann.cursor($0) } == 0)

        // A write after the change is captured with its source by the new triggers alone, once.
        try pool.sql("INSERT INTO notes (id, owner, title) VALUES ('a2', 'ann', 'a2')")
        #expect(try pool.outbox().filter { $0.id == "a2" }.count == 1)
    }

    @Test func reconcilesPersistedSourcesOnFirstSetAfterRestart() async throws {
        let pool = try Fixture.pool()
        let ann = SyncSource(id: "ann", endpoint: URL(string: "http://ann.local/")!)
        let bob = SyncSource(id: "bob", endpoint: URL(string: "http://bob.local/")!)
        RoutedStub.handler.withLock {
            $0 = { request in
                if request.url?.host == "ann.local" {
                    return StubServer.json(200, Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("a1", owner: "ann")], space: "s-ann"))
                }
                return StubServer.json(200, Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("b1", owner: "bob")], space: "s-bob"))
            }
        }

        let first = SyncSources(database: pool, schema: Sourced.schema, token: { _ in "tok" }, session: RoutedStub.session())
        try first.migrate()
        try await first.set([ann, bob])
        await first.sync()
        first.stop()
        #expect(try pool.notes() == ["ann/a1", "bob/b1"])

        // Simulate app restart with Bob's share revoked while closed.
        let restarted = SyncSources(database: pool, schema: Sourced.schema, token: { _ in "tok" }, session: RoutedStub.session())
        try restarted.migrate()
        try await restarted.set([ann])
        #expect(try pool.notes() == ["ann/a1"])
        #expect(try pool.strings("SELECT key FROM _meta WHERE key LIKE 'cursor:%' ORDER BY key") == ["cursor:ann"])
    }

    @Test func drainsInFlightSyncBeforeReplacingSourceEndpoint() async throws {
        let pool = try Fixture.pool()
        let oldSource = SyncSource(id: "ann", endpoint: URL(string: "http://ann-old.local/")!)
        let newSource = SyncSource(id: "ann", endpoint: URL(string: "http://ann-new.local/")!)
        let (enteredStream, enteredContinuation) = AsyncStream<Void>.makeStream()
        let releaseOld = DispatchSemaphore(value: 0)
        let overlap = Mutex<(oldFinished: Bool, sawNewEarly: Bool)>((false, false))

        RoutedStub.handler.withLock {
            $0 = { request in
                if request.url?.host == "ann-old.local" {
                    enteredContinuation.yield()
                    enteredContinuation.finish()
                    releaseOld.wait()
                    overlap.withLock { $0.oldFinished = true }
                    return StubServer.json(200, Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("a1", owner: "ann", title: "old")], space: "s-old"))
                }
                overlap.withLock { if !$0.oldFinished { $0.sawNewEarly = true } }
                return StubServer.json(200, Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("a1", owner: "ann", title: "new")], space: "s-new"))
            }
        }

        let sources = SyncSources(database: pool, schema: Sourced.schema, token: { _ in "tok" }, session: RoutedStub.session())
        try sources.migrate()
        try await sources.set([oldSource])

        let inflight = Task { await sources.sync() }
        for await _ in enteredStream { break }

        let moving = Task { try await sources.set([newSource]) }
        await Task.yield()
        releaseOld.signal()

        await inflight.value
        try await moving.value
        await sources.sync()

        #expect(overlap.withLock { $0.sawNewEarly } == false)
        #expect(try pool.notes() == ["ann/new"])
    }

    @Test func quotaCooldownIsIsolatedPerSourceAndClearsWhenEndpointMoves() async throws {
        let pool = try Fixture.pool()
        let ann = SyncSource(id: "ann", endpoint: URL(string: "http://ann.local/")!)
        let bob = SyncSource(id: "bob", endpoint: URL(string: "http://bob.local/")!)
        let bobOwn = SyncSource(id: "bob", endpoint: URL(string: "http://bob-own.local/")!)
        let fixedNow = Date(timeIntervalSince1970: 1_796_587_200)

        RoutedStub.handler.withLock {
            $0 = { request in
                switch request.url?.host {
                case "bob.local":
                    return .http(503, Data(#"{"ok":false,"error":"quota_tripped"}"#.utf8), [
                        "Retry-After": "120",
                        "X-Quota-Tripped": "2026-12-06",
                    ])
                case "bob-own.local":
                    return StubServer.json(200, Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("b1", owner: "bob", title: "own")], space: "s-bob-own"))
                default:
                    return StubServer.json(200, Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("a1", owner: "ann")], space: "s-ann"))
                }
            }
        }

        let first = SyncSources(
            database: pool, schema: Sourced.schema, token: { _ in "tok" }, session: RoutedStub.session(),
            now: { fixedNow }, cooldownJitter: { 0 }
        )
        try first.migrate()
        try await first.set([ann, bob])
        await first.sync()
        #expect(first.clients["ann"]?.pausedUntil == nil)
        #expect(first.clients["bob"]?.pausedUntil == fixedNow.addingTimeInterval(120))
        #expect(try pool.notes() == ["ann/a1"])
        first.stop()

        // Restart preserves Bob's cooldown while Ann remains unpaused.
        let restarted = SyncSources(
            database: pool, schema: Sourced.schema, token: { _ in "tok" }, session: RoutedStub.session(),
            now: { fixedNow }, cooldownJitter: { 0 }
        )
        try restarted.migrate()
        try await restarted.set([ann, bob])
        #expect(restarted.clients["ann"]?.pausedUntil == nil)
        #expect(restarted.clients["bob"]?.pausedUntil == fixedNow.addingTimeInterval(120))

        // Moving Bob to a fresh endpoint clears the old server's cooldown so it syncs immediately.
        try await restarted.set([ann, bobOwn])
        #expect(restarted.clients["bob"]?.pausedUntil == nil)
        await restarted.sync()
        #expect(try pool.notes() == ["ann/a1", "bob/own"])
    }
}
