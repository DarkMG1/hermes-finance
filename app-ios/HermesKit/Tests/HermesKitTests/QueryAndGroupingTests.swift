import Foundation
import Testing
@testable import HermesKit
@testable import struct HermesKit.Category

@Test func queryItemsSkipEmptyFiltersAndCapSearch() {
    let long = String(repeating: "a", count: 150)
    let q = TransactionQuery(accountId: "a1", categoryId: nil, q: "  \(long)  ", cursor: "c1")
    #expect(q.items == [
        URLQueryItem(name: "accountId", value: "a1"), URLQueryItem(name: "q", value: String(repeating: "a", count: 100)),
        URLQueryItem(name: "cursor", value: "c1"), URLQueryItem(name: "limit", value: "50"),
    ])
    #expect(TransactionQuery(q: "   ").items == [URLQueryItem(name: "limit", value: "50")])
    var all = TransactionQuery(accountId: "a", categoryId: "c", q: "  🪶+%  ", cursor: "k", personId: "p")
    all.limit = 200
    #expect(all.items.map { "\($0.name)=\($0.value ?? "")" } == ["accountId=a", "categoryId=c", "personId=p", "q=🪶+%", "cursor=k", "limit=200"])
}

@Test func searchOmitsAnEmptyPrefixWhenTheFirstCharacterExceedsTheLimit() {
    let cluster = "Q" + String(repeating: "\u{301}", count: 100)
    #expect(TransactionQuery(q: cluster).items == TransactionQuery().items)
    #expect(TransactionQuery(q: "Synthetic Moss" + cluster).items == TransactionQuery(q: "Synthetic Moss").items)
}

@Test func groupsSortsFiltersAndHidesHidden() {
    let cats = [
        Category(id: "1", name: "Synthetic Rent", groupName: "Synthetic Home"),
        Category(id: "2", name: "Synthetic Cafe", groupName: "Synthetic Food"),
        Category(id: "3", name: "Synthetic Bakery", groupName: "Synthetic Food"),
        Category(id: "4", name: "Synthetic Old", groupName: "Synthetic Food", hidden: true),
    ]
    let all = CategoryGrouping.group(cats, matching: "")
    #expect(all.map(\.name) == ["Synthetic Food", "Synthetic Home"])
    #expect(all[0].items.map(\.name) == ["Synthetic Bakery", "Synthetic Cafe"])
    #expect(CategoryGrouping.group(cats, matching: "cafe").flatMap(\.items).map(\.id) == ["2"])
    #expect(CategoryGrouping.group(cats, matching: "home").flatMap(\.items).map(\.id) == ["1"])
}

@Test func accountsGroupInFixedOrderAndCreditCountsAsOwed() {
    func account(_ id: String, _ name: String, _ type: String, _ cents: Int?, hidden: Bool = false) -> Account {
        Account(id: id, name: name, mask: nil, type: type, subtype: nil, balanceCurrentCents: cents,
                balanceAvailableCents: nil, balanceAt: nil, hidden: hidden, itemId: nil)
    }
    let groups = AccountGrouping.group([
        account("1", "Synthetic Card", "credit", 500), account("2", "Synthetic Brokerage", "investment", 100),
        account("3", "Synthetic Savings", "depository", 200), account("4", "Synthetic Checking", "depository", 300),
        account("5", "Synthetic Old", "depository", 1, hidden: true), account("6", "Synthetic Misc", "other", nil),
    ])
    #expect(groups.map(\.name) == ["Cash", "Credit", "Investments", "Other"])
    #expect(groups[0].accounts.map(\.id) == ["4", "3"])
    #expect(AccountGrouping.netWorthCents(groups[1].accounts[0]) == -500)
    #expect(AccountGrouping.netWorthCents(groups[0].accounts[0]) == 300)
    #expect(AccountGrouping.netWorthCents(groups[3].accounts[0]) == nil)
    let masked = Account(id: "7", name: "Synthetic Card", mask: "0001", type: "credit", subtype: nil, balanceCurrentCents: nil,
                         balanceAvailableCents: nil, balanceAt: nil, hidden: false, itemId: nil)
    #expect(AccountGrouping.subtitle(masked) == "••0001")
    #expect(AccountGrouping.subtitle(groups[1].accounts[0]) == "Credit card")
}

@Test func sparseLegacyAccountsKeepGroupAndNumericNameOrder() throws {
    let data = Data("""
    [{"id":"1","name":"Synthetic Quill 10","type":"loan","hidden":false,"balanceCurrentCents":-1000000000},
     {"id":"2","name":"Synthetic Quill 2","type":"credit","hidden":false,"balanceCurrentCents":0},
     {"id":"3","name":"Synthetic Moss","type":"","hidden":false}]
    """.utf8)
    let accounts = try JSONDecoder().decode([Account].self, from: data)
    let groups = AccountGrouping.group(accounts)
    #expect(groups.map(\.name) == ["Credit", "Other"])
    #expect(groups[0].accounts.map(\.id) == ["2", "1"])
    #expect(accounts.map(AccountGrouping.netWorthCents) == [1000000000, 0, nil])
    #expect(accounts.map(AccountGrouping.subtitle) == ["Loan", "Credit card", "Account"])
    #expect(AccountGrouping.group([]).isEmpty)
}

@Test func personFilterIsSent() {
    #expect(TransactionQuery(personId: "p1").items == [URLQueryItem(name: "personId", value: "p1"), URLQueryItem(name: "limit", value: "50")])
}

@Test func searchTextIsCappedInUTF16UnitsOnCharacterBoundaries() {
    let flags = String(repeating: "\u{1F1FA}\u{1F1F8}", count: 30) // 30 flags, 4 UTF-16 units each
    let capped = TransactionQuery.capped(flags)
    #expect(capped.utf16.count == 100 && capped.count == 25)
    #expect(TransactionQuery.capped(String(repeating: "a", count: 120)).count == 100)
    #expect(TransactionQuery.capped("coffee") == "coffee")
}

@Test func expensesQueryItems() {
    let march = SpendingPeriod(kind: .month, year: 2026, month: 3)
    let all = ExpensesQuery(period: march, kind: .out)
    #expect(all.items.map { "\($0.name)=\($0.value ?? "")" } == ["period=month", "date=2026-03", "kind=out", "limit=50"])
    let food = ExpensesQuery(period: SpendingPeriod(kind: .year, year: 2026, month: 3), kind: .in, categoryId: ExpensesQuery.uncategorized, cursor: "abc")
    #expect(food.items.map { "\($0.name)=\($0.value ?? "")" } == ["period=year", "date=2026", "kind=in", "categoryId=uncategorized", "cursor=abc", "limit=50"])
}

@Test func expensePagesKeepDistinctLinesWhenAnEditRepeatsARow() {
    func line(_ id: String, _ date: String) -> ExpenseRow {
        ExpenseRow(transactionId: "t", lineId: id, date: date, name: "Synthetic Quill", categoryId: nil, categoryName: "Uncategorized",
                   amountCents: 23, isSplit: true, isSplitDifference: false, pending: nil, hasReceipt: nil)
    }
    let first = line("a", "2026-03-09")
    let second = line("b", "2026-03-01")
    #expect([first].appendingPage([line("a", "2026-03-01"), second]) == [first, second])
}

@Test func aCategoryNamedUncategorizedKeepsItsOwnListId() throws {
    let json = Data(#"[{"categoryId":null,"name":"Uncategorized","spentCents":81},{"categoryId":"q","name":"Uncategorized","spentCents":73}]"#.utf8)
    let categories = try JSONDecoder().decode([SpendingCategory].self, from: json)
    #expect(categories.map(\.listId) == [ExpensesQuery.uncategorized, "q"])
}
