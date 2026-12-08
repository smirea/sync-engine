import Foundation
import GRDB
import Synchronization
@testable import SyncEngine

/// The client tables and triggers are written out by hand as `docs/protocol.md` states them.
enum Fixture {
    static let schema = SyncSchema(
        tables: [
            SyncTable(name: "notes", columns: ["title", "body", "stars"]),
            SyncTable(name: "tags", columns: ["name", "weight", "color"]),
        ],
        statements: [
            "CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT, stars INTEGER NOT NULL DEFAULT 0)",
            "CREATE TABLE IF NOT EXISTS tags (id TEXT PRIMARY KEY, name TEXT NOT NULL, weight REAL, color TEXT)",
            "ALTER TABLE tags ADD COLUMN color TEXT",
            "CREATE TABLE IF NOT EXISTS _outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, \"table\" TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL, col TEXT)",
            "CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value)",
        ] + triggers("notes", ["title", "body", "stars"]) + triggers("tags", ["name", "weight", "color"])
    )

    private static func triggers(_ t: String, _ columns: [String]) -> [String] {
        [
            """
            CREATE TRIGGER IF NOT EXISTS _ob_i_\(t) AFTER INSERT ON \(t)
              WHEN coalesce((SELECT value FROM _meta WHERE key = 'applying'), 0) = 0
              BEGIN INSERT INTO _outbox ("table", id, op, col) VALUES ('\(t)', NEW.id, 'insert', NULL); END
            """,
            """
            CREATE TRIGGER IF NOT EXISTS _ob_d_\(t) AFTER DELETE ON \(t)
              WHEN coalesce((SELECT value FROM _meta WHERE key = 'applying'), 0) = 0
              BEGIN INSERT INTO _outbox ("table", id, op, col) VALUES ('\(t)', OLD.id, 'delete', NULL); END
            """,
        ] + columns.map { c in
            """
            CREATE TRIGGER IF NOT EXISTS _ob_u_\(t)_\(c) AFTER UPDATE OF \(c) ON \(t)
              WHEN coalesce((SELECT value FROM _meta WHERE key = 'applying'), 0) = 0 AND OLD.\(c) IS NOT NEW.\(c)
              BEGIN INSERT INTO _outbox ("table", id, op, col) VALUES ('\(t)', NEW.id, 'update', '\(c)'); END
            """
        }
    }

    static func pool() throws -> DatabasePool {
        try DatabasePool(path: FileManager.default.temporaryDirectory.appending(path: "sync-\(UUID().uuidString).sqlite").path)
    }

    static func migratedPool() throws -> (DatabasePool, SyncStore) {
        let pool = try pool()
        let store = SyncStore(schema: schema)
        try pool.write { try store.migrate($0) }
        return (pool, store)
    }

    static func note(_ id: String, title: String, body: String? = nil, stars: Int64 = 0) -> PulledRow {
        PulledRow(table: "notes", id: id, deleted: 0, values: ["id": .string(id), "title": .string(title), "body": body.map { .string($0) } ?? .null, "stars": .integer(stars)])
    }

    static func tag(_ id: String) -> PulledRow {
        PulledRow(table: "tags", id: id, deleted: 0, values: ["id": .string(id), "name": .string(id.uppercased())])
    }

    static func tombstone(_ table: String, _ id: String) -> PulledRow {
        PulledRow(table: table, id: id, deleted: 1, values: nil)
    }

    static func response(head: Int, acked: Int = 0, snapshot: Bool = false, rows: [PulledRow] = [], rejected: [RejectedWrite] = [], next: After? = nil, space: String? = nil, tables: [String]? = nil, patches: [PatchedRow]? = nil, held: [HeldRows]? = nil) -> SyncResponse {
        SyncResponse(head: head, acked: acked, rejected: rejected, snapshot: snapshot, rows: rows, next: next, space: space, tables: tables, patches: patches, held: held)
    }

    static func stars(_ id: String, _ stars: Int64) -> PatchedRow {
        PatchedRow(table: "notes", id: id, values: ["stars": .integer(stars)])
    }
}

extension DatabasePool {
    func outbox() throws -> [OutboxRow] {
        try read { db in
            try Row.fetchAll(db, sql: "SELECT seq, \"table\", id, op, col FROM _outbox ORDER BY seq").map {
                OutboxRow(seq: $0["seq"], table: $0["table"], id: $0["id"], op: $0["op"], col: $0["col"])
            }
        }
    }

    /// Applies a response in its own transaction and answers whether the sync needs another request.
    @discardableResult
    func apply(_ response: SyncResponse, acked: Int? = nil, _ store: SyncStore) throws -> Bool {
        try write { try store.apply(response, acked: acked, $0) }
    }

    func sql(_ sql: String) throws {
        try write { try $0.execute(sql: sql) }
    }

    func strings(_ sql: String) throws -> [String] {
        try read { try String.fetchAll($0, sql: sql) }
    }

    func int(_ sql: String) throws -> Int? {
        try read { try Int.fetchOne($0, sql: sql) }
    }
}

/// Answers each request with the next reply given to `reset`, repeating the last one, and records what it received.
final class StubServer: URLProtocol {
    struct Received: Sendable {
        let url: URL
        let authorization: String?
        let headers: [String: String]
        let body: Data
    }

    enum Reply: Sendable {
        case http(Int, Data, [String: String] = [:])
        case failure(URLError.Code)
    }

    static let state = Mutex<(replies: [Reply], received: [Received])>(([.http(200, Data())], []))

    static func reset(_ replies: Reply...) {
        state.withLock { $0 = (replies, []) }
    }

    static var received: [Received] { state.withLock { $0.received } }

    static func json(_ status: Int, _ value: some Encodable, headers: [String: String] = [:]) -> Reply {
        .http(status, try! JSONEncoder().encode(value), headers)
    }

    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubServer.self]
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.scheme?.hasPrefix("http") == true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body = request.streamedBody
        let received = Received(url: request.url!, authorization: request.value(forHTTPHeaderField: "Authorization"), headers: request.allHTTPHeaderFields ?? [:], body: body)
        let reply = Self.state.withLock { state in
            state.received.append(received)
            return state.replies.count > 1 ? state.replies.removeFirst() : state.replies[0]
        }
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

extension URLRequest {
    /// URLSession hands a protocol the body as a stream, never as `httpBody`.
    var streamedBody: Data {
        guard let stream = httpBodyStream else { return httpBody ?? Data() }
        var body = Data()
        stream.open()
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: 4096)
        defer { buffer.deallocate(); stream.close() }
        while stream.hasBytesAvailable {
            let count = stream.read(buffer, maxLength: 4096)
            guard count > 0 else { break }
            body.append(buffer, count: count)
        }
        return body
    }
}
