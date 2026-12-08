import Foundation
import GRDB
import Synchronization
import Testing
@testable import SyncEngine

@Suite struct StoreTests {
    @Test func insertThenUpdateOfOneColumnIsOnePutWithTheFullRow() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.sql("INSERT INTO notes (id, title, body, stars) VALUES ('n1', 'Hi', NULL, 1)")
        try pool.sql("UPDATE notes SET title = 'Hello' WHERE id = 'n1'")
        let writes = try pool.read { try store.collect($0) }.writes
        #expect(writes == [SyncWrite(seq: 2, table: "notes", id: "n1", op: .put, values: ["title": .string("Hello"), "body": .null, "stars": .integer(1)])])
    }

    @Test func updatesOfTwoColumnsOnAnExistingRowAreOnePatchWithBoth() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 1, rows: [Fixture.note("n1", title: "Hi", body: "b", stars: 1)]), store)
        try pool.sql("UPDATE notes SET title = 'New', stars = 5 WHERE id = 'n1'")
        try pool.sql("UPDATE notes SET stars = 7 WHERE id = 'n1'")
        try pool.sql("UPDATE notes SET body = 'b' WHERE id = 'n1'")
        let writes = try pool.read { try store.collect($0) }.writes
        #expect(writes == [SyncWrite(seq: 3, table: "notes", id: "n1", op: .patch, values: ["title": .string("New"), "stars": .integer(7)])])
    }

    /// A store that synced `n1` and `n2` and a tag at cursor 4 before `notes` had `stars`, migrated to the schema that has it.
    private func grown(paging: Bool = false) throws -> (DatabasePool, SyncStore) {
        let pool = try Fixture.pool()
        var statements = Fixture.schema.statements.filter { !$0.contains("_ob_u_notes_stars") }
        statements[0] = "CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT)"
        let old = SyncStore(schema: SyncSchema(tables: [SyncTable(name: "notes", columns: ["title", "body"]), Fixture.schema.tables[1]], statements: statements))
        try pool.write { try old.migrate($0) }
        try pool.apply(Fixture.response(head: 4, rows: [Fixture.note("n1", title: "a", stars: 3), Fixture.note("n2", title: "b"), Fixture.tag("t1")], space: "s"), old)
        if paging {
            try pool.apply(Fixture.response(head: 6, snapshot: true, rows: [Fixture.note("n1", title: "a", stars: 3)], next: After(table: "notes", id: "n1")), old)
        }
        statements = Fixture.schema.statements
        statements.insert("ALTER TABLE notes ADD COLUMN stars INTEGER NOT NULL DEFAULT 0", at: 1)
        let store = SyncStore(schema: SyncSchema(tables: Fixture.schema.tables, statements: statements))
        try pool.write { try store.migrate($0) }
        return (pool, store)
    }

    private static let starsOnly = ["notes": ["stars": JSONValue.integer(0)]]

    @Test func aSchemaThatGainedAColumnKeepsItsCursorAndAsksOnlyForTheRowsWhereThatColumnHoldsAnotherValueThanItsDefault() throws {
        let (pool, store) = try grown()
        #expect(try pool.read { try store.cursor($0) } == 4)
        let request = try pool.read { try store.request(client: "c", writes: [], $0) }
        #expect(request.refresh == Refresh(tables: ["notes"], columns: Self.starsOnly))
        #expect(request.cursor == 4)

        let first = Fixture.response(head: 9, snapshot: true, next: After(table: "notes", id: "n1"), tables: [], patches: [Fixture.stars("n1", 3)])
        #expect(try pool.apply(first, store) == true)
        #expect(try pool.read { try store.request(client: "c", writes: [], $0) }.refresh == Refresh(tables: ["notes"], after: After(table: "notes", id: "n1"), columns: Self.starsOnly))
        #expect(try pool.apply(Fixture.response(head: 9, snapshot: true, tables: []), store) == true)
        #expect(try pool.strings("SELECT id || ':' || title || ':' || stars FROM notes ORDER BY id") == ["n1:a:3", "n2:b:0"])

        let delta = try pool.read { try store.request(client: "c", writes: [], $0) }
        #expect(delta.refresh == nil)
        #expect(delta.cursor == 4)
        #expect(try pool.apply(Fixture.response(head: 9), store) == false)
        #expect(try pool.read { try store.cursor($0) } == 9)

        try pool.write { try store.migrate($0) }
        #expect(try pool.read { try store.refresh($0) } == nil)
    }

    @Test func aTableTheSchemaCreatedIsAskedForWholeBesideTheColumnsAnotherGained() throws {
        let pool = try Fixture.pool()
        let notes = SyncTable(name: "notes", columns: ["title", "body"])
        var statements = Fixture.schema.statements.filter { !$0.contains("tags") && !$0.contains("_ob_u_notes_stars") }
        statements[0] = "CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT)"
        let old = SyncStore(schema: SyncSchema(tables: [notes], statements: statements))
        try pool.write { try old.migrate($0) }
        try pool.apply(Fixture.response(head: 4, rows: [Fixture.note("n1", title: "a")], space: "s"), old)

        statements = Fixture.schema.statements
        statements.insert("ALTER TABLE notes ADD COLUMN stars INTEGER NOT NULL DEFAULT 0", at: 1)
        let store = SyncStore(schema: SyncSchema(tables: Fixture.schema.tables, statements: statements))
        try pool.write { try store.migrate($0) }
        #expect(try pool.read { try store.refresh($0) } == Refresh(tables: ["notes", "tags"], columns: Self.starsOnly))
    }

    @Test func theLastPageOfARefreshRemovesTheRowsItsTablesNoLongerHoldAndLeavesEveryOtherTableAlone() throws {
        let (pool, store) = try grown()
        try pool.apply(Fixture.response(head: 9, snapshot: true, rows: [Fixture.note("n2", title: "b")], tables: ["notes"]), store)
        #expect(try pool.strings("SELECT id FROM notes") == ["n2"])
        #expect(try pool.strings("SELECT id FROM tags") == ["t1"])
        #expect(try pool.read { try store.cursor($0) } == 4)
    }

    @Test func aDeltaThatAnswersARefreshComesFromAServerOlderThanRefreshSoAFullSnapshotFollows() throws {
        let (pool, store) = try grown()
        #expect(try pool.apply(Fixture.response(head: 5, rows: [Fixture.note("n3", title: "c")]), store) == true)
        let request = try pool.read { try store.request(client: "c", writes: [], $0) }
        #expect(request.cursor == 0)
        #expect(request.refresh == nil)
        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["n1", "n2", "n3"])
    }

    @Test func aFullSnapshotThatAnswersARefreshCoversItAndEndsIt() throws {
        let (pool, store) = try grown()
        #expect(try pool.apply(Fixture.response(head: 9, snapshot: true, rows: [Fixture.note("n1", title: "a", stars: 3)]), store) == false)
        #expect(try pool.read { try store.refresh($0) } == nil)
        #expect(try pool.strings("SELECT id || ':' || stars FROM notes") == ["n1:3"])
        #expect(try pool.int("SELECT count(*) FROM tags") == 0)
        #expect(try pool.read { try store.cursor($0) } == 9)
    }

    @Test func aSchemaThatGrowsDuringASnapshotStartsTheSnapshotOver() throws {
        let (pool, store) = try grown(paging: true)
        let request = try pool.read { try store.request(client: "c", writes: [], $0) }
        #expect(request.cursor == 0)
        #expect(request.after == nil)
        #expect(request.refresh == nil)
    }

    @Test func aPutAckedWithTheFirstPageThatTheSnapshotDoesNotHoldIsGoneFromTheServer() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', 'landed in a lost response, then deleted elsewhere')")
        let sent = try pool.read { try store.collect($0) }.sent
        try pool.apply(Fixture.response(head: 3, acked: sent, snapshot: true, rows: [Fixture.note("n2", title: "b")]), store)
        #expect(try pool.strings("SELECT id FROM notes") == ["n2"])
        #expect(try pool.outbox() == [])
    }

    @Test func pagesAnotherEngineVersionAppliedAreNotTrustedSoTheSnapshotStartsOver() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 8, snapshot: true, rows: [Fixture.note("n1", title: "a")], next: After(table: "notes", id: "n1")), store)
        // What a build from before `_seen` leaves after it applied the next page: `after` moved, `_seen` did not.
        try pool.sql(#"UPDATE _meta SET value = '{"id":"n3","table":"notes"}' WHERE key = 'after'"#)

        try pool.write { try store.migrate($0) }
        let request = try pool.read { try store.request(client: "c", writes: [], $0) }
        #expect(request.cursor == 0)
        #expect(request.after == nil)
    }

    @Test func pagesABuildFromBeforeRevisionsAppliedAreTakenAgainFromCursor0SinceThatBuildKeptItsCursorThroughTheSnapshot() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 8, snapshot: true, rows: [Fixture.note("n1", title: "a")], next: After(table: "notes", id: "n1")), store)
        // What that build leaves after a first page: the cursor it had, and `seen` written for it with no revision.
        try pool.sql("UPDATE _meta SET value = 3 WHERE key = 'cursor'")
        try pool.sql("""
        INSERT OR REPLACE INTO _meta (key, value) VALUES ('seen', (SELECT group_concat(coalesce((SELECT value FROM _meta WHERE key = name), ''), char(10)) \
        FROM (SELECT 'cursor' AS name UNION ALL SELECT 'after' UNION ALL SELECT 'snapshot_head' UNION ALL SELECT 'refresh')))
        """)

        try pool.write { try store.migrate($0) }
        let request = try pool.read { try store.request(client: "c", writes: [], $0) }
        #expect(request.cursor == 0)
        #expect(request.after == nil)
    }

    @Test func aRefreshWhoseCursorAnotherEngineVersionMovedStartsItsPagesOver() throws {
        let (pool, store) = try grown()
        try pool.apply(Fixture.response(head: 9, snapshot: true, rows: [Fixture.note("n1", title: "a", stars: 3)], next: After(table: "notes", id: "n1"), tables: ["notes"]), store)
        // A build from before refresh ignores `_meta.refresh` and pulls a delta, which moves the cursor.
        try pool.sql("UPDATE _meta SET value = 7 WHERE key = 'cursor'")

        try pool.write { try store.migrate($0) }
        #expect(try pool.read { try store.refresh($0) } == Refresh(tables: ["notes"], columns: Self.starsOnly))
    }

    @Test func aSnapshotOfRowsTheStoreAlreadyHoldsFiresNoObservationOnAnyPage() throws {
        let (pool, store) = try Fixture.migratedPool()
        let rows = [Fixture.note("n1", title: "a"), Fixture.note("n2", title: "b", body: "x", stars: 2), Fixture.tag("t1")]
        try pool.apply(Fixture.response(head: 3, rows: rows), store)
        let commits = Mutex(0)
        let cancellable = DatabaseRegionObservation(tracking: Table("notes"), Table("tags"))
            .start(in: pool, onError: { Issue.record("\($0)") }, onChange: { _ in commits.withLock { $0 += 1 } })
        defer { cancellable.cancel() }

        #expect(try pool.apply(Fixture.response(head: 8, snapshot: true, rows: Array(rows[..<2]), next: After(table: "notes", id: "n2")), store) == true)
        #expect(try pool.apply(Fixture.response(head: 8, snapshot: true, rows: [rows[2]]), store) == false)
        #expect(commits.withLock { $0 } == 0)
        #expect(try pool.read { try store.cursor($0) } == 8)

        try pool.apply(Fixture.response(head: 9, snapshot: true, rows: Array(rows[..<2])), store)
        #expect(commits.withLock { $0 } == 1)
        #expect(try pool.int("SELECT count(*) FROM tags") == 0)
    }

    @Test func rowsTheServerDroppedGoOnlyWhenTheLastPageLands() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 3, rows: [Fixture.note("n1", title: "a"), Fixture.note("n2", title: "b"), Fixture.tag("t1")]), store)
        try pool.apply(Fixture.response(head: 8, snapshot: true, rows: [Fixture.note("n2", title: "b")], next: After(table: "notes", id: "n2")), store)
        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["n1", "n2"])
        #expect(try pool.strings("SELECT id FROM tags") == ["t1"])
        try pool.apply(Fixture.response(head: 8, snapshot: true, rows: [Fixture.tag("t2")]), store)
        #expect(try pool.strings("SELECT id FROM notes") == ["n2"])
        #expect(try pool.strings("SELECT id FROM tags") == ["t2"])
    }

    @Test func rowsASnapshotNamesOnlyByIdAreKeptAndTheRowsItDoesNotNameGoWithItsLastPage() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 3, rows: [Fixture.note("n1", title: "a"), Fixture.note("n2", title: "b"), Fixture.note("n3", title: "c"), Fixture.tag("t1")]), store)
        let first = Fixture.response(head: 8, snapshot: true, rows: [Fixture.note("n3", title: "changed")], next: After(table: "notes", id: "n3"), held: [HeldRows(table: "notes", ids: ["n1"])])
        #expect(try pool.apply(first, store))
        #expect(try pool.read { try store.cursor($0) } == 3)
        try pool.apply(Fixture.response(head: 8, snapshot: true, held: [HeldRows(table: "tags", ids: ["t1"])]), store)
        #expect(try pool.strings("SELECT id || ':' || title FROM notes ORDER BY id") == ["n1:a", "n3:changed"])
        #expect(try pool.strings("SELECT id FROM tags") == ["t1"])
        #expect(try pool.read { try store.cursor($0) } == 8)
        #expect(try pool.outbox().isEmpty)
    }

    @Test func aStoreThatLacksARowItWasSentOnlyTheIdOfTakesTheSnapshotAgainFromCursor0() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 3, rows: [Fixture.note("n1", title: "a")]), store)
        let page = Fixture.response(head: 8, snapshot: true, next: After(table: "notes", id: "n2"), held: [HeldRows(table: "notes", ids: ["n1", "n2"])])
        #expect(try pool.apply(page, store))
        let request = try pool.read { try store.request(client: "c", writes: [], $0) }
        #expect(request.cursor == 0)
        #expect(request.after == nil)
        #expect(try pool.strings("SELECT id FROM notes") == ["n1"])
    }

    @Test func aSnapshotThatBringsEveryRowIsPagedAtCursor0SoNoneOfItsPagesLeavesARowOut() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 3, rows: [Fixture.note("n1", title: "a")]), store)
        try pool.apply(Fixture.response(head: 8, snapshot: true, rows: [Fixture.note("n1", title: "a")], next: After(table: "notes", id: "n1")), store)
        let request = try pool.read { try store.request(client: "c", writes: [], $0) }
        #expect(request.cursor == 0)
        #expect(request.after == After(table: "notes", id: "n1"))
    }

    @Test func aRowPushedWhileASnapshotIsPagingStaysWhenItsLastPageLands() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 8, snapshot: true, rows: [Fixture.note("n3", title: "c")], next: After(table: "notes", id: "n3")), store)
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', 'sorts before the page already taken')")
        let sent = try pool.read { try store.collect($0) }.sent
        try pool.apply(Fixture.response(head: 9, acked: sent, snapshot: true, rows: [Fixture.note("n4", title: "d")]), store)
        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["n1", "n3", "n4"])
        #expect(try pool.outbox() == [])
    }

    @Test func insertThenDeleteIsOneDelete() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.sql("INSERT INTO tags (id, name) VALUES ('t1', 'a')")
        try pool.sql("UPDATE tags SET name = 'b' WHERE id = 't1'")
        try pool.sql("DELETE FROM tags WHERE id = 't1'")
        let writes = try pool.read { try store.collect($0) }.writes
        #expect(writes == [SyncWrite(seq: 3, table: "tags", id: "t1", op: .delete, values: nil)])
    }

    @Test func groupsKeepTheOrderOfTheirFirstWrite() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', 'a')")
        try pool.sql("INSERT INTO tags (id, name, weight) VALUES ('t1', 'x', 1.5)")
        try pool.sql("UPDATE notes SET title = 'b' WHERE id = 'n1'")
        let writes = try pool.read { try store.collect($0) }.writes
        #expect(writes.map { "\($0.table)/\($0.id)/\($0.seq)/\($0.op)" } == ["notes/n1/3/put", "tags/t1/2/put"])
        #expect(writes[1].values == ["name": .string("x"), "weight": .double(1.5), "color": .null])
    }

    @Test func aPutWhoseRowIsGoneIsDroppedAndClearedWithTheAckedRows() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', 'a')")
        try pool.sql("INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 1)")
        try pool.sql("DELETE FROM notes WHERE id = 'n1'")
        try pool.sql("INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 0)")
        try pool.sql("INSERT INTO tags (id, name) VALUES ('t1', 'x')")
        #expect(try pool.outbox().map(\.op) == ["insert", "insert"])
        let collected = try pool.read { try store.collect($0) }
        #expect(collected.writes == [SyncWrite(seq: 2, table: "tags", id: "t1", op: .put, values: ["name": .string("x"), "weight": .null, "color": .null])])
        #expect(collected.highest == 2)
        #expect(collected.sent == 2)
        try pool.apply(Fixture.response(head: 3, acked: 2), acked: max(2, collected.highest), store)
        #expect(try pool.outbox() == [])
    }

    @Test func aResponseFromAnotherSpaceStartsASnapshotOverEvenMidSnapshot() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 7, snapshot: true, rows: [Fixture.note("old1", title: "a")], space: "old"), store)
        #expect(try pool.strings("SELECT key || '=' || value FROM _meta WHERE key IN ('cursor', 'space') ORDER BY key") == ["cursor=7", "space=old"])
        try pool.apply(Fixture.response(head: 9, snapshot: true, rows: [Fixture.note("old2", title: "b")], next: After(table: "notes", id: "old2"), space: "old"), store)
        try pool.sql("INSERT INTO notes (id, title) VALUES ('mine', 'offline')")

        try pool.apply(Fixture.response(head: 3, snapshot: true, rows: [Fixture.note("new1", title: "c")], space: "new"), store)

        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["mine", "new1"])
        #expect(try pool.strings("SELECT key || '=' || value FROM _meta WHERE key IN ('after', 'cursor', 'snapshot_head', 'space') ORDER BY key") == ["cursor=3", "space=new"])
    }

    @Test func aResponseWithoutASpaceLeavesTheStoredOneAlone() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 2, snapshot: true, rows: [Fixture.note("n1", title: "a")], space: "s"), store)
        try pool.apply(Fixture.response(head: 3, rows: [Fixture.note("n2", title: "b")]), store)
        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["n1", "n2"])
        #expect(try pool.strings("SELECT value FROM _meta WHERE key = 'space'") == ["s"])
    }

    @Test func aSnapshotKeepsRowsWithPendingWrites() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 1, rows: [Fixture.note("n1", title: "server"), Fixture.note("n2", title: "stale")]), store)
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n3', 'local new')")
        try pool.sql("UPDATE notes SET title = 'local edit' WHERE id = 'n1'")
        let snapshot = Fixture.response(head: 9, acked: 0, snapshot: true, rows: [Fixture.note("n1", title: "server again"), Fixture.note("n4", title: "pulled")])
        try pool.apply(snapshot, store)
        #expect(try pool.strings("SELECT id || ':' || title FROM notes ORDER BY id") == ["n1:local edit", "n3:local new", "n4:pulled"])
        #expect(try pool.outbox().map(\.id) == ["n3", "n1"])
    }

    @Test func anUpsertKeepsChildRowsAndUntouchedColumns() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.sql("CREATE TABLE children (id TEXT PRIMARY KEY, note_id TEXT REFERENCES notes(id) ON DELETE CASCADE)")
        try pool.apply(Fixture.response(head: 1, rows: [Fixture.note("n1", title: "a", body: "keep")]), store)
        try pool.sql("INSERT INTO children (id, note_id) VALUES ('c1', 'n1')")
        try pool.apply(Fixture.response(head: 2, rows: [PulledRow(table: "notes", id: "n1", deleted: 0, values: ["title": .string("b")])]), store)
        #expect(try pool.strings("SELECT title || ':' || body FROM notes") == ["b:keep"])
        #expect(try pool.int("SELECT count(*) FROM children") == 1)
    }

    @Test func blobsAreRefused() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', x'0102')")
        #expect(throws: SyncSchemaError.self) { try pool.read { try store.collect($0) } }
    }

    @Test func snapshotReplacesEveryRow() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 2, rows: [Fixture.note("n1", title: "old"), PulledRow(table: "tags", id: "t1", deleted: 0, values: ["name": .string("x")])]), store)
        try pool.apply(Fixture.response(head: 9, snapshot: true, rows: [Fixture.note("n2", title: "new", stars: 3)]), store)
        #expect(try pool.strings("SELECT id || ':' || title || ':' || stars FROM notes") == ["n2:new:3"])
        #expect(try pool.int("SELECT count(*) FROM tags") == 0)
        #expect(try pool.int("SELECT value FROM _meta WHERE key = 'cursor'") == 9)
    }

    @Test func tombstoneDeletesAndUnknownColumnsAreIgnored() throws {
        let (pool, store) = try Fixture.migratedPool()
        var values = Fixture.note("n1", title: "a").values!
        values["later_column"] = .string("ignored")
        try pool.apply(Fixture.response(head: 1, rows: [PulledRow(table: "notes", id: "n1", deleted: 0, values: values), Fixture.note("n2", title: "b")]), store)
        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["n1", "n2"])
        try pool.apply(Fixture.response(head: 2, rows: [Fixture.tombstone("notes", "n1")]), store)
        #expect(try pool.strings("SELECT id FROM notes") == ["n2"])
    }

    @Test func aPulledRowWithAPendingOutboxEntryIsSkippedAndStaysPending() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', 'local 1')")
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n2', 'local 2')")
        let response = Fixture.response(head: 7, acked: 1, rows: [Fixture.note("n1", title: "server 1"), Fixture.note("n2", title: "server 2"), Fixture.tombstone("notes", "n2")])
        try pool.apply(response, store)
        #expect(try pool.strings("SELECT id || ':' || title FROM notes ORDER BY id") == ["n1:server 1", "n2:local 2"])
        #expect(try pool.outbox() == [OutboxRow(seq: 2, table: "notes", id: "n2", op: "insert", col: nil)])
        #expect(try pool.int("SELECT value FROM _meta WHERE key = 'cursor'") == 7)
    }

    @Test func aPulledRowWithAPendingColumnEditLandsItsOtherColumnsAndKeepsTheEditPending() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 1, rows: [Fixture.note("n1", title: "a", body: "b", stars: 1)]), store)
        try pool.sql("UPDATE notes SET title = 'mine' WHERE id = 'n1'")
        try pool.apply(Fixture.response(head: 2, rows: [Fixture.note("n1", title: "theirs", body: "new", stars: 5), Fixture.tombstone("notes", "n1")]), store)
        #expect(try pool.strings("SELECT title || ':' || body || ':' || stars FROM notes") == ["mine:new:5"])
        #expect(try pool.read { try store.collect($0) }.writes == [SyncWrite(seq: 1, table: "notes", id: "n1", op: .patch, values: ["title": .string("mine")])])
    }

    @Test func aDatabaseAnOlderBuildLeftWithAnEditWaitingSaysNoRevisionUntilThePushOfThatEditIsAnswered() throws {
        let (pool, store) = try Fixture.migratedPool()
        #expect(try pool.read { try store.request(client: "c", writes: [], $0) }.rev == clientRev)
        try pool.apply(Fixture.response(head: 1, rows: [Fixture.note("n1", title: "a", body: "b", stars: 1)]), store)
        try pool.sql("UPDATE notes SET title = 'mine' WHERE id = 'n1'")
        try pool.sql("DELETE FROM _meta WHERE key = 'rev'")
        try pool.write { try store.migrate($0) }
        #expect(try pool.read { try store.request(client: "c", writes: [], $0) }.rev == nil)
        try pool.apply(Fixture.response(head: 2, acked: 1, rows: [Fixture.note("n1", title: "mine", body: "theirs", stars: 1)]), store)
        #expect(try pool.strings("SELECT title || ':' || body FROM notes") == ["mine:theirs"])
        #expect(try pool.read { try store.request(client: "c", writes: [], $0) }.rev == clientRev)
    }

    @Test func aPatchChangesOnlyTheColumnsItNamesAndNoColumnWithAPendingEdit() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 1, rows: [Fixture.note("n1", title: "a", body: "b", stars: 1), Fixture.note("n2", title: "c", stars: 1)]), store)
        try pool.sql("UPDATE notes SET stars = 9 WHERE id = 'n2'")
        let patches = [
            PatchedRow(table: "notes", id: "n1", values: ["stars": .integer(4)]),
            PatchedRow(table: "notes", id: "n2", values: ["title": .string("d"), "stars": .integer(4)]),
        ]
        try pool.apply(Fixture.response(head: 2, patches: patches), store)
        #expect(try pool.strings("SELECT id || ':' || title || ':' || coalesce(body, '-') || ':' || stars FROM notes ORDER BY id") == ["n1:a:b:4", "n2:d:-:9"])
        #expect(try pool.outbox().map(\.col) == ["stars"])
    }

    @Test func liveChangesThatStartAtTheCursorAreAppliedAndAnyOthersAreRefusedWithNothingWritten() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 5, rows: [Fixture.note("n1", title: "a")], space: "s"), store)
        let live = { (message: LiveMessage) in try pool.write { try store.live(message, $0) } }

        #expect(try live(LiveMessage(head: 6, from: 5, rows: [Fixture.note("n2", title: "b")], patches: [Fixture.stars("n1", 2)])) == true)
        #expect(try pool.strings("SELECT id || ':' || stars FROM notes ORDER BY id") == ["n1:2", "n2:0"])
        #expect(try pool.read { try store.cursor($0) } == 6)
        #expect(try pool.outbox() == [])

        #expect(try live(LiveMessage(head: 9, from: 8, rows: [Fixture.note("n3", title: "c")])) == false)
        #expect(try live(LiveMessage(head: 7, space: "other", from: 6, rows: [Fixture.note("n3", title: "c")])) == false)
        #expect(try live(LiveMessage(head: 7)) == false)
        // A patch for a row this store lacks: it is not where the sender took it to be, so the row before it stays out too.
        #expect(try live(LiveMessage(head: 7, from: 6, rows: [Fixture.note("n3", title: "c")], patches: [Fixture.stars("gone", 1)])) == false)
        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["n1", "n2"])
        #expect(try pool.read { try store.cursor($0) } == 6)
    }

    @Test func aLiveMessageWithoutRowsIsItsPatchesAloneAndMovesTheCursor() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 5, rows: [Fixture.note("n1", title: "a")], space: "s"), store)
        let message = try JSONDecoder().decode(LiveMessage.self, from: Data(#"{"head":6,"from":5,"patches":[{"table":"notes","id":"n1","values":{"stars":2}}]}"#.utf8))
        #expect(try pool.write { try store.live(message, $0) } == true)
        #expect(try pool.strings("SELECT id || ':' || stars FROM notes") == ["n1:2"])
        #expect(try pool.read { try store.cursor($0) } == 6)
    }

    @Test func aResponseThatLeavesOutWhatHoldsNoNewsReadsAsTheWholeResponse() throws {
        let terse = try JSONDecoder().decode(SyncResponse.self, from: Data(#"{"head":5,"acked":2,"rejected":[]}"#.utf8))
        #expect(terse == Fixture.response(head: 5, acked: 2))
        let whole = try JSONDecoder().decode(SyncResponse.self, from: JSONEncoder().encode(Fixture.response(head: 5, acked: 2, space: "s")))
        #expect(whole == Fixture.response(head: 5, acked: 2, space: "s"))
    }

    @Test func rowsSentAsArraysUnderTheirColumnNamesReadAsTheRowsBesideTheOnesSentWhole() throws {
        let body = #"{"head":5,"acked":0,"rejected":[],"snapshot":true,"rows":[{"table":"notes","id":"n9","deleted":1}],"packed":[{"table":"notes","columns":["title","stars"],"rows":[["n1","a",1],["n2","b",null]]}]}"#
        let response = try JSONDecoder().decode(SyncResponse.self, from: Data(body.utf8))
        #expect(response.rows == [
            Fixture.tombstone("notes", "n9"),
            PulledRow(table: "notes", id: "n1", deleted: 0, values: ["title": .string("a"), "stars": .integer(1)]),
            PulledRow(table: "notes", id: "n2", deleted: 0, values: ["title": .string("b"), "stars": .null]),
        ])
    }

    @Test func aSeriesSentAsDifferencesReadsAsTheTextTheServerHoldsAloneOrPacked() throws {
        let series = #"{"s":[[1765200000,120,120],[6000,25,-650],[-5,5,1]],"e":[0,2,1]}"#
        let text = "[[1765200000,60,-0.5],[1765200120,60.25,0],[1765200240,53.75,0.1]]"
        let body = #"{"head":5,"acked":0,"rejected":[],"rows":[{"table":"notes","id":"n3","deleted":0,"values":{"body":\#(series)}}],"patches":[{"table":"notes","id":"n4","values":{"body":\#(series)}}],"packed":[{"table":"notes","columns":["title","body"],"rows":[["n1","a",\#(series)],["n2","b",null]]}]}"#
        let response = try JSONDecoder().decode(SyncResponse.self, from: Data(body.utf8))
        #expect(response.rows == [
            PulledRow(table: "notes", id: "n3", deleted: 0, values: ["body": .string(text)]),
            PulledRow(table: "notes", id: "n1", deleted: 0, values: ["title": .string("a"), "body": .string(text)]),
            PulledRow(table: "notes", id: "n2", deleted: 0, values: ["title": .string("b"), "body": .null]),
        ])
        #expect(response.patches == [PatchedRow(table: "notes", id: "n4", values: ["body": .string(text)])])
        let live = try JSONDecoder().decode(LiveMessage.self, from: Data(#"{"head":6,"from":5,"rows":[],"patches":[{"table":"notes","id":"n4","values":{"body":\#(series)}}]}"#.utf8))
        #expect(live.patches == [PatchedRow(table: "notes", id: "n4", values: ["body": .string(text)])])
    }

    @Test func rowsPackedByColumnReadAsTheRowsTheServerHoldsAndColumnsNoServerMadeFailTheResponse() throws {
        let packed = { (cols: String) in Data(#"{"head":9,"snapshot":true,"packed":[{"table":"meals","columns":["food","grams","note"],"cols":\#(cols)}]}"#.utf8) }
        let meal = "oats with milk and a banana"
        let response = try JSONDecoder().decode(SyncResponse.self, from: packed(#"[["a","b","c","d"],{"d":["\#(meal)","eggs"],"i":[0,0,1,0]},[100,101,102,103],["first",null,null,null]]"#))
        #expect(response.rows == ["a", "b", "c", "d"].enumerated().map { n, id in
            PulledRow(table: "meals", id: id, deleted: 0, values: [
                "food": .string(n == 2 ? "eggs" : meal),
                "grams": .integer(Int64(100 + n)),
                "note": n == 0 ? .string("first") : .null,
            ])
        })
        for cols in [#"[["a","b"],["x","y"],[1,2]]"#, #"[["a","b"],["x"],[1,2],[null,null]]"#, #"[["a","b"],{"d":["x"],"i":[0,1]},[1,2],[null,null]]"#] {
            #expect(throws: DecodingError.self) { try JSONDecoder().decode(SyncResponse.self, from: packed(cols)) }
        }
    }

    @Test func aSeriesNoServerMadeFailsTheResponseInsteadOfReadingAsSomeText() {
        for series in [#"{"s":[]}"#, #"{"s":[[1,2],[3]]}"#, #"{"s":[[0.5]]}"#, #"{"s":[[1]],"e":[0,0]}"#, #"{"s":[[9223372036854775807,1]]}"#] {
            let body = #"{"head":5,"acked":0,"rejected":[],"rows":[{"table":"notes","id":"n3","deleted":0,"values":{"body":\#(series)}}]}"#
            #expect(throws: DecodingError.self) { try JSONDecoder().decode(SyncResponse.self, from: Data(body.utf8)) }
        }
    }

    @Test func anUnchangedPulledRowIsNotRewrittenAndAChangedOneIs() throws {
        let (pool, store) = try Fixture.migratedPool()
        let tag = { (weight: JSONValue) in PulledRow(table: "tags", id: "t1", deleted: 0, values: ["name": .string("x"), "weight": weight, "color": .null]) }
        try pool.apply(Fixture.response(head: 1, rows: [Fixture.note("n1", title: "a"), tag(.integer(2))]), store)
        let commits = Mutex<[String]>([])
        let observation = DatabaseRegionObservation(tracking: Table("notes"), Table("tags"))
        let cancellable = observation.start(in: pool, onError: { Issue.record("\($0)") }, onChange: { db in
            let notes = try! String.fetchAll(db, sql: "SELECT title || ':' || coalesce(body, 'null') FROM notes")
            commits.withLock { $0.append(notes.joined(separator: ",")) }
        })
        defer { cancellable.cancel() }

        try pool.apply(Fixture.response(head: 2, rows: [Fixture.note("n1", title: "a"), tag(.integer(2))]), store)
        #expect(commits.withLock { $0 } == [])
        #expect(try pool.int("SELECT value FROM _meta WHERE key = 'cursor'") == 2)

        try pool.apply(Fixture.response(head: 3, rows: [Fixture.note("n1", title: "a", body: "b")]), store)
        try pool.apply(Fixture.response(head: 4, rows: [Fixture.note("n1", title: "a")]), store)
        #expect(commits.withLock { $0 } == ["a:b", "a:null"])
        #expect(try pool.outbox() == [])
    }

    @Test func triggersAreSilentDuringApply() throws {
        let (pool, store) = try Fixture.migratedPool()
        try pool.apply(Fixture.response(head: 1, rows: [Fixture.note("n1", title: "a")]), store)
        let response = Fixture.response(head: 3, rows: [Fixture.note("n1", title: "b"), Fixture.note("n2", title: "c"), Fixture.tombstone("notes", "n2")])
        try pool.apply(response, store)
        #expect(try pool.outbox() == [])
        try pool.sql("UPDATE notes SET title = 'c' WHERE id = 'n1'")
        #expect(try pool.outbox() == [OutboxRow(seq: 1, table: "notes", id: "n1", op: "update", col: "title")])
    }

    @Test func migrateIsIdempotentAndMintsTheClientOnce() throws {
        let (pool, store) = try Fixture.migratedPool()
        let client = try pool.strings("SELECT value FROM _meta WHERE key = 'client'")
        #expect(client.count == 1)
        try pool.sql("INSERT OR REPLACE INTO _meta (key, value) VALUES ('cursor', 4)")
        try pool.write { try store.migrate($0) }
        #expect(try pool.strings("SELECT value FROM _meta WHERE key = 'client'") == client)
        #expect(try pool.int("SELECT value FROM _meta WHERE key = 'cursor'") == 4)
    }

    @Test func migrateAddsAColumnOnceAndRefusesOneTheDDLForgot() throws {
        let pool = try Fixture.pool()
        try pool.sql("CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL, weight REAL)")
        try pool.write { try SyncStore(schema: Fixture.schema).migrate($0) }
        #expect(try pool.strings("SELECT name FROM pragma_table_info('tags')") == ["id", "name", "weight", "color"])
        let grown = SyncSchema(tables: [SyncTable(name: "tags", columns: ["name", "weight", "color", "rank"])], statements: Fixture.schema.statements)
        #expect(throws: SyncSchemaError.self) { try pool.write { try SyncStore(schema: grown).migrate($0) } }
    }
}
