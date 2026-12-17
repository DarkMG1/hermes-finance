import HermesKit
import LocalAuthentication
import os
import SwiftUI

private let log = Logger(subsystem: "Hermes", category: "lock")

/// Face ID on a cold launch and after `LockPolicy.grace` seconds away; the privacy cover whenever the app isn't active.
/// The server token is in memory only between an unlock and the next lock: that Face ID check is what reads it from the keychain.
@MainActor @Observable
final class AppLock {
    private let cover = PrivacyCover()
    private var locked = false
    private var launched = false
    private var backgroundedAt: ContinuousClock.Instant?
    private var authenticating = false
    private var promptOnReturn = false
    private var hasToken = false
    private var isActive = false
    private(set) var testModeUntil: ContinuousClock.Instant?
    private var testToken: String?
    private var testModeTask: Task<Void, Never>?
    var testModeOn: Bool { testModeUntil.map { ContinuousClock.now < $0 } ?? false }
    /// A late Face ID result cannot survive a background, lock or disconnect.
    private var generation = 0
    /// `generation` when Connect was tapped, and the enrolled faces then: a change to them before the connection completes voids it.
    private var connectGeneration: Int?
    private var connectFaces: Data?
    private var failure: String?
    /// Token reads that failed with the faces unchanged, this session: from 3 on, the lock cover also offers Sign out.
    private var failedReads = 0
    private static let readFailure = "Couldn't read the server token. Try again."
    private static let tokenFaces = "faceIDTokenFaces"
    private let isConnected: @MainActor () -> Bool
    private let onToken: @MainActor (String?) -> Void
    let onFacesChanged: @MainActor () -> Void
    private let onSignOut: @MainActor () -> Void

    /// The financial profile is unlocked: any return from the background asks for Face ID, so it can keep what's open.
    var profileOpen = false
    /// Ask is unlocked: the same, so it stays unlocked behind that one Face ID.
    var askOpen = false
    private var keepsOpen: Bool { profileOpen || askOpen }
    var canImportDocuments: Bool { isActive && !locked && connectGeneration == nil && !cover.isVisible }
    private var unlockedAt: ContinuousClock.Instant?
    /// Face ID opened the app a moment ago, for something sent to it: what that opens needn't ask again.
    var justUnlocked: Bool { unlockedAt.map { ContinuousClock.now - $0 < .seconds(5) } ?? false }

    init(isConnected: @escaping @MainActor () -> Bool, onToken: @escaping @MainActor (String?) -> Void,
         onSignOut: @escaping @MainActor () -> Void, onFacesChanged: @escaping @MainActor () -> Void) {
        self.isConnected = isConnected
        self.onToken = onToken
        self.onSignOut = onSignOut
        self.onFacesChanged = onFacesChanged
    }

    /// In this iPhone's keychain, so an edited backup can't turn the lock off. On unless turned off behind Face ID.
    static var requireFaceID: Bool {
        get { KeychainStore.hermes.read("requireFaceID") != "off" }
        set { if newValue { KeychainStore.hermes.delete("requireFaceID") } else { try? KeychainStore.hermes.write("requireFaceID", "off") } }
    }

    /// False when no Face ID is enrolled or available, so there is nothing to unlock with. No passcode fallback.
    static var canUseFaceID: Bool { LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) }

    /// Why Face ID can't run now; nil when it can.
    static var faceIDProblem: String? {
        var error: NSError?
        guard !LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else { return nil }
        return failureMessage(error) ?? "Set up Face ID in iOS Settings, then try again."
    }

    /// Saves the token behind Face ID with the enrolled faces it is bound to, so a failed read can tell a change from a glitch.
    static func protect(_ token: String) throws {
        try KeychainStore.hermes.writeProtected(KeychainStore.faceIDToken, token)
        if let faces = enrolledFaces { try? KeychainStore.hermes.write(tokenFaces, faces.base64EncodedString()) }
    }

    private static var enrolledFaces: Data? {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        return context.domainState.biometry.stateHash
    }

    /// Locking depends on this, not `canUseFaceID`: lockout, a reset Face ID, or Face ID turned off for Hermes must not open it unlocked.
    /// Remembered once seen: with Face ID turned off for Hermes, iOS may report no biometry at all.
    static var hasBiometricHardware: Bool {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        // the keychain copy can't be cleared by an edited backup; the old UserDefaults one can only add locking
        let seen = KeychainStore.hermes.read("biometricHardwareSeen") != nil
        guard context.biometryType != .none else { return seen || UserDefaults.standard.bool(forKey: "biometricHardwareSeen") }
        if !seen { try? KeychainStore.hermes.write("biometricHardwareSeen", "1") }
        return true
    }

    /// `failed` carries a one-line reason when Face ID can't run at all; nil after a cancel.
    enum OwnerCheck { case confirmed(token: String), failed(String?), facesChanged }

    /// Someone who knows the passcode can add a face in iOS Settings; a changed enrolled-face set means Face ID no longer proves the owner.
    /// The token is bound to the faces enrolled when it was saved, so a token Face ID can no longer open means they changed: sign out.
    static func confirmOwner(reason: String) async -> OwnerCheck {
        let context = LAContext()
        context.localizedFallbackTitle = ""
        defer { context.invalidate() }
        var unavailable: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &unavailable) else {
            return .failed(failureMessage(unavailable))
        }
        do {
            guard try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) else { return .failed(nil) }
        } catch {
            return .failed(failureMessage(error))
        }
        // the check just passed opens the token: one prompt, and never a second one
        context.interactionNotAllowed = true
        let keychain = KeychainStore.hermes
        let (token, status) = keychain.lookup(KeychainStore.faceIDToken, context: context)
        if let token { return .confirmed(token: token) }
        // iOS deletes an item bound to .biometryCurrentSet when the enrolled faces change, so only "not found" means they changed
        guard status == errSecItemNotFound else {
            log.error("token read failed status=\(status)")
            let saved = keychain.read(tokenFaces).flatMap { Data(base64Encoded: $0) }
            if let saved, saved != context.domainState.biometry.stateHash { return .facesChanged }
            return .failed(readFailure)
        }
        // first unlock after the update: the old token moves behind Face ID if the faces are still those saved when it was entered
        let legacyBaseline = "faceIDDomainState"
        guard let plain = keychain.read("apiToken"), let saved = UserDefaults.standard.data(forKey: legacyBaseline),
              saved == context.domainState.biometry.stateHash else {
            return .facesChanged
        }
        do {
            try protect(plain)
        } catch {
            log.error("token move failed: \(String(describing: error))")
            return .failed("Couldn't save the server token behind Face ID. Try again.")
        }
        keychain.delete("apiToken")
        UserDefaults.standard.removeObject(forKey: legacyBaseline)
        return .confirmed(token: plain)
    }

    func startTestMode() async -> OwnerCheck {
        let started = generation
        let result = await Self.confirmOwner(reason: "Start device test mode")
        guard generation == started, isConnected(), !locked, testModeUntil == nil else { return .failed(nil) }
        guard case .confirmed(let token) = result else { return result }
        let deadline = ContinuousClock.now + .seconds(15 * 60)
        testToken = token
        testModeUntil = deadline
        cover.showBanner(until: deadline) { [weak self] in self?.endTestMode() }
        testModeTask = Task { [weak self] in
            try? await Task.sleep(until: deadline, clock: .continuous)
            if !Task.isCancelled { self?.endTestMode() }
        }
        return result
    }

    func endTestMode() {
        guard testModeUntil != nil else { return }
        testModeTask?.cancel()
        testModeTask = nil
        testToken = nil
        testModeUntil = nil
        cover.hideBanner()
        UserDefaults.standard.set(true, forKey: "hideBalances")
        if isConnected() { lock() }
    }

    func didDisconnect() {
        generation += 1
        endTestMode()
    }

    /// A Face ID check started inside the app (Show balances). The prompt makes the scene inactive, which shows the privacy cover;
    /// hide it as soon as Face ID answers, as an unlock does, instead of after the prompt's dismiss animation.
    func confirmOwnerInApp(reason: String) async -> OwnerCheck {
        let started = generation
        let result: OwnerCheck
        if let testToken {
            guard testModeOn, isActive else { return .failed(nil) }
            result = .confirmed(token: testToken)
        } else {
            result = await Self.confirmOwner(reason: reason)
        }
        // backgrounded or locked since the prompt: phaseChanged owns the cover, and a late success must not show balances again
        guard generation == started else { return .failed(nil) }
        if !locked { cover.hide() }
        return result
    }

    private static func failureMessage(_ error: Error?) -> String? {
        switch (error as? LAError)?.code {
        case .biometryLockout?: "Face ID is locked. Unlock your iPhone with its passcode, then try again."
        case .biometryNotEnrolled?: "Set up Face ID in iOS Settings, then try again."
        case .passcodeNotSet?: "Set a passcode and Face ID in iOS Settings, then try again."
        case .biometryNotAvailable?: "Allow Face ID for Hermes in iOS Settings, then try again."
        default: nil
        }
    }

    private func showLocked() {
        cover.show(locked: true, message: failure, signOut: signOut) { [weak self] in self?.authenticate() }
    }

    /// Always a way forward when the token can't be read: the owner signs out and enters it again.
    private var signOut: (() -> Void)? {
        guard failedReads >= 3 else { return nil }
        return { [weak self] in
            guard let self else { return }
            failedReads = 0
            onSignOut()
            locked = false
            failure = nil
            cover.hide()
        }
    }

    /// Called right before the Connect screen sends the server token.
    func connectStarting() {
        connectGeneration = generation
        connectFaces = Self.enrolledFaces
    }

    func connectFailed() {
        connectGeneration = nil
    }

    /// Called when the Connect screen succeeds: ask for Face ID right away, as a cold launch does.
    /// A restored session (no Connect tap) is locked by `phaseChanged`; locking again here would void its Face ID result.
    func didConnect(enabled: Bool) {
        guard connectGeneration != nil else { return }
        launched = true
        backgroundedAt = nil
        // the token was just bound to the faces enrolled now: trusted when they are still those enrolled at the tap. Leaving the app
        // meanwhile (to copy the token) is fine; a face added in iOS Settings meanwhile is not
        let trusted = connectFaces != nil && connectFaces == Self.enrolledFaces
        connectGeneration = nil
        guard Self.hasBiometricHardware else { return }
        if !trusted {
            onFacesChanged()
        } else if enabled {
            lock()
        } else {
            hasToken = true
        }
    }

    /// Drops the token as well: only the Face ID check that ends this lock reads it again.
    private func lock() {
        generation += 1
        locked = true
        failure = nil
        hasToken = false
        onToken(nil)
        showLocked()
        promptOnReturn = !isActive
        if isActive { authenticate() }
    }

    func phaseChanged(to phase: ScenePhase, enabled: Bool) {
        isActive = phase == .active
        if phase == .background {
            generation += 1
            backgroundedAt = backgroundedAt ?? .now
        }
        guard isConnected() else {
            // not connected: nothing to lock; didConnect locks once the Connect screen succeeds.
            // `launched` stays as is: a connection loaded at a later .active (prewarm while locked) still gets the launch lock
            locked = false
            backgroundedAt = nil
            if phase == .active { cover.hide() } else { cover.show(locked: false, message: nil) {} }
            return
        }
        let testing = testModeOn
        if testModeUntil != nil && !testing {
            backgroundedAt = nil
            endTestMode()
            return
        }
        switch phase {
        case .background, .inactive:
            cover.show(locked: locked, message: failure, signOut: signOut) { [weak self] in self?.authenticate() }
        case .active:
            // the Face ID prompt itself makes the app inactive then active again: that return has no backgroundedAt, so it never re-prompts
            let due = !launched || backgroundedAt != nil
            let awayFor = launched ? backgroundedAt.map { Self.seconds(ContinuousClock.now - $0) } : nil
            let shouldLock = due && Self.hasBiometricHardware
                && LockPolicy.shouldLock(enabled: enabled, awayFor: awayFor, profileOpen: keepsOpen, hasToken: hasToken, testMode: testing)
            launched = true
            backgroundedAt = nil
            if locked && promptOnReturn {
                promptOnReturn = false
                showLocked()
                authenticate()
            } else if shouldLock {
                lock()
            } else if locked && (enabled || keepsOpen || !hasToken) {
                showLocked()
            } else {
                locked = false
                cover.hide()
            }
        @unknown default:
            break
        }
    }

    private static func seconds(_ duration: Duration) -> TimeInterval {
        TimeInterval(duration.components.seconds) + TimeInterval(duration.components.attoseconds) / 1e18
    }

    private func authenticate() {
        guard !authenticating else { return }
        authenticating = true
        let started = generation
        Task {
            defer { authenticating = false }
            switch await Self.confirmOwner(reason: "Unlock Hermes") {
            case .confirmed(let token):
                // backgrounded or locked again since the prompt: ignore the success
                guard generation == started else { return }
                locked = false
                failure = nil
                failedReads = 0
                hasToken = true
                onToken(token)
                unlockedAt = ContinuousClock.now
                // the scene is still inactive while the prompt dismisses; the unchanged generation proves no background since
                cover.hide()
            case .failed(let message):
                failure = message
                if message == Self.readFailure { failedReads += 1 }
                if locked { showLocked() }
            case .facesChanged:
                onFacesChanged()
                locked = false
                failure = nil
                cover.hide()
            }
        }
    }
}
