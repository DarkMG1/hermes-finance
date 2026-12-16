import Foundation

/// One per form. Holds the idempotency key across retries of a write whose outcome is unknown,
/// and tells the form to lock its inputs so a retry always resends the same body.
public struct WriteGuard: Sendable {
    public private(set) var key: String
    public private(set) var unresolved = false
    private let makeKey: @Sendable () -> String

    public init(makeKey: @escaping @Sendable () -> String = { UUID().uuidString }) {
        self.makeKey = makeKey
        key = makeKey()
    }

    // A rejected retry can fail before the server checks the original key.
    private static func mayHideEarlierCommit(_ error: ClientError) -> Bool {
        guard case .api(let status, let body) = error else { return false }
        return status == 401 || status == 408 || status == 429 || (status == 409 && body.code == "IDEMPOTENCY_KEY_REUSED")
    }

    public mutating func didSucceed() {
        unresolved = false
        key = makeKey()
    }

    public mutating func didFail(_ error: Error) {
        if let error = error as? ClientError, error.isOutcomeUnknown || (unresolved && Self.mayHideEarlierCommit(error)) {
            unresolved = true
        } else {
            unresolved = false
            key = makeKey()
        }
    }
}
