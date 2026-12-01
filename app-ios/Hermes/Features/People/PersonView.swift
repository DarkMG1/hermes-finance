import HermesKit
import SwiftUI

/// One person: who owes whom, and every entry newest first with the balance after it.
struct PersonView: View {
    @Environment(AppModel.self) private var model
    let personId: String
    /// the IOUs list behind this screen reloads after a write that moves the balance
    var onChange: () async -> Void = {}
    @State private var state: LoadState<PersonDetail> = .loading
    @State private var loadGeneration = OpenGeneration()
    @State private var opening: LedgerTransaction?
    @State private var openGeneration = OpenGeneration()
    @State private var editing: Person?
    @State private var adding: Adding?
    @State private var picked: LedgerTransaction?
    @State private var splitting: LedgerTransaction?
    @State private var forgiving: Person?
    @State private var deletingForgiveness: HistoryEntry?
    @State private var confirmEven = false
    @State private var evenWrites = WriteGuard()
    @State private var evenBusy = false

    /// One + choice: log a cost they or you paid, or share an expense already in the ledger.
    private enum Adding: Identifiable {
        case theyPaid(Person), iPaid(Person), existing
        var id: String {
            switch self {
            case .theyPaid(let person): "they-\(person.id)"
            case .iPaid(let person): "me-\(person.id)"
            case .existing: "existing"
            }
        }
    }
    @State private var error: String?

    var body: some View {
        Screen(title: model.personName(personId)) {
            // swiftlint:disable:next multiple_closures_with_trailing_closure
            LoadingContent(state: state, retry: { Task { await load() } }) { loaded in
                let detail = loaded.value
                LastUpdated(loaded: loaded)
                InlineError(message: error)
                Card {
                    Text(Balance.phrase(detail.person.balanceCents)).textStyle(.headline)
                    if let spent = detail.spentOnThemCents {
                        let forgiven = detail.forgivenCents ?? 0
                        Text("Spent on them \(Money.format(spent))" + (forgiven > 0 ? " · Forgiven \(Money.format(forgiven))" : ""))
                            .textStyle(.caption, color: Palette.secondaryText)
                    }
                }
                if detail.person.balanceCents != 0, detail.forgivenCents != nil {
                    HStack(spacing: Space.s) {
                        HButton(title: "Call it even", kind: .secondary, busy: evenBusy) { confirmEven = true }
                            // on the button: on iOS 26 a dialog on a container is copied to every row
                            .confirmationDialog(evenQuestion(detail), isPresented: $confirmEven, titleVisibility: .visible) {
                                Button("Call it even") { Task { await callEven(detail) } }
                            }
                        if detail.person.balanceCents > 0 { HButton(title: "Forgive…", kind: .secondary) { forgiving = detail.person } }
                    }
                }
                if let openItems = detail.openItems, !openItems.isEmpty {
                    Card {
                        Text("Open").textStyle(.headline)
                        ForEach(openItems) { item in openRow(item) }
                    }
                }
                if let owed = detail.owedItems, !owed.isEmpty {
                    Card {
                        Text("You owe").textStyle(.headline)
                        ForEach(owed) { item in openRow(item) }
                    }
                }
                // what's still owed is in Open; everything else folds away until asked for
                Card {
                    if detail.history.isEmpty {
                        Text("Nothing yet").textStyle(.subhead, color: Palette.secondaryText)
                    } else {
                        Fold(title: "History") {
                            ForEach(detail.history) { entry in entryView(entry) }
                        }
                    }
                }
            }
        }
        .toolbar {
            // separate items so iOS 26 gives each its own glass capsule; always present so + never pops in after loading
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("They paid…") { if let person = payer { adding = .theyPaid(person) } }
                    Button("I paid cash…") { if let person = payer { adding = .iPaid(person) } }
                    Button("Add existing expense…") { if payer != nil { adding = .existing } }
                } label: {
                    Label("Add", systemImage: "plus")
                }
                .disabled(payer == nil)
            }
            ToolbarSpacer(.fixed, placement: .topBarTrailing)
            ToolbarItem(placement: .topBarTrailing) {
                Button("Edit") { if case .loaded(let loaded) = state { editing = loaded.value.person } }
            }
        }
        .refreshable { await load() }
        .task { await load() }
        .onDisappear { _ = openGeneration.next() }
        .sheet(item: $opening) { transaction in
            TransactionDetailSheet(transaction: transaction) { await load() }
        }
        .sheet(item: $editing) { person in
            PersonSheet(person: person) { _ in await load() }
        }
        .sheet(item: $adding, onDismiss: {
            // the split opens once the picker has gone: one sheet at a time
            if let picked {
                splitting = picked
                self.picked = nil
            }
        }, content: { adding in
            switch adding {
            case .theyPaid(let person): TheyPaidSheet(person: person) { await load() }
            case .iPaid(let person): TheyPaidSheet(person: person, mePaid: true) { await load() }
            case .existing: ExpensePicker { picked = $0 }
            }
        })
        .sheet(item: $forgiving) { person in
            ForgiveSheet(person: person) { await load(); await onChange() }
        }
        .sheet(item: $splitting) { transaction in
            SplitSheet(transaction: transaction, sharingWith: personId) { await load() }
        }
    }

    /// The loaded person, unless archived: new entries can't name an archived person.
    private var payer: Person? {
        guard case .loaded(let loaded) = state, !loaded.value.person.archived else { return nil }
        return loaded.value.person
    }

    @ViewBuilder private func entryView(_ entry: HistoryEntry) -> some View {
        row(entry)
        if entry.settled {
            VStack(spacing: Space.xs) {
                Divider()
                Text("Settled").textStyle(.caption, color: Palette.secondaryText).frame(maxWidth: .infinity)
            }
        }
    }

    private func openRow(_ item: OpenItem) -> some View {
        Button { Task { await open(item.transactionId) } } label: {
            VStack(alignment: .leading, spacing: Space.xs) {
                let amount = item.leftCents < item.totalCents
                    ? "\(Money.format(item.leftCents)) of \(Money.format(item.totalCents)) left" : Money.format(item.totalCents)
                ListRow(title: item.payee, subtitle: [DayText.display(item.date), amount].joined(separator: " · ")) {
                    if item.hasReceipt { receiptIcon }
                }
                ForEach(Array(item.paybacks.enumerated()), id: \.offset) { _, payback in
                    Text("Paid back \(Money.format(payback.amountCents)) · \(DayText.display(payback.date))")
                        .textStyle(.caption, color: Palette.secondaryText)
                }
            }
        }
        .buttonStyle(.plain)
    }

    private var receiptIcon: some View {
        Image(systemName: "doc.text")
            .textStyle(.caption, color: Palette.secondaryText)
            .accessibilityLabel("Has receipt")
    }

    @ViewBuilder private func row(_ entry: HistoryEntry) -> some View {
        let button = Button { Task { await open(entry.transactionId) } } label: {
            ListRow(title: entry.payee, subtitle: subtitle(entry)) {
                if entry.hasReceipt == true { receiptIcon }
                VStack(alignment: .trailing, spacing: Space.xs) {
                    Text(Money.format(entry.effectCents, showPlus: true)).textStyle(.body).monospacedDigit()
                    Text(Balance.phrase(entry.balanceAfterCents)).textStyle(.caption, color: Palette.secondaryText)
                }
            }
        }
        .buttonStyle(.plain)
        if entry.kind == "forgiven" {
            button.contextMenu { Button("Delete forgiveness", role: .destructive) { deletingForgiveness = entry } }
                // on the row, not the screen, so it opens beside the entry
                .confirmationDialog("Delete this forgiveness?", isPresented: Binding(get: { deletingForgiveness?.id == entry.id },
                                                                                      set: { if !$0 { deletingForgiveness = nil } }),
                                    titleVisibility: .visible) {
                    Button("Delete forgiveness", role: .destructive) { Task { await deleteForgiveness(entry) } }
                } message: {
                    Text(entry.effectCents < 0 ? "Their balance goes back up by \(Money.format(-entry.effectCents))."
                         : "What you owe them goes back up by \(Money.format(entry.effectCents)).")
                }
        } else {
            button
        }
    }

    private func evenQuestion(_ detail: PersonDetail) -> String {
        let name = detail.person.name, amount = Money.format(abs(detail.person.balanceCents))
        if detail.person.balanceCents > 0 { return "Forgive the \(amount) \(name) owes you? It counts as spending in Gifts." }
        // the newest money on their side says why the balance is negative: a row they paid, or a payback larger than the cost
        let theyPaid = detail.history.first { $0.effectCents < 0 }?.kind == "paidByThem"
        return theyPaid ? "Write off \(amount) you owe \(name)?" : "Write off \(amount) \(name) overpaid?"
    }

    private func callEven(_ detail: PersonDetail) async {
        guard let client = model.client else { return }
        let person = detail.person
        // dated like the newest thing it settles, so the write-off lands in that month's spending, not today's
        let date = ((detail.openItems ?? []) + (detail.owedItems ?? [])).map(\.date).max() ?? DayText.ymd(.now)
        evenBusy = true
        defer { evenBusy = false }
        var message: String?
        do {
            let body = ForgiveBody(amountCents: abs(person.balanceCents), date: date, categoryId: nil, notes: nil)
            _ = try await client.forgive(personId: person.id, body: body, idempotencyKey: evenWrites.key)
            evenWrites.didSucceed()
            await model.refreshReferenceData()
        } catch {
            evenWrites.didFail(error)
            message = evenWrites.unresolved ? "Couldn't confirm. Pull to refresh before trying again." : errorMessage(error)
        }
        await load()
        await onChange()
        error = message
    }

    private func deleteForgiveness(_ entry: HistoryEntry) async {
        guard let client = model.client else { return }
        do {
            try await client.deleteTransaction(id: entry.transactionId, idempotencyKey: UUID().uuidString)
            await load()
        } catch ClientError.api(status: 404, _) {
            await load()
        } catch {
            self.error = errorMessage(error)
        }
    }

    private func subtitle(_ entry: HistoryEntry) -> String {
        let kind = switch entry.kind {
        case "forThem": "For them"
        case "fromThem": "From them"
        case "forgiven": "Forgiven"
        default: "Paid by them"
        }
        var parts = [DayText.display(entry.date), kind]
        if entry.kind == "forThem", let left = entry.leftCents {
            if left == 0 { parts.append("Settled") } else if left < entry.effectCents { parts.append("\(Money.format(left)) left") }
        }
        if entry.kind == "fromThem", let paid = entry.paidBack, !paid.isEmpty {
            let history = if case .loaded(let loaded) = state { loaded.value.history } else { [HistoryEntry]() }
            let payee = paid.count == 1 ? history.first { $0.id == "\(paid[0].transactionId)|\(paid[0].lineId ?? "")" }?.payee : nil
            parts.append(paid.count > 1 ? "Paid back \(paid.count) items" : ["Paid back", payee].compactMap(\.self).joined(separator: " "))
        }
        return parts.joined(separator: " · ")
    }

    private func open(_ transactionId: String) async {
        guard let reader = model.reader else { return }
        let gen = openGeneration.next()
        do {
            let transaction = try await reader.read("/v1/transactions/\(transactionId)", as: LedgerTransaction.self).value
            guard !Task.isCancelled, openGeneration.accepts(gen, presented: opening != nil || editing != nil || adding != nil
                                                           || splitting != nil || forgiving != nil) else { return }
            opening = transaction
            error = nil
        } catch {
            guard !Task.isCancelled, openGeneration.accepts(gen, presented: opening != nil) else { return }
            self.error = errorMessage(error)
        }
    }

    private func load() async {
        guard let reader = model.reader else { return }
        let gen = loadGeneration.next()
        do {
            let loaded = try await reader.read("/v1/people/\(personId)", as: PersonDetail.self)
            guard !Task.isCancelled, loadGeneration.accepts(gen, presented: false) else { return }
            state = .loaded(loaded)
            error = nil
        } catch {
            guard !Task.isCancelled, loadGeneration.accepts(gen, presented: false) else { return }
            state = .failed(errorMessage(error))
        }
    }
}
