import HermesKit
import SwiftUI

/// Rows still in the Reimbursement category, one per split line in it, to move onto a person's IOUs.
struct ReimbursementsCleanupView: View {
    @Environment(AppModel.self) private var model
    @State private var loadGeneration = OpenGeneration()
    @State private var entries: [ReimbursementsCleanup.Entry]?
    /// Moved or skipped; a skip is this screen's only, so it comes back on the next visit.
    @State private var hidden: Set<String> = []
    @State private var writes: [String: WriteGuard] = [:]
    @State private var busyIds: Set<String> = []
    @State private var paying: PaybackTarget?
    @State private var readError: String?
    /// Per row, so another row's success or a reload never erases it; dropped when a reload no longer lists the row.
    @State private var writeErrors: [String: String] = [:]

    var body: some View {
        List {
            InlineError(message: readError)
            if let entries {
                let shown = entries.filter { !hidden.contains($0.id) }
                if shown.isEmpty { Text("Nothing left to move").textStyle(.subhead, color: Palette.secondaryText) }
                ForEach(shown) { entry in
                    NavigationLink {
                        PersonPicker(selection: Binding(get: { nil }, set: { id in
                            if let id { Task { await move(entry, to: id) } }
                        }), noneTitle: "Leave it", title: entry.amountCents < 0 ? "For" : "Repaid by")
                    } label: {
                        VStack(alignment: .leading, spacing: Space.xs) {
                            ListRow(title: entry.transaction.payee, subtitle: DayText.display(entry.transaction.date)) {
                                MoneyText(cents: entry.amountCents)
                            }
                            InlineError(message: writeErrors[entry.id])
                        }
                    }
                    .disabled(busyIds.contains(entry.id))
                    .swipeActions { Button("Skip") { hidden.insert(entry.id) } }
                }
            } else if readError == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .themedForm()
        .navigationTitle("Move to IOUs")
        .navigationBarTitleDisplayMode(.inline)
        // once: the person picker's pop would reload under a write in flight
        .task { if entries == nil { await load() } }
        .refreshable { await load() }
        .sheet(item: $paying) { target in
            PaybackPicker(target: target) {
                let id = "\(target.transactionId)|\(target.lineId ?? "")"
                hidden.insert(id)
                writeErrors[id] = nil
            }
        }
    }

    /// A charge (or negative line) is tagged straight away; a payback goes through the picker when it has items to choose from.
    private func move(_ entry: ReimbursementsCleanup.Entry, to personId: String) async {
        guard let client = model.client, !busyIds.contains(entry.id) else { return }
        busyIds.insert(entry.id)
        defer { busyIds.remove(entry.id) }
        let slot = "\(entry.id)|\(personId)"
        var writeGuard = writes[slot] ?? WriteGuard()
        do {
            if entry.amountCents > 0 {
                let target = PaybackTarget(transactionId: entry.transaction.id, lineId: entry.lineId, personId: personId,
                                           paybackCents: entry.amountCents)
                if try await model.tagPayback(target, idempotencyKey: writeGuard.key, choicesRead: { readError = nil }) {
                    paying = target
                    return
                }
                hidden.insert(entry.id)
            } else if let lineId = entry.lineId {
                _ = try await client.patchSplitLine(transactionId: entry.transaction.id, lineId: lineId,
                                                    body: PatchSplitLineBody(personId: .set(personId)), idempotencyKey: writeGuard.key)
                hidden.insert(entry.id)
            } else {
                _ = try await client.patchTransaction(id: entry.transaction.id, body: PatchTransactionBody(personId: .set(personId)),
                                                      idempotencyKey: writeGuard.key)
                hidden.insert(entry.id)
            }
            writeGuard.didSucceed()
            writeErrors[entry.id] = nil
        } catch let error as PaybackChoicesUnavailable {
            readError = error.localizedDescription
            return
        } catch {
            writeGuard.didFail(error)
            writeErrors[entry.id] = writeGuard.unresolved ? "Couldn't confirm. Try again." : errorMessage(error)
        }
        writes[slot] = writeGuard
    }

    private func load() async {
        guard let reader = model.reader, !Task.isCancelled else { return }
        let gen = loadGeneration.next()
        var current: Bool { !Task.isCancelled && loadGeneration.accepts(gen, presented: false) }
        do {
            let rows = try await reader.read("/v1/people/reimbursements-cleanup", as: ReimbursementsCleanup.self).value.rows
            guard current else { return }
            entries = rows
            writeErrors = writeErrors.filter { id, _ in rows.contains { $0.id == id } }
            readError = nil
        } catch {
            if current { readError = errorMessage(error) }
        }
    }
}
