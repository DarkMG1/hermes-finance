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

public struct RepaymentState: Sendable {
    public private(set) var suggestions: [RepaymentSuggestion] = []
    public var readError: String?
    public var writeErrors: [String: String] = [:]
    public var writes: [String: [String: WriteGuard]] = [:]

    public init() {}

    public mutating func succeeded(_ row: String) {
        writeErrors[row] = nil
        writes[row] = nil
    }

    public mutating func loaded(_ rows: [RepaymentSuggestion]) {
        suggestions = rows
        readError = nil
        for id in writeErrors.keys where id != "settings" && !rows.contains(where: { $0.id == id }) { succeeded(id) }
    }
}
