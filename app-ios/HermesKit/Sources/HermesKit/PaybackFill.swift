/// Payback picker math: an exact-amount item first and pre-ticked; ticked items filled oldest first up to the payback.
public enum PaybackFill {
    public static func ordered(_ items: [OpenItem], paybackCents: Int) -> [OpenItem] {
        guard let i = items.firstIndex(where: { $0.leftCents == paybackCents }) else { return items }
        var rest = items
        return [rest.remove(at: i)] + rest
    }

    public static func preselected(_ items: [OpenItem], paybackCents: Int) -> Set<String> {
        items.first { $0.leftCents == paybackCents }.map { [$0.id] } ?? []
    }

    /// False when every answer ends the same: one item, or a payback that clears them all.
    public static func hasChoice(_ items: [OpenItem], paybackCents: Int) -> Bool {
        paybackCents > 0 && items.count > 1 && items.reduce(0) { $0 + $1.leftCents } > paybackCents
    }

    /// The server's cap on items in one payback.
    public static let maxItems = 200

    /// `items` must be the server's oldest-first list, not `ordered()` output (that puts the exact match first).
    public static func amounts(_ items: [OpenItem], selected: Set<String>, paybackCents: Int) -> [PaybackItem] {
        var rest = paybackCents
        return Array(items.filter { selected.contains($0.id) }.compactMap { item in
            let cents = min(item.leftCents, rest)
            rest -= cents
            return cents > 0 ? PaybackItem(transactionId: item.transactionId, lineId: item.lineId, amountCents: cents) : nil
        }.prefix(maxItems))
    }

    /// The ticked items Save would send: one the payback can't reach shows unticked.
    public static func reachable(_ items: [OpenItem], selected: Set<String>, paybackCents: Int) -> Set<String> {
        Set(amounts(items, selected: selected, paybackCents: paybackCents).map { "\($0.transactionId)|\($0.lineId ?? "")" })
    }
}

public extension PaybackChoices {
    func hasChoice(payback: Int) -> Bool {
        PaybackFill.hasChoice(items, paybackCents: cents(payback: payback))
    }
}

public struct RepaymentState: Sendable {
    public private(set) var suggestions: [RepaymentSuggestion] = []
    public private(set) var settings: PeopleSettings?
    public private(set) var readError: String?
    public var settingsReadError: String?
    private var errors: [String: RequestErrors] = [:]
    private var retries: [String: (choice: String, attempt: WriteGuard)] = [:]

    public init() {}

    public func message(_ row: String) -> String? { errors[row]?.message }

    public mutating func begin(_ row: String, choice: String) -> WriteGuard {
        errors[row]?.write = nil
        if let retry = retries[row], retry.choice == choice { return retry.attempt }
        retries[row] = nil
        return WriteGuard()
    }

    public mutating func failed(_ row: String, choice: String, attempt: WriteGuard, error: Error, message: String) {
        var writeGuard = attempt
        writeGuard.didFail(error)
        retries[row] = writeGuard.unresolved ? (choice, writeGuard) : nil
        errors[row, default: RequestErrors()].write = writeGuard.unresolved ? "Couldn't confirm. Try again." : message
    }

    public mutating func choicesRead(_ row: String, error: String? = nil) {
        errors[row, default: RequestErrors()].read = error
    }

    public mutating func confirmedSettings(_ value: PeopleSettings) {
        settings = value
        settingsReadError = nil
    }

    public mutating func loadedSettings(_ result: Loaded<PeopleSettings>) {
        if result.fromCache {
            settingsReadError = "Couldn't refresh the repayment account."
            if settings == nil { settings = result.value }
            return
        }
        confirmedSettings(result.value)
        if retries["settings"]?.choice == (result.value.repaymentAccountId ?? "") { finished("settings") }
    }

    public mutating func cancelPicker(_ row: String, writes: WriteGuard) -> Bool {
        // After a lost reply, Confirm could retag the deposit and drop its new link.
        guard writes.unresolved else { return false }
        finished(row)
        return true
    }

    public mutating func finished(_ row: String, needsPicker: Bool = false) {
        guard !needsPicker else { return }
        errors[row] = nil
        retries[row] = nil
        guard row != "settings" else { return }
        suggestions.removeAll { $0.id == row }
    }

    public mutating func readFailed(_ message: String) {
        suggestions = []
        readError = message
    }

    public mutating func loaded(_ result: Loaded<[RepaymentSuggestion]>) {
        // Confirming a cached suggestion can undo a link saved on a previous visit.
        if result.fromCache {
            readFailed("Couldn't refresh possible repayments.")
            return
        }
        readError = nil
        suggestions = result.value
        for id in errors.keys where id != "settings" && !suggestions.contains(where: { $0.id == id }) {
            errors[id] = nil
            retries[id] = nil
        }
    }
}
