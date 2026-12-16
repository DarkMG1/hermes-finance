import HermesKit
import SwiftUI

/// The Reimbursement category by month: what went out for others, what came back, and what's still unpaid.
struct ReimbursementsView: View {
    @Environment(AppModel.self) private var model
    @State private var lastLoad: Loaded<Reimbursements>?
    @State private var generation = 0
    @State private var error: String?
    @State private var opened: LedgerTransaction?
    @State private var openGeneration = OpenGeneration()
    @State private var showsEarlier = false
    /// Rows still tagged Reimbursement that could move to IOUs; false on servers before 2.1.0.
    @State private var canCleanUp = false

    var body: some View {
        List {
            if let lastLoad {
                Section {
                    LastUpdated(loaded: lastLoad)
                    // older months never netted to $0, so only this month shows until asked
                    ForEach(lastLoad.value.months.prefix(showsEarlier ? 12 : 1), id: \.month) { month in
                        monthRow(month, rows: lastLoad.value.rows.filter { $0.date.hasPrefix(month.month) })
                    }
                    if lastLoad.value.months.count > 1 {
                        Button(showsEarlier ? "Hide earlier months" : "Show earlier months") { showsEarlier.toggle() }
                    }
                }
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
            InlineError(message: error)
        }
        .themedForm()
        .navigationTitle("Reimbursements")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if canCleanUp {
                ToolbarItem(placement: .topBarTrailing) { NavigationLink("Move to IOUs") { ReimbursementsCleanupView() } }
            }
        }
        .task { await load() }
        .refreshable { await load() }
        .onDisappear { _ = openGeneration.next() }
        .sheet(item: $opened) { transaction in TransactionDetailSheet(transaction: transaction) { await load() } }
    }

    @ViewBuilder
    private func monthRow(_ month: ReimbursementMonth, rows: [ReimbursementRow]) -> some View {
        let label = ListRow(title: ReconcileMonth.title(month.month), subtitle: status(month)) {
            if month.unpaidCents != 0 {
                HStack(spacing: Space.xs) {
                    Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Palette.loss).accessibilityHidden(true)
                    MoneyText(cents: abs(month.unpaidCents), colored: false)
                }
            }
        }
        if rows.isEmpty {
            label
        } else {
            DisclosureGroup {
                ForEach(rows) { row in
                    Button { Task { await open(row.transactionId) } } label: {
                        ListRow(title: row.name, subtitle: DayText.display(row.date)) { MoneyText(cents: row.amountCents) }
                    }
                    .buttonStyle(.plain)
                }
            } label: { label }
        }
    }

    private func status(_ month: ReimbursementMonth) -> String {
        if month.outCents == 0 && month.inCents == 0 { return "None" }
        if month.unpaidCents == 0 { return "Paid back" }
        let detail = "\(Money.format(month.outCents)) out · \(Money.format(month.inCents)) back"
        return "\(month.unpaidCents > 0 ? "Unpaid" : "Paid back extra") · \(detail)"
    }

    /// Appearance, pull-to-refresh and a sheet's close can overlap: only the latest load lands.
    private func load() async {
        guard let reader = model.reader else { return }
        generation += 1
        let gen = generation
        async let cleanup = try? reader.read("/v1/people/reimbursements-cleanup", as: ReimbursementsCleanup.self).value
        do {
            let loaded = try await reader.read("/v1/reimbursements", as: Reimbursements.self)
            guard gen == generation, !Task.isCancelled else { return }
            lastLoad = loaded
            error = nil
        } catch {
            guard gen == generation, !Task.isCancelled else { return }
            self.error = errorMessage(error)
        }
        let rows = await cleanup?.rows
        guard gen == generation, !Task.isCancelled else { return }
        canCleanUp = !(rows ?? []).isEmpty
    }

    /// Rows carry ids only, so the transaction is read fresh; a slow read must not open over a sheet a later tap already opened.
    private func open(_ id: String) async {
        guard let reader = model.reader else { return }
        let gen = openGeneration.next()
        var current: Bool { !Task.isCancelled && openGeneration.accepts(gen, presented: opened != nil) }
        do {
            let transaction = try await reader.read("/v1/transactions/\(id)", as: LedgerTransaction.self).value
            guard current else { return }
            opened = transaction
            error = nil
        } catch ClientError.api(status: 404, _) {
            if current { await load() }
        } catch {
            if current { self.error = errorMessage(error) }
        }
    }
}
