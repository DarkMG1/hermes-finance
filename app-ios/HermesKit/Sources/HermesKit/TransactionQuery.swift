import Foundation

public struct TransactionQuery: Sendable, Hashable {
    public var accountId: String?
    public var categoryId: String?
    public var personId: String?
    public var q: String?
    public var cursor: String?
    public var limit = 50

    public init(accountId: String? = nil, categoryId: String? = nil, q: String? = nil, cursor: String? = nil, personId: String? = nil) {
        self.accountId = accountId
        self.categoryId = categoryId
        self.q = q
        self.personId = personId
        self.cursor = cursor
    }

    /// Matches the server's account/category/person filters; text search still needs a server reload.
    public func matchesFilters(_ transaction: LedgerTransaction) -> Bool {
        (accountId == nil || transaction.accountId == accountId)
            && (categoryId == nil || transaction.categoryId == categoryId || transaction.splitLines.contains { $0.categoryId == categoryId })
            && (personId == nil || transaction.personId == personId || transaction.paidByPersonId == personId
                || transaction.splitLines.contains { $0.personId == personId })
    }

    /// The server caps q at 100 UTF-16 units; cut on a character boundary so an emoji is never split.
    static func capped(_ text: String) -> String {
        var units = 0
        return String(text.prefix { character in
            units += character.utf16.count
            return units <= 100
        })
    }

    public var items: [URLQueryItem] {
        let search = Self.capped(q?.trimmingCharacters(in: .whitespaces) ?? "")
        let fields: [(String, String?)] = [
            ("accountId", accountId), ("categoryId", categoryId), ("personId", personId),
            ("q", search.isEmpty ? nil : search), ("cursor", cursor), ("limit", String(limit)),
        ]
        return fields.compactMap { key, value in value.map { URLQueryItem(name: key, value: $0) } }
    }
}
