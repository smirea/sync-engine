import Foundation
import GRDB
import Synchronization
import Testing
@testable import SyncEngine

@MainActor
@Suite(.serialized)
struct ClientTests {
    private let path = FileManager.default.temporaryDirectory.appending(path: "client-\(UUID().uuidString).sqlite").path

    private func client(
        token: String? = "secret",
        now: @escaping @Sendable () -> Date = Date.init,
        cooldownJitter: @escaping @Sendable () -> TimeInterval = { 0 }
    ) throws -> (SyncClient, DatabasePool) {
        let pool = try DatabasePool(path: path)
        let client = SyncClient(
            database: pool,
            schema: Fixture.schema,
            endpoint: URL(string: "http://127.0.0.1:9/v1/")!,
            token: { token },
            session: StubServer.session(),
            now: now,
            cooldownJitter: cooldownJitter
        )
        try client.migrate()
        return (client, pool)
    }

    private static func requests() throws -> [SyncRequest] {
        try StubServer.received.map { try JSONDecoder().decode(SyncRequest.self, from: $0.body) }
    }

    private static func inflated(_ member: Data) throws -> SyncRequest {
        let deflated = member.dropFirst(10).dropLast(8)
        return try JSONDecoder().decode(SyncRequest.self, from: (Data(deflated) as NSData).decompressed(using: .zlib) as Data)
    }

    private static func page(head: Int, acked: Int = 0, _ rows: [PulledRow], next: After?) -> StubServer.Reply {
        StubServer.json(200, Fixture.response(head: head, acked: acked, snapshot: true, rows: rows, next: next))
    }

    private func meta(_ pool: DatabasePool) throws -> [String] {
        try pool.strings("SELECT key || '=' || value FROM _meta WHERE key IN ('cursor', 'after', 'snapshot_head', 'refresh') ORDER BY key")
    }

    @Test func aRoundTripPushesTheOutboxAndAppliesTheResponse() async throws {
        let (client, pool) = try client()
        try pool.sql("INSERT INTO notes (id, title, stars) VALUES ('n1', 'Hi', 2)")
        let rejected = RejectedWrite(seq: 1, table: "notes", id: "n1", reason: "title: too short")
        StubServer.reset(StubServer.json(200, Fixture.response(head: 5, acked: 1, rows: [Fixture.note("n1", title: "Server"), PulledRow(table: "tags", id: "t1", deleted: 0, values: ["name": .string("x"), "weight": .double(0.5)])], rejected: [rejected])))

        await client.sync()

        let received = StubServer.received
        #expect(received.map(\.url.absoluteString) == ["http://127.0.0.1:9/v1/sync"])
        #expect(received[0].authorization == "Bearer secret")
        let clientID = try pool.strings("SELECT value FROM _meta WHERE key = 'client'")[0]
        let request = try Self.requests()[0]
        #expect(request.protocol == 2)
        #expect(request.client == clientID)
        #expect(request.cursor == 0)
        #expect(request.space == "")
        #expect(request.writes == [SyncWrite(seq: 1, table: "notes", id: "n1", op: .put, values: ["title": .string("Hi"), "body": .null, "stars": .integer(2)])])
        #expect(client.status == .idle)
        #expect(client.head == 5)
        #expect(client.lastSyncAt != nil)
        #expect(client.rejected == [SyncRejection(table: "notes", id: "n1", reason: "title: too short")])
        #expect(try pool.strings("SELECT title FROM notes") == ["Server"])
        #expect(try pool.strings("SELECT id || ':' || name || ':' || weight FROM tags") == ["t1:x:0.5"])
        #expect(try pool.outbox() == [])
    }

    @Test func beforePushRunsBeforeWritesLeaveAndItsThrowKeepsThem() async throws {
        struct NotYet: Error {}
        let pool = try DatabasePool(path: path)
        let calls = Calls()
        let client = SyncClient(
            database: pool, schema: Fixture.schema, endpoint: URL(string: "http://127.0.0.1:9/v1/")!, token: { "secret" },
            session: StubServer.session(), headers: ["x-app": "test"],
            beforePush: { if await calls.next() == 1 { throw NotYet() } }
        )
        try client.migrate()
        StubServer.reset(StubServer.json(200, Fixture.response(head: 1, acked: 1)))
        await client.sync()
        #expect(StubServer.received.count == 1)
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', 'a')")
        await client.sync()
        #expect(StubServer.received.count == 1)
        #expect(try pool.outbox().count == 1)
        await client.sync()
        #expect(StubServer.received.count == 2)
        #expect(StubServer.received[1].headers["x-app"] == "test")
        #expect(try pool.outbox() == [])
    }

    @Test func aPushOfAKilobyteOrMoreGoesUpGzippedAndASmallerOneGoesUpAsItIs() async throws {
        let (client, pool) = try client()
        let long = String(repeating: "word ", count: 400)
        StubServer.reset(StubServer.json(200, Fixture.response(head: 1, acked: 1)), StubServer.json(200, Fixture.response(head: 2, acked: 2)))
        try await pool.write { try $0.execute(sql: "INSERT INTO notes (id, title) VALUES ('n1', ?)", arguments: [long]) }
        await client.sync()
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n2', 'short')")
        await client.sync()

        let received = StubServer.received
        #expect(received.map { $0.headers["Content-Encoding"] } == ["gzip", nil])
        #expect(received[0].body.count < 200)
        #expect(try Self.inflated(received[0].body).writes.map(\.values?["title"]) == [.string(long)])
        #expect(try JSONDecoder().decode(SyncRequest.self, from: received[1].body).writes.map(\.id) == ["n2"])
        #expect(try pool.outbox() == [])
    }

    @Test func aServerThatCannotReadAGzippedPushIsSentItAgainAsItIsAndNothingGzippedForTheRestOfTheRun() async throws {
        let (client, pool) = try client()
        let long = String(repeating: "word ", count: 400)
        StubServer.reset(.http(400, Data()), StubServer.json(200, Fixture.response(head: 1, acked: 1)), StubServer.json(200, Fixture.response(head: 2, acked: 2)))
        try await pool.write { try $0.execute(sql: "INSERT INTO notes (id, title) VALUES ('n1', ?)", arguments: [long]) }
        await client.sync()
        try await pool.write { try $0.execute(sql: "INSERT INTO notes (id, title) VALUES ('n2', ?)", arguments: [long]) }
        await client.sync()

        let received = StubServer.received
        #expect(received.map { $0.headers["Content-Encoding"] } == ["gzip", nil, nil])
        #expect(try JSONDecoder().decode(SyncRequest.self, from: received[1].body).writes.map(\.id) == ["n1"])
        #expect(try JSONDecoder().decode(SyncRequest.self, from: received[2].body).writes.map(\.id) == ["n2"])
        #expect(client.status == .idle)
        #expect(try pool.outbox() == [])
    }

    @Test func aGzippedBodyEndsWithTheChecksumAndLengthOfWhatWentIn() throws {
        let member = try #require(gzipped(Data("hello".utf8)))
        #expect(Array(member.prefix(4)) == [0x1F, 0x8B, 8, 0])
        #expect(Array(member.suffix(8)) == [0x86, 0xA6, 0x10, 0x36, 5, 0, 0, 0])
    }

    @Test func resetEmptiesTheTablesAndTheOutboxUnderANewClient() async throws {
        let (client, pool) = try client()
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', 'a')")
        let before = try pool.strings("SELECT value FROM _meta WHERE key = 'client'")[0]
        try await client.reset()
        #expect(try pool.strings("SELECT id FROM notes") == [])
        #expect(try pool.outbox() == [])
        #expect(try pool.strings("SELECT value FROM _meta WHERE key = 'client'")[0] != before)
        #expect(client.head == 0)
    }

    @Test func a401IsUnauthorizedUntilAnExplicitSyncSucceeds() async throws {
        let (client, _) = try client()
        StubServer.reset(.http(401, Data()), StubServer.json(200, Fixture.response(head: 2)))
        await client.sync()
        #expect(client.status == .unauthorized)
        #expect(client.lastSyncAt == nil)
        await client.sync()
        #expect(StubServer.received.count == 2)
        #expect(client.status == .idle)
    }

    @Test func aSecondSyncWaitsForTheFirst() async throws {
        let (client, _) = try client()
        StubServer.reset(StubServer.json(200, Fixture.response(head: 5)))
        async let first: Void = client.sync()
        async let second: Void = client.sync()
        _ = await (first, second)
        #expect(try Self.requests().map(\.cursor) == [0, 5])
    }

    @Test func anAckAboveTheLargestSeqSentMintsANewClientAndKeepsTheOutbox() async throws {
        let (client, pool) = try client()
        let original = try pool.strings("SELECT value FROM _meta WHERE key = 'client'")[0]
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', 'a')")
        StubServer.reset(StubServer.json(200, Fixture.response(head: 9, acked: 7, rows: [Fixture.note("n2", title: "discarded")])), StubServer.json(200, Fixture.response(head: 10, acked: 1)))
        await client.sync()
        let minted = try pool.strings("SELECT value FROM _meta WHERE key = 'client'")[0]
        #expect(minted != original)
        #expect(try pool.outbox().map(\.seq) == [1])
        #expect(try pool.strings("SELECT id FROM notes") == ["n1"])
        #expect(try pool.int("SELECT value FROM _meta WHERE key = 'cursor'") == 0)
        #expect(client.status == .idle)
        await client.sync()
        #expect(try Self.requests().map(\.client) == [original, minted])
        #expect(try pool.outbox() == [])
    }

    @Test func aMissingTokenIsUnauthorizedWithoutARequest() async throws {
        let (client, _) = try client(token: nil)
        StubServer.reset(.http(200, Data()))
        await client.sync()
        #expect(client.status == .unauthorized)
        #expect(StubServer.received.count == 0)
    }

    @Test func aURLErrorIsOfflineAndA5xxIsFailed() async throws {
        let (client, pool) = try client()
        StubServer.reset(.failure(.notConnectedToInternet), .http(503, Data()), .http(426, Data()))
        await client.sync()
        #expect(client.status == .offline)
        await client.sync()
        #expect(client.status == .failed("HTTP 503"))
        await client.sync()
        #expect(client.status == .failed("HTTP 426"))
        #expect(try pool.int("SELECT value FROM _meta WHERE key = 'cursor'") == 0)
    }

    @Test func aQuota503PersistsRetryAfterAcrossRestartsAndResumesAfterCooldown() async throws {
        let clock = Mutex(Date(timeIntervalSince1970: 1_796_587_200)) // 2026-12-06T20:00:00Z
        let now: @Sendable () -> Date = { clock.withLock { $0 } }

        do {
            let (client, pool) = try client(now: now)
            try pool.sql("INSERT INTO notes (id, title) VALUES ('n1', 'keep')")
            StubServer.reset(
                .http(503, Data(), ["Retry-After": "120", "X-Quota-Tripped": "2026-12-06"])
            )
            await client.sync()
            #expect(StubServer.received.count == 1)
            #expect(client.pausedUntil == Date(timeIntervalSince1970: 1_796_587_320))
            #expect(try pool.outbox().count == 1)

            // Manual sync while paused hits zero network requests.
            await client.sync()
            #expect(StubServer.received.count == 1)
            try pool.close()
        }

        // Cold restart reads persisted not_before from _meta and stays paused.
        let (restarted, pool) = try client(now: now)
        #expect(restarted.pausedUntil == Date(timeIntervalSince1970: 1_796_587_320))
        StubServer.reset(StubServer.json(200, Fixture.response(head: 2, acked: 1, rows: [Fixture.note("n1", title: "keep")])))
        await restarted.sync()
        #expect(StubServer.received.count == 0)

        // Advancing clock past not_before clears cooldown and pushes preserved outbox.
        clock.withLock { $0 = Date(timeIntervalSince1970: 1_796_587_320) }
        await restarted.sync()
        #expect(StubServer.received.count == 1)
        #expect(restarted.pausedUntil == nil)
        #expect(restarted.status == .idle)
        #expect(try pool.outbox() == [])
        #expect(try pool.strings("SELECT value FROM _meta WHERE key = 'not_before'") == [])
    }

    @Test func aMalformedQuotaRetryAfterFallsBackToNextUtcMidnight() async throws {
        let clock = Mutex(Date(timeIntervalSince1970: 1_796_587_200)) // 2026-12-06T20:00:00Z
        let (client, _) = try client(now: { clock.withLock { $0 } })
        StubServer.reset(
            .http(503, Data(), ["Retry-After": "bogus", "X-Quota-Tripped": "2026-12-06"])
        )
        await client.sync()
        #expect(client.pausedUntil == Date(timeIntervalSince1970: 1_796_601_600)) // 2026-12-07T00:00:00Z
    }

    @Test func aPagedSnapshotRunsInOneSyncAndSendsTheOutboxOnlyWithTheFirstPage() async throws {
        let (client, pool) = try client()
        try pool.sql("INSERT INTO notes (id, title) VALUES ('n5', 'MINE')")
        StubServer.reset(
            Self.page(head: 7, acked: 1, [Fixture.note("n1", title: "N1"), Fixture.note("n2", title: "N2")], next: After(table: "notes", id: "n2")),
            Self.page(head: 7, [Fixture.note("n3", title: "N3"), Fixture.note("n4", title: "N4")], next: After(table: "notes", id: "n4")),
            Self.page(head: 7, [Fixture.note("n5", title: "MINE"), Fixture.tag("t1")], next: nil)
        )

        await client.sync()

        #expect(try Self.requests().map { "\($0.cursor) \($0.after?.id ?? "-") \($0.writes.count)" } == ["0 - 1", "0 n2 0", "0 n4 0"])
        #expect(try pool.strings("SELECT id || ':' || title FROM notes ORDER BY id") == ["n1:N1", "n2:N2", "n3:N3", "n4:N4", "n5:MINE"])
        #expect(try pool.strings("SELECT id FROM tags") == ["t1"])
        #expect(try meta(pool) == ["cursor=7"])
        #expect(try pool.outbox() == [])
        #expect(client.head == 7)
        #expect(client.snapshotRows == nil)
        #expect(client.status == .idle)
    }

    @Test func aRestartBetweenPagesResumesFromAfterAndKeepsTheEarlierPages() async throws {
        do {
            let (client, pool) = try client()
            StubServer.reset(
                Self.page(head: 7, [Fixture.note("n1", title: "N1"), Fixture.note("n2", title: "N2")], next: After(table: "notes", id: "n2")),
                Self.page(head: 7, [Fixture.note("n3", title: "N3"), Fixture.note("n4", title: "N4")], next: After(table: "notes", id: "n4")),
                .failure(.networkConnectionLost)
            )
            await client.sync()
            #expect(client.status == .offline)
            #expect(client.snapshotRows == 4)
            #expect(try meta(pool) == [#"after={"id":"n4","table":"notes"}"#, "cursor=0", "snapshot_head=7"])
            try pool.close()
        }
        let (client, pool) = try client()
        try pool.sql("INSERT INTO notes (id, title) VALUES ('mine', 'MINE')")
        #expect(client.snapshotRows == 0)
        StubServer.reset(
            Self.page(head: 8, acked: 1, [Fixture.note("mine", title: "MINE"), Fixture.tag("t1")], next: After(table: "tags", id: "t1")),
            Self.page(head: 8, [Fixture.tag("t2")], next: nil)
        )

        await client.sync()

        #expect(try Self.requests().map { "\($0.cursor) \($0.after?.id ?? "-") \($0.writes.count)" } == ["0 n4 1", "0 t1 0"])
        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["mine", "n1", "n2", "n3", "n4"])
        #expect(try pool.strings("SELECT id FROM tags ORDER BY id") == ["t1", "t2"])
        #expect(try meta(pool) == ["cursor=7"])
        #expect(client.snapshotRows == nil)
        #expect(client.status == .idle)
    }

    @Test func aRefreshRunsItsPagesAndTheDeltaInOneSyncWithoutReportingASnapshot() async throws {
        let (client, pool) = try client()
        StubServer.reset(StubServer.json(200, Fixture.response(head: 4, rows: [Fixture.note("n1", title: "N1"), Fixture.tag("t1")])))
        await client.sync()
        try pool.sql(#"INSERT INTO _meta (key, value) VALUES ('refresh', '{"tables":["tags"]}')"#)
        StubServer.reset(
            StubServer.json(200, Fixture.response(head: 6, snapshot: true, rows: [Fixture.tag("t1")], next: After(table: "tags", id: "t1"), tables: ["tags"])),
            StubServer.json(200, Fixture.response(head: 6, snapshot: true, rows: [Fixture.tag("t2")], tables: ["tags"])),
            StubServer.json(200, Fixture.response(head: 6, rows: [Fixture.note("n2", title: "N2")]))
        )

        await client.sync()

        #expect(try Self.requests().map { "\($0.cursor) \($0.refresh?.tables ?? []) \($0.refresh?.after?.id ?? "-")" } == [#"4 ["tags"] -"#, #"4 ["tags"] t1"#, "4 [] -"])
        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["n1", "n2"])
        #expect(try pool.strings("SELECT id FROM tags ORDER BY id") == ["t1", "t2"])
        #expect(try meta(pool) == ["cursor=6"])
        #expect(client.head == 6)
        #expect(client.snapshotRows == nil)
        #expect(client.status == .idle)
    }

    @Test func aPagedSnapshotEndsOnTheFirstPageHeadSoWritesDuringItArriveWithTheNextDelta() async throws {
        let (client, pool) = try client()
        StubServer.reset(
            Self.page(head: 7, [Fixture.note("n1", title: "N1"), Fixture.note("n2", title: "N2")], next: After(table: "notes", id: "n2")),
            Self.page(head: 8, [Fixture.note("n3", title: "N3")], next: nil),
            StubServer.json(200, Fixture.response(head: 8, rows: [Fixture.note("n1", title: "EDITED")]))
        )

        await client.sync()
        #expect(client.head == 7)
        #expect(try meta(pool) == ["cursor=7"])
        await client.sync()

        #expect(try Self.requests().last?.cursor == 7)
        #expect(try pool.strings("SELECT title FROM notes WHERE id = 'n1'") == ["EDITED"])
        #expect(try meta(pool) == ["cursor=8"])
    }

    @Test nonisolated func aPingResolvesWithAPongThatAnAbortFollows() async throws {
        try await firstAnswer { answer in
            answer(nil)
            answer(NSError(domain: NSPOSIXErrorDomain, code: Int(ECONNABORTED)))
        }
    }

    @Test nonisolated func aPingAnsweredByTwoErrorsThrowsTheFirst() async {
        do {
            try await firstAnswer { answer in
                answer(NSError(domain: NSPOSIXErrorDomain, code: Int(ECONNREFUSED)))
                answer(NSError(domain: NSPOSIXErrorDomain, code: Int(ECONNABORTED)))
            }
            Issue.record("ping resolved")
        } catch {
            #expect((error as NSError).code == Int(ECONNREFUSED))
        }
    }

    @Test func changesOnTheLiveSocketAreAppliedWithoutARequestOnlyWhenTheyStartAtTheCursor() async throws {
        let (client, pool) = try client()
        #expect(client.liveQuery.map(\.name) == ["rev", "client"])
        StubServer.reset(StubServer.json(200, Fixture.response(head: 5, rows: [Fixture.note("n1", title: "a")], space: "space-a")))
        await client.sync()
        #expect(client.liveQuery.map { "\($0.name)=\($0.value ?? "")" }.dropFirst(2) == ["cursor=5", "space=space-a"])

        await client.received(message: LiveMessage(head: 6, from: 5, rows: [Fixture.note("n2", title: "b")], patches: [Fixture.stars("n1", 3)]))?.value
        #expect(StubServer.received.count == 1)
        #expect(try pool.strings("SELECT id || ':' || stars FROM notes ORDER BY id") == ["n1:3", "n2:0"])
        #expect(client.head == 6)
        #expect(!client.hasScheduledSync)

        await client.received(message: LiveMessage(head: 9, from: 8, rows: [Fixture.note("n3", title: "c")]))?.value
        #expect(try pool.strings("SELECT id FROM notes ORDER BY id") == ["n1", "n2"])
        #expect(client.head == 6)
    }

    @Test func aSocketMessageWhoseRowsCannotBeReadIsItsHeadAloneWhichIsPulledFor() {
        let broken = Data(#"{"head":9,"from":8,"rows":[],"patches":[{"table":"notes","id":"n1","values":{"body":{"s":[[1,2],[3]]}}}]}"#.utf8)
        let message = SyncClient.liveMessage(broken)
        #expect(message?.head == 9)
        #expect(message?.from == nil)
        #expect(message?.patches == nil)
        #expect(SyncClient.liveMessage(Data("pong".utf8)) == nil)
    }

    @Test func aLiveGreetingMatchingHeadAndSpaceSkipsPullWhileNewerHeadOrSpacePulls() async throws {
        let (client, _) = try client()
        StubServer.reset(StubServer.json(200, Fixture.response(head: 5, rows: [], space: "space-a")))
        await client.sync()
        #expect(StubServer.received.count == 1)

        // Matching (head, space) greeting cancels the open-sync fallback without scheduling a pull.
        client.socketOpened()
        #expect(client.hasOpenSyncFallback)
        client.received(message: LiveMessage(head: 5, space: "space-a"))
        #expect(!client.hasOpenSyncFallback)
        #expect(!client.hasScheduledSync)

        // LiveMessage decodes both bare `{head}` nudges and `{head, space}` greetings.
        let bare = try JSONDecoder().decode(LiveMessage.self, from: Data(#"{"head":9}"#.utf8))
        #expect(bare.head == 9)
        #expect(bare.space == nil)
        let greeting = try JSONDecoder().decode(LiveMessage.self, from: Data(#"{"head":5,"space":"space-a"}"#.utf8))
        #expect(greeting.head == 5)
        #expect(greeting.space == "space-a")
    }
}

private actor Calls {
    private var count = 0
    func next() -> Int {
        count += 1
        return count
    }
}
