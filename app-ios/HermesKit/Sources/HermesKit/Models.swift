import Foundation

public struct Account: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let mask: String?
    public let type: String
    public let subtype: String?
    public let balanceCurrentCents: Int?
    public let balanceAvailableCents: Int?
    public let balanceAt: String?
    public let hidden: Bool
    public let itemId: String?
}

public struct Category: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let groupName: String
    public let isIncome: Bool
    public let isTransfer: Bool
    public let hidden: Bool

    public init(id: String, name: String, groupName: String, isIncome: Bool = false, isTransfer: Bool = false, hidden: Bool = false) {
        self.id = id
        self.name = name
        self.groupName = groupName
        self.isIncome = isIncome
        self.isTransfer = isTransfer
        self.hidden = hidden
    }
}

public struct SplitLine: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let amountCents: Int
    public let categoryId: String?
    public let notes: String?
    public let personId: String?
    /// The line's own name; nil shows the transaction's payee.
    public let payee: String?
}

public struct LedgerTransaction: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let accountId: String
    public let source: String
    public let date: String
    public let amountCents: Int
    public let payee: String
    public let bankDescription: String
    public let merchantName: String?
    public let pending: Bool
    public let categoryId: String?
    public let notes: String?
    public let splitLines: [SplitLine]
    public let personId: String?
    public let paidByPersonId: String?
    /// nil from builds before v1.2; true once the owner said the deposit is not a repayment
    public let repaymentDismissed: Bool?
    /// nil from servers before v1.5 and from cached responses saved by older builds
    public let reconciled: Bool?
    public let hasReceipt: Bool?
    /// The receipt's items set the split or share and nothing changed it by hand since; nil from servers before 2.4.1.
    public var itemized: Bool?
    /// nil from servers before v1.7.5
    public let forgiven: Bool?
    /// The server's say on whether History can find anything; nil from servers before v1.8.1.
    public let hasHistory: Bool?
    /// The bill this charge belongs to; nil when none, and from servers before 1.8.1 (183).
    public let recurring: TransactionRecurring?
    /// What a person-tagged charge still has left, or what a payback paid; nil when none, and from servers before 2.1.0.
    public let iou: TransactionIOU?
    /// The bank's own date under an owner-set one; nil on manual rows and from servers before 2.1.1.
    public let bankDate: String?
    /// The pay stub linked to this deposit; nil when none, and from servers before 2.2.0.
    public let payStub: PayStubSummary?
}

public struct TransactionIOU: Codable, Sendable, Hashable {
    /// nil for a payback
    public let leftCents: Int?
    public let paidBack: [PaidBack]

    public init(leftCents: Int?, paidBack: [PaidBack]) {
        self.leftCents = leftCents
        self.paidBack = paidBack
    }
}

/// payee is present only on `Transaction.iou`.
public struct PaidBack: Codable, Sendable, Hashable {
    public let transactionId: String
    public let lineId: String?
    public let amountCents: Int
    public let payee: String?

    public init(transactionId: String, lineId: String?, amountCents: Int, payee: String? = nil) {
        self.transactionId = transactionId
        self.lineId = lineId
        self.amountCents = amountCents
        self.payee = payee
    }
}

public struct OpenItemPayback: Codable, Sendable, Hashable {
    public let transactionId: String
    public let lineId: String?
    public let date: String
    public let amountCents: Int
}

/// A charge or split line someone still owes part of; the server sends them oldest first.
public struct OpenItem: Codable, Sendable, Hashable, Identifiable {
    public let transactionId: String
    public let lineId: String?
    public let date: String
    public let payee: String
    public let totalCents: Int
    public let leftCents: Int
    public let hasReceipt: Bool
    public let paybacks: [OpenItemPayback]
    public var id: String { "\(transactionId)|\(lineId ?? "")" }

    public init(transactionId: String, lineId: String?, date: String, payee: String, totalCents: Int, leftCents: Int,
                hasReceipt: Bool, paybacks: [OpenItemPayback]) {
        self.transactionId = transactionId
        self.lineId = lineId
        self.date = date
        self.payee = payee
        self.totalCents = totalCents
        self.leftCents = leftCents
        self.hasReceipt = hasReceipt
        self.paybacks = paybacks
    }
}

public struct PaybackChoices: Codable, Sendable {
    public let items: [OpenItem]
    public let linked: [PaidBack]
    /// What the payback can still link after a write-off took its leftover; nil from a server before 2.4.
    public let capacityCents: Int?

    public func cents(payback: Int) -> Int { min(capacityCents ?? payback, payback) }
}

public struct ReimbursementsCleanup: Codable, Sendable {
    /// One per unsplit row, or per split line, in the Reimbursement category.
    public struct Entry: Codable, Sendable, Identifiable {
        public let transaction: LedgerTransaction
        public let lineId: String?
        public var id: String { "\(transaction.id)|\(lineId ?? "")" }
        public var amountCents: Int { transaction.splitLines.first { $0.id == lineId }?.amountCents ?? transaction.amountCents }
    }
    public let rows: [Entry]
}

public struct TransactionRecurring: Codable, Sendable, Hashable {
    public let id: String
    public let name: String
    public let frequency: String

    public init(id: String, name: String, frequency: String) {
        self.id = id
        self.name = name
        self.frequency = frequency
    }
}

public struct TransactionPage: Codable, Sendable {
    public let transactions: [LedgerTransaction]
    public let nextCursor: String?
}

public struct ReconnectItem: Codable, Sendable, Identifiable, Hashable {
    public let itemId: String
    public let institutionName: String
    public var id: String { itemId }
}

public struct Home: Codable, Sendable {
    public let netWorthCents: Int
    public let recent: [LedgerTransaction]
    public let reconnect: [ReconnectItem]
    public let owedToYouCents: Int
    public let youOweCents: Int
    public let repaymentSuggestions: Int
    public let toReconcile: ReconcileSummary?

    // a Home cached by an older build has no Who Owes Me fields
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        netWorthCents = try container.decode(Int.self, forKey: .netWorthCents)
        recent = try container.decode([LedgerTransaction].self, forKey: .recent)
        reconnect = try container.decode([ReconnectItem].self, forKey: .reconnect)
        owedToYouCents = try container.decodeIfPresent(Int.self, forKey: .owedToYouCents) ?? 0
        youOweCents = try container.decodeIfPresent(Int.self, forKey: .youOweCents) ?? 0
        repaymentSuggestions = try container.decodeIfPresent(Int.self, forKey: .repaymentSuggestions) ?? 0
        toReconcile = try container.decodeIfPresent(ReconcileSummary.self, forKey: .toReconcile)
    }
}

public struct Person: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let matchText: String?
    public let archived: Bool
    /// Positive: they owe you. Negative: they're ahead.
    public let balanceCents: Int
}

/// What splitting a stub's deposit would write: pay stays in the deposit's category, the reimbursement becomes a payback from the person.
public struct ReimbursementSplit: Codable, Sendable, Hashable, Identifiable {
    public let stubId: String
    public let payDate: String
    public let transactionId: String
    public let personId: String
    public let personName: String
    public let payCents: Int
    public let reimbursementCents: Int
    /// the pay line's; nil: the deposit is uncategorized, so the pay line will be too
    public let categoryId: String?
    /// the amount is the stub's other pay: the stub states no reimbursement
    public let fromOtherPay: Bool
    /// the person's balance once this split alone is applied
    public let balanceAfterCents: Int

    public var id: String { stubId }

    public var balanceText: String {
        if balanceAfterCents > 0 { return "\(personName) will owe \(Money.format(balanceAfterCents))" }
        return balanceAfterCents == 0 ? "\(personName) will be settled up" : "\(personName) will have overpaid \(Money.format(-balanceAfterCents))"
    }
}

public struct HistoryEntry: Codable, Sendable, Identifiable, Hashable {
    public let transactionId: String
    public let lineId: String?
    public let date: String
    public let payee: String
    /// "forThem", "fromThem" or "paidByThem"
    public let kind: String
    /// How this entry moved the balance: positive means they owe you more.
    public let effectCents: Int
    public let balanceAfterCents: Int
    public let settled: Bool
    public let hasReceipt: Bool?
    /// What is still owed on a For-them entry; nil from servers before 2.1.0.
    public let leftCents: Int?
    public let paidBack: [PaidBack]?
    public var id: String { "\(transactionId)|\(lineId ?? "")" }
}

public struct PersonDetail: Codable, Sendable {
    public let person: Person
    /// Newest first.
    public let history: [HistoryEntry]
    /// nil from servers before v1.7.5
    public let spentOnThemCents: Int?
    public let forgivenCents: Int?
    /// nil from servers before 2.1.0
    public let openItems: [OpenItem]?
    /// what the owner still owes them; nil from servers before 2.4.0
    public let owedItems: [OpenItem]?
}

/// Where repayments land; nil means every checking account.
public struct PeopleSettings: Codable, Sendable, Equatable {
    public let repaymentAccountId: String?

    public init(repaymentAccountId: String?) {
        self.repaymentAccountId = repaymentAccountId
    }

    private enum CodingKeys: String, CodingKey { case repaymentAccountId }

    // the server needs the key even when clearing it
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        if let repaymentAccountId { try container.encode(repaymentAccountId, forKey: .repaymentAccountId) } else {
            try container.encodeNil(forKey: .repaymentAccountId)
        }
    }
}

public struct RepaymentSuggestion: Codable, Sendable, Identifiable, Hashable {
    public let transaction: LedgerTransaction
    public let personId: String?
    public var id: String { transaction.id }
}

public struct SpendingCategory: Codable, Sendable, Hashable {
    public let categoryId: String?
    public let name: String
    public let spentCents: Int
}

public struct Spending: Decodable, Sendable {
    public let from: String
    public let toExclusive: String
    public let inCents: Int
    public let outCents: Int
    public let netCents: Int
    public let categories: [SpendingCategory]

    private enum Keys: String, CodingKey { case from, toExclusive, inCents, outCents, netCents, totalCents, categories }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        from = try container.decode(String.self, forKey: .from)
        toExclusive = try container.decode(String.self, forKey: .toExclusive)
        categories = try container.decode([SpendingCategory].self, forKey: .categories)
        // a server before v1.3 sends only totalCents (its Out)
        outCents = try container.decodeIfPresent(Int.self, forKey: .outCents) ?? container.decode(Int.self, forKey: .totalCents)
        inCents = try container.decodeIfPresent(Int.self, forKey: .inCents) ?? 0
        netCents = try container.decodeIfPresent(Int.self, forKey: .netCents) ?? inCents - outCents
    }
}

/// One row behind a Spending number: an unsplit transaction, one of your split lines, or a split difference.
public struct ExpenseRow: Codable, Sendable, Identifiable, Hashable {
    public let transactionId: String
    public let lineId: String?
    public let date: String
    public let name: String
    public let categoryId: String?
    public let categoryName: String
    /// Out: spending is positive and a refund negative. In: income is positive.
    public let amountCents: Int
    public let isSplit: Bool
    public let isSplitDifference: Bool
    /// nil from servers before 2.2.0
    public let pending: Bool?
    /// nil from servers before 2.4.1
    public var hasReceipt: Bool?

    public var id: String { "\(transactionId)/\(lineId ?? (isSplitDifference ? "difference" : "row"))" }
}

public struct ExpensesPage: Codable, Sendable {
    public let rows: [ExpenseRow]
    public let nextCursor: String?
}

public struct PayeeMonth: Codable, Sendable {
    /// "YYYY-MM"
    public let month: String
    public let cents: Int
}

public struct PayeeHistoryRow: Codable, Sendable, Identifiable {
    public let transactionId: String
    public let date: String
    public let name: String
    /// Your part, spending positive.
    public let shareCents: Int
    /// The whole charge, only when it was split.
    public let totalCents: Int?
    /// Dated after today; left out of the monthly totals.
    public let upcoming: Bool
    /// In the Reimbursement category: paid back, but still this payee's charge. Optional: History cached before 1.8.1 (182) has none.
    public let reimbursed: Bool?
    /// nil from servers before 2.2.0
    public let pending: Bool?
    public var id: String { transactionId }
}

public struct PayeeHistory: Codable, Sendable {
    public let name: String
    public let months: [PayeeMonth]
    public let totalCents: Int
    public let averageCents: Int
    public let rows: [PayeeHistoryRow]
    public let nextCursor: String?
    /// Payee mode: the longer names the prefix match also found, and whether each is left out. nil before 1.8.1 (183).
    public let names: [HistoryName]?
}

public struct HistoryName: Codable, Sendable, Hashable {
    public let name: String
    public let excluded: Bool
}

public struct HistoryExclusionBody: Codable, Sendable {
    public let name: String
    public let excludedName: String
    public let excluded: Bool
}

public struct ReimbursementMonth: Codable, Sendable {
    public let month: String
    public let outCents: Int
    public let inCents: Int
    public let unpaidCents: Int
}

public struct ReimbursementRow: Codable, Sendable, Identifiable {
    public let transactionId: String
    public let lineId: String?
    public let date: String
    public let name: String
    /// As stored: a charge negative, a payback positive.
    public let amountCents: Int
    public var id: String { "\(transactionId)/\(lineId ?? "")" }
}

/// The last 12 months of the Reimbursement category, newest first.
public struct Reimbursements: Codable, Sendable {
    public let months: [ReimbursementMonth]
    public let rows: [ReimbursementRow]
    /// This month's: earlier months are hidden by default (older data never netted to $0).
    public var unpaidCents: Int { months.first?.unpaidCents ?? 0 }
}

public struct Bank: Codable, Sendable, Identifiable, Hashable {
    public let itemId: String
    public let institutionName: String
    public let status: String
    public let lastSyncedAt: String?
    public let lastErrorCode: String?
    public var id: String { itemId }
}

/// Plaid Items linked so far (removed ones count) and Plaid's lifetime limit.
public struct PlaidItems: Codable, Sendable, Equatable {
    public let used: Int
    public let limit: Int
}

public struct LinkSession: Codable, Sendable {
    public let sessionId: String
    public let url: String
    public let expiresAt: String
}

public struct SyncItem: Codable, Sendable, Hashable {
    public let itemId: String
    public let institutionName: String
    public let result: String
    public let added: Int
    public let modified: Int
    public let removed: Int
}

public struct SyncStatus: Codable, Sendable {
    public let items: [SyncItem]
}

public struct Health: Codable, Sendable {
    public let ok: Bool
    public let gitSha: String
    public let dbVersion: Int
}

public struct AppleCardImportResult: Codable, Sendable {
    public let accountId: String
    public let rows: Int
    public let added: Int
    public let updated: Int
    public let skippedBeforeCutover: Int
}

/// A broker activity report's import (or its dry run): status is verified, partly or unmatched; rows counts imported rows by kind.
public struct BrokerImportResult: Decodable, Sendable, Equatable {
    public struct Security: Decodable, Sendable, Equatable {
        public let securityId: String
        public let label: String
        public let importedShares: Double
        public let heldShares: Double
        public let status: String
    }
    public struct Contribution: Decodable, Sendable, Equatable {
        public let taxYear: Int
        public let amountCents: Int
    }
    public struct Skipped: Decodable, Sendable, Equatable {
        public let code: String
        public let count: Int
    }
    /// an entered lot the imported purchases explain: set aside, not deleted
    public struct SetAside: Decodable, Sendable, Equatable {
        public let ticker: String?
        public let acquiredOn: String
        public let quantity: Double
        public let costCents: Int
    }
    public let dryRun: Bool
    /// the first day of the account's Plaid history: the report's rows settling from then on come from the bank sync
    public let plaidFrom: String?
    public let securities: [Security]
    public let rows: [String: Int]
    public let contributions: [Contribution]
    /// imported Roth contributions already entered by hand, not counted again
    public let rothAlreadyEntered: Int
    public let notImported: [Skipped]
    /// rows settling from plaidFrom on: the bank sync has that period
    public let coveredByPlaid: Int
    /// rows matched one to one to Plaid's rows: contributions anywhere, others settling just before plaidFrom
    public let boundaryMatched: Int
    public let supersededLots: [SetAside]
}

public struct APIErrorBody: Codable, Sendable, Equatable {
    public let code: String
    public let message: String
    public let field: String?

    public init(code: String, message: String, field: String? = nil) {
        self.code = code
        self.message = message
        self.field = field
    }
}
