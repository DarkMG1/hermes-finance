import SwiftUI
import UIKit

/// An opaque window above the app, sheets included, so the app switcher never shows balances.
/// With `locked` it also offers Unlock.
@MainActor @Observable
final class PrivacyCover {
    private(set) var isVisible = false {
        didSet { banner?.isHidden = isVisible }
    }
    private var banner: UIWindow?
    private var window: UIWindow?
    private weak var previousKey: UIWindow?
    /// Bumped by every show and hide, so a fade that finishes after a newer show or hide can't touch the window.
    private var fadeToken = 0
    private var hiddenFromVoiceOver: [UIWindow] = []
    /// The field that had the keyboard when the cover went up; it gets it back when the cover comes down unlocked.
    private weak var editing: UIResponder?

    private var scene: UIWindowScene? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.first(where: { [.foregroundActive, .foregroundInactive].contains($0.activationState) }) ?? scenes.first
    }

    func showBanner(until deadline: ContinuousClock.Instant, end: @escaping () -> Void) {
        guard let scene else { return }
        let window = BannerWindow(windowScene: scene)
        let host = UIHostingController(rootView: TestModeBanner(window: window, deadline: deadline, end: end))
        host.view.backgroundColor = .clear
        window.backgroundColor = .clear
        window.windowLevel = .normal + 1
        window.rootViewController = host
        banner = window
        window.isHidden = isVisible
    }

    func hideBanner() {
        banner?.isHidden = true
        banner = nil
    }

    func show(locked: Bool, message: String?, signOut: (() -> Void)? = nil, unlock: @escaping () -> Void) {
        guard let scene else { return }
        if let stale = self.window, stale.windowScene !== scene {
            restoreVoiceOver()
            stale.isHidden = true
            self.window = nil
        }
        let window = self.window ?? UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        // follow the app's own appearance setting, which lives on its main window
        window.overrideUserInterfaceStyle = scene.windows.first { $0 !== window }?.traitCollection.userInterfaceStyle ?? .unspecified
        let cover = CoverView(locked: locked, message: message, signOut: signOut, unlock: unlock)
        if let host = window.rootViewController as? UIHostingController<CoverView> {
            host.rootView = cover
        } else {
            window.rootViewController = UIHostingController(rootView: cover)
        }
        // no keyboard may stay live under the cover, and VoiceOver must not reach the app beneath it
        // only a text input in the app's own window (a second show finds the cover itself first responder)
        if editing == nil, let field = UIResponder.current, field is UIKeyInput, (field as? UIView)?.window !== self.window { editing = field }
        // locked: Face ID comes first, and the keyboard stays closed after it
        if locked { editing = nil }
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        window.rootViewController?.view.accessibilityViewIsModal = true
        if let key = scene.keyWindow, key !== window { previousKey = key }
        fadeToken += 1
        window.layer.removeAllAnimations()
        window.alpha = 1
        // VoiceOver reads every window; a modal view only hides its own siblings, so hide the app's windows directly
        for other in scene.windows where other !== window && !other.accessibilityElementsHidden {
            other.accessibilityElementsHidden = true
            hiddenFromVoiceOver.append(other)
        }
        window.makeKeyAndVisible()
        isVisible = true
        UIAccessibility.post(notification: .screenChanged, argument: window.rootViewController?.view)
        self.window = window
    }

    func hide() {
        guard let window else { return }
        restoreVoiceOver()
        (previousKey ?? window.windowScene?.windows.first { $0 !== window })?.makeKey()
        // a quick switch to another app (Venmo, say) and back keeps the cursor where it was
        if let field = editing, (field as? UIView)?.window != nil { field.becomeFirstResponder() }
        editing = nil
        fadeToken += 1
        let token = fadeToken
        UIView.animate(withDuration: 0.2) {
            window.alpha = 0
        } completion: { [weak self] _ in
            guard self?.fadeToken == token else { return }
            window.isHidden = true
            window.alpha = 1
            self?.isVisible = false
        }
    }

    private func restoreVoiceOver() {
        hiddenFromVoiceOver.forEach { $0.accessibilityElementsHidden = false }
        hiddenFromVoiceOver = []
    }
}

private final class BannerWindow: UIWindow {
    var capsule = Path()
    override var canBecomeKey: Bool { false }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        // SwiftUI can return the hosting root even for taps on End now.
        capsule.contains(point) ? super.hitTest(point, with: event) : nil
    }
}

private struct TestModeBanner: View {
    weak var window: BannerWindow?
    let deadline: ContinuousClock.Instant
    let end: () -> Void
    @AppStorage("appearance") private var appearance = Appearance.system

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Space.m) { controls }
            VStack(spacing: Space.xs) { controls }.frame(maxWidth: .infinity)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, Space.l)
        .padding(.vertical, Space.xs)
        .background(Palette.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(Palette.separator))
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { window?.capsule = Capsule().path(in: $0) }
        .padding(.horizontal, Space.s)
        // Clear the floating tab bar even on phones with no bottom safe-area inset.
        .padding(.bottom, Space.xxl * 3)
        .frame(maxHeight: .infinity, alignment: .bottom)
        .preferredColorScheme(appearance.colorScheme)
    }

    @ViewBuilder private var controls: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            let remaining = max(.zero, deadline - ContinuousClock.now)
            let time = remaining.formatted(.time(pattern: .minuteSecond(padMinuteToLength: 2, roundFractionalSeconds: .up)))
            Text("Test mode · \(time) left").textStyle(.subhead).monospacedDigit()
        }
        Button(action: end) {
            Text("End now").textStyle(.headline, color: Palette.accent)
                .frame(minHeight: Space.xxl + Space.m).contentShape(.rect)
        }
    }
}

private extension UIResponder {
    @MainActor private static weak var found: UIResponder?

    /// The first responder, found by sending an action to nil (UIKit delivers it to the first responder).
    @MainActor static var current: UIResponder? {
        found = nil
        UIApplication.shared.sendAction(#selector(captureFirstResponder), to: nil, from: nil, for: nil)
        return found
    }

    @objc func captureFirstResponder() { UIResponder.found = self }
}

private struct CoverView: View {
    let locked: Bool
    let message: String?
    let signOut: (() -> Void)?
    let unlock: () -> Void
    @State private var confirming = false

    var body: some View {
        VStack(spacing: Space.xl) {
            Text("Hermes").textStyle(.display)
            if locked {
                HButton(title: "Unlock", action: unlock)
                if let message {
                    Text(message).textStyle(.caption, color: Palette.secondaryText).multilineTextAlignment(.center)
                }
                if let signOut {
                    HButton(title: "Sign out", kind: .secondary) { confirming = true }
                        .confirmationDialog("Sign out of Hermes?", isPresented: $confirming, titleVisibility: .visible) {
                            Button("Sign out", role: .destructive, action: signOut)
                        } message: {
                            Text("You'll enter the server token again to connect.")
                        }
                }
            }
        }
        .padding(Space.xxl)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Palette.background)
    }
}
