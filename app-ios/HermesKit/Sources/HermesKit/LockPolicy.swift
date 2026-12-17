import Foundation

/// When Hermes asks for Face ID: always on a cold launch, and after `grace` seconds or more in the background.
/// While the financial profile is open, on every return, even with the lock off: it keeps its screens and drafts behind the lock.
/// With no API token in memory (a cold start, or after a lock), always: only Face ID reads the token.
public enum LockPolicy {
    public static let grace: TimeInterval = 30

    /// `awayFor` is the time in the background on a monotonic clock; nil means the app has just launched.
    /// Device test mode already checked the owner for the whole window.
    public static func shouldLock(enabled: Bool, awayFor: TimeInterval?, profileOpen: Bool = false,
                                  hasToken: Bool = true, testMode: Bool = false) -> Bool {
        if testMode { return false }
        if profileOpen || !hasToken { return true }
        guard enabled else { return false }
        guard let awayFor else { return true }
        return awayFor >= grace
    }
}
