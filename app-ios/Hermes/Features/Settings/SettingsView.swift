import AuthenticationServices
import HermesKit
import SwiftUI
import UniformTypeIdentifiers

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppLock.self) private var lock
    @Environment(\.webAuthenticationSession) private var webAuth
    @AppStorage("appearance") private var appearance = Appearance.system
    @State private var requireFaceID = AppLock.requireFaceID
    @State private var startingTestMode = false
    @State private var testModeError: String?
    @State private var banks: LoadState<[Bank]> = .loading
    @State private var linker = BankLinker()
    @State private var syncWrites = WriteGuard()
    @State private var syncing = false
    @State private var syncNote: String?
    @State private var importing = false
    @State private var confirmDisconnect = false
    @State private var confirmLink = false
    @State private var plaidItems: PlaidItems?
    @State private var removing: Bank?
    @State private var serverSha: String?
    @State private var aiUsage: AiUsage?
    @State private var hasProfile = false
    @State private var openingProfile = false

    private var versionText: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "Hermes \(version) (\(build))" + (serverSha.map { " · server \($0.prefix(7))" } ?? "")
    }

    var body: some View {
        Form {
            Section("Banks") {
                // swiftlint:disable:next multiple_closures_with_trailing_closure
                LoadingContent(state: banks, retry: { Task { await loadBanks() } }) { loaded in
                    ForEach(loaded.value) { bank in
                        ListRow(title: bank.institutionName, subtitle: subtitle(for: bank)) {
                            if bank.status != "ok" {
                                Button("Reconnect") {
                                    Task {
                                        await linker.reconnect(itemId: bank.itemId, model: model, authenticate: authenticate)
                                        await loadBanks()
                                    }
                                }
                                .buttonStyle(.borderless)
                                .disabled(linker.busy)
                            }
                            Button("Remove bank…", systemImage: "trash", role: .destructive) { removing = bank }
                                .labelStyle(.iconOnly)
                                .buttonStyle(.borderless)
                                .disabled(linker.busy)
                                .confirmationDialog("Remove \(bank.institutionName)?", isPresented: Binding(
                                    get: { removing == bank }, set: { if !$0 { removing = nil } }
                                ), titleVisibility: .visible) {
                                    Button("Remove bank", role: .destructive) {
                                        Task {
                                            await linker.remove(bank, model: model)
                                            await loadBanks()
                                        }
                                    }
                                } message: {
                                    Text("Hermes stops syncing it and hides its accounts, and they leave your net worth history; its transactions stay. "
                                         + "Plaid still counts it toward the limit.")
                                }
                        }
                    }
                }
                Button {
                    Task {
                        plaidItems = try? await model.client?.plaidItems()
                        confirmLink = true
                    }
                } label: {
                    HStack { Label("Add bank", systemImage: "plus"); Spacer(); if linker.busy { ProgressView() } }
                }
                .disabled(linker.busy)
                .confirmationDialog("Link a new bank?", isPresented: $confirmLink, titleVisibility: .visible) {
                    if plaidItems.map({ $0.used < $0.limit }) ?? true {
                        Button("Link bank") {
                            Task {
                                await linker.add(model: model, authenticate: authenticate)
                                await loadBanks()
                            }
                        }
                    }
                } message: {
                    Text(BankLinker.linkMessage(plaidItems))
                }
                InlineError(message: linker.error)
                if let note = linker.note { Text(note).textStyle(.caption, color: Palette.secondaryText) }
            }
            Section("Sync") {
                Button { Task { await syncNow() } } label: {
                    HStack { Text("Sync now"); Spacer(); if syncing { ProgressView() } }
                }
                .disabled(syncing)
                if let syncNote { Text(syncNote).textStyle(.caption, color: Palette.secondaryText) }
            }
            Section {
                NavigationLink { ReconcileView() } label: { Label("Reconcile", systemImage: "checkmark.circle") }
                if hasProfile {
                    Button { openingProfile = true } label: { Label("Financial profile", systemImage: "person.text.rectangle") }
                        .foregroundStyle(Palette.text)
                }
            }
            Section {
                Button { importing = true } label: {
                    HStack { Text("Import Apple Card CSV"); Spacer(); if model.csvImports.busy { ProgressView() } }
                }
                .disabled(!model.csvImports.files.isEmpty)
            } header: {
                Text("Apple Card")
            } footer: {
                Text("In Wallet: Apple Card → Card Balance → a statement → Export Transactions.")
            }
            Section {
                Toggle("Require Face ID", isOn: Binding(
                    get: { requireFaceID },
                    set: { on in
                        if on {
                            AppLock.requireFaceID = true
                            requireFaceID = true
                        } else {
                            Task {
                                switch await AppLock.confirmOwner(reason: "Turn off Face ID for Hermes") {
                                case .confirmed:
                                    AppLock.requireFaceID = false
                                    requireFaceID = AppLock.requireFaceID
                                case .failed: break
                                case .facesChanged: lock.onFacesChanged()
                                }
                            }
                        }
                    }
                ))
                    .disabled(!AppLock.canUseFaceID)
            } header: {
                Text("Security")
            } footer: {
                Text(AppLock.canUseFaceID
                     ? "Asks when Hermes opens and after \(Int(LockPolicy.grace)) seconds away."
                     : AppLock.hasBiometricHardware
                     ? "Face ID is unavailable right now. Hermes stays locked until it works again."
                     : "Set up Face ID in iOS Settings to lock Hermes.")
            }
            if AppLock.hasBiometricHardware {
                Section {
                    if let deadline = lock.testModeUntil {
                        Button(action: lock.endTestMode) {
                            TestModeCountdown(deadline: deadline) { Text("End test mode · \($0) left") }
                        }
                    } else {
                        Button("Unlock for 15 minutes") {
                            guard !startingTestMode else { return }
                            startingTestMode = true
                            Task {
                                defer { startingTestMode = false }
                                testModeError = nil
                                switch await lock.startTestMode() {
                                case .confirmed: break
                                case .failed(let message): testModeError = message
                                case .facesChanged: lock.onFacesChanged()
                                }
                            }
                        }
                        .disabled(startingTestMode || !AppLock.canUseFaceID)
                    }
                    InlineError(message: testModeError)
                } header: {
                    Text("Device test mode")
                } footer: {
                    Text("Face ID prompts inside Hermes pass for 15 minutes. Turning off Face ID still asks.")
                }
            }
            Section("Appearance") {
                Picker("Appearance", selection: $appearance) {
                    ForEach(Appearance.allCases) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
            }
            Section {
                LabeledContent("Address", value: model.serverURL)
                if let aiUsage {
                    LabeledContent("AI this month") {
                        HStack(spacing: Space.xs) {
                            MoneyText(cents: aiUsage.costCents, colored: false)
                            if let cap = aiUsage.capCents {
                                Text("of").textStyle(.body, color: Palette.secondaryText)
                                MoneyText(cents: cap, colored: false)
                            }
                            if aiUsage.backupActive { Text("· backup key").textStyle(.body, color: Palette.secondaryText) }
                        }
                    }
                }
                Button("Disconnect", role: .destructive) { confirmDisconnect = true }
                    .confirmationDialog("Disconnect from this server?", isPresented: $confirmDisconnect, titleVisibility: .visible) {
                        Button("Disconnect", role: .destructive) { model.disconnect() }
                    }
            } header: {
                Text("Server")
            } footer: {
                Text(versionText).textStyle(.caption, color: Palette.secondaryText)
            }
        }
        .themedForm()
        // the version footer sits last, under the floating tab bar, unless the scroll can go a little further
        .contentMargins(.bottom, Space.xl, for: .scrollContent)
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .task { serverSha = try? await model.reader?.read("/v1/health", as: Health.self).value.gitSha }
        .task { await loadBanks() }
        // an older server has no usage route: the row stays hidden
        .task { await loadAiUsage() }
        .task { await checkProfile() }
        .refreshable { await loadBanks(); await loadAiUsage(); await checkProfile() }
        .sheet(isPresented: $openingProfile) { ProfileGate() }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.commaSeparatedText]) { result in
            model.queueCSV(result)
        }
    }

    private func authenticate(_ url: URL) async throws -> URL {
        try await webAuth.authenticate(using: url, callback: .customScheme(HermesKit.callbackScheme),
                                       preferredBrowserSession: nil, additionalHeaderFields: [:])
    }

    private func subtitle(for bank: Bank) -> String {
        switch bank.status {
        case "login_required": return "Needs you to sign in again"
        case "error": return "Sync error\(bank.lastErrorCode.map { " (\($0))" } ?? "")"
        default:
            guard let at = bank.lastSyncedAt, let date = try? Date(at, strategy: .iso8601) else { return "Not synced yet" }
            return "Synced \(date.formatted(.relative(presentation: .named)))"
        }
    }

    /// A failed refresh keeps the last value; only an older server (404) hides the row.
    private func loadAiUsage() async {
        do {
            aiUsage = try await model.client?.aiUsage()
        } catch ClientError.api(404, _) {
            aiUsage = nil
        } catch {}
    }

    /// Only an older server hides the row; the probe carries no profile data, which loads behind Face ID.
    private func checkProfile() async {
        hasProfile = (try? await model.client?.hasProfile()) ?? true
    }

    private func loadBanks() async {
        guard let reader = model.reader else { return }
        do {
            let loaded = try await reader.read("/v1/banks", as: [Bank].self)
            guard !Task.isCancelled else { return }
            banks = .loaded(loaded)
        } catch {
            guard !Task.isCancelled else { return }
            banks = .failed(errorMessage(error))
        }
    }

    private func syncNow() async {
        guard let client = model.client else { return }
        syncing = true
        defer { syncing = false }
        do {
            let status = try await client.sync(idempotencyKey: syncWrites.key)
            syncWrites.didSucceed()
            let added = status.items.reduce(0) { $0 + $1.added }
            let changed = status.items.reduce(0) { $0 + $1.modified + $1.removed }
            let problems = status.items.filter { $0.result != "ok" && $0.result != "already_running" }.count
            syncNote = "\(added) new, \(changed) changed" + (problems > 0 ? " · \(problems) bank(s) need attention" : "")
            await loadBanks()
        } catch {
            syncWrites.didFail(error)
            syncNote = errorMessage(error)
        }
    }
}
