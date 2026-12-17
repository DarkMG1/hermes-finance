import Foundation
import Testing
@testable import HermesKit

@Test func onlyNewestRefreshCanInstallDataOrErrors() {
    var generation = OpenGeneration()
    let beforeEdit = generation.next()
    let afterEdit = generation.next()
    #expect(generation.accepts(afterEdit, presented: false))
    #expect(!generation.accepts(beforeEdit, presented: false))
}

@Test func successfulReloadDoesNotEraseARepaymentFailure() {
    var errors = RequestErrors()
    errors.write = "Couldn't confirm. Try again."
    errors.read = "Offline"
    errors.read = nil
    #expect(errors.message == "Couldn't confirm. Try again.")
    errors.write = nil // next action starts
    #expect(errors.message == nil)
    errors.read = "Offline"
    #expect(errors.message == "Offline")
}

@Test func reconcileReadDuringPendingCheckCannotRestoreCheckedRow() throws {
    let list = try JSONDecoder().decode(ReconcileList.self, from: fixture("reconcile"))
    let checked = try #require(list.transactions.first)
    let rows = list.excludingPendingChecks([checked.id])
    #expect(!rows.contains { $0.id == checked.id })
    #expect(rows.count == list.transactions.count - 1)
    // A refused check can show the current server row again.
    #expect(list.excludingPendingChecks([]).contains { $0.id == checked.id })
}

@Test func undoneReconcileRowGoesBackToItsServerPositionOrReloads() throws {
    let list = try JSONDecoder().decode(ReconcileList.self, from: fixture("reconcile"))
    let order = Dictionary(uniqueKeysWithValues: list.transactions.enumerated().map { ($1.id, $0) })
    for (position, row) in list.transactions.enumerated() {
        let rows = list.excludingPendingChecks([row.id])
        #expect(ReconcileMonth.insertIndex(of: row.id, order: order, rows: rows) == position)
    }
    // every row checked: Undo on the last one goes to the (empty) list's end, never past it
    let last = try #require(list.transactions.last)
    #expect(ReconcileMonth.insertIndex(of: last.id, order: order, rows: []) == 0)
    // a refresh after the check dropped the row's position: reload instead of appending at the end
    let first = try #require(list.transactions.first)
    #expect(ReconcileMonth.insertIndex(of: first.id, order: order.filter { $0.key != first.id }, rows: Array(list.transactions.dropFirst())) == nil)
}

@Test func reconcileMonthCounterUsesVisibleRowsWhileSummaryStillCountsPendingChecks() throws {
    let list = try JSONDecoder().decode(ReconcileList.self, from: fixture("reconcile"))
    let summaries = try JSONDecoder().decode(ReconcileMonths.self, from: fixture("reconcile-months")).months
    let checked = try #require(list.transactions.first)
    let rows = list.excludingPendingChecks([checked.id])
    #expect(ReconcileMonth.openCount(list.month, loadedMonth: list.month, rows: rows, summaries: summaries) == list.open - 1)
    let none = list.excludingPendingChecks(Set(list.transactions.map(\.id)))
    #expect(ReconcileMonth.openCount(list.month, loadedMonth: list.month, rows: none, summaries: summaries) == 0)
    #expect(ReconcileMonth.openCount(list.month, loadedMonth: nil, rows: rows, summaries: summaries) == list.open)
    #expect(ReconcileMonth.openCount("2025-01", loadedMonth: list.month, rows: rows, summaries: summaries) == nil)
}
