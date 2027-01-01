import HermesKit
import SwiftUI

/// The projected returns for an open year: the combined result, that year's heads up, a tab per return with its lines folded, ways to
/// save, what the owner enters for that year, and the assumptions behind it in a sheet.
struct TaxView: View {
    @Environment(AppModel.self) private var model
    /// nil: the server's first open year
    @State private var year: Int?
    @State private var jurisdiction = "federal"
    @State private var projection: TaxProjection?
    @State private var inputs: TaxInputs?
    @State private var scenario: TaxScenario?
    @State private var roth: [RothContribution] = []
    @State private var error: String?
    @State private var showingNotes = false

    var body: some View {
        List {
            InlineError(message: error)
            if let projection {
                // after a failed switch the picker shows the year whose figures are on screen; picking it again retries
                TaxSummarySection(projection: projection, year: Binding { error == nil ? year ?? projection.year : projection.year } set: { y in
                    if y == year { Task { await load() } } else { year = y }
                })
                if !projection.headsUp.isEmpty { AdviceSection(title: "Heads up", items: projection.headsUp) }
                TaxReturnSection(projection: projection, jurisdiction: $jurisdiction)
                if !projection.waysToSave.isEmpty { AdviceSection(title: "Ways to save", items: projection.waysToSave) }
                TaxEntriesSections(year: projection.year, nextYear: projection.year == projection.openYears.last,
                                   inputs: inputs, scenario: scenario, roth: roth) { await load() }
                Section { NavigationLink { TaxLotsView() } label: { Text("Lots and cost basis") } }
                if !projection.notes.isEmpty {
                    Section {
                        Button { showingNotes = true } label: {
                            ListRow(title: "Assumptions", subtitle: nil) { Text(String(projection.notes.count)).textStyle(.body, color: Palette.secondaryText) }
                        }
                        .buttonStyle(.plain)
                        // on the Button, not the Section: each of a Section's rows gets its own copy
                        .sheet(isPresented: $showingNotes) { TaxNotesSheet(notes: projection.notes) }
                    }
                }
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .themedForm()
        .navigationTitle("Taxes")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: year) { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        guard let client = model.client else { return }
        do {
            let p = try await client.taxProjection(year: year)
            async let s = client.taxScenario(year: p.year)
            async let i = client.taxInputs(year: p.year)
            async let r = client.rothContributions(taxYear: p.year)
            (projection, inputs, scenario, roth) = try await (p, i, s, r)
            error = nil
        } catch {
            guard !Task.isCancelled else { return }
            self.error = errorMessage(error)
        }
    }
}

/// The combined result, whether it's complete, the safe harbor and the year switch.
private struct TaxSummarySection: View {
    let projection: TaxProjection
    @Binding var year: Int

    var body: some View {
        let balance = projection.combinedBalanceCents
        Section {
            VStack(alignment: .leading, spacing: Space.xs) {
                Text("Projected, all returns").textStyle(.caption, color: Palette.secondaryText)
                Text(balance == 0 ? "Even" : balance < 0 ? "You'll owe \(Money.format(-balance))" : "Refund \(Money.format(balance))")
                    .textStyle(.title, color: balance == 0 ? Palette.text : balance < 0 ? Palette.loss : Palette.gain)
                    .monospacedDigit()
                if let reason = projection.incompleteReason {
                    Text("Not complete: \(reason)").textStyle(.caption, color: Palette.loss)
                }
                if let met = projection.meetsSafeHarbor {
                    Text(met ? "Withholding meets the safe harbor" : "Below the safe harbor: a penalty is possible")
                        .textStyle(.caption, color: met ? Palette.secondaryText : Palette.loss)
                }
            }
            if projection.openYears.count > 1 {
                Picker("Year", selection: $year) {
                    ForEach(projection.openYears, id: \.self) { Text(String($0)).tag($0) }
                }
                .pickerStyle(.segmented)
            }
        }
    }
}

/// A tab per return; its lines fold under its bottom line, each opening its source.
private struct TaxReturnSection: View {
    let projection: TaxProjection
    @Binding var jurisdiction: String
    @State private var shown: TaxLine?

    var body: some View {
        let ret = projection.returns.first { $0.jurisdiction == jurisdiction } ?? projection.returns.first
        Section {
            Picker("Return", selection: Binding { ret?.jurisdiction ?? "" } set: { jurisdiction = $0 }) {
                ForEach(projection.returns, id: \.jurisdiction) { Text(Self.name($0.jurisdiction)).tag($0.jurisdiction) }
            }
            .pickerStyle(.segmented)
            // on one row, not the Section: each of a Section's rows gets its own copy
            .sheet(isPresented: Binding { shown != nil } set: { if !$0 { shown = nil } }) {
                if let shown { TaxLineSheet(line: shown) }
            }
            if let ret, let bottom = ret.summaryLine {
                DisclosureGroup {
                    if ret.supported {
                        ForEach(ret.lines, id: \.key) { line in
                            Button { shown = line } label: {
                                ListRow(title: line.label, subtitle: line.assumption == nil ? nil : "Estimated", wraps: true) {
                                    MoneyText(cents: line.cents, colored: false)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    } else {
                        ForEach(ret.lines, id: \.key) { Text($0.assumption ?? $0.label).textStyle(.subhead, color: Palette.secondaryText) }
                    }
                } label: {
                    ListRow(title: "\(Self.name(ret.jurisdiction)): \(bottom.label)", wraps: true) {
                        if ret.supported { MoneyText(cents: bottom.cents, colored: false) }
                    }
                }
            }
        }
    }

    static func name(_ jurisdiction: String) -> String { jurisdiction == "federal" ? "Federal" : jurisdiction }
}

/// The assumptions behind a projection: what an entry would clear first, then the rest.
private struct TaxNotesSheet: View {
    @Environment(\.dismiss) private var dismiss
    let notes: [TaxNote]

    var body: some View {
        Sheet(title: "Assumptions", dirty: false, onCancel: { dismiss() }, onSave: nil) { // swiftlint:disable:this multiple_closures_with_trailing_closure
            ForEach([(true, "Needs your input"), (false, "Informational")], id: \.0) { kind in
                let group = notes.filter { $0.needsInput == kind.0 }
                if !group.isEmpty {
                    Section(kind.1) {
                        ForEach(group.indices, id: \.self) { Text(group[$0].text).textStyle(.subhead, color: Palette.secondaryText) }
                    }
                }
            }
        }
    }
}

/// Where a line's figure comes from and what it assumes.
private struct TaxLineSheet: View {
    @Environment(\.dismiss) private var dismiss
    let line: TaxLine

    var body: some View {
        Sheet(title: line.label, dirty: false, onCancel: { dismiss() }, onSave: nil) { // swiftlint:disable:this multiple_closures_with_trailing_closure
            Section {
                LabeledContent("Amount") { MoneyText(cents: line.cents, colored: false) }
                LabeledContent("Source", value: line.source)
            }
            if let assumption = line.assumption {
                Section("Estimated") { Text(assumption).textStyle(.subhead) }
            }
        }
        .presentationDetents([.medium])
    }
}

/// Each item opens Ask with its question typed in, not sent.
private struct AdviceSection: View {
    @Environment(AppModel.self) private var model
    let title: String
    let items: [TaxAdvice]

    var body: some View {
        Section(title) {
            ForEach(items.indices, id: \.self) { i in
                let item = items[i]
                Button { model.askDraft = item.askPrompt } label: {
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Text(item.title).textStyle(.headline)
                        Text(item.detail).textStyle(.subhead, color: Palette.secondaryText)
                        if let savings = item.savingsCents {
                            Text("about \(Money.format(savings)) less tax").textStyle(.caption, color: Palette.gain)
                        }
                        if let due = item.dueDate { Text("Due \(due)").textStyle(.caption, color: Palette.secondaryText) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }
}
