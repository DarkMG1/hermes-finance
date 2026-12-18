import Testing
import Foundation
@testable import HermesKit

private func item(_ id: String, left: Int, total: Int? = nil, date: String = "2026-03-01") -> OpenItem {
    OpenItem(transactionId: id, lineId: nil, date: date, payee: id.uppercased(), totalCents: total ?? left, leftCents: left, hasReceipt: false, paybacks: [])
}

@Test func personDecodesOpenItemsAndHistoryFields() throws {
    let detail = try decode(PersonDetail.self, "person")
    #expect(detail.openItems?.isEmpty == false)
    #expect(detail.history.contains { $0.paidBack?.isEmpty == false })
    #expect(detail.history.contains { $0.leftCents != nil })
}

@Test func personDecodesWithoutIOUFieldsFromOlderServer() throws {
    var json = try #require(JSONSerialization.jsonObject(with: fixture("person")) as? [String: Any])
    json.removeValue(forKey: "openItems")
    json.removeValue(forKey: "owedItems")
    var history = try #require(json["history"] as? [[String: Any]])
    for i in history.indices { history[i].removeValue(forKey: "leftCents"); history[i].removeValue(forKey: "paidBack") }
    json["history"] = history
    let detail = try JSONDecoder().decode(PersonDetail.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(detail.openItems == nil)
    #expect(detail.owedItems == nil)
}

@Test func transactionDecodesIOUAndWithoutItFromOlderServer() throws {
    _ = try decode(LedgerTransaction.self, "transaction")
    let t = try decode(LedgerTransaction.self, "transaction-iou")
    #expect(t.iou != nil)
    var json = try #require(JSONSerialization.jsonObject(with: fixture("transaction-iou")) as? [String: Any])
    json.removeValue(forKey: "iou")
    let old = try JSONDecoder().decode(LedgerTransaction.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(old.iou == nil)
}

@Test func paybackChoicesAndCleanupDecode() throws {
    let choices = try decode(PaybackChoices.self, "payback-choices")
    #expect(choices.linked.map(\.lineId) == ["line-2"])
    #expect(choices.items.contains { $0.lineId == "line-2" })
    #expect(choices.capacityCents == 1000 && choices.cents(payback: 1500) == 1000)
    var json = try #require(JSONSerialization.jsonObject(with: fixture("payback-choices")) as? [String: Any])
    json.removeValue(forKey: "capacityCents")
    let old = try JSONDecoder().decode(PaybackChoices.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(old.capacityCents == nil && old.cents(payback: 1500) == 1500, "an older server's payback is linkable in full")
    let cleanup = try decode(ReimbursementsCleanup.self, "reimbursements-cleanup")
    #expect(cleanup.rows.first?.transaction.id == "txn-10")
    #expect(cleanup.rows.allSatisfy { $0.lineId == nil })
}

@Test func reachableUnticksItemsThePaybackCantReachAndCapsAt200() {
    let items = [item("a", left: 2000, date: "2026-03-01"), item("b", left: 3000, date: "2026-03-02")]
    #expect(PaybackFill.reachable(items, selected: ["a|", "b|"], paybackCents: 2000) == ["a|"])
    #expect(PaybackFill.reachable(items, selected: ["a|", "b|"], paybackCents: 2500) == ["a|", "b|"])
    let many = (0..<250).map { item("i\($0)", left: 1) }
    #expect(PaybackFill.reachable(many, selected: Set(many.map(\.id)), paybackCents: 1000).count == PaybackFill.maxItems)
    #expect(PaybackFill.amounts(many, selected: Set(many.map(\.id)), paybackCents: 1000).count == PaybackFill.maxItems)
}

private func loadResult<T: Sendable>(_ value: T, cached: Bool = false) -> Loaded<T> {
    Loaded(value: value, savedAt: .now, fromCache: cached)
}

@Test func savedRepaymentStaysGoneUntilFreshSuggestionsArrive() throws {
    var state = RepaymentState()
    let rows = try decode([RepaymentSuggestion].self, "people-suggestions")
    state.loaded(loadResult(rows))
    state.finished("txn-5")
    #expect(state.suggestions.isEmpty)
    state.readFailed("Offline")
    state.loaded(loadResult(rows, cached: true))
    #expect(state.suggestions.isEmpty)
    state.loaded(loadResult(rows))
    #expect(state.suggestions.map(\.id) == ["txn-5"])
}

@Test func reopeningIOUsHidesCachedSuggestionsUntilAFreshRead() throws {
    let rows = try decode([RepaymentSuggestion].self, "people-suggestions")
    var reopened = RepaymentState()
    reopened.loaded(loadResult(rows, cached: true))
    #expect(reopened.suggestions.isEmpty)
    #expect(reopened.readError != nil)
    reopened.loaded(loadResult(rows))
    #expect(reopened.suggestions.map(\.id) == ["txn-5"])
    #expect(reopened.readError == nil)
    reopened.loaded(loadResult(rows, cached: true))
    #expect(reopened.suggestions.isEmpty)
}

@Test func freshPeopleWithCachedSuggestionsWarnsAndHidesStaleRepayments() async throws {
    let cache = ResponseCache(directory: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
    defer { cache.clear() }
    let transport = FakeTransport([
        .success(HTTPResponse(status: 200, body: try fixture("people-suggestions"))),
        .success(HTTPResponse(status: 200, body: try fixture("people"))),
        FakeTransport.json(503, "Service unavailable"),
        FakeTransport.json(200, #"{"repaymentAccountId":"a1"}"#)
    ])
    let reader = Reader(client: APIClient(baseURL: testBase, token: "t", transport: transport), cache: cache)
    var state = RepaymentState()
    state.loaded(try await reader.read("/v1/people/suggestions", as: [RepaymentSuggestion].self))
    #expect(!state.suggestions.isEmpty)

    let people = try await reader.read("/v1/people", as: [Person].self)
    let suggestions = try await reader.read("/v1/people/suggestions", as: [RepaymentSuggestion].self)
    let settings = try await reader.read("/v1/people/settings", as: PeopleSettings.self)
    #expect(!people.fromCache && suggestions.fromCache && !settings.fromCache)
    state.loaded(suggestions)
    state.loadedSettings(settings)
    #expect(state.suggestions.isEmpty)
    #expect(state.readError == "Couldn't refresh possible repayments.")
    #expect(state.settingsReadError == nil)
}

@Test func cachedIOUReadsReportRefreshErrorsAndKeepAnUnconfirmedWrite() {
    var state = RepaymentState()
    let attempt = state.begin("settings", choice: "a1")
    state.failed("settings", choice: "a1", attempt: attempt, error: timeout, message: timeout.message)
    state.readFailed("Can't load suggestions")
    state.settingsReadError = "Can't load settings"
    state.loaded(loadResult([], cached: true))
    state.loadedSettings(loadResult(PeopleSettings(repaymentAccountId: "a1"), cached: true))
    #expect(state.readError == "Couldn't refresh possible repayments.")
    #expect(state.settingsReadError == "Couldn't refresh the repayment account.")
    #expect(state.message("settings") != nil)
}

private let timeout = ClientError.transport("Offline")
private let rejection = ClientError.api(status: 400, body: APIErrorBody(code: "INVALID_REQUEST", message: "rejected"))

@Test func repaymentErrorsStayWithTheFailedRowAcrossReadsAndOtherWrites() throws {
    var state = RepaymentState()
    let rows = try decode([RepaymentSuggestion].self, "people-suggestions")
    state.loaded(loadResult(rows))
    let attempt = state.begin("txn-5", choice: "person-1")
    state.failed("txn-5", choice: "person-1", attempt: attempt, error: timeout, message: timeout.message)
    state.finished("txn-6")
    #expect(state.message("txn-5") == "Couldn't confirm. Try again.")
    #expect(state.suggestions.map(\.id) == ["txn-5"])
    state.readFailed("Offline")
    #expect(state.readError == "Offline")
    #expect(state.suggestions.isEmpty)
    let account = state.begin("settings", choice: "a1")
    state.failed("settings", choice: "a1", attempt: account, error: rejection, message: rejection.message)
    state.loaded(loadResult(rows))
    #expect(state.readError == nil)
    #expect(state.message("txn-5") == "Couldn't confirm. Try again.")
    state.loaded(loadResult([], cached: true))
    #expect(state.message("txn-5") != nil)
    state.loaded(loadResult([]))
    #expect(state.message("txn-5") == nil)
    #expect(state.message("settings") == "Rejected")
}

@Test func openingAnotherPickerDoesNotClearRowOrSettingsReadErrors() throws {
    var state = RepaymentState()
    let rows = try decode([RepaymentSuggestion].self, "people-suggestions")
    state.loaded(loadResult(rows))
    state.choicesRead("txn-5", error: "Can't load items")
    state.settingsReadError = "Can't load settings"
    state.choicesRead("txn-6")
    #expect(state.message("txn-5") == "Can't load items")
    #expect(state.settingsReadError == "Can't load settings")
    state.loaded(loadResult(rows))
    #expect(state.message("txn-5") == "Can't load items")
    state.choicesRead("txn-5")
    #expect(state.message("txn-5") == nil)
}

@Test func suggestionsAndSettingsReadErrorsRecoverIndependently() {
    var state = RepaymentState()
    state.readFailed("Can't load suggestions")
    state.settingsReadError = "Can't load settings"
    state.loaded(loadResult([]))
    #expect(state.readError == nil)
    #expect(state.settingsReadError == "Can't load settings")
    state.readFailed("Can't load suggestions")
    #expect(state.readError == "Can't load suggestions")
    #expect(state.settingsReadError == "Can't load settings")
    state.loadedSettings(loadResult(PeopleSettings(repaymentAccountId: nil)))
    #expect(state.settingsReadError == nil)
    #expect(state.readError == "Can't load suggestions")
}

@Test func openingAndCancellingPickerClearsRejectionButKeepsSuggestion() throws {
    var state = RepaymentState()
    state.loaded(loadResult(try decode([RepaymentSuggestion].self, "people-suggestions")))
    let first = state.begin("txn-5", choice: "person-1")
    state.failed("txn-5", choice: "person-1", attempt: first, error: rejection, message: rejection.message)
    #expect(state.message("txn-5") == "Rejected")
    _ = state.begin("txn-5", choice: "person-2")
    state.choicesRead("txn-5")
    state.finished("txn-5", needsPicker: true)
    let refresh = state.cancelPicker("txn-5", writes: WriteGuard())
    #expect(!refresh)
    #expect(state.message("txn-5") == nil)
    #expect(state.suggestions.map(\.id) == ["txn-5"])
}

@Test func closingPickerAfterALostSaveReplyHidesTheOriginalConfirmUntilRefresh() throws {
    var state = RepaymentState()
    let rows = try decode([RepaymentSuggestion].self, "people-suggestions")
    state.loaded(loadResult(rows))
    #expect(state.suggestions.first?.personId == "person-1")
    _ = state.begin("txn-5", choice: "person-2")
    state.finished("txn-5", needsPicker: true)
    var writes = WriteGuard()
    writes.didFail(timeout)
    let refresh = state.cancelPicker("txn-5", writes: writes)
    #expect(refresh)
    #expect(state.suggestions.isEmpty)
    state.loaded(loadResult(rows, cached: true))
    #expect(state.suggestions.isEmpty)
    state.loaded(loadResult(rows))
    #expect(state.suggestions.map(\.id) == ["txn-5"])
}

@Test func paybackChoiceUsesRemainingCapacityAfterAWriteOff() {
    let items = [item("a", left: 100), item("b", left: 200)]
    let partial = PaybackChoices(items: items, linked: [], capacityCents: 200)
    let exhausted = PaybackChoices(items: items, linked: [], capacityCents: 0)
    #expect(partial.hasChoice(payback: 300))
    #expect(!exhausted.hasChoice(payback: 100))
}

@Test func exhaustedPaybackHasNoChoiceEvenWithSeveralOpenItems() {
    let items = [item("a", left: 1), item("b", left: 2)]
    #expect(!PaybackFill.hasChoice(items, paybackCents: 0))
    #expect(PaybackFill.reachable(items, selected: ["a|", "b|"], paybackCents: 0).isEmpty)
}

@Test(arguments: ["settings", "txn-5"])
func repaymentRetryKeyOnlySurvivesConsecutiveAttemptsOnTheSameRow(row: String) {
    var state = RepaymentState()
    let first = state.begin(row, choice: "a")
    state.failed(row, choice: "a", attempt: first, error: timeout, message: timeout.message)
    state.finished("txn-6")
    let retry = state.begin(row, choice: "a")
    #expect(retry.key == first.key)
    state.failed(row, choice: "a", attempt: retry, error: timeout, message: timeout.message)
    let other = state.begin(row, choice: "b")
    #expect(other.key != first.key)
    state.failed(row, choice: "b", attempt: other, error: timeout, message: timeout.message)
    let again = state.begin(row, choice: "a")
    #expect(again.key != first.key)
    state.failed(row, choice: "a", attempt: again, error: rejection, message: rejection.message)
    #expect(state.begin(row, choice: "a").key != again.key)
    let last = state.begin(row, choice: "b")
    state.failed(row, choice: "b", attempt: last, error: timeout, message: timeout.message)
    state.finished(row)
    #expect(state.message(row) == nil)
    #expect(state.begin(row, choice: "b").key != last.key)
}

@Test(arguments: ["a2", ""])
func cachedSettingsCannotReplaceASuccessfulSave(choice: String) {
    let original = PeopleSettings(repaymentAccountId: "a1")
    let saved = PeopleSettings(repaymentAccountId: choice.isEmpty ? nil : choice)
    var state = RepaymentState()
    state.loadedSettings(loadResult(original, cached: true))
    #expect(state.settings == original)
    #expect(state.settingsReadError != nil)
    _ = state.begin("settings", choice: choice)
    state.confirmedSettings(saved)
    state.finished("settings")
    #expect(state.settings == saved)
    #expect(state.settingsReadError == nil)
    state.loadedSettings(loadResult(original, cached: true))
    #expect(state.settings == saved)
    #expect(state.settingsReadError != nil)
    state.loadedSettings(loadResult(original))
    #expect(state.settings == original)
    #expect(state.settingsReadError == nil)
}

@Test(arguments: ["a1", ""])
func onlyAFreshMatchingAccountResolvesAnUncertainSave(choice: String) {
    var state = RepaymentState()
    let account = PeopleSettings(repaymentAccountId: choice.isEmpty ? nil : choice)
    let first = state.begin("settings", choice: choice)
    state.failed("settings", choice: choice, attempt: first, error: timeout, message: timeout.message)
    state.loadedSettings(loadResult(account, cached: true))
    #expect(state.message("settings") != nil)
    state.loadedSettings(loadResult(PeopleSettings(repaymentAccountId: "a2")))
    #expect(state.message("settings") != nil)
    state.loadedSettings(loadResult(account))
    #expect(state.message("settings") == nil)
    #expect(state.begin("settings", choice: choice).key != first.key)
}

@Test func noChoiceForOneItemOrAPaybackThatClearsThemAll() {
    #expect(!PaybackFill.hasChoice([], paybackCents: 100))
    #expect(!PaybackFill.hasChoice([item("a", left: 500)], paybackCents: 100))
    #expect(!PaybackFill.hasChoice([item("a", left: 100), item("b", left: 200)], paybackCents: 300))
    #expect(PaybackFill.hasChoice([item("a", left: 100), item("b", left: 200)], paybackCents: 299))
}

@Test func exactMatchIsPreselectedAndFirst() {
    let items = [item("a", left: 1000), item("b", left: 2500), item("c", left: 2500)]
    #expect(PaybackFill.ordered(items, paybackCents: 2500).map(\.transactionId) == ["b", "a", "c"])
    #expect(PaybackFill.preselected(items, paybackCents: 2500) == ["b|"])
    #expect(PaybackFill.preselected(items, paybackCents: 999).isEmpty)
}

@Test func amountsFillOldestFirstUpToThePaybackLastOnePartial() {
    let items = [item("a", left: 1000, date: "2026-03-01"), item("b", left: 2000, date: "2026-03-02"), item("c", left: 3000, date: "2026-03-03")]
    let filled = PaybackFill.amounts(items, selected: ["c|", "a|", "b|"], paybackCents: 2500)
    #expect(filled == [PaybackItem(transactionId: "a", lineId: nil, amountCents: 1000), PaybackItem(transactionId: "b", lineId: nil, amountCents: 1500)])
}

@Test func splitPaybackKeepsLineIdentityAndIgnoresStaleSelections() {
    let items = ["L1", "L2"].map {
        OpenItem(transactionId: "split", lineId: $0, date: "2024-02-29", payee: "Synthetic Moss",
                 totalCents: 1_000_000_000, leftCents: 7, hasReceipt: false, paybacks: [])
    }
    let selected: Set<String> = ["split|", "split|L2", "split|gone"]
    #expect(PaybackFill.reachable(items, selected: selected, paybackCents: 5) == ["split|L2"])
    #expect(PaybackFill.amounts(items, selected: selected, paybackCents: 5) == [
        PaybackItem(transactionId: "split", lineId: "L2", amountCents: 5)
    ])
    #expect(PaybackFill.amounts(items, selected: selected, paybackCents: -1).isEmpty)
}

@Test func amountsFromTheServerListFillOldestFirstEvenWhenTheExactMatchIsNewest() {
    let items = [item("a", left: 1000, date: "2026-03-01"), item("b", left: 2500, date: "2026-03-02")]
    let filled = PaybackFill.amounts(items, selected: PaybackFill.preselected(items, paybackCents: 2500).union(["a|"]), paybackCents: 2500)
    #expect(filled.map(\.transactionId) == ["a", "b"])
    #expect(filled.map(\.amountCents) == [1000, 1500])
}

@Test func statusLines() {
    func tag(_ amount: Int, _ iou: TransactionIOU?) -> String {
        TransactionLabel.tag(personName: "Synthetic Quill", categoryName: "", amountCents: amount, iou: iou)
    }
    #expect(tag(-6000, TransactionIOU(leftCents: 6000, paidBack: [])) == "Synthetic Quill owes")
    #expect(tag(-6000, TransactionIOU(leftCents: 2000, paidBack: [])) == "Synthetic Quill owes · \(Money.format(2000)) left")
    #expect(tag(-6000, TransactionIOU(leftCents: 0, paidBack: [])) == "Settled with Synthetic Quill")
    let one = [PaidBack(transactionId: "c", lineId: nil, amountCents: 6000, payee: "SYNTHETIC CONCERT")]
    #expect(tag(6000, TransactionIOU(leftCents: nil, paidBack: one)) == "Synthetic Quill repaid · SYNTHETIC CONCERT")
    #expect(tag(6000, TransactionIOU(leftCents: nil, paidBack: one + one)) == "Synthetic Quill repaid · 2 items")
    #expect(tag(6000, TransactionIOU(leftCents: nil, paidBack: [])) == "Synthetic Quill repaid")
    #expect(tag(6000, TransactionIOU(leftCents: nil, paidBack: [PaidBack(transactionId: "c", lineId: nil, amountCents: 6000)])) == "Synthetic Quill repaid")
    let noPayee = [PaidBack(transactionId: "c", lineId: nil, amountCents: 6000, payee: "")]
    #expect(tag(6000, TransactionIOU(leftCents: nil, paidBack: noPayee)) == "Synthetic Quill repaid")
    #expect(tag(6000, nil) == "Synthetic Quill repaid")
}
