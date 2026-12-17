import SwiftUI

enum Appearance: String, CaseIterable, Identifiable {
    case system, light, dark
    var id: Self { self }
    var title: String { rawValue.capitalized }
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

@main
struct HermesApp: App {
    @State private var model: AppModel
    @AppStorage("appearance") private var appearance = Appearance.system
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var lock: AppLock
    @State private var checkedInbox = false
    @State private var importAlert: UIAlertController?

    init() {
        let model = AppModel()
        _model = State(initialValue: model)
        _lock = State(initialValue: AppLock(isConnected: { model.reader != nil }, onToken: model.setToken, onSignOut: model.disconnect, onFacesChanged: {
            UserDefaults.standard.set(true, forKey: "faceIDChanged")
            model.disconnect()
        }))
        // an x to clear a single-line text field (payee, account name, ...)
        UITextField.appearance().clearButtonMode = .whileEditing
        UserDefaults.standard.set(true, forKey: "hideBalances")
    }

    private var importReady: Bool {
        lock.canImportDocuments && !model.csvImports.files.isEmpty && !model.csvImports.busy && model.importNote == nil
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if model.reader == nil { ConnectView() } else { MainTabs() }
            }
            .modifier(TestModeBanner())
            .environment(model)
            .environment(lock)
            .environment(model.receiptQueue)
            .tint(Palette.accent)
            .preferredColorScheme(appearance.colorScheme)
            .onOpenURL { url in
                if url.isFileURL, url.pathExtension.lowercased() == "pdf" { model.openPDF(url) } else { model.queueCSV(.success(url)) }
            }
            .onChange(of: importReady, initial: true) { _, ready in
                if ready { Task { await model.importCSV(ready: lock.canImportDocuments) } }
            }
            .task(id: lock.canImportDocuments ? model.importNote : nil) { await presentImportNote() }
            .task(id: lock.canImportDocuments ? model.csvConfirmation?.name : nil) { await presentCSVConfirmation() }
            .task {
                await model.refreshReferenceData(coalescing: true)
            }
            .onChange(of: model.reader != nil) { _, connected in
                if connected { lock.didConnect(enabled: AppLock.requireFaceID) } else { lock.endTestMode() }
            }
            .onChange(of: scenePhase, initial: true) { _, phase in
                // balances hide whenever Hermes leaves the screen; showing them again needs Face ID
                if phase == .background {
                    UserDefaults.standard.set(true, forKey: "hideBalances")
                    // an open financial profile keeps its PDF behind the lock, like the rest of what's open there
                    if !lock.profileOpen { model.openedPDF = nil }
                }
                if phase == .active {
                    model.loadStoredConnection()
                    if !checkedInbox {
                        checkedInbox = true
                        // A launch URL may not have reached onOpenURL yet.
                        if !appDelegate.hasLaunchURL { model.removeStaleInboxCSVs() }
                    }
                }
                if phase == .active { Task { await model.receiptQueue.retryAll(client: model.client) } }
                lock.phaseChanged(to: phase, enabled: AppLock.requireFaceID)
            }
        }
    }

    private func presentImportNote() async {
        guard lock.canImportDocuments, let note = model.importNote else {
            importAlert?.dismiss(animated: false)
            importAlert = nil
            return
        }
        if let importAlert {
            importAlert.message = note
        }
        while !Task.isCancelled && lock.canImportDocuments && model.importNote == note {
            if importAlert?.presentingViewController == nil {
                importAlert = nil
                if let presenter = alertPresenter() {
                    let alert = UIAlertController(title: "Apple Card import", message: note, preferredStyle: .alert)
                    alert.addAction(UIAlertAction(title: "OK", style: .cancel) { _ in
                        importAlert = nil
                        model.importNote = nil
                    })
                    importAlert = alert
                    presenter.present(alert, animated: true)
                }
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
    }

    /// Asks before a CSV posts, over whatever sheet is open; locking takes the alert down until the next unlock.
    private func presentCSVConfirmation() async {
        var alert: UIAlertController?
        defer { alert?.dismiss(animated: false) }
        while !Task.isCancelled && lock.canImportDocuments, let pending = model.csvConfirmation {
            if alert?.presentingViewController == nil, let presenter = alertPresenter() {
                let ask = UIAlertController(title: "Import \(pending.rows) \(pending.rows == 1 ? "row" : "rows")?",
                                            message: "From \(pending.name), into Apple Card.", preferredStyle: .alert)
                ask.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in pending.answer(false) })
                ask.addAction(UIAlertAction(title: "Import", style: .default) { _ in pending.answer(true) })
                alert = ask
                presenter.present(ask, animated: true)
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
    }

    /// The top view controller, when it can present an alert now.
    private func alertPresenter() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
        var presenter = scene?.windows.first { $0.isKeyWindow && $0.windowLevel == .normal }?.rootViewController
        while let presented = presenter?.presentedViewController { presenter = presented }
        guard let presenter, !(presenter is UIAlertController), !presenter.isBeingPresented, !presenter.isBeingDismissed,
              presenter.transitionCoordinator == nil, presenter.viewIfLoaded?.window != nil else { return nil }
        return presenter
    }
}

struct TestModeBanner: ViewModifier {
    @Environment(AppLock.self) private var lock

    func body(content: Content) -> some View {
        content.safeAreaInset(edge: .top, spacing: .zero) {
            if let deadline = lock.testModeUntil {
                HStack(spacing: Space.m) {
                    TimelineView(.periodic(from: .now, by: 1)) { _ in
                        let remaining = max(.zero, deadline - ContinuousClock.now)
                        let time = remaining.formatted(.time(pattern: .minuteSecond(padMinuteToLength: 2, roundFractionalSeconds: .up)))
                        Text("Test mode · \(time) left").textStyle(.subhead).monospacedDigit()
                    }
                    Spacer()
                    Button("End now", action: lock.endTestMode).textStyle(.headline, color: Palette.accent)
                }
                .padding(.horizontal, Space.l)
                .padding(.vertical, Space.s)
                .background(Palette.surface)
            }
        }
    }
}

struct MainTabs: View {
    @Environment(AppModel.self) private var model
    @Environment(AppLock.self) private var lock
    @State private var tab = 0
    @State private var openingPDF = false

    /// A gate already open picks the PDF up itself.
    private var pdfWaiting: Bool {
        lock.canImportDocuments && model.openedPDF != nil && model.importNote == nil && !model.profileGateOpen
    }

    var body: some View {
        TabView(selection: $tab) {
            Tab("Home", systemImage: "house", value: 0) { NavigationStack { HomeView() } }
            Tab("Spending", systemImage: "chart.bar", value: 1) { NavigationStack { SpendingView() } }
            Tab("Activity", systemImage: "list.bullet", value: 2) { NavigationStack { ActivityView() } }
            Tab("Ask", systemImage: "sparkles", value: 4) { AskLock(tab: 4) { AskView() } }
            Tab("Settings", systemImage: "gearshape", value: 3) { NavigationStack { SettingsView() } }
        }
        .environment(\.selectedTab, tab)
        .onChange(of: QuickActions.shared.snapRequests) { tab = 0 }
        .onChange(of: model.askDraft != nil) { _, asking in if asking { tab = 4 } }
        .onChange(of: pdfWaiting, initial: true) { _, waiting in
            guard waiting else { return }
            let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
            // SwiftUI silently drops a sheet asked for over another one
            if scene?.windows.first(where: { $0.isKeyWindow && $0.windowLevel == .normal })?.rootViewController?.presentedViewController == nil {
                openingPDF = true
            } else {
                model.openedPDF = nil
                model.importNote = "Close what's open in Hermes, then send the PDF again."
            }
        }
        .sheet(isPresented: $openingPDF) { ProfileGate().modifier(TestModeBanner()) }
    }
}

extension EnvironmentValues {
    /// Tabs keep their navigation stacks, so a screen that must forget something on leaving watches this.
    @Entry var selectedTab = 0
}
