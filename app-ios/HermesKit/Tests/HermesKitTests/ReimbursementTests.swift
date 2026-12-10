import Foundation
import Testing
@testable import HermesKit

@Test func reimbursementFieldsDecode() throws {
    let job = try decode(JobDetail.self, "job")
    #expect(job.reimburserPersonId == "person-1" && job.reimburser?.name == "Synthetic Quill" && job.reimburserNote == nil)
    #expect(job.stubs[1].reimbursementCents == 2500 && job.stubs[0].reimbursementCents == nil)
    let split = try #require(job.reimbursementSplits.first)
    #expect(job.reimbursementSplits.count == 1 && split.payCents == 300000 && split.reimbursementCents == 2500)
    #expect(split.categoryId == "cat-pay" && !split.fromOtherPay && split.id == "stub-3")
    #expect(try JSONDecoder().decode(JobDetail.self, from: JSONEncoder().encode(job)) == job)
    let matches = try decode(PayStubMatches.self, "pay-stub-matches-reimbursement")
    #expect(matches.reimbursementHint == nil && matches.split(for: ["txn-stub-3"])?.stubId == "stub-3")
    #expect(matches.split(for: []) == nil && matches.split(for: ["txn-stub-3", "txn-2"]) == nil)
}

@Test func olderServerWithoutReimbursementsDecodes() throws {
    let stubs = try #require((JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["stubs"] as? [[String: Any]])
    let old = try job(["reimburserPersonId": NSNull(), "reimburser": NSNull(), "reimbursementSplits": NSNull(),
                       "stubs": stubs.map { $0.filter { $0.key != "reimbursementCents" } }])
    #expect(old.reimburserPersonId == nil && old.reimburser == nil && old.reimbursementSplits.isEmpty)
    #expect(old.stubs.allSatisfy { $0.reimbursementCents == nil })
    var matches = try #require(JSONSerialization.jsonObject(with: fixture("pay-stub-matches-reimbursement")) as? [String: Any])
    matches.removeValue(forKey: "reimbursementSplits")
    let oldMatches = try JSONDecoder().decode(PayStubMatches.self, from: JSONSerialization.data(withJSONObject: matches))
    #expect(oldMatches.reimbursementSplits == nil && oldMatches.reimbursementHint == nil && oldMatches.split(for: ["txn-stub-3"]) == nil)
    var read = try #require(JSONSerialization.jsonObject(with: fixture("profile-read-pay-stub")) as? [String: Any])
    guard case .payStub(let draft, _) = try decode(ProfileReadResult.self, "profile-read-pay-stub").draft else { Issue.record("not a stub"); return }
    #expect(draft.reimbursementCents == 0)
    read["draft"] = try #require(read["draft"] as? [String: Any]).filter { $0.key != "reimbursementCents" }
    read.removeValue(forKey: "stubs")
    guard case .payStub(let oldDraft, _) = try JSONDecoder().decode(ProfileReadResult.self, from: JSONSerialization.data(withJSONObject: read)).draft
    else { Issue.record("not a stub"); return }
    #expect(oldDraft.reimbursementCents == nil)
}

@Test func reimburserNoteSaysWhatToDo() throws {
    let none: [String: Any] = ["reimburserPersonId": NSNull(), "reimburser": NSNull()]
    let stubs = try #require((JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["stubs"] as? [[String: Any]])
    func note(_ change: (inout [String: Any]) -> Void) throws -> String? {
        try job(none.merging(["stubs": stubs.map { var stub = $0; change(&stub); return stub }]) { $1 }).reimburserNote
    }
    let pick = "Pick who reimburses you to track this"
    #expect(try note { _ in } == pick, "a stated reimbursement")
    #expect(try note { $0.removeValue(forKey: "reimbursementCents") } == pick, "a stub from before reimbursements: its other pay counts")
    #expect(try note { $0["reimbursementCents"] = 0 } == nil, "other pay stated as no reimbursement")
    #expect(try note { $0.removeValue(forKey: "reimbursementCents"); $0["otherPayCents"] = 0 } == nil)
    #expect(try decode(JobDetail.self, "job").reimburserNote == nil, "a reimburser is set")
    var person = try #require((JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["reimburser"] as? [String: Any])
    person["archived"] = true
    #expect(try job(["reimburser": person]).reimburserNote == "Synthetic Quill is archived: pick someone else")
}

@Test func aHintSaysWhyNoSplitIsOfferedAndAnUnknownOneSaysNothing() throws {
    var json = try #require(JSONSerialization.jsonObject(with: fixture("pay-stub-matches-hint")) as? [String: Any])
    let texts = try ["pick", "archived", "pending", "later"].map { hint in
        json["reimbursementHint"] = hint
        return try JSONDecoder().decode(PayStubMatches.self, from: JSONSerialization.data(withJSONObject: json)).reimbursementHintText
    }
    #expect(texts == ["Pick who reimburses you to track this", "The reimburser is archived: pick someone else on the job.",
                      "Split it from the job once the deposit posts", nil])
    let hint = try decode(PayStubMatches.self, "pay-stub-matches-hint")
    #expect(hint.reimbursementHint == "pick" && hint.reimbursementSplits == nil && hint.split(for: ["txn-stub-3"]) == nil)
    #expect(try decode(PayStubMatches.self, "pay-stub-matches-reimbursement").reimbursementHintText == nil)
}

@Test func balanceTextCoversOwedSettledOverpaid() throws {
    var json = try #require((JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["reimbursementSplits"] as? [[String: Any]])[0]
    let texts = try [3000, 0, -1000].map { cents in
        json["balanceAfterCents"] = cents
        return try JSONDecoder().decode(ReimbursementSplit.self, from: JSONSerialization.data(withJSONObject: json)).balanceText
    }
    #expect(texts == ["Synthetic Quill will owe $30.00", "Synthetic Quill will be settled up", "Synthetic Quill will have overpaid $10.00"])
}

@Test func reimbursementAboveOtherPayIsAProblem() {
    var s = PayStubBody()
    s.otherPayCents = 2500
    s.reimbursementCents = 2501
    #expect(s.balanceProblem == "Reimbursement is more than other pay")
    s.reimbursementCents = 2500
    #expect(s.balanceProblem == nil)
}

@Test func linkSendsTheSplitOnlyWhenAsked() async throws {
    let stub = try JSONSerialization.data(withJSONObject: try #require(
        (JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["stubs"] as? [[String: Any]])[1])
    let transport = FakeTransport(Array(repeating: .success(HTTPResponse(status: 200, body: stub)), count: 3))
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    _ = try await client.linkPayStub(id: "stub-3", transactionIds: ["txn-stub-3"], splitReimbursement: false, idempotencyKey: "k-1")
    _ = try await client.linkPayStub(id: "stub-3", transactionIds: ["txn-stub-3"], splitReimbursement: true, idempotencyKey: "k-2")
    #expect(try await client.splitReimbursement(stubId: "stub-3", idempotencyKey: "k-3").id == "stub-3")
    #expect(transport.requests.prefix(2).map { String(data: $0.body ?? Data(), encoding: .utf8) }
        == [#"{"transactionIds":["txn-stub-3"]}"#, #"{"splitReimbursement":true,"transactionIds":["txn-stub-3"]}"#])
    let last = try #require(transport.requests.last)
    #expect(last.method == "POST" && last.url.path == "/v1/pay-stubs/stub-3/split-reimbursement" && last.headers["Idempotency-Key"] == "k-3")
}

@Test func theReimburserPatchesOnlyWhenChanged() async throws {
    let detail = try job(["reimburserPersonId": NSNull()])
    let reply = HTTPResponse(status: 200, body: try fixture("job"))
    let transport = FakeTransport([.success(reply), .success(reply)])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    var set = detail.job.fields
    set.reimburserPersonId = "person-1"
    _ = try await client.patchJob(id: "job-1", body: set, from: detail.job.fields, idempotencyKey: "k-1")
    _ = try await client.patchJob(id: "job-1", body: detail.job.fields, from: set, idempotencyKey: "k-2")
    #expect(transport.requests.map { String(data: $0.body ?? Data(), encoding: .utf8) }
        == [#"{"reimburserPersonId":"person-1"}"#, #"{"reimburserPersonId":null}"#])
}

/// What a stub save sends for the reimbursement: `typed` is the field (nil: empty), `saved` the stub being edited (nil: a new stub).
private func sent(_ typed: Int?, editing saved: PayStubBody?, also change: (inout PayStubBody) -> Void = { _ in }) async throws -> String? {
    let reply = try JSONSerialization.data(withJSONObject: try #require(
        (JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["stubs"] as? [[String: Any]])[1])
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: reply))])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    var body = saved ?? PayStubBody()
    body.reimbursementCents = typed
    change(&body)
    if let saved {
        _ = try await client.patchPayStub(id: "stub-3", body: body.stated(from: saved), from: saved, idempotencyKey: "k")
    } else {
        _ = try await client.createPayStub(body.stated(from: nil), idempotencyKey: "k")
    }
    return transport.requests.first.flatMap { String(data: $0.body ?? Data(), encoding: .utf8) }
}

@Test func aStubSaveStatesTheReimbursementOnlyWhenNewOrChanged() async throws {
    let stubs = try decode(JobDetail.self, "job").stubs
    let before = stubs[0].fields, with2500 = stubs[1].fields
    #expect(before.reimbursementCents == nil && with2500.reimbursementCents == 2500)
    #expect(try await sent(nil, editing: nil) == #"{"reimbursementCents":0}"#, "a new stub always states it")
    #expect(try await sent(2500, editing: nil) == #"{"reimbursementCents":2500}"#)
    #expect(try await sent(nil, editing: before) { $0.federalCents = 50001 } == #"{"federalCents":50001}"#, "a stub from before stays unstated")
    #expect(try await sent(2500, editing: before) == #"{"reimbursementCents":2500}"#)
    #expect(try await sent(2500, editing: with2500) { $0.federalCents = 50001 } == #"{"federalCents":50001}"#)
    #expect(try await sent(nil, editing: with2500) == #"{"reimbursementCents":0}"#, "cleared: none, not unknown")
    #expect(try await sent(3000, editing: with2500) == #"{"reimbursementCents":3000}"#)
    // Mark as Final: a partial edit of a stub from before sends its one field
    var final = before
    final.kindOrRegular = "final"
    #expect(try await sent(nil, editing: before) { $0 = final } == #"{"kind":"final"}"#)
}

@Test func aRefusedSplitCarriesTheServersMessage() async throws {
    let refusal = #"{"code":"NO_REIMBURSEMENT_SPLIT","message":"the deposit is already split"}"#
    let client = APIClient(baseURL: testBase, token: "t", transport: FakeTransport([FakeTransport.json(409, refusal), FakeTransport.json(409, refusal)]))
    let error = ClientError.api(status: 409, body: APIErrorBody(code: "NO_REIMBURSEMENT_SPLIT", message: "the deposit is already split"))
    await #expect(throws: error) { try await client.splitReimbursement(stubId: "stub-3", idempotencyKey: "k") }
    await #expect(throws: error) { try await client.linkPayStub(id: "stub-3", transactionIds: ["txn-stub-3"], splitReimbursement: true, idempotencyKey: "k") }
    #expect(error.message == "The deposit is already split")
}

@Test func aJobListsTheStubsToSplitByHandAndAnOlderServerListsNone() throws {
    let listed = try job(["reimbursementByHand": ["stub-1"]])
    #expect(listed.reimbursementByHand == ["stub-1"] && listed.stubs.map { listed.reimbursementByHand?.contains($0.id) } == [true, false])
    #expect(try JSONDecoder().decode(JobDetail.self, from: JSONEncoder().encode(listed)) == listed)
    #expect(try decode(JobDetail.self, "job").reimbursementByHand == nil)
}
