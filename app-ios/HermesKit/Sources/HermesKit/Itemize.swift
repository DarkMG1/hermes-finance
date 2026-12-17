import Foundation

/// One receipt item being edited on the Itemize screen.
public struct DraftItem: Identifiable, Equatable, Sendable {
    public let id: String
    public var name: String
    public var amountCents: Int
    public var people: [String]

    public init(id: String, name: String, amountCents: Int, people: [String]) {
        self.id = id; self.name = name; self.amountCents = amountCents; self.people = people
    }

    /// The server's cap on an item price and on each of tax, tip and fees: 100,000.00.
    public static let maxCents = 10_000_000

    public static func canSplitAll(with people: Set<String>) -> Bool { people.contains { $0 != ItemShares.me } }

    public static func splitAll(_ items: inout [Self], with people: Set<String>) {
        // Sets have no order; keep odd-cent ties stable, with Me first when selected.
        let ordered = (people.contains(ItemShares.me) ? [ItemShares.me] : []) + people.filter { $0 != ItemShares.me }.sorted()
        for i in items.indices { items[i].people = ordered }
    }
}

public struct ReceiptItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let amountCents: Int
    /// "me" and/or person ids.
    public let people: [String]
}

public struct Itemization: Codable, Sendable {
    public let items: [ReceiptItem]
    public let taxCents: Int?
    public let tipCents: Int?
    public let feesCents: Int?
    public let totalCents: Int?
    /// nil until Claude has read the receipt.
    public let readAt: String?
    /// The split changed since these items were last saved.
    public let handEdited: Bool
}

public struct SaveItemsBody: Encodable, Sendable, Equatable {
    public struct Item: Encodable, Sendable, Equatable {
        public let name: String
        public let amountCents: Int
        public let people: [String]
        public init(name: String, amountCents: Int, people: [String]) { self.name = name; self.amountCents = amountCents; self.people = people }
    }
    public let items: [Item]
    public let taxCents: Int
    public let tipCents: Int
    public let feesCents: Int
    public init(items: [Item], taxCents: Int, tipCents: Int, feesCents: Int) {
        self.items = items; self.taxCents = taxCents; self.tipCents = tipCents; self.feesCents = feesCents
    }
}

/// The server's share math (server/src/itemize.ts), for the live preview; both are tested against shared/test-vectors/item-shares.json.
public enum ItemShares {
    public static let me = "me"

    public struct Item: Sendable, Equatable {
        public let amountCents: Int
        public let people: [String]
        public init(amountCents: Int, people: [String]) { self.amountCents = amountCents; self.people = people }
    }

    public struct Share: Codable, Sendable, Equatable {
        public let person: String
        public let cents: Int
    }

    public struct Result: Sendable, Equatable {
        public let shares: [Share]
        /// The bank amount minus the receipt (items + tax + tip + fees).
        public let gapCents: Int
    }

    /// nil when the items can't be shared out: no items, nobody (or someone twice) on an item, items or a person's items
    /// adding up to zero or less, a target of zero or less, a share of zero cents, or amounts too big to multiply.
    public static func compute(items: [Item], taxCents: Int, tipCents: Int, feesCents: Int, targetCents: Int) -> Result? {
        let amounts = items.map(\.amountCents)
        guard targetCents > 0, (amounts + [targetCents, taxCents, tipCents, feesCents]).allSatisfy({ $0.magnitude <= 1_000_000_000 }),
              let itemsTotal = sum(amounts), itemsTotal > 0, let (order, base) = itemTotals(items) else { return nil }
        let people = meFirst(order)
        guard people.count <= 20, people.allSatisfy({ (base[$0] ?? 0) > 0 }) else { return nil }
        var cents: [String: Int] = [:]
        var priority: [String: Int] = [:]
        for p in people {
            let (n, overflow) = (base[p] ?? 0).multipliedReportingOverflow(by: targetCents)
            if overflow { return nil }
            cents[p] = n / itemsTotal
            priority[p] = p == me ? itemsTotal : n % itemsTotal
        }
        let left = targetCents - cents.values.reduce(0, +)
        let queue = people.enumerated()
            .sorted { (-priority[$0.element, default: 0], $0.offset) < (-priority[$1.element, default: 0], $1.offset) }.map(\.element)
        for p in queue.prefix(left) { cents[p, default: 0] += 1 }
        guard people.allSatisfy({ (cents[$0] ?? 0) > 0 }) else { return nil }
        guard let receipt = sum([itemsTotal, taxCents, tipCents, feesCents]) else { return nil }
        let (gap, overflow) = targetCents.subtractingReportingOverflow(receipt)
        if overflow { return nil }
        return Result(shares: people.map { Share(person: $0, cents: cents[$0] ?? 0) }, gapCents: gap)
    }

    private static func meFirst(_ people: [String]) -> [String] {
        people.contains(me) ? [me] + people.filter { $0 != me } : people
    }

    /// Each person's item total and the order people first appear. Items split evenly; an item's odd cents go to whoever
    /// has had the fewest so far (a discount's come back from whoever has had the most), ties to "me" first, then list order.
    private static func itemTotals(_ items: [Item]) -> ([String], [String: Int])? {
        var order: [String] = []
        var base: [String: Int] = [:]
        var odd: [String: Int] = [:]
        for item in items {
            guard !item.people.isEmpty, Set(item.people).count == item.people.count else { return nil }
            let people = meFirst(item.people)
            let each = item.amountCents / people.count
            let rem = item.amountCents - each * people.count
            let sign = rem.signum()
            let takers = people.enumerated().sorted { (sign * odd[$0.element, default: 0], $0.offset) < (sign * odd[$1.element, default: 0], $1.offset) }
                .prefix(abs(rem)).map(\.element)
            for p in people {
                if base[p] == nil { order.append(p) }
                guard let b = sum([base[p] ?? 0, each, takers.contains(p) ? sign : 0]) else { return nil }
                base[p] = b
            }
            for p in takers { odd[p, default: 0] += sign }
        }
        return (order, base)
    }

    private static func sum(_ values: [Int]) -> Int? {
        var total = 0
        for v in values {
            let (t, overflow) = total.addingReportingOverflow(v)
            if overflow { return nil }
            total = t
        }
        return total
    }
}
