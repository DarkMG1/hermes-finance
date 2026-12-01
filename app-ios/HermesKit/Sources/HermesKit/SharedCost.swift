/// A cost split 50/50 apart from a part that is only the owner's and a part that is only theirs; the owner's half takes any odd cent.
public enum SharedCost {
    /// The owner's share, or nil unless 0 < total, both parts ≥ 0 and together ≤ total.
    public static func yourShare(totalCents: Int, justMineCents: Int, justTheirsCents: Int = 0) -> Int? {
        guard totalCents > 0, justMineCents >= 0, justTheirsCents >= 0, justMineCents + justTheirsCents <= totalCents else { return nil }
        let shared = totalCents - justMineCents - justTheirsCents
        return justMineCents + (shared + 1) / 2
    }

    /// The owner's share, then one even share per person of what is left after the owner's part; the owner takes the odd cents.
    /// nil unless 0 < total, 0 ≤ justMine ≤ total and every person gets at least a cent. One person matches `yourShare`.
    public static func evenShares(totalCents: Int, justMineCents: Int, people: Int) -> [Int]? {
        guard totalCents > 0, people > 0, justMineCents >= 0, justMineCents <= totalCents else { return nil }
        let each = (totalCents - justMineCents) / (people + 1)
        guard each > 0 else { return nil }
        return [totalCents - each * people] + Array(repeating: each, count: people)
    }
}

/// How a person's balance reads: positive means they owe the owner.
public enum Balance {
    public static func phrase(_ cents: Int) -> String {
        if cents > 0 { return "Owes you \(Money.format(cents))" }
        if cents < 0 { return "You owe \(Money.format(-cents))" }
        return "Settled up"
    }
}
