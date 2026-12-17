import Foundation
import Testing
@testable import HermesKit
@testable import struct HermesKit.Category

func fixture(_ name: String) throws -> Data {
    let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
    return try Data(contentsOf: url)
}

func decode<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
    try JSONDecoder().decode(T.self, from: fixture(name))
}

func json(_ value: some Encodable) throws -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    return try #require(String(data: encoder.encode(value), encoding: .utf8))
}

@Test func everyFixtureDecodes() throws {
    let health = try decode(Health.self, "health")
    #expect(health.ok && health.dbVersion >= 3)
    let home = try decode(Home.self, "home")
    #expect(home.recent.count == 6 && home.owedToYouCents == 200 && home.youOweCents == 0 && home.repaymentSuggestions == 1)
    #expect(home.reconnect.map(\.institutionName) == ["Synthetic Credit Union"])
    // txn-2 is a paycheck, txn-4 an unsplit charge for someone else, txn-5 only raw bank text
    #expect(home.recent.map(\.hasHistory) == [true, false, true, false, false, true])
    let accounts = try decode([Account].self, "accounts")
    #expect(accounts.count == 3)
    let categories = try decode([Category].self, "categories")
    #expect(categories.contains { $0.isIncome })
    let page = try decode(TransactionPage.self, "transactions-page")
    #expect(page.transactions.count == 2 && page.nextCursor != nil)
    let split = try decode(LedgerTransaction.self, "transaction")
    #expect(split.splitLines.map(\.amountCents) == [-2500, -1500])
    #expect(split.pending && split.source == "manual")
    let spending = try decode(Spending.self, "spending")
    #expect(spending.outCents > 0 && spending.inCents > 0 && spending.netCents == spending.inCents - spending.outCents)
    #expect(split.splitLines.first?.payee == "Synthetic Lamp" && split.splitLines.last?.payee == nil)
    let expenses = try decode(ExpensesPage.self, "expenses")
    #expect(expenses.rows.map(\.name) == ["Synthetic Cafe", "Synthetic Lamp", "Synthetic Market"])
    #expect(expenses.rows[1].isSplit && expenses.rows[1].lineId == "line-1" && !expenses.rows[1].isSplitDifference)
    #expect(Set(expenses.rows.map(\.id)).count == expenses.rows.count)
    let banks = try decode([Bank].self, "banks")
    #expect(banks.contains { $0.status == "login_required" })
    #expect(try decode(SyncStatus.self, "sync-status").items.first?.added == 2)
    #expect(try decode(LinkSession.self, "link-session").sessionId == "fixture-session")
    #expect(try decode(PlaidItems.self, "plaid-items") == PlaidItems(used: 2, limit: 10))
    #expect(try decode(Bank.self, "link-complete").status == "ok")
    #expect(try decode(AppleCardImportResult.self, "apple-card-import").added == 1)
    #expect(try decode(APIErrorBody.self, "error-not-found").code == "NOT_FOUND")
}

@Test func patchBodyEncodesOnlyChangedFieldsAndNullsForClears() throws {
    let body = PatchTransactionBody(categoryId: .set(nil), payee: .set("Synthetic"), notes: .unchanged)
    #expect(try json(body) == #"{"categoryId":null,"payee":"Synthetic"}"#)
}

@Test func splitAndTransactionPatchFieldsStayIdentical() throws {
    let line = PatchSplitLineBody(payee: .set("Synthetic Wren 🪶"), categoryId: .set(nil), personId: .set("p"), notes: .set(nil))
    let row = PatchTransactionBody(categoryId: line.categoryId, payee: line.payee, notes: line.notes, personId: line.personId)
    #expect(!line.isEmpty && !row.isEmpty)
    #expect(try json(line) == json(row))
    #expect(try json(line) == #"{"categoryId":null,"notes":null,"payee":"Synthetic Wren 🪶","personId":"p"}"#)
    #expect(try json(PatchSplitLineBody()) == "{}")
    #expect(PatchTransactionBody().isEmpty)
    #expect(try json(PatchPersonBody(matchText: .set("Synthetic Quill"), archived: false)) == #"{"archived":false,"matchText":"Synthetic Quill"}"#)
    #expect(try JSONDecoder().decode(PeopleSettings.self, from: Data("{}".utf8)).repaymentAccountId == nil)
}

@Test func accountRenameSendsNullToGoBackToTheBankName() throws {
    #expect(try json(PatchAccountBody(name: "Synthetic Card")) == #"{"name":"Synthetic Card"}"#)
    #expect(try json(PatchAccountBody(name: nil)) == #"{"name":null}"#)
}

@Test func splitsBodySendsNullCategoriesAndOmitsEmptyNotes() throws {
    let body = PutSplitsBody(lines: [.init(amountCents: -1245, categoryId: nil, notes: nil), .init(id: "l1", amountCents: -1245, categoryId: "c1", notes: "n")])
    #expect(try json(body) == #"{"lines":[{"amountCents":-1245,"categoryId":null,"payee":null,"personId":null},"#
        + #"{"amountCents":-1245,"categoryId":"c1","id":"l1","notes":"n","payee":null,"personId":null}]}"#)
}

@Test func linkSessionBodyMatchesTheServerUnion() throws {
    #expect(try json(LinkSessionBody.create) == #"{"mode":"create"}"#)
    #expect(try json(LinkSessionBody.update(itemId: "i1")) == #"{"itemId":"i1","mode":"update"}"#)
}

@Test func createBodyOmitsNilOptionals() throws {
    let body = CreateTransactionBody(date: "2026-03-01", amountCents: -500, payee: "Synthetic", categoryId: nil, notes: nil)
    #expect(try json(body) == #"{"amountCents":-500,"date":"2026-03-01","payee":"Synthetic"}"#)
}

@Test func createBodySendsTheWholeRowsPerson() throws {
    let body = CreateTransactionBody(date: "2026-03-01", amountCents: -500, payee: "Synthetic", categoryId: nil, notes: nil, personId: "p1")
    #expect(try json(body) == #"{"amountCents":-500,"date":"2026-03-01","payee":"Synthetic","personId":"p1"}"#)
}

@Test func peopleFixturesDecode() throws {
    let people = try decode([Person].self, "people")
    #expect(people.first?.name == "Synthetic Quill" && people.first?.balanceCents == 200)
    let detail = try decode(PersonDetail.self, "person")
    #expect(detail.person.balanceCents == 200 && detail.history.map(\.kind) == ["forThem", "fromThem", "paidByThem"])
    #expect(detail.history.first?.lineId == "line-2" && detail.history.first?.balanceAfterCents == 200 && detail.history.last?.effectCents == -300)
    let suggestions = try decode([RepaymentSuggestion].self, "people-suggestions")
    #expect(suggestions.map(\.id) == ["txn-5"] && suggestions.first?.personId == "person-1")
    let split = try decode(LedgerTransaction.self, "transaction")
    #expect(split.splitLines.map(\.personId) == [nil, "person-1"] && split.personId == nil)
}

@Test func homeCachedByAnOlderBuildStillDecodes() throws {
    let old = #"{"netWorthCents":1,"recent":[],"reconnect":[]}"#
    let home = try JSONDecoder().decode(Home.self, from: Data(old.utf8))
    #expect(home.owedToYouCents == 0 && home.youOweCents == 0 && home.repaymentSuggestions == 0)
}

@Test func peopleSettingsSendsNullToClear() throws {
    #expect(try json(PeopleSettings(repaymentAccountId: nil)) == #"{"repaymentAccountId":null}"#)
    #expect(try json(PeopleSettings(repaymentAccountId: "a1")) == #"{"repaymentAccountId":"a1"}"#)
}

@Test func personBodiesEncode() throws {
    #expect(try json(PatchTransactionBody(personId: .set("p1"))) == #"{"personId":"p1"}"#)
    #expect(try json(PatchTransactionBody(personId: .set(nil))) == #"{"personId":null}"#)
    #expect(PatchTransactionBody(personId: .set("p1")).isEmpty == false)
    #expect(try json(PatchPersonBody(matchText: .set(nil))) == #"{"matchText":null}"#)
    #expect(try json(PatchPersonBody(name: "Synthetic Quill", archived: true)) == #"{"archived":true,"name":"Synthetic Quill"}"#)
    #expect(try json(CreatePersonBody(name: "Synthetic Quill", matchText: nil)) == #"{"name":"Synthetic Quill"}"#)
    let withPerson = SplitLineBody(amountCents: -500, categoryId: nil, notes: nil, personId: "p1")
    #expect(try json(withPerson) == #"{"amountCents":-500,"categoryId":null,"payee":null,"personId":"p1"}"#)
    #expect(try json(SplitLineBody(amountCents: -500, categoryId: "c", notes: nil)) == #"{"amountCents":-500,"categoryId":"c","payee":null,"personId":null}"#)
}

@Test func archivingOmitsDraftEditsAndSavingCanClearTheMatch() throws {
    #expect(try json(PatchPersonBody(archived: true)) == #"{"archived":true}"#)
    #expect(try json(PatchPersonBody(archived: false)) == #"{"archived":false}"#)
    #expect(try json(PatchPersonBody(name: "Synthetic Fern", matchText: .set(nil))) == #"{"matchText":null,"name":"Synthetic Fern"}"#)
}

@Test func transactionCachedByAnOlderBuildStillDecodes() throws {
    let old = #"{"id":"t","accountId":"a","source":"manual","date":"2026-03-01","amountCents":-100,"payee":"P","bankDescription":"","#
        + #""merchantName":null,"pending":false,"categoryId":null,"notes":null,"splitLines":[]}"#
    let transaction = try JSONDecoder().decode(LedgerTransaction.self, from: Data(old.utf8))
    #expect(transaction.paidByPersonId == nil && transaction.repaymentDismissed == nil && transaction.personId == nil)
}

@Test func sharedCostGivesTheOwnerTheOddCent() {
    #expect(SharedCost.yourShare(totalCents: 10000, justMineCents: 2000) == 6000)
    #expect(SharedCost.yourShare(totalCents: 101, justMineCents: 0) == 51)
    #expect(SharedCost.yourShare(totalCents: 100, justMineCents: 100) == 100)
    #expect(SharedCost.yourShare(totalCents: 0, justMineCents: 0) == nil)
    #expect(SharedCost.yourShare(totalCents: 100, justMineCents: 101) == nil)
    #expect(SharedCost.yourShare(totalCents: 100, justMineCents: -1) == nil)
    #expect(SharedCost.yourShare(totalCents: 10000, justMineCents: 2000, justTheirsCents: 3000) == 4500)
    #expect(SharedCost.yourShare(totalCents: 1000, justMineCents: 0, justTheirsCents: 1000) == 0)
    #expect(SharedCost.yourShare(totalCents: 1000, justMineCents: 600, justTheirsCents: 401) == nil)
    #expect(SharedCost.yourShare(totalCents: 1000, justMineCents: 0, justTheirsCents: -1) == nil)
}

@Test func evenSharesGiveTheOwnerTheOddCents() {
    for total in [1, 2, 99, 100, 101, 10003] { for mine in [0, 1, 7] { for people in [1, 2, 3, 4, 19] {
        guard let shares = SharedCost.evenShares(totalCents: total, justMineCents: mine, people: people) else { continue }
        #expect(shares.reduce(0, +) == total)
        #expect(shares.count == people + 1 && Set(shares.dropFirst()).count == 1)
        if people == 1, let yours = SharedCost.yourShare(totalCents: total, justMineCents: mine) { #expect(shares[0] == yours) }
    } } }
    #expect(SharedCost.evenShares(totalCents: 10000, justMineCents: 2000, people: 1) == [6000, 4000])
    #expect(SharedCost.evenShares(totalCents: 1000, justMineCents: 0, people: 3) == [250, 250, 250, 250])
    #expect(SharedCost.evenShares(totalCents: 1003, justMineCents: 100, people: 3) == [328, 225, 225, 225])
    #expect(SharedCost.evenShares(totalCents: 1001, justMineCents: 0, people: 4) == [201, 200, 200, 200, 200])
    #expect(SharedCost.evenShares(totalCents: 100, justMineCents: 101, people: 1) == nil)
    #expect(SharedCost.evenShares(totalCents: 100, justMineCents: 100, people: 1) == nil)
    #expect(SharedCost.evenShares(totalCents: 3, justMineCents: 0, people: 3) == nil)
    #expect(SharedCost.evenShares(totalCents: -1000, justMineCents: 0, people: 1) == nil)
    #expect(SharedCost.evenShares(totalCents: 100, justMineCents: -1, people: 1) == nil)
    #expect(SharedCost.evenShares(totalCents: 100, justMineCents: 0, people: 0) == nil)
}

@Test func sharedCostLeavesAtLeastOneCentPerPersonAndKeepsTheRemainder() {
    #expect(SharedCost.evenShares(totalCents: 1_000_000_000, justMineCents: 999_999_997, people: 3) == nil)
    #expect(SharedCost.evenShares(totalCents: 1_000_000_000, justMineCents: 999_999_996, people: 3) == [999_999_997, 1, 1, 1])
    #expect(SharedCost.yourShare(totalCents: 1_000_000_000, justMineCents: 1, justTheirsCents: 2) == 500_000_000)
}

@Test func balancePhrases() {
    #expect(Balance.phrase(500) == "Owes you $5.00")
    #expect(Balance.phrase(-1250) == "You owe $12.50")
    #expect(Balance.phrase(0) == "Settled up")
}

@Test func sharedBalanceBodiesEncode() throws {
    #expect(try json(PatchTransactionBody(paidByPersonId: .set("p1"))) == #"{"paidByPersonId":"p1"}"#)
    #expect(try json(PatchTransactionBody(personId: .set(nil), paidByPersonId: .set("p1"))) == #"{"paidByPersonId":"p1","personId":null}"#)
    #expect(try json(PatchTransactionBody(repaymentDismissed: false)) == #"{"repaymentDismissed":false}"#)
    #expect(PatchTransactionBody(repaymentDismissed: false).isEmpty == false)
    #expect(try json(PatchTransactionBody(date: .set("2026-04-01"))) == #"{"date":"2026-04-01"}"#)
    #expect(PatchTransactionBody(date: .set("2026-04-01")).isEmpty == false)
    #expect(try json(PatchTransactionBody(date: .set(nil))) == #"{"date":null}"#)
    let paid = CreateTransactionBody(date: "2026-03-03", amountCents: -6000, payee: "M", categoryId: nil, notes: nil, paidByPersonId: "p1")
    #expect(try json(paid) == #"{"amountCents":-6000,"date":"2026-03-03","paidByPersonId":"p1","payee":"M"}"#)
}

@Test func createBodyCarriesSplitLines() throws {
    let body = CreateTransactionBody(date: "2026-03-05", amountCents: -4000, payee: "Synthetic Cash", categoryId: nil, notes: nil,
                                     splitLines: [SplitLineBody(amountCents: -2000, categoryId: "c1", notes: nil),
                                                  SplitLineBody(amountCents: -2000, categoryId: nil, notes: nil, personId: "p1")])
    #expect(try json(body) == #"{"amountCents":-4000,"date":"2026-03-05","payee":"Synthetic Cash","splitLines":"#
        + #"[{"amountCents":-2000,"categoryId":"c1","payee":null,"personId":null},{"amountCents":-2000,"categoryId":null,"payee":null,"personId":"p1"}]}"#)
}

@Test func spendingFromAnOlderServerDecodesOutFromTotal() throws {
    let data = Data(#"{"from":"2026-03-01","toExclusive":"2026-04-01","totalCents":700,"categories":[]}"#.utf8)
    let spending = try JSONDecoder().decode(Spending.self, from: data)
    #expect(spending.outCents == 700 && spending.inCents == 0 && spending.netCents == -700)
}

@Test func splitLineBodiesEncodeNames() throws {
    #expect(try json(SplitLineBody(amountCents: -500, categoryId: nil, notes: nil, payee: "Synthetic Lamp"))
        == #"{"amountCents":-500,"categoryId":null,"payee":"Synthetic Lamp","personId":null}"#)
    #expect(try json(SplitLineBody(amountCents: -500, categoryId: "c", notes: nil)) == #"{"amountCents":-500,"categoryId":"c","payee":null,"personId":null}"#)
    #expect(try json(PatchSplitLineBody(payee: .set(nil))) == #"{"payee":null}"#)
    #expect(try json(PatchSplitLineBody(categoryId: .set("c"), notes: .set("n"))) == #"{"categoryId":"c","notes":"n"}"#)
    #expect(PatchSplitLineBody().isEmpty && !PatchSplitLineBody(personId: .set("p")).isEmpty)
}

@Test func netWorthDecodesAndComputesPercent() throws {
    let history = try decode(NetWorthHistory.self, "net-worth")
    #expect(history.points.map(\.date) == ["2026-03-10", "2026-03-11", "2026-03-12", "2026-03-13", "2026-03-14", "2026-03-15"])
    #expect(history.currentCents == 245800 && history.changeCents == 149550)
    #expect(history.estimatedThrough == "2026-03-13")
    #expect(abs((history.changePercent ?? 0) - 149550.0 / 96250.0) < 0.000001)
    let body = #"{"points":[{"date":"2026-03-14","netWorthCents":0},{"date":"2026-03-15","netWorthCents":500}],"#
        + #""currentCents":500,"changeCents":500,"estimatedThrough":null}"#
    let fromZero = try JSONDecoder().decode(NetWorthHistory.self, from: Data(body.utf8))
    #expect(fromZero.changePercent == nil)
    #expect(fromZero.estimatedThrough == nil)
}

@Test func netWorthRangeQuery() {
    #expect(NetWorthRange.allCases.map(\.rawValue) == ["1m", "3m", "1y", "all"])
    #expect(NetWorthRange.allCases.map(\.title) == ["1M", "3M", "1Y", "All"])
    #expect(NetWorthRange.quarter.queryItems == [URLQueryItem(name: "range", value: "3m")])
}

@Test func historyExclusionsDecodeAndAreOptionalForOlderServers() throws {
    let history = try decode(NetWorthHistory.self, "investments-history-excluded")
    #expect(history.excluded?.through == "2026-03-12")
    #expect(history.excluded?.positions == 1)
    var old = try #require(JSONSerialization.jsonObject(with: fixture("investments-history-excluded")) as? [String: Any])
    old["excluded"] = nil
    let decoded = try JSONDecoder().decode(NetWorthHistory.self, from: JSONSerialization.data(withJSONObject: old))
    #expect(decoded.excluded == nil)
    #expect(decoded.points == history.points && decoded.currentCents == history.currentCents)
    #expect(decoded.changeCents == history.changeCents && decoded.estimatedThrough == history.estimatedThrough)
}

@Test func investmentsDecode() throws {
    let investments = try decode(Investments.self, "investments")
    #expect(investments.totalCents == 200000 && investments.costBasisCents == 180000 && investments.gainCents == 20000)
    #expect(investments.holdings.map(\.key) == ["SYNA", "_cash"])
    let fund = try #require(investments.holdings.first)
    #expect(fund.quantity == 3 && fund.priceCents == 50000 && fund.gainCents == 20000)
    #expect(fund.accounts.map(\.accountId) == ["acct-brokerage", "acct-retirement"])
    #expect(abs((fund.gainPercent ?? 0) - 20000.0 / 130000.0) < 0.000001)
    #expect(investments.holdings[1].priceCents == nil && investments.holdings[1].ticker == nil && investments.holdings[1].isCash && !fund.isCash)
    #expect(abs((investments.gainPercent ?? 0) - 20000.0 / 180000.0) < 0.000001)
    #expect(fund.historyQuery == [URLQueryItem(name: "key", value: "SYNA")])
    let history = try decode(NetWorthHistory.self, "investments-history")
    #expect(history.points.map(\.netWorthCents) == [190000, 200000])
    let holding = try decode(NetWorthHistory.self, "holding-history")
    #expect(holding.changeCents == 7000 && holding.estimatedThrough == nil)
}

@Test func investmentFilterQuery() throws {
    #expect(InvestmentFilter.queryItems([]).isEmpty)
    #expect(InvestmentFilter.queryItems(["b", "a"]) == [URLQueryItem(name: "accountIds", value: "a,b")])
    let estimated = try decode(NetWorthHistory.self, "holding-history-estimated")
    #expect(estimated.estimatedThrough != nil)
    #expect(estimated.points.count >= 3)
}

@Test func reconcileFixturesDecode() throws {
    let list = try decode(ReconcileList.self, "reconcile")
    #expect(list.month == "2026-03" && list.total == 2 && list.open == 2 && list.transactions.map(\.id) == ["txn-6", "txn-1"])
    #expect(list.transactions.first?.reconciled == false && list.transactions.first?.hasReceipt == false)
    let months = try decode(ReconcileMonths.self, "reconcile-months")
    #expect(months.months == [ReconcileSummary(month: "2026-03", open: 2)])
    #expect(try decode(Home.self, "home").toReconcile == nil)
}

@Test func transactionWithoutReconcileFieldsStillDecodes() throws {
    let split = try JSONSerialization.jsonObject(with: fixture("transaction")) as? [String: Any]
    var old = try #require(split)
    old["reconciled"] = nil
    old["hasReceipt"] = nil
    old["hasHistory"] = nil
    old["bankDate"] = nil
    let decoded = try JSONDecoder().decode(LedgerTransaction.self, from: JSONSerialization.data(withJSONObject: old))
    #expect(decoded.reconciled == nil && decoded.hasReceipt == nil && decoded.hasHistory == nil && decoded.bankDate == nil)
    old["bankDate"] = "2026-03-09"
    #expect(try JSONDecoder().decode(LedgerTransaction.self, from: JSONSerialization.data(withJSONObject: old)).bankDate == "2026-03-09")
}

@Test func ownerDatesRunFrom2000ToAYearAfterToday() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try #require(TimeZone(identifier: "America/New_York"))
    let today = try #require(calendar.date(from: DateComponents(year: 2026, month: 3, day: 15, hour: 9)))
    let range = DateBounds.range(today: today, calendar: calendar)
    #expect(calendar.dateComponents([.year, .month, .day], from: range.lowerBound) == DateComponents(year: 2000, month: 1, day: 1))
    #expect(calendar.dateComponents([.year, .month, .day], from: range.upperBound) == DateComponents(year: 2027, month: 3, day: 15))
}

@Test func ownerDateBoundsDefaultToTheGregorianCalendarInTheLocalTimeZone() {
    var gregorian = Calendar(identifier: .gregorian)
    gregorian.timeZone = .current
    #expect(DateBounds.range().lowerBound == gregorian.date(from: DateComponents(year: 2000, month: 1, day: 1)))
}

@Test func reconcileMonthTitles() {
    #expect(ReconcileMonth.title("2026-09") == "September 2026")
    #expect(ReconcileMonth.current(today: "2026-10-12") == "2026-10")
}
