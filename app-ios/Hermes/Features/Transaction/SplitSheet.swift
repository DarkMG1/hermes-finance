import HermesKit
import SwiftUI

/// Divide a transaction into lines with their own category. Amounts are typed as positive numbers and take the
/// transaction's sign; typing in one line rebalances another (`SplitMath.balanced`). Save needs two or more lines that add up exactly.
struct SplitSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let transaction: LedgerTransaction
    /// Opened to share with this person: Split with has them picked and the even lines are filled in.
    var sharingWith: String?
    let onDone: () async -> Void

    private struct Line: Identifiable {
        let id = UUID()
        /// The server line it was loaded from; nil for a new line.
        var lineId: String?
        var amount = ""
        var categoryId: String?
        var notes = ""
        var personId: String?
        var name = ""
    }

    @State private var lines: [Line] = []
    @State private var shareWith: Set<String> = []
    @State private var justMine = ""
    @State private var writes = WriteGuard()
    @State private var removeWrites = WriteGuard()
    @State private var error: String?
    @State private var busy = false
    @State private var confirmRemove = false
    @State private var confirmPending = false
    @FocusState private var focused: UUID?

    var body: some View {
        Sheet(
            title: "Split", canSave: SplitMath.isComplete(total: transaction.amountCents, amounts: amounts) && !removeWrites.unresolved,
            busy: busy, unresolved: writes.unresolved || removeWrites.unresolved,
            onCancel: { if writes.unresolved || removeWrites.unresolved { Task { await onDone() } }; dismiss() },
            onSave: { if transaction.pending { confirmPending = true } else { Task { await save() } } }
        ) { // swiftlint:disable:this multiple_closures_with_trailing_closure
            Section {
                LabeledContent("Total") { MoneyText(cents: transaction.amountCents) }
                LabeledContent("Left to assign") { Text(Money.format(remaining)).monospacedDigit() }
            }
            if transaction.amountCents < 0 {
                Section("Split with someone") {
                    NavigationLink { PersonPicker(picked: $shareWith, noneTitle: nil, title: "Split with") } label: {
                        LabeledContent("People", value: shareWith.isEmpty ? "Nobody" : sharedPeople.map(model.personName).joined(separator: ", "))
                    }
                    Field(label: "Just mine") { TextField("0.00", text: $justMine).keyboardType(.decimalPad) }
                    Button("Fill in lines") { fillShared() }
                        .disabled(shares == nil || writes.unresolved || removeWrites.unresolved)
                }
            }
            ForEach($lines) { $line in
                Section {
                    // blank keeps the transaction's payee
                    Field(label: "Name") { TextField(transaction.payee, text: $line.name) }
                    Field(label: "Amount") {
                        TextField("0.00", text: $line.amount).keyboardType(.decimalPad).focused($focused, equals: line.id)
                            // only the line being typed in rebalances, so the line it adjusts doesn't bounce the change back
                            .onChange(of: line.amount) { if focused == line.id { rebalance(edited: line.id) } }
                    }
                    NavigationLink { PersonPicker(selection: $line.personId) } label: {
                        LabeledContent("For", value: line.personId.map(model.personName) ?? "Me")
                    }
                    if line.personId == nil {
                        NavigationLink { CategoryPicker(selection: $line.categoryId) } label: {
                            LabeledContent("Category", value: model.categoryName(line.categoryId))
                        }
                    }
                    Field(label: "Notes") { TextField("Notes", text: $line.notes) }
                    if lines.count > 2 {
                        Button("Remove line", role: .destructive) {
                            lines.removeAll { $0.id == line.id }
                            // its amount goes back to the first line
                            if let other = lines.last?.id { rebalance(edited: other) }
                        }
                    }
                }
            }
            .disabled(writes.unresolved || removeWrites.unresolved)
            Section {
                Button("Add line") { lines.append(Line(amount: remaining > 0 ? plain(remaining) : "")) }
                    .disabled(lines.count >= 20 || writes.unresolved || removeWrites.unresolved)
                InlineError(message: error)
            }
            if !transaction.splitLines.isEmpty {
                Section {
                    HButton(title: "Remove split", kind: .destructive, busy: busy) { confirmRemove = true }
                        .disabled(writes.unresolved)
                        // anchored to the button: on iOS 26 a dialog on the whole sheet pops up near the top
                        .confirmationDialog("Remove the split? The transaction becomes uncategorized.", isPresented: $confirmRemove,
                                            titleVisibility: .visible) {
                            Button("Remove split", role: .destructive) { Task { await remove() } }
                        }
                }
            }
        }
        .onAppear(perform: start)
        .alert("This transaction is still pending", isPresented: $confirmPending) {
            Button("Save") { Task { await save() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("If the amount changes when it posts, each line is adjusted by its share.")
        }
    }

    private var amounts: [String] { lines.map(\.amount) }

    private var remaining: Int { SplitMath.remaining(total: transaction.amountCents, amounts: amounts) }

    private func plain(_ cents: Int) -> String { SplitMath.plain(cents) }

    private var sharedPeople: [String] {
        shareWith.sorted { model.personName($0).localizedCaseInsensitiveCompare(model.personName($1)) == .orderedAscending }
    }

    /// Yours, then each person's even share of the rest after a part that is only yours; nil until people and a valid amount leave each a share.
    private var shares: [Int]? {
        guard shareWith.count < 20, let mine = justMine.isEmpty ? 0 : Money.parse(justMine) else { return nil }
        return SharedCost.evenShares(totalCents: abs(transaction.amountCents), justMineCents: mine, people: shareWith.count)
    }

    private func fillShared() {
        guard let shares else { return }
        let category = lines.first { $0.personId == nil }?.categoryId ?? transaction.categoryId
        let name = lines.first { $0.personId == nil }?.name ?? ""
        lines = [Line(amount: plain(shares[0]), categoryId: category, name: name)]
            + zip(sharedPeople, shares.dropFirst()).map { Line(amount: plain($1), personId: $0) }
    }

    private func rebalance(edited id: UUID) {
        guard let index = lines.firstIndex(where: { $0.id == id }) else { return }
        for (i, amount) in SplitMath.balanced(total: transaction.amountCents, amounts: amounts, edited: index).enumerated()
            where lines[i].amount != amount {
            lines[i].amount = amount
        }
    }

    private func start() {
        guard lines.isEmpty else { return }
        if transaction.splitLines.isEmpty {
            lines = [Line(amount: plain(abs(transaction.amountCents)), categoryId: transaction.categoryId, personId: transaction.personId),
                     Line()]
            if let sharingWith {
                shareWith = [sharingWith]
                fillShared()
            }
        } else {
            lines = transaction.splitLines.map {
                Line(lineId: $0.id, amount: plain(abs($0.amountCents)), categoryId: $0.categoryId, notes: $0.notes ?? "", personId: $0.personId,
                     name: $0.payee ?? "")
            }
        }
    }

    private func save() async {
        guard let cents = SplitMath.cents(total: transaction.amountCents, amounts: amounts) else { return }
        let body = PutSplitsBody(lines: zip(cents, lines).map { amount, line in
            let notes = line.notes.trimmingCharacters(in: .whitespacesAndNewlines)
            let name = line.name.trimmingCharacters(in: .whitespacesAndNewlines)
            return .init(id: line.lineId, amountCents: amount, categoryId: line.personId == nil ? line.categoryId : nil,
                         notes: notes.isEmpty ? nil : notes, personId: line.personId, payee: name.isEmpty ? nil : name)
        })
        await write(body, guard: $writes)
    }

    private func remove() async { await write(PutSplitsBody(lines: []), guard: $removeWrites) }

    private func write(_ body: PutSplitsBody, guard writeGuard: Binding<WriteGuard>) async {
        guard let client = model.client else { return }
        busy = true
        defer { busy = false }
        do {
            _ = try await client.putSplits(transactionId: transaction.id, body: body, idempotencyKey: writeGuard.wrappedValue.key)
            writeGuard.wrappedValue.didSucceed()
            await onDone()
            dismiss()
        } catch {
            writeGuard.wrappedValue.didFail(error)
            self.error = writeGuard.wrappedValue.unresolved ? "Couldn't confirm the save. Try again." : errorMessage(error)
        }
    }
}
