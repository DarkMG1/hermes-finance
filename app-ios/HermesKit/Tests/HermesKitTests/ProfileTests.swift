import Foundation
import Testing
@testable import HermesKit

@Test func profileFixturesDecode() throws {
    let profile = try decode(Profile.self, "profile")
    #expect(profile.state == "XA" && profile.hsa == true && profile.note == nil && profile.retirementPct == 6)
    let job = try decode(JobDetail.self, "job")
    #expect(job.employer == "SYNTHETIC EMPLOYER" && job.status == "current" && job.endDate == nil)
    #expect(job.grants.first?.shares == 400 && job.nextVests.map(\.shares) == [100, 25, 25, 25])
    #expect(job.stubs.first?.transactionIds == ["txn-2"] && job.stubs.first?.otherPayCents == 0 && job.forms.first?.kind == "w2")
    let jobless = try decode([PayStub].self, "pay-stubs-unassigned")
    #expect(jobless.map(\.id) == ["stub-2"] && jobless[0].jobId == nil && jobless[0].otherPayCents == 2500 && jobless[0].transactionIds.isEmpty)
    let matches = try decode(PayStubMatches.self, "pay-stub-matches")
    #expect(matches.deposits.first?.id == "txn-2" && matches.suggestions == [["txn-2"]])
    let years = try decode(TaxYears.self, "tax-years")
    #expect(years.years.first?.effectiveRate == 0.0997 && years.years.first?.returns.first?.jurisdiction == "federal")
    let linked = try decode(LedgerTransaction.self, "transaction-pay-stub")
    #expect(linked.payStub?.id == job.stubs.first?.id)
    #expect(try decode(LedgerTransaction.self, "transaction").payStub == nil)
}

@Test func effectiveRateRoundsOnceFromFederalCents() throws {
    func rate(tax: Int, apiRate: Double = 0.1355) throws -> String? {
        let json = """
        {"year":2025,"forms":[],"effectiveRate":\(apiRate),"returns":[
            {"id":"state","jurisdiction":"XA","totalTaxCents":800,"totalIncomeCents":20000},
            {"id":"fed","jurisdiction":"federal","totalTaxCents":\(tax),"totalIncomeCents":20000}
        ]}
        """
        return try JSONDecoder().decode(TaxYears.Year.self, from: Data(json.utf8)).effectiveRateText
    }
    #expect(try rate(tax: 2690, apiRate: 0.1345) == (0.135).formatted(.percent.precision(.fractionLength(1))))
    // 13.545% and 13.55% have the same API rate but display as different tenths.
    #expect(try rate(tax: 2709) == (0.135).formatted(.percent.precision(.fractionLength(1))))
    #expect(try rate(tax: 2710) == (0.136).formatted(.percent.precision(.fractionLength(1))))
}

@Test func olderServerTransactionWithoutPayStubDecodes() throws {
    var json = try #require(JSONSerialization.jsonObject(with: fixture("transaction-pay-stub")) as? [String: Any])
    json.removeValue(forKey: "payStub")
    let old = try JSONDecoder().decode(LedgerTransaction.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(old.payStub == nil)
}

@Test func readDraftsDecodePerKind() throws {
    let ret = try decode(ProfileReadResult.self, "profile-read-tax-return")
    guard case .taxReturn(let r) = ret.draft else { Issue.record("not a tax return"); return }
    #expect(r.year == 2025 && r.jurisdiction == "federal" && r.agiCents == 6_520_000 && ret.uncertain == ["agiCents"])
    // every value read is the saved return's, which fills what the pages don't show; a server before that flag sends none
    #expect(ret.saved)
    #expect(try !decode(ProfileReadResult.self, "profile-read-w4").saved)
    guard case .taxForm(let f) = try decode(ProfileReadResult.self, "profile-read-tax-form").draft else { Issue.record("not a form"); return }
    #expect(f.payer == "SYNTHETIC EMPLOYER" && f.jobId == nil && f.stateWithheldCents == 270_000)
    guard case .payStub(let s, let employer) = try decode(ProfileReadResult.self, "profile-read-pay-stub").draft else { Issue.record("not a stub"); return }
    #expect(s.netCents == 370000 && s.stateCents == nil && employer == "SYNTHETIC EMPLOYER")
    guard case .offer(let j, let grants) = try decode(ProfileReadResult.self, "profile-read-offer").draft else { Issue.record("not an offer"); return }
    #expect(j.employer == "SYNTHETIC EMPLOYER" && j.status == nil && grants.first?.vestMonths == 48)
    // a draft with every field missing still decodes
    let empty = try JSONDecoder().decode(ProfileReadResult.self, from: Data(#"{"kind":"offer","draft":{}}"#.utf8))
    guard case .offer(let e, let none) = empty.draft else { Issue.record("not an offer"); return }
    #expect(e.employer == nil && none.isEmpty && empty.uncertain.isEmpty)
}

@Test func readSendsPagesAsBase64WithALongTimeout() async throws {
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: try fixture("profile-read-tax-form")))])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    let result = try await client.readProfileDocument(kind: .taxForm, pages: [Data([0xff, 0xd8]), Data([0xff, 0xd9])])
    #expect(result.kind == .taxForm)
    let request = try #require(transport.requests.first)
    #expect(request.method == "POST" && request.url.path == "/v1/profile/read" && request.timeout == 120 && request.headers["Idempotency-Key"] == nil)
    let body = try JSONDecoder().decode([String: JSONValue].self, from: try #require(request.body))
    #expect(body == ["kind": .string("tax_form"), "pages": .array([.string("/9g="), .string("/9k=")])])
}

@Test func createsOmitNilAndPatchesSendOnlyWhatChanged() async throws {
    let reply = try fixture("job")
    let transport = FakeTransport([.success(HTTPResponse(status: 201, body: reply)), .success(HTTPResponse(status: 200, body: reply))])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    var job = CreateJobBody()
    job.employer = "SYNTHETIC EMPLOYER"
    job.status = "offered"
    job.note = "Synthetic"
    _ = try await client.createJob(job, idempotencyKey: "k-1")
    var edited = job
    edited.note = nil
    edited.baseCents = 100
    edited.hourlyCents = 3750
    edited.hoursPerWeek = 20
    _ = try await client.patchJob(id: "job-1", body: edited, from: job, idempotencyKey: "k-2")
    let bodies = transport.requests.map { String(data: $0.body ?? Data(), encoding: .utf8) }
    #expect(bodies == [#"{"employer":"SYNTHETIC EMPLOYER","note":"Synthetic","status":"offered"}"#,
                       #"{"baseCents":100,"hourlyCents":3750,"hoursPerWeek":20,"note":null}"#])
    #expect(transport.requests.map(\.method) == ["POST", "PATCH"] && transport.requests.map { $0.headers["Idempotency-Key"] } == ["k-1", "k-2"])
    #expect(transport.requests.last?.url.path == "/v1/jobs/job-1")
}

@Test func linkPayStubSendsTheDepositsAndAnEmptyListToUnlink() async throws {
    let stub = try JSONSerialization.data(withJSONObject: try #require(
        JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])["stubs"].flatMap { ($0 as? [Any])?.first } as Any)
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: stub)), .success(HTTPResponse(status: 200, body: stub))])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    _ = try await client.linkPayStub(id: "stub-1", transactionIds: ["txn-2", "txn-3"], idempotencyKey: "k-1")
    _ = try await client.linkPayStub(id: "stub-1", transactionIds: [], idempotencyKey: "k-2")
    #expect(transport.requests.map { String(data: $0.body ?? Data(), encoding: .utf8) }
        == [#"{"transactionIds":["txn-2","txn-3"]}"#, #"{"transactionIds":[]}"#])
    #expect(transport.requests.map(\.url.path) == ["/v1/pay-stubs/stub-1/link", "/v1/pay-stubs/stub-1/link"])
}

@Test func clearingAPayStubLineOrACliffSendsNull() async throws {
    let replies = try JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any]
    let stub = try JSONSerialization.data(withJSONObject: try #require((replies?["stubs"] as? [Any])?.first))
    let grant = try JSONSerialization.data(withJSONObject: try #require((replies?["grants"] as? [Any])?.first))
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: stub)), .success(HTTPResponse(status: 200, body: grant))])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    let saved = try decode(JobDetail.self, "job")
    var s = saved.stubs[0].fields
    s.federalCents = nil
    s.netCents = 350000
    _ = try await client.patchPayStub(id: "stub-1", body: s, from: saved.stubs[0].fields, idempotencyKey: "k-1")
    var g = saved.grants[0].fields
    g.cliffMonths = nil
    _ = try await client.patchGrant(jobId: "job-1", id: "grant-1", body: g, from: saved.grants[0].fields, idempotencyKey: "k-2")
    let bodies = transport.requests.map { String(data: $0.body ?? Data(), encoding: .utf8) }
    #expect(bodies == [#"{"federalCents":null,"netCents":350000}"#, #"{"cliffMonths":null}"#])
    #expect(transport.requests.map(\.method) == ["PATCH", "PATCH"])
    #expect(transport.requests.map(\.url.path) == ["/v1/pay-stubs/stub-1", "/v1/jobs/job-1/grants/grant-1"])
}

@Test func aMergeEditKeepsWhatIsUnchangedAndSendsNullForWhatWasCleared() async throws {
    let reply = try fixture("profile")
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: reply))])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    let saved = try decode(Profile.self, "profile")
    var edited = saved
    edited.state = nil
    edited.dependents = 2
    _ = try await client.putProfile(edited, from: saved, idempotencyKey: "k-1")
    let body = try JSONDecoder().decode([String: JSONValue].self, from: try #require(transport.requests.first?.body))
    #expect(body["state"] == .null && body["dependents"] == .number(2) && body["filingStatus"] == .string("single") && body["hsa"] == .bool(true))
    #expect(body["note"] == nil, "a field empty before and after is left to the server's merge")
}

@Test func aReadTaxReturnReplacesTheSavedOneSoBlankFieldsGoOutAsNull() async throws {
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: Data(#"{"id":"r","year":2025,"jurisdiction":"federal"}"#.utf8)))])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    var read = TaxReturnBody()
    read.year = 2025
    read.jurisdiction = "federal"
    read.totalTaxCents = 650000
    _ = try await client.putTaxReturn(read, from: nil, idempotencyKey: "k-1")
    let body = try JSONDecoder().decode([String: JSONValue].self, from: try #require(transport.requests.first?.body))
    #expect(body["totalTaxCents"] == .number(650000) && body["year"] == .number(2025))
    #expect(body["capitalGainsCents"] == .null && body["creditsCents"] == .null && body.count == 18, "every field of the return is sent")
}

@Test func aStubBalancesWithinACentCountingOtherPay() {
    var s = PayStubBody()
    #expect(s.imbalanceCents == nil && s.balanceProblem == nil)
    s.grossCents = 400000
    s.federalCents = 50000
    s.otherDeductionsCents = 10000
    s.otherPayCents = 5000
    s.netCents = 345000
    #expect(s.imbalanceCents == 0 && s.balanceProblem == nil)
    s.netCents = 344999
    #expect(s.imbalanceCents == 1 && s.balanceProblem == nil, "a cent off is allowed, as on the server")
    s.netCents = 340000
    #expect(s.imbalanceCents == 5000 && s.balanceProblem?.hasPrefix("Off by $50.00") == true)
    s.netCents = 345000
    s.ytdGrossCents = 399999
    #expect(s.balanceProblem == "Gross year to date is less than gross pay")
}

@Test func hasProfileProbesWithoutLoadingTheProfile() async throws {
    let transport = FakeTransport([FakeTransport.json(200, #"{"ok":true}"#), FakeTransport.json(404, #"{"code":"NOT_FOUND","message":"x"}"#)])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    #expect(try await client.hasProfile())
    #expect(try await !client.hasProfile(), "an older server")
    #expect(transport.requests.map(\.url.path) == ["/v1/profile/exists", "/v1/profile/exists"])
}

@Test func unassignedStubsComeFromTheirOwnRoute() async throws {
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: try fixture("pay-stubs-unassigned")))])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    #expect(try await client.unassignedPayStubs().map(\.id) == ["stub-2"])
    #expect(transport.requests.first?.url.path == "/v1/pay-stubs/unassigned")
}

@Test func aPayStubReadListsEveryStubInThePdfAndAnOlderServerGivesOne() throws {
    let read = try decode(ProfileReadResult.self, "profile-read-pay-stub")
    let dates = read.reads.map { r -> String? in if case .payStub(let s, _) = r.draft { s.payDate } else { nil } }
    #expect(dates == ["2026-03-13", "2026-03-27"] && read.reads.map(\.uncertain) == [["grossCents"], []])
    var json = try #require(JSONSerialization.jsonObject(with: fixture("profile-read-pay-stub")) as? [String: Any])
    json.removeValue(forKey: "stubs")
    let old = try JSONDecoder().decode(ProfileReadResult.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(old.reads.count == 1 && old.reads.first?.uncertain == ["grossCents"])
    #expect(try decode(ProfileReadResult.self, "profile-read-offer").reads.count == 1)
}

@Test func aJobCarriesItsW4AndAnOlderServerHasNone() throws {
    let w4 = try #require(try decode(JobDetail.self, "job").w4)
    #expect(w4.filingStatus == "single" && w4.multipleJobs == false && w4.extraWithholdingCents == 2500 && w4.otherIncomeCents == nil)
    var json = try #require(JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])
    json.removeValue(forKey: "w4")
    #expect(try JSONDecoder().decode(JobDetail.self, from: JSONSerialization.data(withJSONObject: json)).w4 == nil)
    guard case .w4(let read, let employer) = try decode(ProfileReadResult.self, "profile-read-w4").draft else { Issue.record("not a W-4"); return }
    #expect(read.multipleJobs == true && read.signedOn == "2026-01-05" && employer == "SYNTHETIC EMPLOYER")
}

@Test func savingAW4ReplacesTheJobsOne() async throws {
    let reply = try JSONSerialization.data(withJSONObject: try #require((JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["w4"]))
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: reply)), .success(HTTPResponse(status: 200, body: Data(#"{"ok":true}"#.utf8)))])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    var body = W4Body()
    body.filingStatus = "single"
    body.multipleJobs = true
    _ = try await client.putW4(jobId: "job-1", body: body, idempotencyKey: "k-1")
    try await client.deleteW4(jobId: "job-1", idempotencyKey: "k-2")
    #expect(transport.requests.map { String(data: $0.body ?? Data(), encoding: .utf8) } == [#"{"filingStatus":"single","multipleJobs":true}"#, ""])
    #expect(transport.requests.map(\.method) == ["PUT", "DELETE"] && transport.requests.map(\.url.path) == ["/v1/jobs/job-1/w4", "/v1/jobs/job-1/w4"])
}

@Test func aStubAlreadySavedIsMarkedAndAnOlderServersIsNot() throws {
    var json = try #require(JSONSerialization.jsonObject(with: fixture("profile-read-pay-stub")) as? [String: Any])
    var stubs = try #require(json["stubs"] as? [[String: Any]])
    stubs[1]["saved"] = true
    stubs[0].removeValue(forKey: "saved")
    json["stubs"] = stubs
    let read = try JSONDecoder().decode(ProfileReadResult.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(read.reads.map(\.saved) == [false, true] && !read.saved)
}

@Test func aServerMessageShowsAsASentence() {
    #expect(ClientError.api(status: 409, body: APIErrorBody(code: "DUPLICATE_STUB", message: "this pay stub is already saved")).message
        == "This pay stub is already saved")
}

@Test func aJobListsItsStateFormsAndAnOlderServerHasNone() async throws {
    let stateForm = try #require(try decode(JobDetail.self, "job").stateW4s.first)
    #expect(stateForm.state == "XA" && stateForm.allowances == 1 && stateForm.filingStatus == "single" && stateForm.exempt == false)
    var json = try #require(JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])
    json.removeValue(forKey: "stateW4s")
    #expect(try JSONDecoder().decode(JobDetail.self, from: JSONSerialization.data(withJSONObject: json)).stateW4s.isEmpty)
    guard case .stateW4(let read, _) = try decode(ProfileReadResult.self, "profile-read-state-w4").draft else { Issue.record("not a state form"); return }
    #expect(read.state == "XA" && read.allowances == 1)
    let reply = Data(#"{"jobId":"job-1","state":"XA","allowances":2,"updatedAt":"x"}"#.utf8)
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: reply))])
    var body = StateW4Body()
    body.state = "XA"
    body.allowances = 2
    _ = try await APIClient(baseURL: testBase, token: "t", transport: transport).putStateW4(jobId: "job-1", body: body, idempotencyKey: "k")
    #expect(transport.requests.first?.url.path == "/v1/jobs/job-1/state-w4/XA")
    #expect(transport.requests.first.flatMap { String(data: $0.body ?? Data(), encoding: .utf8) } == #"{"allowances":2}"#, "the state goes in the path")
}

@Test func taxFactsDecodeAndAnOlderServerLeavesThemNil() throws {
    let job = try decode(JobDetail.self, "job")
    #expect(job.stubs.first?.state == "XA")
    let years = try decode(TaxYears.self, "tax-years")
    #expect(years.years.first?.returns.first?.claimedAsDependent == false)
    var json = try #require(JSONSerialization.jsonObject(with: fixture("profile")) as? [String: Any])
    json.removeValue(forKey: "fullTimeStudent")
    json.removeValue(forKey: "claimedAsDependent")
    let old = try JSONDecoder().decode(Profile.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(old.fullTimeStudent == nil && old.claimedAsDependent == nil)
}

@Test func stubReviewsInheritOnlyTheDocumentAndAlwaysHaveADraft() throws {
    let json = #"{"kind":"pay_stub","documentId":"quill","recordId":"moss","saved":true,"draft":{},"#
        + #""stubs":[{"draft":{}},{"draft":{},"saved":true,"recordId":"fern","uncertain":["kind"]}]}"#
    let read = try JSONDecoder().decode(ProfileReadResult.self, from: Data(json.utf8))
    #expect(read.reads.map(\.documentId) == ["quill", "quill"])
    #expect(read.reads.map(\.recordId) == [nil, "fern"])
    #expect(read.reads.map(\.saved) == [false, true])
    #expect(read.reads.map(\.uncertain) == [[], ["kind"]])
    for stubs in ["[]", "null"] {
        let old = try JSONDecoder().decode(ProfileReadResult.self, from: Data(#"{"kind":"pay_stub","draft":{},"stubs":\#(stubs)}"#.utf8))
        #expect(old.reads == [old])
    }
}

@Test func keptPatchPreservesNestedLinesZeroAndExplicitClears() throws {
    var original = PayStubBody()
    original.jobId = "quill"
    original.kind = "final"
    var body = original
    body.jobId = nil
    body.stateLines = [StubStateLine(state: "XA", withheldCents: 0, wagesCents: 1_000_000_000)]
    let patch = try edit(body, from: original, keepUnchanged: false)
    #expect(try keeping(patch, nil) == patch)
    #expect(try keeping(patch, "wren") == ["jobId": .null, "documentId": .string("wren"), "state": .string("XA"), "stateCents": .number(0),
        "states": .array([.object(["state": .string("XA"), "withheldCents": .number(0), "wagesCents": .number(1_000_000_000)])])])
}

@Test func readsCarryTheirDocumentAndRecordAndAnOlderServerHasNeither() throws {
    let reread = try decode(ProfileReadResult.self, "document-reread")
    #expect(reread.documentId == "fixture-document" && reread.reads.map(\.recordId) == ["stub-1", nil])
    #expect(reread.reads.map(\.documentId) == ["fixture-document", "fixture-document"])
    #expect(try decode(ProfileReadResult.self, "profile-read-w4").recordId == "job-1")
    #expect(try decode(ProfileReadResult.self, "profile-read-state-w4").recordId == "job-1:XA")
    #expect(try decode(ProfileReadResult.self, "profile-read-offer").recordId == nil)
    var json = try #require(JSONSerialization.jsonObject(with: fixture("document-reread")) as? [String: Any])
    json.removeValue(forKey: "documentId")
    json["stubs"] = try #require(json["stubs"] as? [[String: Any]]).map { var s = $0; s.removeValue(forKey: "recordId"); return s }
    let old = try JSONDecoder().decode(ProfileReadResult.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(old.documentId == nil && old.reads.map(\.recordId) == [nil, nil] && old.reads.map(\.documentId) == [nil, nil])
}

@Test func keptDocumentsListGetPageDeleteAndReread() async throws {
    let list = try fixture("documents")
    let one = try JSONSerialization.data(withJSONObject: try #require((JSONSerialization.jsonObject(with: list) as? [String: [Any]])?["documents"]?.first))
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: list)), .success(HTTPResponse(status: 200, body: one)),
        .success(HTTPResponse(status: 200, body: Data([0xff, 0xd8]))), FakeTransport.json(404, #"{"code":"NOT_FOUND","message":"not found"}"#),
        .success(HTTPResponse(status: 200, body: try fixture("document-reread"))),
        FakeTransport.json(404, #"{"code":"NOT_FOUND","message":"not found"}"#)])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    let docs = try await client.documents(linkedTo: DocumentLink(recordType: .payStub, recordId: "stub-1"))
    #expect(docs.map(\.id) == ["fixture-document"] && docs.first?.kind == .payStub && docs.first?.pageCount == 1)
    #expect(docs.first?.links == [DocumentLink(recordType: .payStub, recordId: "stub-1")])
    #expect(try await client.document(id: "d-1").createdAt == "2026-03-15T12:00:00.000Z")
    #expect(try await client.documentPage(id: "d-1", page: 1) == Data([0xff, 0xd8]))
    try await client.deleteDocument(id: "d-1", idempotencyKey: "k-1") // already gone: done
    #expect(try await client.rereadDocument(id: "d-1").documentId == "fixture-document")
    #expect(try await client.documents().isEmpty, "an older server keeps no documents")
    let r = transport.requests
    #expect(r.map(\.method) == ["GET", "GET", "GET", "DELETE", "POST", "GET"])
    #expect(r.map(\.url.path) == ["/v1/documents", "/v1/documents/d-1", "/v1/documents/d-1/pages/1",
        "/v1/documents/d-1", "/v1/documents/d-1/read", "/v1/documents"])
    #expect(r[0].url.query == "recordType=pay_stub&recordId=stub-1" && r[5].url.query == nil)
    #expect(r[3].headers["Idempotency-Key"] == "k-1" && r[4].headers["Idempotency-Key"] == nil && r[4].timeout == 120 && r[4].body == nil)
}

@Test func savesKeepTheReadsDocument() async throws {
    let stub = try JSONSerialization.data(withJSONObject: try #require(
        (JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["stubs"].flatMap { ($0 as? [Any])?.first }))
    let ok = HTTPResponse(status: 200, body: Data(#"{"jobId":"job-1","state":"XA"}"#.utf8))
    let transport = FakeTransport([.success(HTTPResponse(status: 201, body: stub)), .success(HTTPResponse(status: 200, body: stub)), .success(ok)])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    var body = PayStubBody()
    body.payDate = "2026-03-13"
    _ = try await client.createPayStub(body, documentId: "d-1", idempotencyKey: "k-1")
    _ = try await client.patchPayStub(id: "stub-1", body: body, from: body, documentId: "d-1", idempotencyKey: "k-2")
    var form = StateW4Body()
    form.state = "XA"
    _ = try await client.putStateW4(jobId: "job-1", body: form, documentId: "d-1", idempotencyKey: "k-3")
    #expect(transport.requests.map { String(data: $0.body ?? Data(), encoding: .utf8) }
        == [#"{"documentId":"d-1","payDate":"2026-03-13"}"#, #"{"documentId":"d-1"}"#, #"{"documentId":"d-1"}"#])
}

@Test func saveRetriesOnceWithoutAGoneDocument() async throws {
    let gone = ClientError.api(status: 400, body: APIErrorBody(code: "INVALID_REQUEST", message: "unknown", field: "documentId"))
    var calls: [String] = []
    let saved = try await savingDocument("d-1", key: "k") { doc, key in
        calls.append("\(doc ?? "none") \(key)")
        if doc != nil { throw gone }
        return 1
    }
    #expect(saved == 1 && calls == ["d-1 k", "none k-nodoc"])
    let other = ClientError.api(status: 400, body: APIErrorBody(code: "INVALID_REQUEST", message: "bad", field: "payDate"))
    await #expect(throws: other) { try await savingDocument("d-1", key: "k") { _, _ in throw other } }
    calls = []
    await #expect(throws: gone) { try await savingDocument(nil, key: "k") { _, key in calls.append(key); throw gone } }
    #expect(calls == ["k"], "no document: no retry")
}

@Test func noDocumentLeavesACreateBodyAsIsAndAGoneStateFormDeleteIsDone() async throws {
    let stub = try JSONSerialization.data(withJSONObject: try #require(
        (JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["stubs"].flatMap { ($0 as? [Any])?.first }))
    let transport = FakeTransport([.success(HTTPResponse(status: 201, body: stub)), FakeTransport.json(404, #"{"code":"NOT_FOUND","message":"not found"}"#)])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    var body = PayStubBody()
    body.payDate = "2026-03-13"
    _ = try await client.createPayStub(body, documentId: nil, idempotencyKey: "k-1")
    try await client.deleteStateW4(jobId: "job-1", state: "XA", idempotencyKey: "k-2")
    #expect(String(data: transport.requests[0].body ?? Data(), encoding: .utf8) == #"{"payDate":"2026-03-13"}"#)
    #expect(transport.requests.map(\.method) == ["POST", "DELETE"])
}

@Test func aStubListsItsStateLinesAndAnOlderServerStubReadsAsOne() throws {
    let stub = try decode(JobDetail.self, "job").stubs[0].fields
    #expect(stub.stateLines == [StubStateLine(state: "XA", withheldCents: 10000), StubStateLine(state: "XB", withheldCents: 5000, wagesCents: 300000)])
    var json = try #require((JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["stubs"] as? [[String: Any]])[0]
    json.removeValue(forKey: "states")
    var old = try JSONDecoder().decode(PayStub.self, from: JSONSerialization.data(withJSONObject: json)).fields
    #expect(old.states == nil && old.stateLines == [StubStateLine(state: "XA", withheldCents: 15000)])
    let unchanged = old
    old.stateLines = old.stateLines
    #expect(old == unchanged, "an edit that keeps the line sends nothing new to an older server")
    old.stateLines = [StubStateLine(state: "XA", withheldCents: 9000), StubStateLine(state: "XB", withheldCents: 1000, wagesCents: 50000)]
    #expect(old.state == "XA" && old.stateCents == 10000 && old.states?.count == 2)
}

@Test func aJobsWorkStateIsOptionalFromAnOlderServer() throws {
    var json = try #require(JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])
    #expect(json.keys.contains("state"))
    json.removeValue(forKey: "state")
    #expect(try JSONDecoder().decode(JobDetail.self, from: JSONSerialization.data(withJSONObject: json)).job.fields.state == nil)
}

@Test func onePlainStateLineSavesAsTheLegacyFieldsAndNoLinesClearThem() throws {
    var body = PayStubBody()
    body.stateLines = [StubStateLine(state: "XB", withheldCents: 700)]
    #expect(body.states == nil && body.state == "XB" && body.stateCents == 700)
    let json = try #require(String(data: JSONEncoder().encode(body), encoding: .utf8))
    #expect(!json.contains("states"), "a server before the lines takes it")
    body.stateLines = [StubStateLine(state: "XB", withheldCents: 700, wagesCents: 5000)]
    #expect(body.states?.count == 1)
    body.stateLines = []
    #expect(body.states == nil && body.state == nil && body.stateCents == nil)
    var job = CreateJobBody()
    job.employer = "SYNTHETIC EMPLOYER"
    #expect(try #require(String(data: JSONEncoder().encode(job), encoding: .utf8)).contains("state") == false)
}

@Test func anOlderServerRefusingANewFieldSaysToUpdateTheServer() {
    let refused = ClientError.api(status: 400, body: APIErrorBody(code: "INVALID_REQUEST", message: #"request: Unrecognized key: "states""#))
    #expect(refused.message == "Update the server to save this")
}

@Test func aJobCarriesItsPayScheduleAndFlagsAndAnOlderServerHasNone() throws {
    let job = try decode(JobDetail.self, "job")
    #expect(job.paySchedule == nil && job.payDays == nil && job.proposedPaySchedule == "biweekly" && job.proposedPayDays == nil)
    #expect(job.suggestFinalStubId == nil && !job.stubAfterFinal && job.stubs[0].kind == "regular")
    var json = try #require(JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])
    json["paySchedule"] = "semimonthly"
    json["payDays"] = [15, 31]
    json["proposedPayDays"] = [1, 16]
    json["suggestFinalStubId"] = "stub-1"
    json["stubAfterFinal"] = true
    let full = try JSONDecoder().decode(JobDetail.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(full.paySchedule == "semimonthly" && full.payDays == [15, 31] && full.proposedPayDays == [1, 16])
    #expect(full.suggestFinalStubId == "stub-1" && full.stubAfterFinal)
    #expect(try JSONDecoder().decode(JobDetail.self, from: JSONEncoder().encode(full)) == full)
    for key in ["paySchedule", "payDays", "proposedPaySchedule", "proposedPayDays", "suggestFinalStubId", "stubAfterFinal"] { json.removeValue(forKey: key) }
    var stubs = try #require(json["stubs"] as? [[String: Any]])
    stubs[0].removeValue(forKey: "kind")
    json["stubs"] = stubs
    let old = try JSONDecoder().decode(JobDetail.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(old.paySchedule == nil && old.payDays == nil && old.proposedPaySchedule == nil && old.proposedPayDays == nil)
    #expect(old.suggestFinalStubId == nil && !old.stubAfterFinal && old.stubs[0].kind == nil && old.stubs[0].fields.kindOrRegular == "regular")
}

@Test func aStubKindLeftAloneSendsNothingAndAChangeSendsIt() async throws {
    var json = try #require((JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])?["stubs"] as? [[String: Any]])[0]
    let reply = try JSONSerialization.data(withJSONObject: json)
    json.removeValue(forKey: "kind")
    let old = try JSONDecoder().decode(PayStub.self, from: JSONSerialization.data(withJSONObject: json)).fields
    var s = old
    s.kindOrRegular = "regular"
    #expect(s == old, "an older server is sent nothing new")
    s.kindOrRegular = "final"
    let transport = FakeTransport([.success(HTTPResponse(status: 200, body: reply))])
    _ = try await APIClient(baseURL: testBase, token: "t", transport: transport).patchPayStub(id: "stub-1", body: s, from: old, idempotencyKey: "k")
    #expect(transport.requests.first.flatMap { String(data: $0.body ?? Data(), encoding: .utf8) } == #"{"kind":"final"}"#)
    #expect(PayStubBody.reviewKind(read: nil, saved: "final") == "final" && PayStubBody.reviewKind(read: "bonus", saved: "final") == "bonus")
    #expect(PayStubBody.reviewKind(read: nil, saved: nil) == "regular")
    #expect(try decode([PayStub].self, "pay-stubs-unassigned")[0].kind == "regular")
}

@Test func payDaysReadAndWriteAsText() {
    #expect(PaySchedule.daysText([15, 31]) == "15, last" && PaySchedule.daysText([1, 16]) == "1, 16" && PaySchedule.daysText(nil) == "")
    #expect(PaySchedule.days("15, last") == [15, 31] && PaySchedule.days("Last") == [31] && PaySchedule.days("16 and 1") == [1, 16])
    #expect(PaySchedule.days("0") == nil && PaySchedule.days("32") == nil && PaySchedule.days("1, 2, 3") == nil && PaySchedule.days("soon") == nil)
    #expect(PaySchedule.days("") == nil && PaySchedule.days("1.5") == nil)
    #expect(PaySchedule.label("biweekly") == "Every two weeks" && PaySchedule.label(nil) == nil && PaySchedule.label("daily") == nil)
}

@Test func readDraftsCarryKindAndScheduleAndAnOlderServersHaveNeither() throws {
    guard case .payStub(let s, _) = try decode(ProfileReadResult.self, "profile-read-pay-stub").draft else { Issue.record("not a stub"); return }
    #expect(s.kind == "bonus" && s.paySchedule == "biweekly")
    guard case .offer(let j, _) = try decode(ProfileReadResult.self, "profile-read-offer").draft else { Issue.record("not an offer"); return }
    #expect(j.paySchedule == "semimonthly" && j.payDays == [15, 31])
    // an older server's drafts have none of them
    func stripped(_ name: String) throws -> ProfileDraft {
        var json = try #require(JSONSerialization.jsonObject(with: fixture(name)) as? [String: Any])
        var draft = try #require(json["draft"] as? [String: Any])
        for key in ["kind", "paySchedule", "payDays"] { draft.removeValue(forKey: key) }
        json["draft"] = draft
        json.removeValue(forKey: "stubs")
        return try JSONDecoder().decode(ProfileReadResult.self, from: JSONSerialization.data(withJSONObject: json)).draft
    }
    guard case .payStub(let oldStub, _) = try stripped("profile-read-pay-stub") else { Issue.record("not a stub"); return }
    #expect(oldStub.kind == nil && oldStub.paySchedule == nil && oldStub.kindOrRegular == "regular")
    guard case .offer(let oldJob, _) = try stripped("profile-read-offer") else { Issue.record("not an offer"); return }
    #expect(oldJob.paySchedule == nil && oldJob.payDays == nil)
}

/// The job fixture with these keys set (NSNull removes one).
func job(_ changes: [String: Any]) throws -> JobDetail {
    var json = try #require(JSONSerialization.jsonObject(with: fixture("job")) as? [String: Any])
    for (key, value) in changes { json[key] = value is NSNull ? nil : value }
    return try JSONDecoder().decode(JobDetail.self, from: JSONSerialization.data(withJSONObject: json))
}

@Test func thePayScheduleRowSaysWhatIsStoredProposedOrAssumed() throws {
    let stored = try job(["paySchedule": "semimonthly", "payDays": [1, 16], "proposedPaySchedule": NSNull()])
    #expect(stored.payScheduleText == "Twice a month · 1, 16" && stored.confirmedSchedule == nil && !stored.payDaysUnset)
    let weekly = try job(["paySchedule": "weekly", "proposedPaySchedule": NSNull()])
    #expect(weekly.payScheduleText == "Every week" && weekly.confirmedSchedule == nil && !weekly.payDaysUnset)
    let proposed = try decode(JobDetail.self, "job")
    #expect(proposed.payScheduleText == "Every two weeks: confirm?" && proposed.confirmedSchedule?.paySchedule == "biweekly" && !proposed.payDaysUnset)
    let both = try job(["proposedPaySchedule": "semimonthly", "proposedPayDays": [15, 31]])
    #expect(both.payScheduleText == "Twice a month · 15, last: confirm?" && both.confirmedSchedule?.payDays == [15, 31])
    let daysOnly = try job(["paySchedule": "monthly", "proposedPaySchedule": NSNull(), "proposedPayDays": [31]])
    #expect(daysOnly.payScheduleText == "Every month · last: confirm?" && daysOnly.confirmedSchedule?.payDays == [31] && !daysOnly.payDaysUnset)
    let assumed = try job(["paySchedule": "semimonthly", "proposedPaySchedule": NSNull()])
    #expect(assumed.payScheduleText == "Twice a month · assuming 15, last" && assumed.confirmedSchedule == nil && assumed.payDaysUnset)
    let unset = try job(["paySchedule": "monthly", "proposedPaySchedule": NSNull()])
    #expect(unset.payScheduleText == "Every month · day not set" && unset.confirmedSchedule == nil && unset.payDaysUnset)
    let guess = try job(["proposedPaySchedule": "semimonthly"])
    #expect(guess.payScheduleText == "Twice a month · assuming 15, last: confirm?" && guess.confirmedSchedule?.payDays == nil)
    let old = try job(["proposedPaySchedule": NSNull()])
    #expect(old.payScheduleText == nil && old.confirmedSchedule == nil && !old.payDaysUnset, "an older server: no row")
}

@Test func confirmSendsTheProposedScheduleAndTheDaysOnlyWhenProposed() async throws {
    let reply = HTTPResponse(status: 200, body: try fixture("job"))
    let transport = FakeTransport([.success(reply), .success(reply), .success(reply)])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    for changes: [String: Any] in [[:], ["proposedPaySchedule": "semimonthly", "proposedPayDays": [15, 31]],
                                   ["paySchedule": "semimonthly", "proposedPaySchedule": NSNull(), "proposedPayDays": [15, 31]]] {
        let detail = try job(changes)
        _ = try await client.patchJob(id: "job-1", body: try #require(detail.confirmedSchedule), from: detail.job.fields, idempotencyKey: "k")
    }
    #expect(transport.requests.map { String(data: $0.body ?? Data(), encoding: .utf8) }
        == [#"{"paySchedule":"biweekly"}"#, #"{"payDays":[15,31],"paySchedule":"semimonthly"}"#, #"{"payDays":[15,31]}"#])
}

@Test func typedPayDaysTakeTheProposedScheduleOrAskForOne() {
    let saved = CreateJobBody()
    var typed = saved
    typed.payDays = [15, 31]
    #expect(typed.payDaysProblem(from: saved) == "Pick the pay schedule first")
    let confirmed = typed.scheduled(proposed: "semimonthly")
    #expect(confirmed.paySchedule == "semimonthly" && confirmed.payDaysProblem(from: saved) == nil)
    #expect(typed.scheduled(proposed: nil) == typed && saved.scheduled(proposed: "monthly") == saved, "no days typed: nothing is confirmed")
    #expect(typed.scheduled(proposed: "monthly").payDaysProblem(from: saved) == "Every month has one pay day")
    typed.payDays = [31]
    #expect(typed.scheduled(proposed: "semimonthly").payDaysProblem(from: saved) == "Twice a month has two pay days")
    #expect(typed.scheduled(proposed: "biweekly").payDaysProblem(from: saved) == "Only twice a month and every month have pay days")
    // a changed schedule alone is sent alone and the server clears the old days
    var stored = CreateJobBody()
    stored.paySchedule = "semimonthly"
    stored.payDays = [15, 31]
    var weekly = stored
    weekly.paySchedule = "weekly"
    #expect(weekly.payDaysProblem(from: stored) == nil && weekly.scheduled(proposed: nil) == weekly)
}
