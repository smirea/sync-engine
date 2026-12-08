import Foundation
import zlib

/// A push this long or longer goes up gzipped, as the TypeScript client sends it.
let gzipMinBytes = 1024

/// `data` as a gzip member: Foundation's `.zlib` is the bare deflate stream, so the header and trailer are added here.
func gzipped(_ data: Data) -> Data? {
    guard let deflated = try? (data as NSData).compressed(using: .zlib) as Data else { return nil }
    let checksum = data.withUnsafeBytes { crc32(0, $0.bindMemory(to: Bytef.self).baseAddress, uInt($0.count)) }
    var member = Data([0x1F, 0x8B, 8, 0, 0, 0, 0, 0, 0, 0xFF])
    member.append(deflated)
    for value in [UInt32(truncatingIfNeeded: checksum), UInt32(truncatingIfNeeded: data.count)] {
        withUnsafeBytes(of: value.littleEndian) { member.append(contentsOf: $0) }
    }
    return member
}

enum JSONValue: Codable, Equatable, Sendable {
    case string(String)
    case integer(Int64)
    case double(Double)
    case null

    init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let integer = try? container.decode(Int64.self) {
            self = .integer(integer)
        } else if let double = try? container.decode(Double.self) {
            self = .double(double)
        } else {
            self = .string(try container.decode(String.self))
        }
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case let .string(text): try container.encode(text)
        case let .integer(integer): try container.encode(integer)
        case let .double(double): try container.encode(double)
        case .null: try container.encodeNil()
        }
    }
}

struct SyncWrite: Codable, Equatable, Sendable {
    enum Op: String, Codable, Sendable { case put, patch, delete }

    let seq: Int
    let table: String
    let id: String
    let op: Op
    let values: [String: JSONValue]?
}

/// A snapshot row's key: the `next` of one page and the `after` of the request for the following one.
struct After: Codable, Equatable, Sendable {
    let table: String
    let id: String
}

/// The tables to pull again after the schema grew them, and where the next page of them starts. A table named in
/// `columns` only gained those columns, each filled with the default given here, so the server answers with the rows
/// that hold another value. Every other table comes whole.
struct Refresh: Codable, Equatable, Sendable {
    let tables: [String]
    var after: After? = nil
    var columns: [String: [String: JSONValue]]? = nil
}

struct SyncRequest: Codable, Sendable {
    let `protocol`: Int
    let client: String
    let cursor: Int
    let writes: [SyncWrite]
    let after: After?
    /// The space the cursor came from, empty before the first response that names one.
    let space: String
    var refresh: Refresh? = nil
    /// The protocol 2 revision this client speaks: it merges under pending column edits, takes patches and reads
    /// responses that leave out what holds no news. A server older than revisions drops the field. Left out for the
    /// first push of a database an older build left with edits waiting, so that push is echoed.
    var rev: Int? = 1
}

struct RejectedWrite: Codable, Equatable, Sendable {
    let seq: Int
    let table: String
    let id: String
    let reason: String
}

struct PulledRow: Codable, Equatable, Sendable {
    let table: String
    let id: String
    let deleted: Int
    let values: [String: JSONValue]?
}

/// The columns of a row that changed. The reader holds the rest.
struct PatchedRow: Codable, Equatable, Sendable {
    let table: String
    let id: String
    let values: [String: JSONValue]
}

/// Rows of a snapshot page the reader holds as they are, by id: it keeps them, and they are not sent again.
struct HeldRows: Codable, Equatable, Sendable {
    let table: String
    let ids: [String]
}

/// Rows of one table that carry the same columns, as arrays: the id, then each column's value in `columns` order.
private struct PackedRows: Decodable {
    let table: String
    let columns: [String]
    let rows: [[JSONValue]]

    var pulled: [PulledRow] {
        rows.compactMap { row in
            guard case .string(let id)? = row.first else { return nil }
            return PulledRow(table: table, id: id, deleted: 0, values: Dictionary(zip(columns, row.dropFirst()), uniquingKeysWith: { $1 }))
        }
    }
}

struct SyncResponse: Encodable, Equatable, Sendable {
    let head: Int
    let acked: Int
    let rejected: [RejectedWrite]
    let snapshot: Bool
    let rows: [PulledRow]
    let next: After?
    /// Left out by servers older than spaces, and by a revision 1 server when it is the space the request named.
    var space: String? = nil
    /// Only on the answer to a refresh: the tables this snapshot holds whole.
    var tables: [String]? = nil
    var patches: [PatchedRow]? = nil
    /// Only on the pages of a full snapshot answered to a cursor below the horizon: the rows that did not change since
    /// that cursor. Present, also when empty, on every such page.
    var held: [HeldRows]? = nil
}

extension SyncResponse: Decodable {
    private enum Packed: String, CodingKey { case packed }

    /// A revision 1 server leaves out what holds no news: `snapshot` when false, `rows` when empty, `next` when null.
    /// Rows it sent as arrays under `packed` are read back into `rows`.
    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        head = try container.decode(Int.self, forKey: .head)
        acked = try container.decodeIfPresent(Int.self, forKey: .acked) ?? 0
        rejected = try container.decodeIfPresent([RejectedWrite].self, forKey: .rejected) ?? []
        snapshot = try container.decodeIfPresent(Bool.self, forKey: .snapshot) ?? false
        let packed = try decoder.container(keyedBy: Packed.self).decodeIfPresent([PackedRows].self, forKey: .packed) ?? []
        rows = (try container.decodeIfPresent([PulledRow].self, forKey: .rows) ?? []) + packed.flatMap(\.pulled)
        next = try container.decodeIfPresent(After.self, forKey: .next)
        space = try container.decodeIfPresent(String.self, forKey: .space)
        tables = try container.decodeIfPresent([String].self, forKey: .tables)
        patches = try container.decodeIfPresent([PatchedRow].self, forKey: .patches)
        held = try container.decodeIfPresent([HeldRows].self, forKey: .held)
    }
}

/// What the live socket carries: a bare `head` is a nudge to pull, `space` marks the greeting, and `from` with `rows`
/// and `patches` is everything that changed between the two heads, which a client at `from` applies without a request.
struct LiveMessage: Codable, Sendable {
    let head: Int
    var space: String? = nil
    var from: Int? = nil
    var rows: [PulledRow]? = nil
    var patches: [PatchedRow]? = nil
}

struct OutboxRow: Equatable, Sendable {
    let seq: Int
    let table: String
    let id: String
    let op: String
    let col: String?
}
