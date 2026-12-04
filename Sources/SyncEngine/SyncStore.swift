import Foundation
import GRDB

/// The page to request next and the head of the snapshot's first page, which becomes the cursor once it ends.
struct SnapshotProgress: Equatable, Sendable {
    let after: After
    let head: Int
}

/// The outbox coalesced into writes. `highest` is the largest outbox seq read, sent or dropped, so the client can
/// clear dropped groups along with the acked rows.
struct Collected: Sendable {
    let writes: [SyncWrite]
    let highest: Int

    var sent: Int { writes.map(\.seq).max() ?? 0 }
}

/// A patch arrived for a row this store should hold and does not, so what it holds is not what the sender assumed.
private struct Stale: Error {}

/// The local edits of one row still to be pushed. An insert or a delete holds the whole row back; column edits hold
/// back only their columns, so the server's other columns land now instead of with the answer to the next push.
private struct Held {
    var whole = false
    var columns: Set<String> = []
}

/// One server's sync state in a client database. Each method runs inside the transaction its caller opened.
///
/// Without `source` the database syncs one server and every row is its. With one, which a sourced schema requires, the
/// store reads and writes only the rows whose source column holds it, and keeps its cursor, snapshot and refresh under
/// its own `_meta` keys, so several stores share one database.
struct SyncStore: Sendable {
    let schema: SyncSchema
    let source: String
    private let tables: [String: SyncTable]

    init(schema: SyncSchema, source: String? = nil) {
        precondition(schema.sourced == (source != nil), schema.sourced ? "a sourced schema needs the source this store syncs" : "a source needs a schema with sources")
        precondition(source != "", "a source is a non-empty string")
        self.schema = schema
        self.source = source ?? ""
        tables = Dictionary(uniqueKeysWithValues: schema.tables.map { ($0.name, $0) })
    }

    private static let progress = ["cursor", "after", "snapshot_head", "refresh"]

    private static func keyed(_ name: String, _ source: String) -> String {
        source.isEmpty ? name : "\(name):\(source)"
    }

    private func key(_ name: String) -> String { Self.keyed(name, source) }

    /// The values `_seen` was last written for. Another engine version that applies a page moves one of them without
    /// recording the rows it stored, as a build from before `_seen` does after a rollback, so a mismatch at migrate
    /// means `_seen` no longer describes the pages in the database. It starts with the revision the pages were applied
    /// under: a build from before revisions keeps its cursor through a snapshot and writes the same four values, and a
    /// page of ids answered to that cursor would keep rows the snapshot was sent to replace.
    private static func seenFor(_ source: String) -> String {
        let names = progress.enumerated().map { index, name in
            "SELECT '\(keyed(name, source).replacingOccurrences(of: "'", with: "''"))'\(index == 0 ? " AS name" : "")"
        }
        return "(SELECT 'rev 1' || char(10) || group_concat(coalesce((SELECT value FROM _meta WHERE key = name), ''), char(10)) FROM (\(names.joined(separator: " UNION ALL "))))"
    }

    /// A build from before revisions skipped a pulled row whose edit was waiting in the outbox, and took the row from
    /// the echo of that edit's push. A database it left with an outbox may hold such a row, so its first push goes out
    /// without `rev` and is echoed. `rev` here is the revision every row was last pulled under.
    private static func ensureRev(for source: String, _ db: Database) throws {
        try db.execute(
            sql: "INSERT OR IGNORE INTO _meta (key, value) SELECT ?, 1 WHERE NOT EXISTS (SELECT 1 FROM _outbox WHERE source = ?)",
            arguments: [keyed("rev", source), source]
        )
    }

    /// Brings the database up to the schema for every source it holds, then starts this store's own.
    func migrate(_ db: Database) throws {
        try Self.migrate(schema, db)
        try db.execute(sql: "INSERT OR IGNORE INTO _meta (key, value) VALUES (?, 0)", arguments: [key("cursor")])
        try Self.ensureRev(for: source, db)
    }

    /// Brings a client database up to the schema, for every source it holds, without naming one: what an app runs
    /// before it knows which servers it syncs. The generator emits the `ALTER TABLE` for a grown schema; this only
    /// makes rerunning it harmless.
    static func migrate(_ schema: SyncSchema, _ db: Database) throws {
        // `added` is nil for a table this migration creates.
        let grown = try schema.tables.compactMap { table -> (table: String, added: [String]?)? in
            let present = try columns(of: table.name, db)
            if present.isEmpty { return (table.name, nil) }
            let added = table.columns.filter { !present.contains($0) }
            return added.isEmpty ? nil : (table.name, added)
        }
        let addColumn = /^\s*ALTER\s+TABLE\s+"?(\w+)"?\s+ADD\s+COLUMN\s+"?(\w+)"?/.ignoresCase()
        for statement in schema.statements {
            if let match = statement.firstMatch(of: addColumn),
               try columns(of: String(match.1), db).contains(String(match.2)) {
                continue
            }
            try db.execute(sql: statement)
        }
        for table in schema.tables {
            let present = try columns(of: table.name, db)
            if let missing = (["id"] + table.columns).first(where: { !present.contains($0) }) {
                throw SyncSchemaError(description: "\(table.name).\(missing) is in the schema but not in the database; the DDL must add it")
            }
        }
        // The store's own table, which no generated statement names: an app pins the generator and this package
        // separately, so DDL the generator had to emit could be missing under a newer store. An id belongs to one
        // source, so the key needs no source.
        try db.execute(sql: "CREATE TABLE IF NOT EXISTS _seen (\"table\" TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', PRIMARY KEY (\"table\", id)) WITHOUT ROWID")
        // A database made before sources lacks the column in both tables; a schema generated before them never adds
        // the outbox's.
        for table in ["_outbox", "_seen"] where !(try columns(of: table, db).contains("source")) {
            try db.execute(sql: "ALTER TABLE \(table) ADD COLUMN source TEXT NOT NULL DEFAULT ''")
        }
        try db.execute(sql: "INSERT OR IGNORE INTO _meta (key, value) VALUES ('client', ?)", arguments: [UUID().uuidString.lowercased()])
        let known: [String]
        if schema.sourced {
            try adopt(schema, db)
            known = try persistedSources(db)
        } else {
            try db.execute(sql: "INSERT OR IGNORE INTO _meta (key, value) VALUES ('cursor', 0)")
            known = [""]
        }
        // The schema grows once for the whole database, so every source it holds pulls the grown tables again.
        for source in known {
            try ensureRev(for: source, db)
            let store = SyncStore(schema: schema, source: schema.sourced ? source : nil)
            let paging = try store.snapshot(db) != nil
            let pulling = try store.refresh(db)
            // Pages another engine version applied are not in `_seen`, so the last page would take their rows for rows
            // the server lacks: a snapshot starts over at cursor 0, and a refresh starts its pages over.
            let untracked = try (paging || pulling?.after != nil)
                && !Bool.fetchOne(db, sql: "SELECT (SELECT value FROM _meta WHERE key = ?) IS \(seenFor(source))", arguments: [keyed("seen", source)])!
            if untracked, let pulling {
                try store.setRefresh(Refresh(tables: pulling.tables, columns: pulling.columns), db)
            }
            guard !grown.isEmpty || (untracked && paging) else { continue }
            // Rows pulled before a table or a column existed were stored without it, and a delta resends a row only
            // when it changes, so the grown tables are pulled again. A cursor that gets a full snapshot anyway,
            // or one in progress whose earlier pages predate the growth, starts that snapshot over instead.
            if try store.cursor(db) == 0 || paging {
                try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES (?, 0)", arguments: [store.key("cursor")])
                try store.dropMeta(["after", "snapshot_head", "refresh"], db)
            } else {
                // A table that only gained columns needs those columns alone, and only where a row holds another value than
                // the default every local row just got. A created table, and one already waiting whole, come whole.
                let pending = try store.refresh(db)
                var names = pending?.tables ?? []
                var only = pending?.columns ?? [:]
                for (table, added) in grown {
                    let waitingWhole = names.contains(table) && only[table] == nil
                    if !names.contains(table) { names.append(table) }
                    guard let added, !waitingWhole, let defaults = try defaults(of: added, in: table, db) else {
                        only[table] = nil
                        continue
                    }
                    only[table, default: [:]].merge(defaults) { $1 }
                }
                try store.setRefresh(Refresh(tables: names, columns: only.isEmpty ? nil : only), db)
            }
        }
    }

    /// The value `ALTER TABLE ... ADD COLUMN` gave each column in the rows the table already held, nil when one cannot
    /// travel as JSON.
    private static func defaults(of added: [String], in table: String, _ db: Database) throws -> [String: JSONValue]? {
        var defaults: [String: JSONValue] = [:]
        for column in added {
            let expression = try String.fetchOne(db, sql: "SELECT dflt_value FROM pragma_table_info(?) WHERE name = ?", arguments: [table, column])
            guard let expression else {
                defaults[column] = .null
                continue
            }
            // SQLite takes only a constant as the default of an added column, so evaluating it again gives what the rows got.
            guard let value = JSONValue(try DatabaseValue.fetchOne(db, sql: "SELECT \(expression)")!) else { return nil }
            defaults[column] = value
        }
        return defaults
    }

    /// A database that synced one server before its schema had sources: each queued write takes the source of the row
    /// it names, so it still goes up, and the one cursor goes, so every source starts with a snapshot. A queued delete
    /// names a row that is gone and no source with it, so it is dropped: the row comes back with that snapshot.
    private static func adopt(_ schema: SyncSchema, _ db: Database) throws {
        for table in schema.tables {
            guard let column = table.source else { throw SyncSchemaError(description: "\(table.name) has no source column, and other tables of the schema do") }
            try db.execute(
                sql: "UPDATE _outbox SET source = coalesce((SELECT \"\(column)\" FROM \"\(table.name)\" WHERE \"\(table.name)\".id = _outbox.id), '') WHERE source = '' AND \"table\" = ?",
                arguments: [table.name]
            )
        }
        try db.execute(sql: "DELETE FROM _outbox WHERE source = ''")
        try db.execute(sql: "DELETE FROM _seen WHERE source = ''")
        try db.execute(sql: "DELETE FROM _meta WHERE key IN ('cursor', 'after', 'snapshot_head', 'refresh', 'space', 'seen', 'rev', 'not_before')")
    }

    /// The sources with stored sync state in `_meta`, used to reconcile removed sources across restarts.
    static func persistedSources(_ db: Database) throws -> [String] {
        try String.fetchAll(db, sql: "SELECT key FROM _meta WHERE key LIKE 'cursor:%'").map { String($0.dropFirst("cursor:".count)) }
    }

    /// Empties every app table and the outbox, with `applying` set so nothing is captured, then mints a new client id:
    /// for an app that signs another user in on the same device. In a sourced schema that is every source's rows.
    static func reset(_ schema: SyncSchema, _ db: Database) throws {
        try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 1)")
        for table in schema.tables { try db.execute(sql: "DELETE FROM \(table.name)") }
        try db.execute(sql: "DELETE FROM _outbox")
        try db.execute(sql: "DELETE FROM _seen")
        try db.execute(sql: "DELETE FROM _meta")
        try db.execute(sql: "INSERT OR IGNORE INTO _meta (key, value) VALUES ('client', ?)", arguments: [UUID().uuidString.lowercased()])
        if !schema.sourced {
            try db.execute(sql: "INSERT INTO _meta (key, value) VALUES ('cursor', 0)")
            try ensureRev(for: "", db)
        }
    }

    /// `Self.reset`, then this store's source starts over at cursor 0.
    func reset(_ db: Database) throws {
        try Self.reset(schema, db)
        try db.execute(sql: "INSERT OR IGNORE INTO _meta (key, value) VALUES (?, 0)", arguments: [key("cursor")])
        try Self.ensureRev(for: source, db)
    }

    /// Drops this source from a sourced schema: its rows, its queued writes and its cursor, as when the server stops
    /// sharing with this device. Captures nothing.
    func forget(_ db: Database) throws {
        guard schema.sourced else { throw SyncSchemaError(description: "forget() drops one source of a sourced schema") }
        try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 1)")
        for table in schema.tables {
            try db.execute(sql: "DELETE FROM \"\(table.name)\" WHERE \"\(table.source!)\" = ?", arguments: [source])
        }
        try db.execute(sql: "DELETE FROM _outbox WHERE source = ?", arguments: [source])
        try db.execute(sql: "DELETE FROM _seen WHERE source = ?", arguments: [source])
        try dropMeta(Self.progress + ["space", "seen", "rev", "not_before"], db)
        try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 0)")
    }

    private func dropMeta(_ names: [String], _ db: Database) throws {
        for name in names { try db.execute(sql: "DELETE FROM _meta WHERE key = ?", arguments: [key(name)]) }
    }

    private func setMeta(_ name: String, _ value: (any DatabaseValueConvertible)?, _ db: Database) throws {
        try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)", arguments: [key(name), value])
    }

    /// Writes of this store's source that the server has not acknowledged, and the largest of their seqs.
    func outbox(_ db: Database) throws -> (count: Int, top: Int) {
        let row = try Row.fetchOne(db, sql: "SELECT count(*) AS count, coalesce(max(seq), 0) AS top FROM _outbox WHERE source = ?", arguments: [source])!
        return (row["count"], row["top"])
    }

    private static func columns(of table: String, _ db: Database) throws -> Set<String> {
        Set(try String.fetchAll(db, sql: "SELECT name FROM pragma_table_info(?)", arguments: [table]))
    }

    /// A `_meta` value of this store's source.
    func meta(_ name: String, _ db: Database) throws -> String? {
        try String.fetchOne(db, sql: "SELECT value FROM _meta WHERE key = ?", arguments: [key(name)])
    }

    /// The install's id, which every source of the database shares.
    func clientID(_ db: Database) throws -> String {
        try String.fetchOne(db, sql: "SELECT value FROM _meta WHERE key = 'client'") ?? ""
    }

    func cursor(_ db: Database) throws -> Int {
        try Int.fetchOne(db, sql: "SELECT value FROM _meta WHERE key = ?", arguments: [key("cursor")]) ?? 0
    }

    func notBefore(_ db: Database) throws -> Date? {
        guard let raw = try meta("not_before", db), let ms = Double(raw), ms.isFinite else { return nil }
        return Date(timeIntervalSince1970: ms / 1000.0)
    }

    func setNotBefore(_ date: Date?, _ db: Database) throws {
        if let date {
            let ms = Int64((date.timeIntervalSince1970 * 1000.0).rounded(.towardZero))
            try setMeta("not_before", ms, db)
        } else {
            try dropMeta(["not_before"], db)
        }
    }

    /// A paged snapshot in progress, else nil: `after` and `snapshot_head` in `_meta` are written and cleared together.
    func snapshot(_ db: Database) throws -> SnapshotProgress? {
        guard let after = try meta("after", db) else { return nil }
        let head = try Int.fetchOne(db, sql: "SELECT value FROM _meta WHERE key = ?", arguments: [key("snapshot_head")]) ?? 0
        return SnapshotProgress(after: try JSONDecoder().decode(After.self, from: Data(after.utf8)), head: head)
    }

    /// The tables the schema grew that are still to be pulled again, else nil.
    func refresh(_ db: Database) throws -> Refresh? {
        try meta("refresh", db).map { try JSONDecoder().decode(Refresh.self, from: Data($0.utf8)) }
    }

    private func setRefresh(_ refresh: Refresh, _ db: Database) throws {
        try setMeta("refresh", try Self.json(refresh), db)
    }

    private static func json(_ value: some Encodable) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return String(decoding: try encoder.encode(value), as: UTF8.self)
    }

    /// The next request: the cursor and space, plus the page of a snapshot in progress or the tables to refresh.
    func request(client: String, writes: [SyncWrite], _ db: Database) throws -> SyncRequest {
        let progress = try snapshot(db)
        return SyncRequest(
            protocol: 2, client: client, cursor: try cursor(db), writes: writes, after: progress?.after,
            space: try meta("space", db) ?? "", refresh: progress == nil ? try refresh(db) : nil,
            rev: try Bool.fetchOne(db, sql: "SELECT EXISTS (SELECT 1 FROM _meta WHERE key = ?)", arguments: [key("rev")]) == true ? clientRev : nil
        )
    }

    func collect(_ db: Database) throws -> Collected {
        let rows = try Row.fetchAll(db, sql: "SELECT seq, \"table\", id, op, col FROM _outbox WHERE source = ? ORDER BY seq", arguments: [source]).map {
            OutboxRow(seq: $0["seq"], table: $0["table"], id: $0["id"], op: $0["op"], col: $0["col"])
        }
        var order: [String] = []
        var groups: [String: [OutboxRow]] = [:]
        for row in rows {
            let key = "\(row.table)\u{0}\(row.id)"
            if groups[key] == nil { order.append(key) }
            groups[key, default: []].append(row)
        }
        let writes = try order.compactMap { key -> SyncWrite? in
            let group = groups[key]!
            let (table, id, seq) = (group[0].table, group[0].id, group.last!.seq)
            if group.last!.op == "delete" {
                return SyncWrite(seq: seq, table: table, id: id, op: .delete, values: nil)
            }
            guard let current = try currentRow(table, id: id, db) else { return nil }
            if group.contains(where: { $0.op == "insert" }) {
                return SyncWrite(seq: seq, table: table, id: id, op: .put, values: current)
            }
            let patched = Set(group.compactMap(\.col))
            return SyncWrite(seq: seq, table: table, id: id, op: .patch, values: current.filter { patched.contains($0.key) })
        }
        return Collected(writes: writes, highest: rows.last?.seq ?? 0)
    }

    private func currentRow(_ table: String, id: String, _ db: Database) throws -> [String: JSONValue]? {
        guard let known = tables[table] else { throw SyncSchemaError(description: "\(table) is in the outbox but not in the schema") }
        guard let row = try Row.fetchOne(db, sql: "SELECT * FROM \"\(table)\" WHERE id = ?", arguments: [id]) else { return nil }
        var values: [String: JSONValue] = [:]
        for column in known.columns where column != "id" {
            guard let value = JSONValue(row[column] as DatabaseValue) else {
                throw SyncSchemaError(description: "\(table).\(column) holds a blob; sync carries text, integer and real only")
            }
            values[column] = value
        }
        return values
    }

    private func held(_ db: Database) throws -> [String: Held] {
        var pending: [String: Held] = [:]
        for row in try Row.fetchAll(db, sql: "SELECT \"table\", id, op, col FROM _outbox WHERE source = ?", arguments: [source]) {
            let key = Self.key(row["table"], row["id"])
            if row["op"] == "update", let column: String = row["col"] {
                pending[key, default: Held()].columns.insert(column)
            } else {
                pending[key, default: Held()].whole = true
            }
        }
        return pending
    }

    private static func key(_ table: String, _ id: String) -> String { "\(table)\u{0}\(id)" }

    /// Writes the columns that differ and answers whether the row is there, changed or not. With `sourceColumn`,
    /// ignores rows owned by another source.
    private func update(_ table: String, id: String, _ values: [(String, JSONValue)], sourceColumn: String?, _ db: Database) throws -> Bool {
        let owned = sourceColumn.map { " AND \"\($0)\" = ?" } ?? ""
        let ownerArgs: [DatabaseValue] = sourceColumn == nil ? [] : [source.databaseValue]
        if !values.isEmpty {
            let quoted = values.map { "\"\($0.0)\"" }
            let marks = Array(repeating: "?", count: values.count).joined(separator: ", ")
            let stored = values.map(\.1.databaseValue)
            try db.execute(
                sql: "UPDATE \"\(table)\" SET \(quoted.map { "\($0) = ?" }.joined(separator: ", ")) WHERE id = ?\(owned) AND (\(quoted.joined(separator: ", "))) IS NOT (\(marks))",
                arguments: StatementArguments(stored + [id.databaseValue] + ownerArgs + stored)
            )
            if db.changesCount > 0 { return true }
        }
        return try Bool.fetchOne(
            db,
            sql: "SELECT EXISTS (SELECT 1 FROM \"\(table)\" WHERE id = ?\(owned))",
            arguments: StatementArguments([id.databaseValue] + ownerArgs)
        )!
    }

    /// Applies the changes a live socket carried when they start at this store's cursor. Answers false, having
    /// written nothing, when they do not fit, so the caller pulls instead.
    func live(_ message: LiveMessage, _ db: Database) throws -> Bool {
        guard let from = message.from, message.head >= from, try cursor(db) == from else { return false }
        // A store that never synced holds no space, so no cursor of its own to compare `from` with.
        let space = try meta("space", db) ?? ""
        guard !space.isEmpty, message.space ?? space == space else { return false }
        guard try snapshot(db) == nil, try refresh(db) == nil else { return false }
        let response = SyncResponse(
            head: message.head, acked: 0, rejected: [], snapshot: false, rows: message.rows ?? [], next: nil, patches: message.patches
        )
        var applied = true
        try db.inSavepoint {
            do {
                try apply(response, acked: 0, strict: true, db)
                return .commit
            } catch is Stale {
                applied = false
                return .rollback
            }
        }
        return applied
    }

    /// `acked` defaults to the response's; the client raises it to `Collected.highest` so dropped groups clear too.
    /// Answers whether the sync needs another request before it is done. `strict` throws `Stale` for a patch whose row
    /// is missing with nothing pending for it.
    @discardableResult
    func apply(_ response: SyncResponse, acked: Int? = nil, strict: Bool = false, _ db: Database) throws -> Bool {
        let acked = acked ?? response.acked
        let patches = response.patches ?? []
        let kept = (response.held ?? []).compactMap { group in
            tables[group.table].map { ($0, group.ids) }
        }
        for (known, ids) in kept {
            let owned = known.source.map { " AND \"\($0)\" = ?" } ?? ""
            let present = try db.cachedStatement(
                sql: "SELECT EXISTS (SELECT 1 FROM \"\(known.name)\" WHERE id = ?\(owned)) OR EXISTS (SELECT 1 FROM _outbox WHERE \"table\" = ? AND id = ? AND source = ?)"
            )
            for id in ids {
                let args: [any DatabaseValueConvertible] = (known.source == nil ? [id] : [id, source]) + [known.name, id, source]
                if try Bool.fetchOne(present, arguments: StatementArguments(args)) != true {
                    // The server left out a row it took this store to hold. Nothing it left out is trusted then: the
                    // snapshot starts over from cursor 0, which brings every row, and the writes just sent go again as
                    // replays.
                    try setMeta("cursor", 0, db)
                    try dropMeta(["after", "snapshot_head", "refresh"], db)
                    try db.execute(sql: "DELETE FROM _seen WHERE source = ?", arguments: [source])
                    return true
                }
            }
        }
        // An answer that changes no row writes nothing but what it moves: no trigger guard, and no `seen` below.
        let writes = !response.rows.isEmpty || !patches.isEmpty || (response.snapshot && response.next == nil)
        if writes { try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 1)") }
        // The server answers another space's cursor with a full snapshot from its first page, so pages fetched before and
        // a refresh under way belong to the old space.
        var moved = false
        if let space = response.space, space != (try meta("space", db) ?? "") {
            moved = true
            try setMeta("space", space, db)
            try dropMeta(["after", "snapshot_head", "refresh"], db)
        }
        let progress = try snapshot(db)
        let refreshing = try refresh(db)
        let scoped = response.snapshot && response.tables != nil
        let full = response.snapshot && !scoped
        // A full snapshot holds the refreshed tables too.
        if full, refreshing != nil { try dropMeta(["refresh"], db) }
        let first = (full && progress == nil) || (scoped && refreshing?.after == nil)
        if first { try db.execute(sql: "DELETE FROM _seen WHERE source = ?", arguments: [source]) }
        // Only a snapshot that says so with `held` leaves out rows this store holds, and it counts on the cursor it was
        // asked at. The pages of any other are asked for at cursor 0, so none of them is answered that way.
        if full, first, response.next != nil, response.held == nil, try cursor(db) != 0 {
            try setMeta("cursor", 0, db)
        }
        for (known, ids) in kept {
            let seen = try db.cachedStatement(sql: "INSERT OR IGNORE INTO _seen (\"table\", id, source) VALUES (?, ?, ?)")
            for id in ids { try seen.execute(arguments: [known.name, id, source]) }
        }
        if response.snapshot, !first {
            // The page of a row pushed with a later page may already have gone by, so the snapshot's silence is no verdict
            // on it. A write that landed did so after the cursor this snapshot ends on, and the next delta says what
            // became of its row. One that did not land comes back as a row of this response. A write acked with the
            // first page landed before any page was read, so the snapshot itself is the verdict.
            try db.execute(
                sql: "INSERT OR IGNORE INTO _seen (\"table\", id, source) SELECT \"table\", id, source FROM _outbox WHERE seq <= ? AND source = ?",
                arguments: [acked, source]
            )
        }
        if acked > 0 {
            try db.execute(sql: "DELETE FROM _outbox WHERE seq <= ? AND source = ?", arguments: [acked, source])
            // The push that carried every edit an older build left waiting was answered, with its echo.
            try db.execute(sql: "INSERT OR IGNORE INTO _meta (key, value) VALUES (?, 1)", arguments: [key("rev")])
        }
        let pending = writes ? try held(db) : [:]
        for row in response.rows {
            guard let known = tables[row.table] else { continue }
            let mine = pending[Self.key(row.table, row.id)]
            // A tombstone waits behind any pending edit: the push of that edit answers with it.
            if let mine, mine.whole || row.deleted != 0 { continue }
            if row.deleted != 0 {
                if let owned = known.source {
                    try db.execute(sql: "DELETE FROM \"\(row.table)\" WHERE id = ? AND \"\(owned)\" = ?", arguments: [row.id, source])
                } else {
                    try db.execute(sql: "DELETE FROM \"\(row.table)\" WHERE id = ?", arguments: [row.id])
                }
                continue
            }
            guard let values = row.values else { throw SyncSchemaError(description: "\(row.table) \(row.id): a live row without values") }
            // A server answers its own rows only. A row that names another source would be pulled, pushed and deleted
            // by that source's store, so it is not stored.
            if let owned = known.source, values[owned] != .string(source) { continue }
            let columns = known.columns.filter { values[$0] != nil && mine?.columns.contains($0) != true }
            if mine != nil {
                _ = try update(row.table, id: row.id, columns.map { ($0, values[$0]!) }, sourceColumn: known.source, db)
            } else {
                let names = (["id"] + columns).map { "\"\($0)\"" }.joined(separator: ", ")
                let marks = Array(repeating: "?", count: columns.count + 1).joined(separator: ", ")
                let quoted = columns.map { "\"\($0)\"" }
                let excluded = quoted.map { "excluded.\($0)" }
                // An unchanged row is not rewritten, so the update hook and every GRDB observation of the table stay quiet.
                // A stored row of another source is left alone: an id belongs to the source that first brought it.
                let same = known.source.map { " AND \"\(row.table)\".\"\($0)\" IS excluded.\"\($0)\"" } ?? ""
                let update = columns.isEmpty ? "NOTHING" : "UPDATE SET " + zip(quoted, excluded).map { "\($0) = \($1)" }.joined(separator: ", ")
                    + " WHERE (\(quoted.joined(separator: ", "))) IS NOT (\(excluded.joined(separator: ", ")))\(same)"
                let arguments: [DatabaseValueConvertible?] = [row.id] + columns.map { values[$0]!.databaseValue }
                try db.execute(
                    sql: "INSERT INTO \"\(row.table)\" (\(names)) VALUES (\(marks)) ON CONFLICT (id) DO \(update)",
                    arguments: StatementArguments(arguments)
                )
            }
            if response.snapshot {
                try db.execute(sql: "INSERT OR IGNORE INTO _seen (\"table\", id, source) VALUES (?, ?, ?)", arguments: [row.table, row.id, source])
            }
        }
        for patch in patches {
            guard let known = tables[patch.table] else { continue }
            let mine = pending[Self.key(patch.table, patch.id)]
            if mine?.whole == true { continue }
            if let owned = known.source, let patchSource = patch.values[owned], patchSource != .string(source) { continue }
            let columns = known.columns.filter {
                $0 != known.source && patch.values[$0] != nil && mine?.columns.contains($0) != true
            }
            let there = try update(patch.table, id: patch.id, columns.map { ($0, patch.values[$0]!) }, sourceColumn: known.source, db)
            if strict, !there, mine == nil { throw Stale() }
        }
        if response.snapshot, response.next == nil {
            // The snapshot is whole: what it did not hold is gone from the server. Rows are never emptied first, so a
            // snapshot of an unchanged space writes to no app table.
            for table in schema.tables where response.tables?.contains(table.name) ?? true {
                let own = table.source.map { "\"\($0)\" = ? AND " } ?? ""
                let arguments: [any DatabaseValueConvertible] =
                    (table.source == nil ? [] : [source]) + [table.name, source, table.name, source]
                try db.execute(
                    sql: """
                    DELETE FROM "\(table.name)" WHERE \(own)id NOT IN (SELECT id FROM _seen WHERE "table" = ? AND source = ?)
                    AND id NOT IN (SELECT id FROM _outbox WHERE "table" = ? AND source = ?)
                    """,
                    arguments: StatementArguments(arguments)
                )
            }
            try db.execute(sql: "DELETE FROM _seen WHERE source = ?", arguments: [source])
        }
        let more: Bool
        if let pulled = response.tables, scoped {
            // The cursor stays: the delta from it follows the last page and brings what changed while paging.
            if let next = response.next {
                try setRefresh(Refresh(tables: refreshing?.tables ?? pulled, after: next, columns: refreshing?.columns), db)
            } else {
                try dropMeta(["refresh"], db)
            }
            more = true
        } else if let next = response.next {
            try setMeta("after", try Self.json(next), db)
            try setMeta("snapshot_head", progress?.head ?? response.head, db)
            more = true
        } else if !full, refreshing != nil {
            // A delta answered a refresh: the server is older than refresh and dropped it. A full snapshot is the only
            // other way to the rows stored before the tables grew.
            try setMeta("cursor", 0, db)
            try dropMeta(["refresh"], db)
            more = true
        } else {
            // The first page's head: rows that changed while later pages were fetched come with the next delta.
            let ended = progress?.head ?? response.head
            if try cursor(db) != ended {
                try setMeta("cursor", ended, db)
            }
            if progress != nil { try dropMeta(["after", "snapshot_head"], db) }
            more = false
        }
        // `seen` is read only while a snapshot or a refresh is in progress, so a plain delta leaves it alone.
        if response.snapshot || moved || progress != nil || refreshing != nil {
            try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES (?, \(Self.seenFor(source)))", arguments: [key("seen")])
        }
        if writes { try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 0)") }
        return more
    }
}

extension JSONValue {
    /// Nil for a blob, which sync does not carry.
    init?(_ stored: DatabaseValue) {
        switch stored.storage {
        case .null: self = .null
        case let .int64(integer): self = .integer(integer)
        case let .double(double): self = .double(double)
        case let .string(text): self = .string(text)
        case .blob: return nil
        }
    }

    var databaseValue: DatabaseValue {
        switch self {
        case let .string(text): text.databaseValue
        case let .integer(integer): integer.databaseValue
        case let .double(double): double.databaseValue
        case .null: .null
        }
    }
}
