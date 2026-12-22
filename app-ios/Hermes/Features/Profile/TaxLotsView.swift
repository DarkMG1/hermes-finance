import HermesKit
import SwiftUI

/// Lots by account, with each account's matching method. Unverified lots (shares held before the history) stand out until their date
/// and cost are entered.
struct TaxLotsView: View {
    @Environment(AppModel.self) private var model
    @State private var lots: TaxLots?
    @State private var error: String?

    var body: some View {
        List {
            InlineError(message: error)
            Section { BrokerImportRow { await load() } }
            if let lots {
                let accounts = Array(Set(lots.lots.map(\.accountId)).union(lots.methods.keys).union(lots.unresolved.map(\.accountId)))
                    .sorted { model.accountName($0) < model.accountName($1) }
                if accounts.isEmpty { Text("No investment lots").textStyle(.subhead, color: Palette.secondaryText) }
                ForEach(accounts, id: \.self) { account in
                    Section(model.accountName(account)) {
                        LotMethodRow(accountId: account, method: lots.methods[account], inferred: lots.inferred[account] ?? true,
                                     matched: lots.basisMatched[account] ?? true, basisUnavailable: lots.basisUnavailable[account] ?? false) { await load() }
                        ForEach(lots.lots.filter { $0.accountId == account }) { LotRow(lot: $0) { await load() } }
                        ForEach(lots.unresolved.filter { $0.accountId == account }) { UnresolvedRow(shares: $0) { await load() } }
                    }
                }
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .themedForm()
        .navigationTitle("Lots")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        guard let client = model.client else { return }
        do {
            lots = try await client.taxLots()
            error = nil
        } catch {
            self.error = errorMessage(error)
        }
    }
}

/// The account's method, inferred or set by the owner; picking Inferred goes back to the inferred one.
private struct LotMethodRow: View {
    @Environment(AppModel.self) private var model
    let accountId: String
    let method: String?
    let inferred: Bool
    let matched: Bool
    let basisUnavailable: Bool
    let onChange: () async -> Void
    @State private var writes = WriteGuard()
    /// the method of a write whose outcome is unknown: a retry of it reuses its key
    @State private var pending: String??
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Picker("Lot method", selection: Binding { inferred ? "" : method ?? "" } set: { m in Task { await set(m.isEmpty ? nil : m) } }) {
                Text(basisUnavailable ? "Default (FIFO)" : "Inferred").tag("")
                ForEach(Self.methods, id: \.value) { Text($0.label).tag($0.value) }
            }
            if let method {
                let label = Self.methods.first { $0.value == method }?.label ?? method
                if basisUnavailable {
                    let choice = inferred ? "\(label) by default" : "\(label), set by you"
                    Text("\(choice). The broker's cost basis is unavailable.").textStyle(.caption, color: Palette.secondaryText)
                } else {
                    let how = !inferred ? "set by you" : matched ? "inferred from the cost basis" : "the default: the cost basis matches no method"
                    Text("\(label), \(how)").textStyle(.caption, color: Palette.secondaryText)
                }
            }
            InlineError(message: error)
        }
    }

    static let methods: [(value: String, label: String)] = [("fifo", "FIFO"), ("hifo", "HIFO"), ("specific", "Specific lots")]

    private func set(_ method: String?) async {
        guard let client = model.client else { return }
        error = nil
        // setting a method is idempotent by value, so a different pick needn't wait on the unknown one
        if writes.unresolved, pending != .some(method) { writes.didSucceed() }
        pending = method
        do {
            try await client.setLotMethod(accountId: accountId, method: method, idempotencyKey: writes.key)
            writes.didSucceed()
            await onChange()
        } catch {
            writes.didFail(error)
            self.error = writes.unresolved ? "Couldn't confirm the change. Pick it again to retry; it won't be applied twice." : errorMessage(error)
            // the picker then shows what the server has
            if writes.unresolved { await onChange() }
        }
    }
}

/// A lot; an unverified one offers "Enter date and cost" (for received shares, prefilled with the day they arrived), and one the owner entered
/// swipes to delete.
private struct LotRow: View {
    let lot: TaxLot
    let onChange: () async -> Void
    @State private var entering = false

    var body: some View {
        let unverified = lot.status == "unverified"
        let receivedId = lot.id.hasPrefix("received:") ? String(lot.id.dropFirst("received:".count)) : nil
        let row = VStack(alignment: .leading, spacing: Space.xs) {
            ListRow(title: "\(lot.ticker ?? "Security") · \(lot.quantity.formatted()) shares",
                    subtitle: lot.acquiredOn.map { "\(receivedId == nil ? "Bought" : "Received") \(DayText.display($0))" } ?? "Date unknown") {
                MoneyText(cents: lot.costCents, colored: false)
            }
            if unverified, lot.id.hasPrefix("unverified:") || receivedId != nil { Button("Enter date and cost") { entering = true } }
            if unverified { Text("Unverified: sales that touch it are blocked").textStyle(.caption, color: Palette.loss) }
        }
        .listRowBackground(unverified ? Palette.loss.opacity(0.15) : nil)
        .sheet(isPresented: $entering) {
            EnterLotForm(accountId: lot.accountId, securityId: lot.securityId, quantity: lot.quantity, acquiredOn: receivedId.flatMap { _ in lot.acquiredOn },
                         receivedId: receivedId, onChange: onChange)
        }
        // only the owner's entries can be deleted; the seeded unverified lot and lots from the history can't
        if let entryId = lot.entryId {
            row.deleteSwipe("Delete this lot?") { client, key in
                try await client.deleteTaxLot(id: entryId, idempotencyKey: key)
                await onChange()
            }
        } else {
            row
        }
    }
}

/// Shares held before the history (or received with no cost), some sold since: entering their date and cost settles those sales' cost.
private struct UnresolvedRow: View {
    let shares: TaxUnresolvedShares
    let onChange: () async -> Void
    @State private var entering = false

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            let what = shares.receivedOn.map { "received \(DayText.display($0))" } ?? "bought before the trade history"
            ListRow(title: "\(shares.ticker ?? "Security") · \(shares.quantity.formatted()) shares \(what)", subtitle: "Date and cost unknown")
            Button("Enter date and cost") { entering = true }
            Text("Some were sold: those sales' cost is unknown").textStyle(.caption, color: Palette.loss)
        }
        .listRowBackground(Palette.loss.opacity(0.15))
        .sheet(isPresented: $entering) {
            EnterLotForm(accountId: shares.accountId, securityId: shares.securityId, quantity: shares.quantity, acquiredOn: shares.receivedOn,
                         receivedId: shares.receivedId, onChange: onChange)
        }
    }
}

/// A lot for shares held before the history, or for one received row's shares.
private struct EnterLotForm: View {
    @Environment(AppModel.self) private var model
    let accountId: String
    let securityId: String
    let quantity: Double
    var acquiredOn: String?
    var receivedId: String?
    let onChange: () async -> Void

    var body: some View {
        EditForm(title: "Enter date and cost", fields: Self.fields, original: LotDraft(acquiredOn: acquiredOn, quantity: quantity)) { draft, key in
            guard let date = draft.acquiredOn, let quantity = draft.quantity, let cost = draft.costCents else { return }
            try await model.client?.addTaxLot(TaxLotBody(accountId: accountId, securityId: securityId, acquiredOn: date,
                                                         quantity: quantity, costCents: cost, receivedId: receivedId), idempotencyKey: key)
            await onChange()
        }
    }

    struct LotDraft: Equatable {
        var acquiredOn: String?
        var quantity: Double?
        var costCents: Int?
    }

    private static let fields: [DraftField<LotDraft>] = [
        .init(key: "acquiredOn", label: "Date bought", kind: .date(\.acquiredOn), required: true),
        .init(key: "quantity", label: "Shares", kind: .number(\.quantity), required: true),
        .init(key: "costCents", label: "Total cost", kind: .money(\.costCents), required: true),
    ]
}

/// A broker's account activity report fills in the history before the bank sync's: a dry run shows what it would do, and only Import writes.
private struct BrokerImportRow: View {
    let onChange: () async -> Void
    @State private var importing = false

    var body: some View {
        Button("Import broker history…") { importing = true }
            .sheet(isPresented: $importing) { BrokerImportSheet(onChange: onChange) }
    }
}

private struct BrokerImportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let onChange: () async -> Void
    @State private var accountId: String?
    @State private var choosing = false
    @State private var csv: String?
    @State private var summary: BrokerImportResult?
    /// the account and file the summary is for: Import imports only what was previewed
    @State private var previewed: [String]?
    @State private var busy = false
    @State private var error: String?
    @State private var writes = WriteGuard()

    var body: some View {
        let ready = summary?.dryRun == true && previewed == [accountId, csv].compactMap { $0 }
        Sheet(title: "Broker history", saveTitle: "Import", canSave: ready, busy: busy, unresolved: writes.unresolved, dirty: ready,
              onCancel: { dismiss() }, onSave: { Task { await run(dryRun: false) } }) { // swiftlint:disable:this multiple_closures_with_trailing_closure
            Section {
                Picker("Account", selection: $accountId) {
                    Text("Choose").tag(String?.none)
                    ForEach(model.accounts.filter { $0.type == "investment" && !$0.hidden }) { Text(model.accountName($0.id)).tag(Optional($0.id)) }
                }
                Button("Choose the activity report…") { choosing = true }
                    .disabled(accountId == nil)
                    .fileImporter(isPresented: $choosing, allowedContentTypes: [.commaSeparatedText]) { pick($0) }
            } footer: {
                Text("The broker's account activity CSV for this account. Nothing is imported until you tap Import.")
            }
            InlineError(message: error)
            if summary?.dryRun == false { Text("Imported. Close to see the lots.").textStyle(.headline, color: Palette.gain) }
            if let summary { SummarySections(summary: summary) }
        }
        .onChange(of: accountId) { (csv, summary) = (nil, nil) }
    }

    private func pick(_ result: Result<URL, Error>) {
        do {
            let url = try result.get()
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            (csv, summary, error) = (nil, nil, nil)
            csv = try CSVImportQueue.read(url)
            writes = WriteGuard()
            Task { await run(dryRun: true) }
        } catch {
            self.error = errorMessage(error)
        }
    }

    private func run(dryRun: Bool) async {
        guard let client = model.client, let accountId, let csv else { return }
        busy = true
        defer { busy = false }
        error = nil
        do {
            let key = dryRun ? UUID().uuidString : writes.key
            let result = try await client.importBrokerHistory(accountId: accountId, csv: csv, dryRun: dryRun, idempotencyKey: key)
            // a preview of an account or file no longer chosen is dropped
            guard !dryRun || (self.accountId == accountId && self.csv == csv) else { return }
            (summary, previewed) = (result, [accountId, csv])
            if !dryRun {
                writes.didSucceed()
                await onChange()
            }
        } catch ClientError.api(404, _) {
            self.error = "Update the server to import broker history"
        } catch {
            if !dryRun { writes.didFail(error) }
            self.error = writes.unresolved ? "Couldn't confirm the import. Tap Import again to finish; it won't be applied twice." : errorMessage(error)
        }
    }
}

private struct SummarySections: View {
    let summary: BrokerImportResult

    var body: some View {
        let will = summary.dryRun
        // the file's shares with nothing held here: likely another account's report
        let foreign = summary.securities.filter { $0.status == "unmatched" && $0.heldShares == 0 && $0.importedShares > 0.0001 }.count
        if foreign > 0 {
            Text("This report doesn't match this account's holdings for \(foreign) securities — check the account").textStyle(.subhead, color: Palette.loss)
        }
        Section {
            ForEach(summary.securities, id: \.securityId) { s in
                VStack(alignment: .leading, spacing: Space.xs) {
                    ListRow(title: s.label, subtitle: "\(s.importedShares.formatted()) shares from the report · \(s.heldShares.formatted()) held")
                    if let note = Self.status[s.status] { Text(note).textStyle(.caption, color: Palette.loss) }
                }
            }
        } header: {
            Text(will ? "Would import" : "Imported")
        } footer: {
            let from = summary.plaidFrom.map { " settling from \(DayText.display($0)) on" } ?? ""
            Text("Rows the bank sync already has: \(summary.coveredByPlaid)\(from), and \(summary.boundaryMatched) more matched one to one to its rows.")
        }
        if !summary.supersededLots.isEmpty {
            Section {
                ForEach(Array(summary.supersededLots.enumerated()), id: \.offset) { _, lot in
                    ListRow(title: "\(lot.ticker ?? "Security") · \(lot.quantity.formatted()) shares", subtitle: "Bought \(DayText.display(lot.acquiredOn))") {
                        MoneyText(cents: lot.costCents, colored: false)
                    }
                }
            } header: {
                Text("Your lots set aside")
            } footer: {
                Text("The report's purchases explain these shares. Your lots \(will ? "would be" : "are") kept and come back if those rows go.")
            }
        }
        Section("Rows") {
            ForEach(summary.rows.sorted { $0.key < $1.key }, id: \.key) { LabeledContent(Self.kinds[$0.key] ?? $0.key, value: "\($0.value)") }
        }
        if !summary.contributions.isEmpty || summary.rothAlreadyEntered > 0 {
            Section {
                ForEach(summary.contributions, id: \.taxYear) { c in
                    LabeledContent("For \(String(c.taxYear))") { MoneyText(cents: c.amountCents, colored: false) }
                }
            } header: {
                Text(will ? "Roth contributions it would add" : "Roth contributions added")
            } footer: {
                Text("Only what the report adds: contributions the bank sync already has stay as they are."
                     + (summary.rothAlreadyEntered > 0 ? " \(summary.rothAlreadyEntered) you already entered by hand aren't counted again." : ""))
            }
        }
        if !summary.notImported.isEmpty {
            Section {
                ForEach(summary.notImported, id: \.code) { LabeledContent($0.code, value: "\($0.count)") }
            } header: {
                Text("Not imported")
            } footer: {
                Text("Short options, reversed contributions, rows missing an amount and unknown kinds are left out, as are fees and transfers.")
            }
        }
    }

    static let status = ["partly": "Some held shares still need their date and cost", "unmatched": "The report adds up to more shares than are held"]
    static let kinds = ["buy": "Buys", "sell": "Sales", "split": "Splits", "received": "Shares received", "optionOpen": "Options opened",
                        "optionClose": "Options closed", "optionExpire": "Options expired", "contribution": "IRA contributions", "dividend": "Dividends",
                        "interest": "Interest", "lending": "Stock lending income"]
}
