import Foundation
import Testing
@testable import HermesKit

@Test func parserHandlesSplitChunksCommentsAndMultiLineData() {
    var p = SSEParser()
    #expect(p.feed("event: text\ndata: {\"text\":\"Hi") == [])
    let events = p.feed(" there\"}\n\n: keepalive\n\nevent: done\ndata: {\"messageId\":\"m1\",\n" +
                        "data: \"costCents\":3,\"status\":\"stopped\"}\n\nevent: other\ndata: {}\n\n")
    #expect(events == [.text("Hi there"), .done(messageId: "m1", status: "stopped")])
}

@Test func parserHandlesCRLFAndToolAndError() {
    var p = SSEParser()
    let tool = "{\"type\":\"tool\",\"name\":\"spending\",\"label\":\"Spending\",\"input\":{\"n\":2,\"d\":\"x\"}}"
    let raw = "event: tool\r\ndata: \(tool)\r\n\r\nevent: error\r\ndata: {\"code\":\"AI_FAILED\"}\r\n\r\n"
    var events = p.feed(String(raw.prefix(20)))
    events += p.feed(String(raw.dropFirst(20)))
    #expect(events == [.tool(name: "spending", label: "Spending", input: ["n": .number(2), "d": .string("x")]), .error(code: "AI_FAILED")])
}

@Test func oldStreamDefaultsAndUnicodeSurviveEveryScalarBoundary() {
    let raw = "event: tool\r\ndata: {\"name\":\"jobs\"}\r\n\r\nevent: text\ndata: {\"text\":\"💵\"}\n\nevent: done\ndata: {\"messageId\":\"a\"}\n\n"
    var parser = SSEParser()
    let events = raw.unicodeScalars.flatMap { parser.feed(String($0)) }
    #expect(events == [.tool(name: "jobs", label: "jobs", input: [:]), .text("💵"), .done(messageId: "a", status: "done")])
}

@Test func stoppedAndCompletedQuestionsSurviveTheNextSend() {
    var t = streaming()
    t.apply(.text("Synthetic Quill"))
    t.stop()
    t.apply(.error(code: "INTERRUPTED"))
    t.send(text: "Synthetic Wren", clientId: "u2", now: "n")
    t.apply(.done(messageId: "a2", status: "done"))
    t.send(text: "Synthetic Fern", clientId: "u3", now: "n")
    #expect(t.messages.map(\.status) == ["done", "stopped", "done", "done", "done", "streaming"])
}

@Test func retryReplacesOnlyTheFailedPair() {
    var t = streaming()
    t.apply(.done(messageId: "a1", status: "done"))
    t.send(text: "Synthetic Quill", clientId: "u2", now: "n")
    t.fail(code: "NETWORK")
    t.send(text: "Synthetic Quill", clientId: "u2", now: "n")
    #expect(t.messages.map(\.id) == ["u1", "a1", "u2", "u2-answer"])
    #expect(t.isStreaming)
}

private func streaming() -> ChatThread {
    var t = ChatThread(ChatDetail(id: "c", title: "t", messages: []))
    t.send(text: "Q", clientId: "u1", now: "2026-03-15T12:00:00.000Z")
    return t
}

@Test func threadAppliesToolTextDone() {
    var t = streaming()
    #expect(t.isStreaming && t.messages.map(\.role) == ["user", "assistant"])
    t.apply(.tool(name: "spending", label: "Spending · 2026-09", input: ["date": .string("2026-09")]))
    t.apply(.text("A")); t.apply(.text("B"))
    t.apply(.done(messageId: "m9", status: "done"))
    let m = t.messages[1]
    #expect(m.text == "AB" && m.status == "done" && m.id == "m9" && !t.isStreaming)
    #expect(m.tools.map(\.label) == ["Spending · 2026-09"] && m.tools[0].input == ["date": .string("2026-09")])
}

@Test func doneCanBeStopped() {
    var t = streaming()
    t.apply(.text("A")); t.apply(.done(messageId: "m9", status: "stopped"))
    #expect(t.messages[1].status == "stopped" && !t.isStreaming)
}

@Test func stopKeepsPartialText() {
    var t = streaming()
    t.apply(.text("part")); t.stop()
    #expect(t.messages[1].text == "part" && t.messages[1].status == "stopped" && !t.isStreaming)
}

@Test func stopTargetsOnlyTheLocalQuestionOrReopenedAnswer() async throws {
    let transport = FakeTransport(Array(repeating: .success(HTTPResponse(status: 204, body: Data())), count: 2))
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    var t = streaming()
    let local = try #require(t.stopTarget(local: true))
    t.stop()
    t.send(text: "Synthetic Wren", clientId: "u2", now: "n")
    t.messages[3].id = "a2"
    let reopened = try #require(t.stopTarget(local: false))
    try await client.stopChat(id: "c", target: local)
    try await client.stopChat(id: "c", target: reopened)
    #expect(transport.requests.map { $0.url.query } == ["clientId=u1", "messageId=a2"])
}

@Test func stoppedAndUnsentQuestionsSurviveAnEmptyResync() {
    let empty = ChatDetail(id: "c", title: "", messages: [])
    var t = streaming()
    t.stop()
    #expect(!t.canResync(from: empty))
    let saved = ChatDetail(id: "c", title: "Synthetic Moss", messages: t.messages)
    #expect(t.canResync(from: saved))
    t.send(text: "Synthetic Quill", clientId: "u2", now: "n")
    t.fail(code: "NETWORK")
    #expect(!t.canResync(from: saved))
    let secondOnly = ChatDetail(id: "c", title: "Synthetic Quill", messages: Array(t.messages.suffix(2)))
    #expect(t.canResync(from: secondOnly))
}

@Test func resyncNeedsTheRightSendEvenWhenTheQuestionRepeats() throws {
    var messages = try decode(ChatDetail.self, "chat-detail").messages
    func saved(_ clientId: String?) -> ChatDetail {
        messages[0].id = "question-" + (clientId ?? "old")
        messages[1].id = "answer-" + (clientId ?? "old")
        messages[0].clientId = clientId
        messages[1].status = "stopped"
        return ChatDetail(id: "c", title: "", messages: messages)
    }
    let first = saved("u1")
    let text = first.messages[0].text
    var t = ChatThread()
    t.send(text: text, clientId: "u1", now: "n")
    t.stop()
    #expect(t.canResync(from: first))
    t.send(text: text, clientId: "u2", now: "n")
    t.fail(code: "NETWORK")
    #expect(!t.canResync(from: first))
    #expect(!t.canResync(from: saved(nil)))
    #expect(t.canResync(from: saved("u2")))
    var retry = ChatThread()
    retry.send(text: text, clientId: "u2", now: "n")
    retry.fail(code: "INTERRUPTED")
    #expect(!retry.canResync(from: first))
    let later = saved("u3")
    #expect(!retry.canResync(from: ChatDetail(id: "c", title: "", messages: first.messages + later.messages)))
    #expect(retry.canResync(from: ChatDetail(id: "c", title: "", messages: saved("u2").messages + later.messages)))
}

@MainActor @Test func refreshDuringSendCannotEraseRetry() async throws {
    let reads = ChatReads()
    let result = try await reads.load(sending: true, unlocked: { true }, fetch: { _ in "Synthetic Quill" })
    #expect(result == nil)
}

@MainActor @Test func aNewSendPreventsADelayedStopFromFetchingTheChat() async throws {
    struct DelayedStop: HTTPTransport {
        let transport: FakeTransport
        let resend: @MainActor @Sendable () -> Void

        func send(_ request: HTTPRequest) async throws -> HTTPResponse {
            let response = try await transport.send(request)
            if request.method == "POST" { await resend() }
            return response
        }
    }
    for resend in [true, false] {
        let reads = ChatReads()
        let transport = FakeTransport([FakeTransport.json(204, ""), .success(HTTPResponse(status: 200, body: try fixture("chat-detail")))])
        let delayed = DelayedStop(transport: transport) { if resend { reads.sent() } }
        let client = APIClient(baseURL: testBase, token: "t", transport: delayed)
        let stop = reads.stop(stream: nil, request: { try? await client.stopChat(id: "c", target: .clientId("u1")) },
                              reload: { _ = try? await client.chat(id: "c") })
        await stop.value
        #expect(transport.requests.map(\.method) == (resend ? ["POST"] : ["POST", "GET"]))
    }
}

@MainActor @Test func aNewSendInvalidatesARead() async throws {
    let reads = ChatReads()
    let old = try await reads.load(unlocked: { true }, fetch: { _ in
        reads.sent()
        return "Synthetic Wren"
    })
    #expect(old == nil)
    let failed: String? = try await reads.load(unlocked: { true }, fetch: { _ in
        reads.sent()
        throw ClientError.transport("offline")
    })
    #expect(failed == nil)
}

@MainActor @Test func relockingDiscardsAnUnlockedTitleAndLoadFailures() async throws {
    let reads = ChatReads()
    var unlocked = true
    let title = try await reads.load(unlocked: { unlocked }, fetch: { open in
        #expect(open)
        unlocked = false
        return "Synthetic Fern"
    })
    #expect(title == nil)
    let failed: String? = try await reads.load(unlocked: { unlocked }, fetch: { _ in
        unlocked = true
        throw ClientError.transport("offline")
    })
    #expect(failed == nil)
}

@MainActor @Test func reloadAfterRenameWinsOverOldTitlesErrorsAnd404s() async throws {
    let reads = ChatReads()
    for error: ClientError? in [nil, .transport("offline"), .api(status: 404, body: APIErrorBody(code: "NOT_FOUND", message: ""))] {
        let old = try await reads.load(unlocked: { true }, fetch: { _ in
            let current = try await reads.load(unlocked: { true }, fetch: { _ in "Synthetic Moss" })
            #expect(current == "Synthetic Moss")
            if let error { throw error }
            return "Synthetic Fern"
        })
        #expect(old == nil)
    }
}

@Test func errorMarksFailedWithCode() {
    var t = streaming()
    t.apply(.error(code: "AI_FAILED"))
    #expect(t.messages[1].status == "failed" && t.messages[1].errorCode == "AI_FAILED" && !t.isStreaming)
    var u = streaming(); u.fail(code: "NETWORK")
    #expect(u.messages[1].errorCode == "NETWORK")
}

@Test func chatFixturesDecode() throws {
    #expect(try decode(ChatList.self, "chat-list").chats.map(\.id) == ["chat-1"])
    let d = try decode(ChatDetail.self, "chat-detail")
    #expect(d.messages.map(\.clientId) == ["fixture-send", nil])
    #expect(d.messages.count == 2 && d.messages[1].tools[0].name == "spending" && d.messages[1].tools[0].label == "Spending · March 2026")
    #expect(d.messages[1].tools[0].input["period"] == .string("month"))
    #expect(try decode(AiUsage.self, "ai-usage") == AiUsage(month: "2026-03", costCents: 42, backupActive: false, capCents: 10000))
    var old = try #require(JSONSerialization.jsonObject(with: fixture("ai-usage")) as? [String: Any])
    old["capCents"] = nil
    #expect(try JSONDecoder().decode(AiUsage.self, from: JSONSerialization.data(withJSONObject: old)).capCents == nil)
}

@Test func olderServerMessageWithoutErrorCodeDecodes() throws {
    var obj = try #require(JSONSerialization.jsonObject(with: fixture("chat-detail")) as? [String: Any])
    var msgs = try #require(obj["messages"] as? [[String: Any]])
    for i in msgs.indices {
        msgs[i].removeValue(forKey: "errorCode")
        msgs[i].removeValue(forKey: "clientId")
        msgs[i]["tools"] = (msgs[i]["tools"] as? [[String: Any]])?.map { $0.filter { $0.key != "label" } }
    }
    obj["messages"] = msgs
    let d = try JSONDecoder().decode(ChatDetail.self, from: JSONSerialization.data(withJSONObject: obj))
    #expect(d.messages.allSatisfy { $0.errorCode == nil && $0.clientId == nil } && d.messages[1].tools[0].label == nil)
}

@Test func stopRightAfterSendingIsIgnoredUntilTheAnswerStarts() {
    let sent = Date(timeIntervalSince1970: 1000)
    var t = ChatThread()
    t.send(text: "q", clientId: "u1", now: "n")
    #expect(!t.acceptsStop(sentAt: sent, now: sent.addingTimeInterval(1.4)))
    #expect(t.acceptsStop(sentAt: sent, now: sent.addingTimeInterval(1.5)))
    #expect(t.acceptsStop(sentAt: nil, now: sent))
    var tool = t
    tool.apply(.tool(name: "spending", label: "Spending", input: [:]))
    #expect(tool.acceptsStop(sentAt: sent, now: sent.addingTimeInterval(0.2)))
    t.apply(.text("A"))
    #expect(t.acceptsStop(sentAt: sent, now: sent.addingTimeInterval(0.2)))
}

private func chart(_ input: [String: JSONValue], name: String = "show_chart") -> ChatChart? {
    ChatChart(ChatToolUse(name: name, input: input, label: nil))
}

private let points: JSONValue = .array([.object(["label": .string("2026-09"), "value": .number(12345)]),
                                        .object(["label": .string("2026-10"), "value": .number(-50)])])

@Test func chartDecodesValidInput() throws {
    let c = try #require(chart(["kind": .string("line"), "title": .string("Net worth"), "unit": .string("usd_cents"), "points": points]))
    #expect(c.kind == .line && c.title == "Net worth" && c.unit == .usdCents)
    #expect(c.points == [.init(label: "2026-09", value: 12345), .init(label: "2026-10", value: -50)])
    #expect(c.format(12345) == Money.format(12345))
    let dates = try #require(c.dates)
    #expect(Calendar.current.dateComponents([.year, .month, .day], from: dates[1]) == DateComponents(year: 2026, month: 10, day: 1))
}

@Test func chartRejectsInvalidInput() {
    let ok: [String: JSONValue] = ["kind": .string("bar"), "title": .string("T"), "unit": .string("count"), "points": points]
    #expect(chart(ok) != nil)
    #expect(chart(ok, name: "spending") == nil)
    let one: JSONValue = .array([.object(["label": .string("a"), "value": .number(1)])])
    let badPoint: JSONValue = .array([.object(["label": .string("a"), "value": .string("1")]), .object(["label": .string("b"), "value": .number(1)])])
    let longLabel: JSONValue = .array([.object(["label": .string(String(repeating: "x", count: 25)), "value": .number(1)]),
                                       .object(["label": .string("b"), "value": .number(1)])])
    let huge: JSONValue = .array([.object(["label": .string("a"), "value": .number(1e300)]), .object(["label": .string("b"), "value": .number(1)])])
    for (key, value) in [("kind", JSONValue.string("pie")), ("title", .string("")), ("title", .string(String(repeating: "x", count: 61))),
                         ("unit", .string("eur")), ("points", one), ("points", badPoint), ("points", longLabel), ("points", huge),
                         ("points", .array(Array(repeating: .object(["label": .string("a"), "value": .number(1)]), count: 32)))] {
        var input = ok
        input[key] = value
        #expect(chart(input) == nil, "\(key)")
    }
    // the server's strict schema: unknown keys at either level, lengths in UTF-16 units, whole cents
    let extraPoint: JSONValue = .array([.object(["label": .string("a"), "value": .number(1), "color": .string("red")]),
                                        .object(["label": .string("b"), "value": .number(1)])])
    let wideLabel: JSONValue = .array([.object(["label": .string(String(repeating: "💵", count: 13)), "value": .number(1)]),
                                       .object(["label": .string("b"), "value": .number(1)])])
    let halfCent: JSONValue = .array([.object(["label": .string("a"), "value": .number(1.5)]), .object(["label": .string("b"), "value": .number(1)])])
    for input in [ok.merging(["extra": .bool(true)]) { $1 }, ok.merging(["points": extraPoint]) { $1 }, ok.merging(["points": wideLabel]) { $1 },
                  ok.merging(["title": .string(String(repeating: "💵", count: 31))]) { $1 },
                  ok.merging(["unit": .string("usd_cents"), "points": halfCent]) { $1 }] {
        #expect(chart(input) == nil, "\(input)")
    }
    #expect(chart(ok.merging(["points": halfCent]) { $1 }) != nil)
}

@Test func chartFormatsUnitsAndDatesOnlyWhenEveryLabelIsOne() throws {
    let c = try #require(chart(["kind": .string("bar"), "title": .string("T"), "unit": .string("percent"),
                                "points": .array([.object(["label": .string("2026-10-05"), "value": .number(12.5)]),
                                                  .object(["label": .string("Food"), "value": .number(3)])])]))
    #expect(c.dates == nil)
    #expect(c.format(12.5) == (0.125).formatted(.percent.precision(.fractionLength(0...1))))
    let n = try #require(chart(["kind": .string("bar"), "title": .string("T"), "unit": .string("count"), "points": points]))
    #expect(n.format(3) == (3.0).formatted(.number.precision(.fractionLength(0...1))))
    #expect(chart(["kind": .string("bar"), "title": .string("T"), "unit": .string("count"),
                   "points": .array([.object(["label": .string("2026-13"), "value": .number(1)]),
                                     .object(["label": .string("2026-10"), "value": .number(1)])])])?.dates == nil)
}

@Test func chartDatesKeepLeapDaysAndRejectRolledDates() throws {
    for label in ["2028-02-29", "2026-02-29", "2026-04-31", "2026-01-00"] {
        let values: JSONValue = .array([.object(["label": .string(label), "value": .number(-1_000_000_000)]),
                                        .object(["label": .string("2028-03"), "value": .number(0)])])
        let c = try #require(chart(["kind": .string("line"), "title": .string("XA"), "unit": .string("usd_cents"), "points": values]))
        #expect((c.dates != nil) == (label == "2028-02-29"), "\(label)")
    }
}

@Test func dataLineStripsExactlyOneLeadingSpace() {
    #expect(SSEParser.dataValue("data:  x") == " x" && SSEParser.dataValue("data: x") == "x" && SSEParser.dataValue("data:x") == "x")
}

@Test func sendIsIgnoredWhileStreaming() {
    var t = streaming()
    t.send(text: "again", clientId: "u2", now: "n")
    #expect(t.messages.count == 2 && t.isStreaming)
}

@Test func chatEndpoints() async throws {
    let transport = FakeTransport([
        .success(HTTPResponse(status: 201, body: Data(#"{"id":"c2","title":"New chat","createdAt":"a","updatedAt":"b"}"#.utf8))),
        .success(HTTPResponse(status: 204, body: Data())),
        .success(HTTPResponse(status: 204, body: Data())),
    ])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    #expect(try await client.createChat(idempotencyKey: "k1").id == "c2")
    try await client.deleteChat(id: "c2")
    try await client.stopChat(id: "c2")
    let (create, delete, stop) = (transport.requests[0], transport.requests[1], transport.requests[2])
    #expect(create.body == Data("{}".utf8))
    #expect(create.method == "POST" && create.url.path() == "/v1/chats" && create.headers["Idempotency-Key"] == "k1")
    #expect(delete.method == "DELETE" && delete.url.path() == "/v1/chats/c2" && delete.headers["Idempotency-Key"] == nil)
    #expect(stop.method == "POST" && stop.url.path() == "/v1/chats/c2/stop" && stop.body == nil && stop.headers["Idempotency-Key"] == nil)
}

@Test func renameSendsTheTitle() async throws {
    let transport = FakeTransport([.success(HTTPResponse(status: 204, body: Data()))])
    try await APIClient(baseURL: testBase, token: "t", transport: transport).renameChat(id: "c2", title: "Taxes 2026")
    let rename = try #require(transport.requests.first)
    #expect(rename.method == "PATCH" && rename.url.path() == "/v1/chats/c2" && rename.headers["Idempotency-Key"] == nil)
    #expect(rename.body.flatMap { String(data: $0, encoding: .utf8) } == #"{"title":"Taxes 2026"}"#)
}

@Test func renameFitsServerUTF16LimitWithoutSplittingCharacters() async throws {
    let transport = FakeTransport([.success(HTTPResponse(status: 204, body: Data()))])
    let title = "X" + String(repeating: "💵", count: 30)
    try await APIClient(baseURL: testBase, token: "t", transport: transport).renameChat(id: "c", title: title)
    let body = try #require(transport.requests.first?.body)
    #expect(try JSONDecoder().decode([String: String].self, from: body)["title"] == String(title.dropLast()))
}

@Test func titlePrefixKeepsFlagsAndAccentsWhole() {
    let base = String(repeating: "x", count: 58)
    #expect(ChatSummary.titlePrefix(base + "🇺🇸") == base)
    #expect(ChatSummary.titlePrefix(base + "xe\u{301}") == base + "x")
    #expect(ChatSummary.titlePrefix(" " + base + "💵x") == base + "💵")
}

@MainActor @Test func unlockedTitleRefreshKeepsPollingForLegacyAndCurrentQuestionTitles() async throws {
    let base = String(repeating: "x", count: 59)
    let titles = [base + "�", base, "Synthetic Fern"]
    let transport = try FakeTransport(titles.map {
        .success(HTTPResponse(status: 200, body: try JSONEncoder().encode(ChatDetail(id: "c", title: $0, messages: []))))
    })
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    for title in titles {
        let result = await client.chatTitle(id: "c", question: base + "💵", unlocked: { true })
        #expect(result?.title == title)
        #expect(result?.automatic == (title != "Synthetic Fern"))
    }
    #expect(transport.requests.allSatisfy { $0.url.query == "profileUnlocked=1" })
}

@Test func streamRequestCarriesTokenAndAcceptsEventStream() async throws {
    let (url, headers) = try await APIClient(baseURL: testBase, token: "t", transport: FakeTransport([])).streamRequest(path: "/v1/chats/c1/messages")
    #expect(url.path() == "/v1/chats/c1/messages" && headers["Authorization"] == "Bearer t" && headers["Accept"] == "text/event-stream")
}

@Test func creditsExhaustedReadsPlainly() {
    #expect(ClientError.api(status: 402, body: APIErrorBody(code: "AI_CREDITS_EXHAUSTED", message: "x")).message == "AI credits used up for this month")
}

@Test func typingPaceKeepsUpAndFlushesWhenEnded() {
    let frame = 1.0 / 60
    // a small backlog types at the base pace, at least one character a frame
    #expect(TypingPace.pace(shown: 0, received: 10, elapsed: frame, ended: false) == 2)
    #expect(TypingPace.pace(shown: 9, received: 10, elapsed: frame, ended: false) == 10)
    // a large backlog speeds up to clear in about a third of a second, and ended in a tenth
    #expect(TypingPace.pace(shown: 0, received: 1200, elapsed: frame, ended: false) == 61)
    #expect(TypingPace.pace(shown: 0, received: 1200, elapsed: frame, ended: true) == 200)
    // caught up, or text that shrank (a reload), shows what there is
    #expect(TypingPace.pace(shown: 10, received: 10, elapsed: frame, ended: false) == 10)
    #expect(TypingPace.pace(shown: 50, received: 10, elapsed: frame, ended: true) == 10)
    // a long stall never overshoots
    #expect(TypingPace.pace(shown: 0, received: 10, elapsed: 5, ended: false) == 10)
    // a 1,000-character burst is fully shown within about 1.5 s of frames
    var shown = 0, frames = 0
    while shown < 1000 { shown = TypingPace.pace(shown: shown, received: 1000, elapsed: frame, ended: false); frames += 1 }
    #expect(frames <= 90)
}

@Test func typingStopsAtWordEndsAndHoldsAHalfArrivedWord() {
    let frame = 1.0 / 30
    #expect(TypingPace.next(text: "Hello world again", shown: 0, elapsed: frame, ended: false) == 5)
    #expect(TypingPace.next(text: "Hello wor", shown: 5, elapsed: 1, ended: false) == 6)
    #expect(TypingPace.next(text: "Hello wor", shown: 6, elapsed: frame, ended: true) == 9)
    // a run without spaces longer than a word (a link) types through instead of waiting for its end
    let link = "See https://example.com/" + String(repeating: "a", count: 40)
    #expect(TypingPace.next(text: link, shown: 4, elapsed: frame, ended: false) == 11)
    #expect(TypingPace.next(text: link, shown: 4, elapsed: 1, ended: false) == link.count)
}

@Test func typingNeverShowsHalfAnEmphasisOrCodeSpan() {
    let frame = 1.0 / 30
    // closed later on the line: shows through the closer at once
    #expect(TypingPace.next(text: "Say **very big** now", shown: 4, elapsed: frame, ended: false) == 16)
    #expect(TypingPace.next(text: "Run `ls -la` now", shown: 4, elapsed: frame, ended: false) == 12)
    #expect(TypingPace.next(text: "An *odd one* here", shown: 3, elapsed: frame, ended: false) == 12)
    // not closed yet: waits at the opener, and once ended shows it as it is
    #expect(TypingPace.next(text: "Say **very big", shown: 4, elapsed: frame, ended: false) == 4)
    #expect(TypingPace.next(text: "Say **very big", shown: 4, elapsed: frame, ended: true) > 4)
    #expect(TypingPace.next(text: "Run `ls -la", shown: 4, elapsed: frame, ended: false) == 4)
    // a marker cut in half shows whole
    #expect(TypingPace.settle(Array("a **b** c"), 3, complete: false) == 7)
    // a spaced star isn't an opener, and a finished line never waits
    #expect(TypingPace.next(text: "5 * 3 = 15 and more", shown: 0, elapsed: 1, ended: false) == 15)
    #expect(TypingPace.next(text: "a *b\nnext line", shown: 0, elapsed: 1, ended: false) == 10)
}

@Test func typingKeepsClosedSpansWholeWhileFlushingOrOnEarlierLines() {
    for span in ["**Synthetic Quill**", "*Synthetic Wren*", "`Synthetic Moss`"] {
        for (suffix, ended) in [(" next ", true), ("\nnext ", false)] {
            let next = TypingPace.next(text: span + suffix, shown: 0, elapsed: 0.01, ended: ended)
            #expect(next == span.count, "\(span) ended=\(ended)")
        }
    }
}

@Test func typingNeverSplitsASpanAtTheStreamBoundary() {
    for span in ["**Synthetic Quill**", "*Synthetic Wren*", "`Synthetic Moss`", "**Rent was $500\nlast month**", "`Synthetic\nMoss`"] {
        let text = "XA " + span
        for target in 3...text.count {
            let n = TypingPace.settle(Array(text), target, complete: false)
            #expect(n == 3 || n == text.count, "\(text.prefix(n))")
        }
    }
}

@Test func typingHoldsTheHeaderEvenWhenTheFrameEndsInTheSeparator() {
    let header = "Intro\n| XA | XB |\n"
    let table = Array(header + "|---|--")
    for target in 7...table.count {
        #expect(TypingPace.settle(table, target, complete: false) == 6, "target=\(target)")
    }
}

@Test func typingIgnoresMultiplicationInsideEmphasis() {
    let span = "*Save $10 * 12 months*"
    let text = Array(span + " next ")
    for target in [3, 11, 14] {
        #expect(TypingPace.settle(text, target, complete: false) == span.count)
    }
    #expect(TypingPace.settle(Array("*Save $10 * 12 "), 3, complete: false) == 0)
}

@Test func typingKeepsSpansWholeAcrossParagraphLineBreaks() {
    for span in ["**Rent was $500\nlast month**", "*Synthetic\r\nQuill*", "`Synthetic\nMoss`"] {
        for target in 1..<span.count {
            #expect(TypingPace.settle(Array(span + " next "), target, complete: false) == span.count, "target=\(target)")
        }
    }
    #expect(TypingPace.settle(Array("**Rent was $500\n\nnext month** "), 3, complete: false) == 6)
}

@Test func typingClosesOuterEmphasisPastMathAndNestedStars() {
    for span in ["**Save $10*12 months**", "**Save *12 months***", "*Save **12 months***"] {
        for target in 1..<span.count {
            #expect(TypingPace.settle(Array(span + "\nNext "), target, complete: false) == span.count, "\(span) at \(target)")
        }
    }
}

@Test func typingResetsUnmatchedStarsAtEachListItem() {
    for prefix in ["- Visa ****1234\n- ", "- Rent: 12*50 a month\n- ", "- Rent: $10\\*12\n- ", "1. Fee *note\n2. "] {
        let span = "**Food and drink**"
        let target = prefix.count + 3
        let full = Array(prefix + span + " cost $200 more\n")
        #expect(TypingPace.settle(full, target, complete: false) == prefix.count + span.count)
        #expect(TypingPace.settle(Array(prefix + "**Food and dri"), target, complete: false) == prefix.count)
    }
}

@Test func typingHoldsTheCurrentSpanAfterAnUnmatchedStar() {
    for prefix in ["2*rate\n", "*footnote\n"] {
        let partial = Array(prefix + "**Total due no")
        #expect(TypingPace.settle(partial, partial.count, complete: false) == prefix.count)
        for suffix in [" next ", " and **Next is"] {
            let full = Array(prefix + "**Total due now**" + suffix)
            #expect(TypingPace.settle(full, prefix.count + 3, complete: false) == prefix.count + "**Total due now**".count)
        }
    }
}

@Test func typingWaitsForMultilineClosersWhileStreaming() {
    for span in ["**Rent was $500\n", "**Rent was $500\nlast mon", "`Rent was $500\nlast mon"] {
        let text = Array("XA " + span)
        for target in [8, text.count] {
            #expect(TypingPace.settle(text, target, complete: false) == 3)
        }
        #expect(TypingPace.settle(Array(span), span.count, complete: false) == 0)
    }
}

@Test func typingPacesWordsInsideFencedCode() {
    let text = Array("```\nRent due\nNext week\n```\n")
    #expect(TypingPace.settle(text, 5, complete: false) == 8)
    #expect(TypingPace.settle(text, 14, complete: true) == 17)
}

@Test func typingKeepsIndentedTableHeadersAndRowsWhole() {
    for spaces in 1...3 {
        let indent = String(repeating: " ", count: spaces)
        let header = indent + "| XA | XB |\n"
        let table = header + indent + "|---|---|\n"
        #expect(TypingPace.settle(Array(header + indent), 3, complete: false) == 0)
        #expect(TypingPace.settle(Array(header + indent + "|---|--"), 3, complete: false) == 0)
        #expect(TypingPace.settle(Array(table), 3, complete: false) == table.count)
        #expect(TypingPace.settle(Array(table + indent + "| XA "), table.count + 3, complete: false) == table.count)
    }
}

@Test func typingKeepsCRLFTableRowsWhole() {
    let header = "| XA | XB |\r\n|---|---|\r\n"
    #expect(TypingPace.next(text: header + "| Synthetic ", shown: 0, elapsed: 1, ended: false) == header.count)
}

@Test func typingShowsTableRowsWholeAndAHeaderWithItsSeparator() {
    let frame = 1.0 / 30
    let header = "Intro\n| A | B |\n"
    #expect(TypingPace.next(text: header, shown: 6, elapsed: frame, ended: false) == 6)
    #expect(TypingPace.next(text: header + "|---|", shown: 6, elapsed: frame, ended: false) == 6)
    #expect(TypingPace.next(text: header + "|---|---|\n", shown: 6, elapsed: frame, ended: false) == header.count + 10)
    let table = header + "|---|---|\n| x | 1 |\n| y"
    #expect(TypingPace.next(text: table, shown: header.count + 10, elapsed: frame, ended: false) == header.count + 20)
    #expect(TypingPace.next(text: table, shown: header.count + 20, elapsed: 1, ended: false) == header.count + 20)
    #expect(TypingPace.next(text: table, shown: header.count + 20, elapsed: 1, ended: true) == table.count)
    // a line starting with a bar that isn't a table shows once the next line says so
    #expect(TypingPace.next(text: "| not a table\nplain text", shown: 0, elapsed: frame, ended: false) == 14)
}

@Test func typingAMarkdownAnswerNeverStallsOrGoesBack() {
    let answer = "## By category\n\n| Category | Oct |\n|---|--:|\n| SYNTHETIC GROCER | $540 |\n\n- **Groceries** rose, see `total`.\n- 5 * 3 *odd\n\nDone."
    let chars = Array(answer)
    var shown = 0, received = 0, frames = 0
    while shown < chars.count {
        received = min(chars.count, received + 7)
        let next = TypingPace.next(text: String(chars[..<received]), shown: shown, elapsed: 1.0 / 30, ended: received == chars.count)
        #expect(next >= shown)
        shown = next
        frames += 1
        if frames > 200 { break }
    }
    #expect(shown == chars.count)
}

@Test func aProfileAnswerReadWhileLockedDecodesAndMarksTheThread() throws {
    let d = try decode(ChatDetail.self, "chat-detail-profile-locked")
    #expect(d.messages[1].profileLocked == true && d.messages[1].text.isEmpty && ChatThread(d).holdsLockedProfile)
    #expect(try decode(ChatDetail.self, "chat-detail").messages.allSatisfy { $0.profileLocked == nil }, "absent from older servers")
    #expect(!ChatThread(try decode(ChatDetail.self, "chat-detail")).holdsLockedProfile)
}

@Test func chatReadsAndSendsCarryTheProfileUnlock() async throws {
    let detail = try fixture("chat-detail"), list = try fixture("chat-list")
    let transport = FakeTransport([detail, detail, list, list].map { .success(HTTPResponse(status: 200, body: $0)) })
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    _ = try await client.chat(id: "chat-1")
    _ = try await client.chat(id: "chat-1", profileUnlocked: true)
    _ = try await client.chats()
    _ = try await client.chats(profileUnlocked: true)
    #expect(transport.requests.map { $0.url.query } == [nil, "profileUnlocked=1", nil, "profileUnlocked=1"])
    let body = try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(SendChatBody(clientId: "c", text: "Hi", profileUnlocked: true)))
    #expect(body == ["clientId": .string("c"), "text": .string("Hi"), "profileUnlocked": .bool(true)])
}
