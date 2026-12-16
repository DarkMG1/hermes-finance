import Foundation

public struct AccountGroup: Sendable, Hashable {
    public let name: String
    public let accounts: [Account]
}

public enum AccountGrouping {
    /// Visible accounts grouped for Home, in a fixed group order, sorted by name within a group.
    public static func group(_ accounts: [Account]) -> [AccountGroup] {
        let groups = Dictionary(grouping: accounts.filter { !$0.hidden }, by: groupName)
        return ["Cash", "Credit", "Investments", "Other"].compactMap { name in
            guard let group = groups[name] else { return nil }
            return AccountGroup(name: name, accounts: group.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending })
        }
    }

    /// The balance as it counts toward net worth: what you owe on credit and loans is negative.
    public static func netWorthCents(_ account: Account) -> Int? {
        guard let cents = account.balanceCurrentCents else { return nil }
        return ["credit", "loan"].contains(account.type) ? -cents : cents
    }

    /// Second line of an account row: the last digits when the bank gave them (Apple Card CSV imports don't), else the kind of account.
    public static func subtitle(_ account: Account) -> String {
        if let mask = account.mask, !mask.isEmpty { return "••\(mask)" }
        switch account.type {
        case "depository": return "Bank account"
        case "credit": return "Credit card"
        case "loan": return "Loan"
        case "investment": return "Investment"
        default: return "Account"
        }
    }

    private static func groupName(_ account: Account) -> String {
        switch account.type {
        case "depository": "Cash"
        case "credit", "loan": "Credit"
        case "investment": "Investments"
        default: "Other"
        }
    }
}
