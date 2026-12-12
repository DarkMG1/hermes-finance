import HermesKit
import SwiftUI

struct JobDetailView: View {
    @Environment(AppModel.self) private var model
    let id: String
    /// the job list behind shows names and statuses
    let onChange: () async -> Void
    @State private var detail: JobDetail?
    @State private var error: String?
    @State private var editing = false
    @State private var addingGrant = false
    @State private var addingW4 = false
    @State private var addingStateW4 = false
    @State private var documents: [DocumentLink: KeptDocument] = [:]

    var body: some View {
        List {
            InlineError(message: error)
            if let detail {
                Section("Pay") { pay(detail) }
                Section("Grants") {
                    ForEach(detail.grants) { grant in
                        EditRow(title: "Grant", fields: ProfileDraftForm.grantFields, original: grant.fields,
                                row: ListRow(title: Self.grantTitle(grant.fields), subtitle: Self.schedule(grant.fields))) { body, key in
                            _ = try await model.client?.patchGrant(jobId: id, id: grant.id, body: body, from: grant.fields, idempotencyKey: key)
                            await load()
                        }
                        .deleteSwipe("Delete this grant?") { client, key in
                            try await client.deleteGrant(jobId: id, id: grant.id, idempotencyKey: key)
                            await load()
                        }
                    }
                    Button("Add grant") { addingGrant = true }
                }
                if !detail.grants.isEmpty {
                    Section("Next vests") {
                        if detail.nextVests.isEmpty { Text("Fully vested").textStyle(.subhead, color: Palette.secondaryText) }
                        ForEach(detail.nextVests, id: \.self) { vest in
                            LabeledContent(DayText.display(vest.date), value: Self.amount(shares: vest.shares, valueCents: vest.valueCents))
                        }
                    }
                }
                Section("Withholding") {
                    if let w4 = detail.w4 {
                        EditRow(title: "W-4", fields: ProfileDraftForm.w4Fields, original: w4,
                                row: ListRow(title: Self.w4Title(w4), subtitle: Self.w4Detail(w4))) { body, key in
                            _ = try await model.client?.putW4(jobId: id, body: body, idempotencyKey: key)
                            await load()
                        }
                        .deleteSwipe("Delete this W-4?") { client, key in
                            try await client.deleteW4(jobId: id, idempotencyKey: key)
                            await load()
                        }
                        .keptDocument(documents[DocumentLink(recordType: .w4, recordId: id)]) { await load() }
                    } else {
                        Button("Add W-4") { addingW4 = true }
                    }
                    ForEach(detail.stateW4s, id: \.state) { form in
                        let document = documents[DocumentLink(recordType: .stateW4, recordId: "\(id):\(form.state ?? "")")]
                        EditRow(title: "State form", fields: ProfileDraftForm.stateW4Fields, original: form,
                                row: ListRow(title: "\(form.state ?? "State") form", subtitle: Self.stateW4Detail(form))) { body, key in
                            guard let client = model.client else { return }
                            // its document moves with it, so deleting the old state below doesn't take the pages
                            _ = try await savingDocument(document?.id, key: key) { doc, key in
                                try await client.putStateW4(jobId: id, body: body, documentId: doc, idempotencyKey: key)
                            }
                            // a changed state code is a different form: the old one goes
                            if let old = form.state, old != body.state { try await client.deleteStateW4(jobId: id, state: old, idempotencyKey: key + "-old") }
                            await load()
                        }
                        .deleteSwipe("Delete this state form?") { client, key in
                            try await client.deleteStateW4(jobId: id, state: form.state ?? "", idempotencyKey: key)
                            await load()
                        }
                        .keptDocument(document) { await load() }
                    }
                    Button("Add state form") { addingStateW4 = true }
                }
                if !detail.reimbursementSplits.isEmpty {
                    Section("Reimbursements to track") { ForEach(detail.reimbursementSplits) { split in
                        HStack {
                            VStack(alignment: .leading, spacing: Space.xs) {
                                Text(DayText.display(split.payDate)).textStyle(.body)
                                Text("""
                                Pay \(Money.format(split.payCents)) · \(model.categoryName(split.categoryId))
                                From \(split.personName) \(Money.format(split.reimbursementCents))\(split.fromOtherPay ? " (other pay on the stub)" : "")
                                \(split.balanceText)
                                """).textStyle(.caption, color: Palette.secondaryText)
                            }
                            Spacer(minLength: Space.s)
                            // a refused split reloads once its message is read: the row may no longer be one to split
                            WriteButton(title: "Split", afterError: { await load() }, action: { key in
                                _ = try await model.client?.splitReimbursement(stubId: split.stubId, idempotencyKey: key)
                                await load()
                                // the person's balance changed
                                await model.refreshReferenceData()
                            })
                        }
                    } }
                }
                if !detail.stubs.isEmpty {
                    Section("Pay stubs") {
                        if let last = detail.stubs.first(where: { $0.id == detail.suggestFinalStubId }) {
                            HStack {
                                Text("A check is still projected: is your last stub the final one?").textStyle(.subhead, color: Palette.secondaryText)
                                Spacer()
                                WriteButton(title: "Mark as Final") { key in
                                    var body = last.fields
                                    body.kindOrRegular = "final"
                                    _ = try await model.client?.patchPayStub(id: last.id, body: body, from: last.fields, idempotencyKey: key)
                                    await load()
                                }
                            }
                        }
                        if detail.stubAfterFinal {
                            Text("A stub is dated after the Final one: check which is final.").textStyle(.subhead, color: Palette.loss)
                        }
                        ForEach(detail.stubs) { stub in
                            PayStubRow(stub: stub, byHand: detail.reimbursementByHand?.contains(stub.id) == true,
                                       document: documents[DocumentLink(recordType: .payStub, recordId: stub.id)]) { await load() }
                        }
                    }
                }
                if !detail.forms.isEmpty {
                    Section("W-2s and 1099s") { ForEach(detail.forms) { form in
                        TaxFormRow(form: form, document: documents[DocumentLink(recordType: .taxForm, recordId: form.id)]) { await load() }
                    } }
                }
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .themedForm()
        .navigationTitle(detail?.employer ?? "Job")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if detail != nil { ToolbarItem(placement: .topBarTrailing) { Button("Edit") { editing = true } } }
        }
        .sheet(isPresented: $editing) {
            if let job = detail?.job {
                let proposed = detail?.proposedPaySchedule
                EditForm(title: "Job", fields: Self.fields, original: job.fields,
                         check: { $0.scheduled(proposed: proposed).payDaysProblem(from: job.fields) }, save: { body, key in
                    guard let client = model.client else { return }
                    _ = try await client.patchJob(id: id, body: body.scheduled(proposed: proposed), from: job.fields, idempotencyKey: key)
                    await load()
                    await onChange()
                })
            }
        }
        .sheet(isPresented: $addingGrant) {
            EditForm(title: "New grant", fields: ProfileDraftForm.grantFields, original: Self.newGrant) { body, key in
                _ = try await model.client?.createGrant(jobId: id, body: body, idempotencyKey: key)
                await load()
            }
        }
        .sheet(isPresented: $addingStateW4) {
            EditForm(title: "State form", fields: ProfileDraftForm.stateW4Fields, original: StateW4Body()) { body, key in
                _ = try await model.client?.putStateW4(jobId: id, body: body, idempotencyKey: key)
                await load()
            }
        }
        .sheet(isPresented: $addingW4) {
            EditForm(title: "W-4", fields: ProfileDraftForm.w4Fields, original: W4Body()) { body, key in
                _ = try await model.client?.putW4(jobId: id, body: body, idempotencyKey: key)
                await load()
            }
        }
        .task { await load() }
        .refreshable { await load() }
    }

    private static func w4Title(_ w: W4Body) -> String {
        w.exempt == true ? "Exempt" : ProfileDraftForm.w4Statuses.first { $0.value == w.filingStatus }?.label ?? "W-4"
    }

    private static func w4Detail(_ w: W4Body) -> String? {
        let parts = [
            w.signedOn.map { "Signed \(DayText.display($0))" },
            w.multipleJobs == true ? "Multiple jobs" : nil,
            w.extraWithholdingCents.flatMap { $0 > 0 ? "\(Money.format($0)) extra a paycheck" : nil },
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func stateW4Detail(_ w: StateW4Body) -> String? {
        // lines 1a and 1b together: the total payroll uses
        let claimed = [w.allowances, w.additionalAllowances].compactMap { $0 }
        let allowances = claimed.reduce(0, +)
        let parts = [
            w.exempt == true ? "Exempt" : nil,
            claimed.isEmpty ? nil : allowances == 1 ? "1 allowance" : "\(allowances) allowances",
            w.extraWithholdingCents.flatMap { $0 > 0 ? "\(Money.format($0)) extra a paycheck" : nil },
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    @ViewBuilder private func paySchedule(_ detail: JobDetail) -> some View {
        if let text = detail.payScheduleText {
            if detail.confirmedSchedule == nil, !detail.payDaysUnset {
                LabeledContent("Pay schedule", value: text)
            } else {
                // the proposal under the title, so the button keeps the trailing edge
                LabeledContent {
                    if let body = detail.confirmedSchedule {
                        WriteButton(title: "Confirm") { key in
                            _ = try await model.client?.patchJob(id: id, body: body, from: detail.job.fields, idempotencyKey: key)
                            await load()
                        }
                    } else {
                        Button("Set pay days") { editing = true }.buttonStyle(.borderless)
                    }
                } label: {
                    VStack(alignment: .leading) {
                        Text("Pay schedule")
                        Text(text).textStyle(.subhead, color: Palette.secondaryText)
                    }
                }
            }
        }
    }

    @ViewBuilder private func pay(_ detail: JobDetail) -> some View {
        let job = detail.job.fields
        // an offer letter's pages
        LabeledContent("Status", value: ProfileView.statuses.first { $0.value == job.status }?.label ?? job.status ?? "")
            .keptDocument(documents[DocumentLink(recordType: .job, recordId: id)]) { await load(); await onChange() }
        if let title = job.title { LabeledContent("Title", value: title) }
        if let start = job.startDate { LabeledContent("Start", value: DayText.display(start)) }
        if let end = job.endDate { LabeledContent("End", value: DayText.display(end)) }
        paySchedule(detail)
        ReimburserRow(detail: detail) { await load() }
        let rates = [("Base pay a year", job.baseCents), ("Monthly salary", job.monthlyCents), ("Hourly rate", job.hourlyCents)]
        ForEach(rates.compactMap { label, cents in cents.map { (label, $0) } }, id: \.0) { label, cents in
            LabeledContent(label) { MoneyText(cents: cents, colored: false) }
        }
        if let hours = job.hoursPerWeek { LabeledContent("Hours per week", value: hours.formatted()) }
        if let bonus = job.bonusTargetPct { LabeledContent("Bonus target", value: (bonus / 100).formatted(.percent)) }
        if let signing = job.signingBonusCents { LabeledContent("Signing bonus") { MoneyText(cents: signing, colored: false) } }
        if let relocation = job.relocationCents { LabeledContent("Relocation") { MoneyText(cents: relocation, colored: false) } }
        if let note = job.note { Text(note).textStyle(.subhead, color: Palette.secondaryText) }
    }

    private func load() async {
        guard let client = model.client else { return }
        do {
            async let kept = client.documents()
            detail = try await client.job(id: id)
            documents = ((try? await kept) ?? []).byLink
            error = nil
        } catch {
            self.error = errorMessage(error)
        }
    }

    static let fields: [DraftField<CreateJobBody>] =
        [.init(key: "status", label: "Status", kind: .choice(\.status, ProfileView.statuses), required: true)] + ProfileDraftForm.jobFields

    private static let newGrant = { var g = GrantBody(); g.kind = "rsu"; return g }()

    static func amount(shares: Double?, valueCents: Int?) -> String {
        [shares.map { "\($0.formatted()) shares" }, valueCents.map { Money.format($0) }].compactMap { $0 }.joined(separator: " · ")
    }

    private static func grantTitle(_ g: GrantBody) -> String {
        let kind = g.kind == "option" ? "Option" : "RSU"
        return [kind, amount(shares: g.shares, valueCents: g.valueCents), g.strikeCents.map { "strike \(Money.format($0))" }]
            .compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " · ")
    }

    private static func schedule(_ g: GrantBody) -> String? {
        let parts = [
            g.grantDate.map { "Granted \(DayText.display($0))" },
            g.vestMonths.map { "over \($0) months" },
            g.vestEveryMonths.map { "every \($0)" },
            g.cliffMonths.flatMap { $0 > 0 ? "\($0)-month cliff" : nil },
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// A W-2 or 1099: tap to edit, swipe to delete.
struct TaxFormRow: View {
    @Environment(AppModel.self) private var model
    let form: TaxForm
    let document: KeptDocument?
    let onChange: () async -> Void

    var body: some View {
        let kind = ProfileDraftForm.formKinds.first { $0.value == form.kind }?.label ?? "Form"
        EditRow(title: kind, fields: ProfileDraftForm.formFields, original: form.fields,
                row: ListRow(title: [kind, form.year.map(String.init)].compactMap { $0 }.joined(separator: " "), subtitle: form.payer) {
                    if let amount = form.amountCents { MoneyText(cents: amount, colored: false) }
                }) { body, key in
            _ = try await model.client?.patchTaxForm(id: form.id, body: body, from: form.fields, idempotencyKey: key)
            await onChange()
        }
        .deleteSwipe("Delete this form?") { client, key in
            try await client.deleteTaxForm(id: form.id, idempotencyKey: key)
            await onChange()
        }
        .keptDocument(document, onChange: onChange)
    }
}

/// A pay stub: tap to edit, link or unlink its deposits, swipe to delete. `fields` may add a job choice.
struct PayStubRow: View {
    @Environment(AppModel.self) private var model
    let stub: PayStub
    var fields = ProfileDraftForm.stubFields
    /// its reimbursement can't be split off for the owner: several deposits, or one that no longer matches the net
    var byHand = false
    let document: KeptDocument?
    let onChange: () async -> Void
    @State private var linking = false

    var body: some View {
        HStack {
            EditRow(title: "Pay stub", fields: fields, original: stub.fields, check: \.balanceProblem,
                    row: ListRow(title: stub.payDate.map(DayText.display) ?? "Pay stub",
                                 subtitle: [byHand ? "Split the reimbursement by hand" : nil,
                                            stub.kind == "regular" ? nil : PayStubBody.kinds.first { $0.value == stub.kind }?.label,
                                            stub.netCents.map { "Net \(Money.format($0))" },
                                            stub.fields.stateLines.compactMap(\.state).joined(separator: ", "), stub.transactionIds.isEmpty ? nil : "Linked"]
                                    .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))) { body, key in
                _ = try await model.client?.patchPayStub(id: stub.id, body: body.stated(from: stub.fields), from: stub.fields, idempotencyKey: key)
                await onChange()
            }
            if stub.transactionIds.isEmpty {
                Button("Link…") { linking = true }.buttonStyle(.borderless)
            } else {
                UnlinkButton(stub: stub, onUnlinked: onChange)
            }
        }
        .deleteSwipe("Delete this pay stub?") { client, key in
            try await client.deletePayStub(id: stub.id, idempotencyKey: key)
            await onChange()
        }
        .sheet(isPresented: $linking, onDismiss: { Task { await onChange() } }, content: { PayStubLinkSheet(stub: stub) })
        .keptDocument(document, onChange: onChange)
    }
}

/// A one-tap write; a retry after an unknown outcome reuses its key.
private struct WriteButton: View {
    let title: String
    /// once a failure's alert closes (a reload before then could take the row, and the alert with it)
    var afterError: () async -> Void = {}
    let action: (String) async throws -> Void
    @State private var writes = WriteGuard()
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        Button(title) { Task { await write() } }
            .buttonStyle(.borderless)
            .disabled(busy)
            .alert(error ?? "", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil; Task { await afterError() } } })) {}
    }

    private func write() async {
        // a second tap before the row disables
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            try await action(writes.key)
            writes.didSucceed()
        } catch {
            writes.didFail(error)
            self.error = writes.unresolved ? "Couldn't confirm the save. Tap \(title) to retry; it won't be applied twice." : errorMessage(error)
        }
    }
}

/// Who pays back the job's expenses, from IOUs: picking saves at once.
private struct ReimburserRow: View {
    @Environment(AppModel.self) private var model
    let detail: JobDetail
    let onChange: () async -> Void
    // its own alert: the screen's reload on coming back from the picker would clear an inline error
    @State private var error: String?

    var body: some View {
        NavigationLink {
            PersonPicker(selection: Binding(get: { detail.reimburserPersonId }, set: { id in Task { await save(id) } }),
                         noneTitle: "No one", title: "Reimbursed by")
        } label: {
            LabeledContent("Reimbursed by", value: detail.reimburser?.name ?? "No one")
        }
        .alert(error ?? "", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {}
        if let note = detail.reimburserNote { Text(note).textStyle(.subhead, color: Palette.secondaryText) }
    }

    private func save(_ personId: String?) async {
        guard let client = model.client, personId != detail.reimburserPersonId else { return }
        var body = detail.job.fields
        body.reimburserPersonId = personId
        do {
            // a fresh key each time: picking again after an unknown outcome sets the same person, which changes nothing
            _ = try await client.patchJob(id: detail.job.id, body: body, from: detail.job.fields, idempotencyKey: WriteGuard().key)
            await onChange()
        } catch {
            self.error = errorMessage(error)
            // the save may have gone through: the next pick compares against what the server has
            await onChange()
        }
    }
}

/// Unlinks a stub's deposits after a confirmation.
private struct UnlinkButton: View {
    @Environment(AppModel.self) private var model
    let stub: PayStub
    let onUnlinked: () async -> Void
    @State private var confirming = false
    @State private var writes = WriteGuard()
    @State private var error: String?

    var body: some View {
        Button("Unlink") { confirming = true }
            .buttonStyle(.borderless)
            .confirmationDialog(stub.transactionIds.count > 1 ? "Unlink this paycheck's deposits?" : "Unlink this paycheck's deposit?",
                                isPresented: $confirming, titleVisibility: .visible) {
                Button("Unlink", role: .destructive) { Task { await unlink() } }
            }
            .alert(error ?? "", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {}
    }

    private func unlink() async {
        guard let client = model.client else { return }
        do {
            _ = try await client.linkPayStub(id: stub.id, transactionIds: [], idempotencyKey: writes.key)
            writes.didSucceed()
            await onUnlinked()
        } catch {
            writes.didFail(error)
            self.error = writes.unresolved ? "Couldn't confirm the unlink. Unlink again to retry; it won't be applied twice." : errorMessage(error)
        }
    }
}

/// The deposits a saved pay stub can link: one, or several that add up to its net (a paycheck split across accounts); linking closes it.
/// A single deposit whose stub has a reimbursement can be split in the same step into pay and a payback from the job's reimburser.
struct PayStubLinkSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let stub: PayStub
    var header = "Which deposits are this paycheck?"
    /// instead of closing the sheet, as when more stubs read off the same file come next
    var onClose: (() -> Void)?
    @State private var matches: PayStubMatches?
    @State private var matchesError: String?
    @State private var selected: Set<String> = []
    @State private var split = true
    @State private var writes = WriteGuard()
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        let net = stub.netCents ?? 0
        let total = matches?.deposits.filter { selected.contains($0.id) }.reduce(0) { $0 + $1.amountCents } ?? 0
        Sheet(title: "Link deposit", saveTitle: "Link", canSave: !busy && !selected.isEmpty && total == net, busy: busy, unresolved: writes.unresolved,
              dirty: false, onCancel: { close() }, onSave: { Task { await link() } }) { // swiftlint:disable:this multiple_closures_with_trailing_closure
            Section {
                if let matches {
                    if matches.deposits.isEmpty {
                        Text("No deposit within 3 days of the pay date yet. You can link it later.").textStyle(.subhead, color: Palette.secondaryText)
                    }
                    ForEach(matches.deposits) { t in
                        Button {
                            if selected.contains(t.id) { selected.remove(t.id) } else { selected.insert(t.id) }
                        } label: {
                            HStack {
                                Image(systemName: selected.contains(t.id) ? "checkmark.circle.fill" : "circle").foregroundStyle(Palette.accent)
                                TransactionRow(transaction: t)
                            }
                        }
                        .buttonStyle(.plain)
                        // after an unconfirmed link only the same deposits may be retried
                        .disabled(busy || writes.unresolved)
                        .accessibilityAddTraits(selected.contains(t.id) ? .isSelected : [])
                    }
                } else if let matchesError {
                    InlineError(message: matchesError)
                    Button("Try again") { Task { await loadMatches() } }
                } else {
                    ProgressView().frame(maxWidth: .infinity)
                }
            } header: { Text(header) } footer: {
                if matches?.deposits.isEmpty == false {
                    Text("Selected \(Money.format(total)) of \(Money.format(net)) net")
                        .textStyle(.caption, color: total == net ? Palette.secondaryText : Palette.loss)
                }
            }
            if let offer = matches?.split(for: selected) {
                Section {
                    // after an unconfirmed link the retry must send the same body
                    Toggle("Split off \(Money.format(offer.reimbursementCents)) from \(offer.personName)", isOn: $split).disabled(busy || writes.unresolved)
                } footer: {
                    let pay = offer.categoryId == nil ? "Uncategorized" : "in \(model.categoryName(offer.categoryId))"
                    Text("Pay \(Money.format(offer.payCents)) stays \(pay). \(offer.balanceText).").textStyle(.caption, color: Palette.secondaryText)
                }
            } else if let hint = matches?.reimbursementHintText {
                Section { Text(hint).textStyle(.subhead, color: Palette.secondaryText) }
            }
            if let error { Section { InlineError(message: error) } }
        }
        .task { await loadMatches() }
    }

    private func close() { if let onClose { onClose() } else { dismiss() } }

    private func loadMatches() async {
        guard matches == nil, let client = model.client else { return }
        matchesError = nil
        do {
            let m = try await client.payStubMatches(id: stub.id)
            matches = m
            selected = Set(stub.transactionIds.isEmpty ? m.suggestions.first ?? [] : stub.transactionIds)
        } catch {
            matchesError = errorMessage(error)
        }
    }

    private func link() async {
        guard let client = model.client else { return }
        busy = true
        defer { busy = false }
        error = nil
        do {
            let ids = matches?.deposits.map(\.id).filter(selected.contains) ?? []
            let splitting = split && matches?.split(for: selected) != nil
            _ = try await client.linkPayStub(id: stub.id, transactionIds: ids, splitReimbursement: splitting, idempotencyKey: writes.key)
            writes.didSucceed()
            // the person's balance changed
            if splitting { await model.refreshReferenceData() }
            close()
        } catch {
            writes.didFail(error)
            self.error = writes.unresolved ? "Couldn't confirm the link. Tap Link to retry; it won't be applied twice." : errorMessage(error)
            // the split was refused: the offer shown is out of date, and without one Link sends none
            if case .api(status: 409, let body)? = error as? ClientError, body.code == "NO_REIMBURSEMENT_SPLIT",
               let fresh = try? await client.payStubMatches(id: stub.id) { matches = fresh }
        }
    }
}
