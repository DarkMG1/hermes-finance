import HermesKit
import SwiftUI

/// What the owner enters for the shown year: tax inputs, the scenario (a move in any year; the rest only on next year) and Roth IRA contributions.
struct TaxEntriesSections: View {
    @Environment(AppModel.self) private var model
    let year: Int
    /// the last open year: the whole scenario applies, not just its move
    let nextYear: Bool
    let inputs: TaxInputs?
    let scenario: TaxScenario?
    let roth: [RothContribution]
    /// reloads the projection, which the entries change
    let onChange: () async -> Void
    @State private var addingRoth = false

    var body: some View {
        Section("Entered for \(String(year))") {
            if let inputs {
                // next year's 401(k) is the scenario's
                let fields = nextYear ? Self.inputFields.filter { $0.key != "k401Cents" } : Self.inputFields
                EditRow(title: "Tax inputs \(String(year))", fields: fields, original: inputs.fields,
                        row: ListRow(title: "Tax inputs", subtitle: Self.summary(fields, inputs.fields), wraps: true)) { body, key in
                    _ = try await model.client?.putTaxInputs(year: year, body, idempotencyKey: key)
                    await onChange()
                }
            }
            if let scenario {
                let fields = nextYear ? Self.scenarioFields : Self.scenarioFields.filter { ["moveDate", "moveTo"].contains($0.key) }
                EditRow(title: "Scenario \(String(year))", fields: fields, original: scenario.fields,
                        row: ListRow(title: nextYear ? "Scenario" : "Move", subtitle: Self.summary(fields, scenario.fields), wraps: true)) { body, key in
                    _ = try await model.client?.putTaxScenario(year: year, body, idempotencyKey: key)
                    await onChange()
                }
            }
        }
        Section {
            ForEach(roth) { RothRow(contribution: $0, onChange: onChange) }
            Button("Add contribution") { addingRoth = true }
                // on the Button, not the Section: each of a Section's rows gets its own copy, and several opening at once close the screen
                .sheet(isPresented: $addingRoth) {
                    // one dated for another year would save and vanish from this list
                    EditForm(title: "Roth IRA contribution", fields: Self.rothFields, original: RothDraft(), check: { draft in
                        let counts = draft.date.map { Self.rothYear(date: $0, shown: year) } ?? year
                        return counts == year ? nil : "A deposit on this date counts for \(String(counts)), not \(String(year))"
                    }, save: { draft, key in
                        guard let date = draft.date, let amount = draft.amountCents else { return }
                        _ = try await model.client?.addRothContribution(
                            RothContributionBody(date: date, amountCents: amount, taxYear: Self.rothYear(date: date, shown: year)), idempotencyKey: key)
                        await onChange()
                    })
                }
        } header: {
            Text("Roth IRA contributions for \(String(year))")
        } footer: {
            if !roth.isEmpty { Text("Total \(Money.format(roth.reduce(0) { $0 + $1.amountCents }))") }
        }
    }

    /// A deposit counts for its own year, except one made by the year before's filing deadline and added on that year's screen.
    static func rothYear(date: String, shown: Int) -> Int {
        let dated = Int(date.prefix(4)) ?? shown
        return dated == shown + 1 && RothRow.early(date) ? shown : dated
    }

    private static func summary<B>(_ fields: [DraftField<B>], _ body: B) -> String {
        let parts = fields.compactMap { f in f.text(body).isEmpty ? nil : "\(f.label) \(f.text(body))" }
        return parts.isEmpty ? "Nothing entered" : parts.joined(separator: " · ")
    }

    static let inputFields: [DraftField<TaxInputsBody>] = [
        .init(key: "tuitionCents", label: "Tuition and required fees", kind: .money(\.tuitionCents)),
        .init(key: "scholarshipsCents", label: "Scholarships and grants", kind: .money(\.scholarshipsCents)),
        .init(key: "studentLoanInterestCents", label: "Student loan interest", kind: .money(\.studentLoanInterestCents)),
        .init(key: "k401Cents", label: "401(k) contributions", kind: .money(\.k401Cents)),
    ]

    static let scenarioFields: [DraftField<TaxScenarioBody>] = [
        .init(key: "moveDate", label: "Move date", kind: .date(\.moveDate)),
        .init(key: "moveTo", label: "Move to (state code)", kind: .code(\.moveTo)),
        .init(key: "relocationCents", label: "Relocation", kind: .money(\.relocationCents)),
        .init(key: "bonusCents", label: "Bonus", kind: .money(\.bonusCents)),
        .init(key: "k401Cents", label: "401(k) contributions", kind: .money(\.k401Cents)),
        .init(key: "rothCents", label: "Roth IRA contributions", kind: .money(\.rothCents)),
    ]

    struct RothDraft: Equatable {
        var date: String?
        var amountCents: Int?
    }

    private static let rothFields: [DraftField<RothDraft>] = [
        .init(key: "date", label: "Date", kind: .date(\.date), required: true),
        .init(key: "amountCents", label: "Amount", kind: .money(\.amountCents), required: true),
    ]
}

/// A contribution: its year can move to the one before when it's dated by that year's filing deadline; swipe to delete (a suggested one is dismissed).
private struct RothRow: View {
    @Environment(AppModel.self) private var model
    let contribution: RothContribution
    let onChange: () async -> Void
    @State private var writes = WriteGuard()
    @State private var error: String?

    static func early(_ date: String) -> Bool { date <= TaxDeadline.filing(taxYear: (Int(date.prefix(4)) ?? 0) - 1) }

    var body: some View {
        let dated = Int(contribution.date.prefix(4)) ?? contribution.taxYear
        VStack(alignment: .leading, spacing: Space.xs) {
            ListRow(title: DayText.display(contribution.date), subtitle: contribution.transactionId == nil ? nil : "From the Roth IRA account") {
                MoneyText(cents: contribution.amountCents, colored: false)
            }
            if Self.early(contribution.date) {
                Picker("Counts for", selection: Binding { contribution.taxYear } set: { y in Task { await move(to: y) } }) {
                    Text(String(dated - 1)).tag(dated - 1)
                    Text(String(dated)).tag(dated)
                }
            }
        }
        .deleteSwipe("Delete this contribution?") { client, key in
            try await client.deleteRothContribution(id: contribution.id, idempotencyKey: key)
            await onChange()
        }
        .alert(error ?? "", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {}
    }

    private func move(to taxYear: Int) async {
        guard let client = model.client, taxYear != contribution.taxYear else { return }
        do {
            _ = try await client.setRothContributionYear(id: contribution.id, taxYear: taxYear, idempotencyKey: writes.key)
            writes.didSucceed()
            await onChange()
        } catch {
            writes.didFail(error)
            self.error = writes.unresolved ? "Couldn't confirm the change. Pick the year again to retry; it won't be applied twice." : errorMessage(error)
        }
    }
}
