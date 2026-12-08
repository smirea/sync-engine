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

/// Each method runs inside the transaction its caller opened.
struct SyncStore: Sendable {
    let schema: SyncSchema
    private let tables: [String: SyncTable]

    init(schema: SyncSchema) {
        self.schema = schema
        tables = Dictionary(uniqueKeysWithValues: schema.tables.map { ($0.name, $0) })
    }

    /// The values `_seen` was last written for. Another engine version that applies a page moves one of them without
    /// recording the rows it stored, as a build from before `_seen` does after a rollback, so a mismatch at migrate
    /// means `_seen` no longer describes the pages in the database.
    private static let seenFor = """
    (SELECT group_concat(coalesce((SELECT value FROM _meta WHERE key = name), ''), char(10)) \
    FROM (SELECT 'cursor' AS name UNION ALL SELECT 'after' UNION ALL SELECT 'snapshot_head' UNION ALL SELECT 'refresh'))
    """

    /// The generator emits the `ALTER TABLE` for a grown schema; the client only makes rerunning it harmless.
    func migrate(_ db: Database) throws {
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
        // separately, so DDL the generator had to emit could be missing under a newer store.
        try db.execute(sql: "CREATE TABLE IF NOT EXISTS _seen (\"table\" TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (\"table\", id)) WITHOUT ROWID")
        let older = try Bool.fetchOne(db, sql: "SELECT NOT EXISTS (SELECT 1 FROM _meta WHERE key = 'rev')") == true
        try start(db)
        let paging = try snapshot(db) != nil
        // A build from before revisions kept its cursor through a snapshot, whatever made the server send one.
        if paging, older { try db.execute(sql: "UPDATE _meta SET value = 0 WHERE key = 'cursor'") }
        let pulling = try refresh(db)
        // Pages another engine version applied are not in `_seen`, so the last page would take their rows for rows the
        // server lacks: a snapshot starts over, and a refresh starts its pages over.
        let untracked = try (paging || pulling?.after != nil)
            && !Bool.fetchOne(db, sql: "SELECT (SELECT value FROM _meta WHERE key = 'seen') IS \(Self.seenFor)")!
        if untracked, let pulling { try setRefresh(Refresh(tables: pulling.tables, columns: pulling.columns), db) }
        guard !grown.isEmpty || (untracked && paging) else { return }
        // Rows pulled before a table or a column existed were stored without it, and a delta resends a row only when it
        // changes, so the grown tables are pulled again. A cursor that gets a full snapshot anyway, or one in progress
        // whose earlier pages predate the growth, starts that snapshot over instead.
        if try cursor(db) == 0 || paging {
            try db.execute(sql: "UPDATE _meta SET value = 0 WHERE key = 'cursor'")
            try db.execute(sql: "DELETE FROM _meta WHERE key IN ('after', 'snapshot_head', 'refresh')")
        } else {
            // A table that only gained columns needs those columns alone, and only where a row holds another value than
            // the default every local row just got. A created table, and one already waiting whole, come whole.
            let pending = try refresh(db)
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
            try setRefresh(Refresh(tables: names, columns: only.isEmpty ? nil : only), db)
        }
    }

    /// The value `ALTER TABLE ... ADD COLUMN` gave each column in the rows the table already held, nil when one cannot
    /// travel as JSON.
    private func defaults(of added: [String], in table: String, _ db: Database) throws -> [String: JSONValue]? {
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

    /// Empties every app table and the outbox, with `applying` set so nothing is captured, then mints a new client id at
    /// cursor 0.
    func reset(_ db: Database) throws {
        try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('applying', 1)")
        for table in schema.tables { try db.execute(sql: "DELETE FROM \(table.name)") }
        try db.execute(sql: "DELETE FROM _outbox")
        try db.execute(sql: "DELETE FROM _seen")
        try db.execute(sql: "DELETE FROM _meta")
        try start(db)
    }

    /// A build from before revisions skipped a pulled row whose edit was waiting in the outbox, and took the row from
    /// the echo of that edit's push. A database it left with an outbox may hold such a row, so its first push goes out
    /// without `rev` and is echoed. `rev` here is the revision every row was last pulled under.
    private func start(_ db: Database) throws {
        try db.execute(sql: "INSERT OR IGNORE INTO _meta (key, value) VALUES ('client', ?), ('cursor', 0)", arguments: [UUID().uuidString.lowercased()])
        try db.execute(sql: "INSERT OR IGNORE INTO _meta (key, value) SELECT 'rev', 1 WHERE NOT EXISTS (SELECT 1 FROM _outbox)")
    }

    private func columns(of table: String, _ db: Database) throws -> Set<String> {
        Set(try String.fetchAll(db, sql: "SELECT name FROM pragma_table_info(?)", arguments: [table]))
    }

    func meta(_ key: String, _ db: Database) throws -> String? {
        try String.fetchOne(db, sql: "SELECT value FROM _meta WHERE key = ?", arguments: [key])
    }

    func cursor(_ db: Database) throws -> Int {
        try Int.fetchOne(db, sql: "SELECT value FROM _meta WHERE key = 'cursor'") ?? 0
    }

    func notBefore(_ db: Database) throws -> Date? {
        guard let raw = try meta("not_before", db), let ms = Double(raw), ms.isFinite else { return nil }
        return Date(timeIntervalSince1970: ms / 1000.0)
    }

    func setNotBefore(_ date: Date?, _ db: Database) throws {
        if let date {
            let ms = Int64((date.timeIntervalSince1970 * 1000.0).rounded(.towardZero))
            try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('not_before', ?)", arguments: [ms])
        } else {
            try db.execute(sql: "DELETE FROM _meta WHERE key = 'not_before'")
        }
    }

    /// A paged snapshot in progress, else nil: `after` and `snapshot_head` in `_meta` are written and cleared together.
    func snapshot(_ db: Database) throws -> SnapshotProgress? {
        guard let after = try meta("after", db) else { return nil }
        let head = try Int.fetchOne(db, sql: "SELECT value FROM _meta WHERE key = 'snapshot_head'") ?? 0
        return SnapshotProgress(after: try JSONDecoder().decode(After.self, from: Data(after.utf8)), head: head)
    }

    /// The tables the schema grew that are still to be pulled again, else nil.
    func refresh(_ db: Database) throws -> Refresh? {
        try meta("refresh", db).map { try JSONDecoder().decode(Refresh.self, from: Data($0.utf8)) }
    }

    private func setRefresh(_ refresh: Refresh, _ db: Database) throws {
        try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('refresh', ?)", arguments: [try Self.json(refresh)])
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
            rev: try Bool.fetchOne(db, sql: "SELECT EXISTS (SELECT 1 FROM _meta WHERE key = 'rev')") == true ? 1 : nil
        )
    }

    func collect(_ db: Database) throws -> Collected {
        let rows = try Row.fetchAll(db, sql: "SELECT seq, \"table\", id, op, col FROM _outbox ORDER BY seq").map {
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
        for row in try Row.fetchAll(db, sql: "SELECT \"table\", id, op, col FROM _outbox") {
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

    /// Writes the columns that differ and answers whether the row is there, changed or not.
    private func update(_ table: String, id: String, _ values: [(String, JSONValue)], _ db: Database) throws -> Bool {
        if !values.isEmpty {
            let quoted = values.map { "\"\($0.0)\"" }
            let marks = Array(repeating: "?", count: values.count).joined(separator: ", ")
            let stored = values.map(\.1.databaseValue)
            try db.execute(
                sql: "UPDATE \"\(table)\" SET \(quoted.map { "\($0) = ?" }.joined(separator: ", ")) WHERE id = ? AND (\(quoted.joined(separator: ", "))) IS NOT (\(marks))",
                arguments: StatementArguments(stored + [id.databaseValue] + stored)
            )
            if db.changesCount > 0 { return true }
        }
        return try Bool.fetchOne(db, sql: "SELECT EXISTS (SELECT 1 FROM \"\(table)\" WHERE id = ?)", arguments: [id])!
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
        let kept = (response.held ?? []).filter { tables[$0.table] != nil }
        for group in kept {
            let present = try db.cachedStatement(sql: "SELECT EXISTS (SELECT 1 FROM \"\(group.table)\" WHERE id = ?) OR EXISTS (SELECT 1 FROM _outbox WHERE \"table\" = ? AND id = ?)")
            for id in group.ids where try Bool.fetchOne(present, arguments: [id, group.table, id]) != true {
                // The server left out a row it took this store to hold. Nothing it left out is trusted then: the
                // snapshot starts over from cursor 0, which brings every row, and the writes just sent go again as
                // replays.
                try db.execute(sql: "UPDATE _meta SET value = 0 WHERE key = 'cursor'")
                try db.execute(sql: "DELETE FROM _meta WHERE key IN ('after', 'snapshot_head', 'refresh')")
                try db.execute(sql: "DELETE FROM _seen")
                return true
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
            try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('space', ?)", arguments: [space])
            try db.execute(sql: "DELETE FROM _meta WHERE key IN ('after', 'snapshot_head', 'refresh')")
        }
        let progress = try snapshot(db)
        let refreshing = try refresh(db)
        let scoped = response.snapshot && response.tables != nil
        let full = response.snapshot && !scoped
        // A full snapshot holds the refreshed tables too.
        if full, refreshing != nil { try db.execute(sql: "DELETE FROM _meta WHERE key = 'refresh'") }
        let first = (full && progress == nil) || (scoped && refreshing?.after == nil)
        if first { try db.execute(sql: "DELETE FROM _seen") }
        // Only a snapshot that says so with `held` leaves out rows this store holds, and it counts on the cursor it was
        // asked at. The pages of any other are asked for at cursor 0, so none of them is answered that way.
        if full, first, response.next != nil, response.held == nil, try cursor(db) != 0 {
            try db.execute(sql: "UPDATE _meta SET value = 0 WHERE key = 'cursor'")
        }
        for group in kept {
            let seen = try db.cachedStatement(sql: "INSERT OR IGNORE INTO _seen (\"table\", id) VALUES (?, ?)")
            for id in group.ids { try seen.execute(arguments: [group.table, id]) }
        }
        if response.snapshot, !first {
            // The page of a row pushed with a later page may already have gone by, so the snapshot's silence is no verdict
            // on it. A write that landed did so after the cursor this snapshot ends on, and the next delta says what
            // became of its row. One that did not land comes back as a row of this response. A write acked with the
            // first page landed before any page was read, so the snapshot itself is the verdict.
            try db.execute(sql: "INSERT OR IGNORE INTO _seen (\"table\", id) SELECT \"table\", id FROM _outbox WHERE seq <= ?", arguments: [acked])
        }
        if acked > 0 {
            try db.execute(sql: "DELETE FROM _outbox WHERE seq <= ?", arguments: [acked])
            // The push that carried every edit an older build left waiting was answered, with its echo.
            try db.execute(sql: "INSERT OR IGNORE INTO _meta (key, value) VALUES ('rev', 1)")
        }
        let pending = writes ? try held(db) : [:]
        for row in response.rows {
            guard let known = tables[row.table] else { continue }
            let mine = pending[Self.key(row.table, row.id)]
            // A tombstone waits behind any pending edit: the push of that edit answers with it.
            if let mine, mine.whole || row.deleted != 0 { continue }
            if row.deleted != 0 {
                try db.execute(sql: "DELETE FROM \"\(row.table)\" WHERE id = ?", arguments: [row.id])
                continue
            }
            guard let values = row.values else { throw SyncSchemaError(description: "\(row.table) \(row.id): a live row without values") }
            let columns = known.columns.filter { values[$0] != nil && mine?.columns.contains($0) != true }
            if mine != nil {
                _ = try update(row.table, id: row.id, columns.map { ($0, values[$0]!) }, db)
            } else {
                let names = (["id"] + columns).map { "\"\($0)\"" }.joined(separator: ", ")
                let marks = Array(repeating: "?", count: columns.count + 1).joined(separator: ", ")
                let quoted = columns.map { "\"\($0)\"" }
                let excluded = quoted.map { "excluded.\($0)" }
                // An unchanged row is not rewritten, so the update hook and every GRDB observation of the table stay quiet.
                let update = columns.isEmpty ? "NOTHING" : "UPDATE SET " + zip(quoted, excluded).map { "\($0) = \($1)" }.joined(separator: ", ")
                    + " WHERE (\(quoted.joined(separator: ", "))) IS NOT (\(excluded.joined(separator: ", ")))"
                let arguments: [DatabaseValueConvertible?] = [row.id] + columns.map { values[$0]!.databaseValue }
                try db.execute(
                    sql: "INSERT INTO \"\(row.table)\" (\(names)) VALUES (\(marks)) ON CONFLICT (id) DO \(update)",
                    arguments: StatementArguments(arguments)
                )
            }
            if response.snapshot {
                try db.execute(sql: "INSERT OR IGNORE INTO _seen (\"table\", id) VALUES (?, ?)", arguments: [row.table, row.id])
            }
        }
        for patch in patches {
            guard let known = tables[patch.table] else { continue }
            let mine = pending[Self.key(patch.table, patch.id)]
            if mine?.whole == true { continue }
            let columns = known.columns.filter { patch.values[$0] != nil && mine?.columns.contains($0) != true }
            let there = try update(patch.table, id: patch.id, columns.map { ($0, patch.values[$0]!) }, db)
            if strict, !there, mine == nil { throw Stale() }
        }
        if response.snapshot, response.next == nil {
            // The snapshot is whole: what it did not hold is gone from the server. Rows are never emptied first, so a
            // snapshot of an unchanged space writes to no app table.
            for table in schema.tables where response.tables?.contains(table.name) ?? true {
                try db.execute(
                    sql: """
                    DELETE FROM "\(table.name)" WHERE id NOT IN (SELECT id FROM _seen WHERE "table" = ?)
                    AND id NOT IN (SELECT id FROM _outbox WHERE "table" = ?)
                    """,
                    arguments: [table.name, table.name]
                )
            }
            try db.execute(sql: "DELETE FROM _seen")
        }
        let more: Bool
        if let pulled = response.tables, scoped {
            // The cursor stays: the delta from it follows the last page and brings what changed while paging.
            if let next = response.next {
                try setRefresh(Refresh(tables: refreshing?.tables ?? pulled, after: next, columns: refreshing?.columns), db)
            } else {
                try db.execute(sql: "DELETE FROM _meta WHERE key = 'refresh'")
            }
            more = true
        } else if let next = response.next {
            try db.execute(
                sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('after', ?), ('snapshot_head', ?)",
                arguments: [try Self.json(next), progress?.head ?? response.head]
            )
            more = true
        } else if !full, refreshing != nil {
            // A delta answered a refresh: the server is older than refresh and dropped it. A full snapshot is the only
            // other way to the rows stored before the tables grew.
            try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('cursor', 0)")
            try db.execute(sql: "DELETE FROM _meta WHERE key = 'refresh'")
            more = true
        } else {
            // The first page's head: rows that changed while later pages were fetched come with the next delta.
            let ended = progress?.head ?? response.head
            if try cursor(db) != ended {
                try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('cursor', ?)", arguments: [ended])
            }
            if progress != nil { try db.execute(sql: "DELETE FROM _meta WHERE key IN ('after', 'snapshot_head')") }
            more = false
        }
        // `seen` is read only while a snapshot or a refresh is in progress, so a plain delta leaves it alone.
        if response.snapshot || moved || progress != nil || refreshing != nil {
            try db.execute(sql: "INSERT OR REPLACE INTO _meta (key, value) VALUES ('seen', \(Self.seenFor))")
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
