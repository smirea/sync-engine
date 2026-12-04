import GRDB
import XCTest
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

final class SourcesTests: XCTestCase {
    func testAWriteGoesToTheServerItsRowsSourceColumnNamesAndToNoOther() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.sql("INSERT INTO notes (id, owner, title) VALUES ('a1', 'ann', 'a1'), ('b1', 'bob', 'b1')")
        XCTAssertEqual(try pool.sent(ann), ["a1"])
        XCTAssertEqual(try pool.sent(bob), ["b1"])

        let acked = try pool.read { try ann.collect($0) }.sent
        try pool.apply(Fixture.response(head: 1, acked: acked), ann)
        XCTAssertEqual(try pool.sent(ann), [])
        XCTAssertEqual(try pool.sent(bob), ["b1"])
    }

    func testASnapshotThatEndsDeletesTheRowsItsOwnServerNoLongerHasAndLeavesAnotherSources() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.apply(Fixture.response(head: 2, snapshot: true, rows: [Sourced.note("a1", owner: "ann"), Sourced.note("a2", owner: "ann")]), ann)
        try pool.apply(Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("b1", owner: "bob")]), bob)

        try pool.apply(Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("a1", owner: "ann")], space: "another"), ann)
        XCTAssertEqual(try pool.notes(), ["ann/a1", "bob/b1"])
    }

    func testARowThatNamesAnotherSourceIsNotStoredAndAnIdAnotherSourceHoldsIsNeitherOverwrittenNorDeleted() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.apply(Fixture.response(head: 1, rows: [Sourced.note("n1", owner: "bob", title: "real")]), bob)

        try pool.apply(Fixture.response(head: 2, rows: [Sourced.note("x1", owner: "bob", title: "planted"), Sourced.note("n1", owner: "ann", title: "taken")]), ann)
        XCTAssertEqual(try pool.notes(), ["bob/real"])

        try pool.apply(Fixture.response(head: 3, rows: [Fixture.tombstone("notes", "n1")]), ann)
        XCTAssertEqual(try pool.notes(), ["bob/real"])
    }

    func testEachSourceKeepsItsOwnCursor() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.apply(Fixture.response(head: 7, snapshot: true, rows: [Sourced.note("a1", owner: "ann")]), ann)
        XCTAssertEqual(try pool.read { try [ann.cursor($0), bob.cursor($0)] }, [7, 0])
        XCTAssertEqual(try pool.read { try bob.request(client: "c", writes: [], $0) }.cursor, 0)
    }

    func testForgettingASourceDropsItsRowsItsQueuedWritesAndItsCursorAndLeavesTheOthers() throws {
        let (pool, ann, bob) = try Sourced.device()
        try pool.apply(Fixture.response(head: 1, snapshot: true, rows: [Sourced.note("a1", owner: "ann")]), ann)
        try pool.apply(Fixture.response(head: 4, snapshot: true, rows: [Sourced.note("b1", owner: "bob")]), bob)
        try pool.sql("INSERT INTO notes (id, owner, title) VALUES ('a2', 'ann', 'a2'), ('b2', 'bob', 'b2')")

        try pool.write { try bob.forget($0) }
        XCTAssertEqual(try pool.notes(), ["ann/a1", "ann/a2"])
        XCTAssertEqual(try pool.sent(ann), ["a2"])
        // The deletes were not captured, so nothing asks Bob's server to delete his rows.
        XCTAssertEqual(try pool.sent(bob), [])
        XCTAssertEqual(try pool.read { try bob.cursor($0) }, 0)
    }

    func testADatabaseThatSyncedOneServerKeepsItsQueuedWritesWhenItsSchemaGainsSources() throws {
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
        XCTAssertEqual(try pool.read { try ann.collect($0) }.writes.map { "\($0.op):\($0.id)" }, ["patch:a1"])
        XCTAssertEqual(try pool.sent(bob), ["b1"])
        XCTAssertEqual(try pool.read { try ann.cursor($0) }, 0)

        // A write after the change is captured with its source by the new triggers alone, once.
        try pool.sql("INSERT INTO notes (id, owner, title) VALUES ('a2', 'ann', 'a2')")
        XCTAssertEqual(try pool.outbox().filter { $0.id == "a2" }.count, 1)
    }
}
