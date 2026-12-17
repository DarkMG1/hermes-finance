import HermesKit
import SwiftUI

struct WhoOwesView: View {
    @Environment(AppModel.self) private var model
    @State private var state: LoadState<[Person]> = .loading
    @State private var repayments = RepaymentState()
    @State private var selected: LedgerTransaction?
    @State private var adding = false
    @State private var addingFor: LedgerTransaction?
    @State private var paying: PaybackTarget?
    @State private var busyIds: Set<String> = []
    @State private var loadGeneration = OpenGeneration()

    var body: some View {
        Screen(title: "IOUs") {
            // swiftlint:disable:next multiple_closures_with_trailing_closure
            LoadingContent(state: state, retry: { Task { await load() } }) { loaded in
                LastUpdated(loaded: loaded)
                if !loaded.fromCache {
                    InlineError(message: repayments.readError)
                    if let message = repayments.settingsReadError, message != repayments.readError {
                        InlineError(message: message)
                    }
                }
                if !repayments.suggestions.isEmpty {
                    Card {
                        Text("Possible repayments").textStyle(.headline)
                        ForEach(repayments.suggestions) { suggestion in suggestionRow(suggestion) }
                    }
                }
                let open = loaded.value.filter { $0.balanceCents != 0 }
                Card {
                    Text("People").textStyle(.headline)
                    if open.isEmpty { Text("Nobody owes you anything").textStyle(.subhead, color: Palette.secondaryText) }
                    ForEach(open) { person in personLink(person) }
                }
                let settled = loaded.value.filter { $0.balanceCents == 0 }
                if !settled.isEmpty {
                    Card { Fold(title: "Settled") { ForEach(settled) { person in personLink(person) } } }
                }
                if let settings = repayments.settings { repaymentAccountCard(settings) }
                InlineError(message: repayments.message("settings"))
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { adding = true } label: { Label("Add person", systemImage: "person.badge.plus") }
            }
        }
        .refreshable { await load() }
        .task { await load(coalescing: true) }
        .sheet(item: $selected) { transaction in
            TransactionDetailSheet(transaction: transaction) { await load() }
        }
        .sheet(isPresented: $adding) {
            PersonSheet(person: nil) { _ in await load() }
        }
        .sheet(item: $addingFor) { transaction in
            PersonSheet(person: nil) { created in
                if let created { await tag(transaction, created.id) } else { await load() }
            }
        }
        .sheet(item: $paying) { target in
            PaybackPicker(target: target, onCancel: { writes in
                if repayments.cancelPicker(target.transactionId, writes: writes) { Task { await load() } }
            }, onDone: {
                repayments.finished(target.transactionId)
                await load()
            })
        }
    }

    private func personLink(_ person: Person) -> some View {
        NavigationLink { PersonView(personId: person.id) { await load() } } label: {
            ListRow(title: person.name, subtitle: Balance.phrase(person.balanceCents)) {
                MoneyText(cents: abs(person.balanceCents), colored: false)
            }
        }
        .buttonStyle(.plain)
    }

    private func suggestionRow(_ suggestion: RepaymentSuggestion) -> some View {
        let date = DayText.display(suggestion.transaction.date)
        return VStack(alignment: .leading, spacing: Space.s) {
            Button { selected = suggestion.transaction } label: {
                ListRow(title: suggestion.transaction.payee, subtitle: suggestion.personId.map { "\(date) · \(model.personName($0))" } ?? date) {
                    MoneyText(cents: suggestion.transaction.amountCents)
                }
            }
            InlineError(message: repayments.message(suggestion.id))
            HStack(spacing: Space.s) {
                if let personId = suggestion.personId {
                    Button { Task { await tag(suggestion.transaction, personId) } } label: { suggestionAction("Confirm", primary: true) }
                }
                Menu {
                    ForEach(model.people.filter { !$0.archived }) { person in
                        Button(person.name) { Task { await tag(suggestion.transaction, person.id) } }
                    }
                    Button("New person…") { addingFor = suggestion.transaction }
                } label: {
                    suggestionAction(suggestion.personId == nil ? "Who paid?" : "Change", primary: suggestion.personId == nil)
                }
                Button {
                    Task {
                        await perform("dismiss", lock: suggestion.id) { client, key in
                            try await client.dismissSuggestion(transactionId: suggestion.id, idempotencyKey: key)
                            return nil
                        }
                    }
                } label: { suggestionAction("Ignore") }
            }
            .disabled(busyIds.contains(suggestion.id))
        }
        .buttonStyle(.plain)
    }

    private func suggestionAction(_ title: String, primary: Bool = false) -> some View {
        Text(title)
            .textStyle(.subhead, color: primary ? Palette.onAccent : Palette.accent)
            .lineLimit(1)
            .frame(maxWidth: .infinity)
            .padding(.vertical, Space.s)
            .background(primary ? Palette.accent : Palette.accent.opacity(0.15), in: RoundedRectangle(cornerRadius: Radius.medium, style: .continuous))
    }

    private func repaymentAccountCard(_ settings: PeopleSettings) -> some View {
        Card {
            LabeledContent("Repayments land in") {
                Menu(settings.repaymentAccountId.map(model.accountName) ?? "Any checking account") {
                    Button("Any checking account") { Task { await setRepaymentAccount(nil) } }
                    ForEach(model.accounts.filter { $0.type == "depository" && !$0.hidden }) { account in
                        Button(account.name) { Task { await setRepaymentAccount(account.id) } }
                    }
                }
            }
            .textStyle(.subhead)
            .disabled(busyIds.contains("settings"))
        }
    }

    private func setRepaymentAccount(_ id: String?) async {
        await perform(id ?? "", lock: "settings") { client, key in
            let saved = try await client.putPeopleSettings(PeopleSettings(repaymentAccountId: id), idempotencyKey: key)
            repayments.confirmedSettings(saved)
            return nil
        }
    }

    private func tag(_ transaction: LedgerTransaction, _ personId: String) async {
        let target = PaybackTarget(transactionId: transaction.id, lineId: nil, personId: personId, paybackCents: transaction.amountCents)
        await perform(personId, lock: transaction.id) { _, key in
            try await model.tagPayback(target, idempotencyKey: key, choicesRead: { repayments.choicesRead(transaction.id) }) ? target : nil
        }
    }

    // Lock the row, but retry an uncertain write only for the same choice.
    private func perform(_ choice: String, lock: String, _ write: (APIClient, String) async throws -> PaybackTarget?) async {
        guard let client = model.client, busyIds.insert(lock).inserted else { return }
        defer { busyIds.remove(lock) }
        let attempt = repayments.begin(lock, choice: choice)
        do {
            let target = try await write(client, attempt.key)
            repayments.finished(lock, needsPicker: target != nil)
            if let target { paying = target; return }
        } catch let error as PaybackChoicesUnavailable {
            repayments.choicesRead(lock, error: error.localizedDescription)
            return
        } catch {
            repayments.failed(lock, choice: choice, attempt: attempt, error: error, message: errorMessage(error))
        }
        await load()
    }

    private func load(coalescing: Bool = false) async {
        guard let reader = model.reader else { return }
        let gen = loadGeneration.next()
        var current: Bool { !Task.isCancelled && loadGeneration.accepts(gen, presented: false) }
        async let references: Void = model.refreshReferenceData(coalescing: coalescing)
        async let suggestions = reader.read("/v1/people/suggestions", as: [RepaymentSuggestion].self)
        async let loadedSettings = reader.read("/v1/people/settings", as: PeopleSettings.self)
        do {
            let people = try await reader.read("/v1/people", as: [Person].self)
            if current { state = .loaded(people) }
        } catch {
            if current { state = .failed(errorMessage(error)) }
        }
        do {
            let found = try await suggestions
            if current { repayments.loaded(found) }
        } catch {
            if current { repayments.readFailed(errorMessage(error)) }
        }
        do {
            let loaded = try await loadedSettings
            if current { repayments.loadedSettings(loaded) }
        } catch {
            if current { repayments.settingsReadError = errorMessage(error) }
        }
        await references
    }
}
