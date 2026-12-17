import Foundation
import Testing
@testable import HermesKit

private func row(_ id: String, _ date: String = "2026-03-10", account: String = "a1", category: String? = nil,
                 person: String? = nil, payer: String? = nil, lines: [SplitLine] = []) -> LedgerTransaction {
    LedgerTransaction(id: id, accountId: account, source: "manual", date: date, amountCents: -500,
                      payee: "Synthetic Quill", bankDescription: "SYNTHETIC CARD PAYMENT", merchantName: nil,
                      pending: false, categoryId: category, notes: nil, splitLines: lines, personId: person,
                      paidByPersonId: payer, repaymentDismissed: nil, reconciled: nil, hasReceipt: nil,
                      forgiven: nil, hasHistory: nil, recurring: nil, iou: nil, bankDate: nil, payStub: nil)
}

@Test func olderPageMovesAcrossLeapDayAndKeepsItsPlaceOnRetry() throws {
    let data = Data(#"""
    {"transactions":[{"id":"m","accountId":"a1","source":"manual","amountCents":-500,"date":"2024-02-29",
    "payee":"Synthetic Quill","bankDescription":"SYNTHETIC CARD PAYMENT","pending":false,"splitLines":[]}]}
    """#.utf8)
    let page = try JSONDecoder().decode(TransactionPage.self, from: data)
    var rows = [row("z", "2024-03-01"), row("a", "2024-03-01")] + page.transactions
    let moved = row("m", "2024-03-01")
    rows.refreshTransaction(moved, allLoaded: false)
    #expect(rows.appendingPage(page.transactions) == [row("z", "2024-03-01"), moved, row("a", "2024-03-01")])
}

@Test func appendedPagesKeepExistingRowsAndDropRepeatedIDs() {
    let original = row("a", "2026-03-12")
    let moved = row("a", "2026-03-09")
    let rows = [original].appendingPage([moved, row("b"), row("b"), row("c")])
    #expect(rows.map(\.id) == ["a", "b", "c"])
    #expect(rows.first == original)
    #expect([LedgerTransaction]().appendingPage([original, original]) == [original])
}

@Test func historyPagesDedupeByRowIdentity() {
    let charge = PayeeHistoryRow(transactionId: "a", date: "2026-03-10", name: "Synthetic Quill",
                                shareCents: 500, totalCents: nil, upcoming: false, reimbursed: nil, pending: nil)
    #expect([charge].appendingPage([charge]).count == 1)
}

@Test func activityFiltersMatchAccountCategoryAndEveryPersonLocation() {
    #expect(TransactionQuery().matchesFilters(row("a")))
    #expect(TransactionQuery(accountId: "a1", categoryId: "c1", personId: "p1")
        .matchesFilters(row("a", category: "c1", payer: "p1")))
    #expect(!TransactionQuery(accountId: "a2").matchesFilters(row("a")))
    #expect(!TransactionQuery(categoryId: "c1").matchesFilters(row("a", category: "c2")))
    #expect(!TransactionQuery(personId: "p1").matchesFilters(row("a")))
    #expect(TransactionQuery(personId: "p1").matchesFilters(row("a", person: "p1")))
    let lines = [SplitLine(id: "l1", amountCents: -300, categoryId: "c1", notes: nil, personId: nil, payee: nil),
                 SplitLine(id: "l2", amountCents: -200, categoryId: nil, notes: nil, personId: "p1", payee: nil)]
    let split = row("a", lines: lines)
    #expect(TransactionQuery(categoryId: "c1", personId: "p1").matchesFilters(split))
    #expect(!TransactionQuery(categoryId: "c2", personId: "p1").matchesFilters(split))
    #expect(!TransactionQuery(categoryId: "c1", personId: "p2").matchesFilters(split))
}

@Test func dateEditsReinsertWithinLoadedWindowUsingDescendingIDForTies() {
    var rows = [row("z", "2026-03-12"), row("m", "2026-03-11"), row("a", "2026-03-10")]
    rows.refreshTransaction(row("a", "2026-03-11"), allLoaded: false)
    #expect(rows.map(\.id) == ["z", "m", "a"])
    rows.refreshTransaction(row("a", "2026-03-13"), allLoaded: false)
    #expect(rows.map(\.id) == ["a", "z", "m"])
    rows.refreshTransaction(row("z", "2026-03-11"), allLoaded: false)
    #expect(rows.map(\.id) == ["a", "z", "m"])
    rows.refreshTransaction(row("a", "2026-03-11"), allLoaded: false)
    #expect(rows.map(\.id) == ["z", "m"])
}

@Test func dateEditsBelowOldBoundaryDropWithoutReplacingLoadedPages() {
    var rows = [row("z", "2026-03-12"), row("m", "2026-03-11"), row("a", "2026-03-10")]
    rows.refreshTransaction(row("a", "2026-03-09"), allLoaded: false)
    #expect(rows.map(\.id) == ["z", "m"])
    rows.refreshTransaction(row("z", "2026-03-10"), allLoaded: false)
    #expect(rows.map(\.id) == ["m"])
    rows.refreshTransaction(row("m", "2026-03-10"), allLoaded: false)
    #expect(rows.isEmpty)
    rows.refreshTransaction(row("missing", "2026-03-13"), allLoaded: false)
    #expect(rows.isEmpty)
}

@Test func fullyLoadedDateEditsKeepRowsBelowTheOldBoundaryInSortedOrder() {
    var rows = [row("z", "2026-03-12"), row("m", "2026-03-11"), row("a", "2026-03-10")]
    let oldest = row("a", "2026-03-09")
    rows.refreshTransaction(oldest, allLoaded: true)
    #expect(rows == [row("z", "2026-03-12"), row("m", "2026-03-11"), oldest])
    rows.refreshTransaction(row("z", "2026-03-08"), allLoaded: true)
    #expect(rows.map(\.id) == ["m", "a", "z"])
    rows.refreshTransaction(row("z", "2026-03-11"), allLoaded: true)
    #expect(rows.map(\.id) == ["z", "m", "a"])
}

@Test func fullyLoadedSingleRowSurvivesAnEarlierDateEdit() {
    var rows = [row("a")]
    let edited = row("a", "2026-03-01")
    rows.refreshTransaction(edited, allLoaded: true)
    #expect(rows == [edited])
    rows.refreshTransaction(row("missing"), allLoaded: true)
    #expect(rows == [edited])
}

@Test(arguments: [false, true]) func nonDateEditsReplaceInPlaceIncludingTheLastRow(allLoaded: Bool) {
    var rows = [row("z"), row("a")]
    let edited = row("a", category: "c2")
    rows.refreshTransaction(edited, allLoaded: allLoaded)
    #expect(rows == [row("z"), edited])
    rows.refreshTransaction(row("missing"), allLoaded: allLoaded)
    #expect(rows == [row("z"), edited])
}
