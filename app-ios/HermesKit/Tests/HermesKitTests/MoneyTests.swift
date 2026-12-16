import Testing
@testable import HermesKit

@Test(arguments: [
    (0, "$0.00"), (5, "$0.05"), (1234, "$12.34"), (123_456_789, "$1,234,567.89"), (-1250, "\u{2212}$12.50"), (100_000, "$1,000.00"),
])
func formats(cents: Int, expected: String) {
    #expect(Money.format(cents) == expected)
}

@Test func showsPlusWhenAsked() {
    #expect(Money.format(300, showPlus: true) == "+$3.00")
    #expect(Money.format(-300, showPlus: true) == "\u{2212}$3.00")
}

@Test func moneyBoundariesStayExact() {
    #expect(Money.format(Int.min) == "−$92,233,720,368,547,758.08")
    #expect(Money.format(Int.max, showPlus: true) == "+$92,233,720,368,547,758.07")
    #expect(Money.format(0, showPlus: true) == "$0.00")
    for cents in [1, 9, 99, 100, 1_000_000_000, 99_999_999_999] {
        #expect(Money.parse(Money.format(cents)) == cents)
    }
    #expect(Money.parse("$1,000.") == 100_000)
    #expect(Money.parse(".01") == 1)
    #expect(Money.parse(String(repeating: "9", count: 100_000)) == nil)
}

@Test(arguments: [
    ("12", 1200), ("12.3", 1230), ("12.34", 1234), (".5", 50), ("1,234.50", 123_450), ("$7", 700), (" 8.00 ", 800), ("0", 0), ("0.07", 7),
])
func parsesValidAmounts(text: String, cents: Int) {
    #expect(Money.parse(text) == cents)
}

@Test(arguments: ["abc", "12.345", "-5", "", ".", "1,23", "1.2.3", "$", "1234567890123", "１２"])
func rejectsInvalidAmounts(text: String) {
    #expect(Money.parse(text) == nil)
}

@Test func splitLinesTakeTheTransactionSignAndMustAddUp() {
    #expect(SplitMath.cents(total: -2490, amounts: ["12.45", "12.45"]) == [-1245, -1245])
    #expect(SplitMath.cents(total: 2490, amounts: ["24.90", "0"]) == nil)
    #expect(SplitMath.cents(total: -2490, amounts: ["12.45", ""]) == nil)
    #expect(SplitMath.remaining(total: -2490, amounts: ["10", ""]) == 1490)
    #expect(SplitMath.remaining(total: -2490, amounts: ["20", "10"]) == -510)
    #expect(SplitMath.isComplete(total: -2490, amounts: ["12.45", "12.45"]))
    #expect(!SplitMath.isComplete(total: -2490, amounts: ["24.90"]))
    #expect(!SplitMath.isComplete(total: -2490, amounts: ["12.45", "12.44"]))
}

@Test func completeSplitsRequirePositiveLinesAndExactSignedTotals() {
    for total in [1_000_000_000, -1_000_000_000] {
        let amounts = Array(repeating: "500,000.00", count: 20)
        #expect(SplitMath.isComplete(total: total, amounts: amounts))
        for extra in ["", "0", "-1", ".01", String(repeating: "9", count: 5000)] {
            #expect(!SplitMath.isComplete(total: total, amounts: amounts + [extra]))
        }
    }
    #expect(!SplitMath.isComplete(total: 0, amounts: []))
    #expect(!SplitMath.isComplete(total: 0, amounts: ["0", "0"]))
}

@Test func splitTextKeepsBankAmountsAboveTheSigned32BitDollarLimit() {
    #expect(SplitMath.plain(214_748_364_805) == "2147483648.05")
    #expect(SplitMath.balanced(total: -214_748_364_806, amounts: ["", ".01"], edited: 1) == ["2147483648.05", ".01"])
}

@Test func splitLinesBalanceIntoTheFirstLineOrTheLastWhenTheFirstIsEdited() {
    #expect(SplitMath.balanced(total: -9000, amounts: ["90.00", "30"], edited: 1) == ["60.00", "30"])
    #expect(SplitMath.balanced(total: -9000, amounts: ["50", "40.00", "10"], edited: 0) == ["50", "40.00", "0.00"])
    #expect(SplitMath.balanced(total: -9000, amounts: ["60.00", "30", "."], edited: 2) == ["60.00", "30", "."], "half-typed counts as zero")
    #expect(SplitMath.balanced(total: -9000, amounts: ["60.00", "100"], edited: 1) == ["0.00", "100"], "never below zero")
    #expect(SplitMath.balanced(total: -9000, amounts: ["60.00", ""], edited: 1) == ["90.00", ""])
    #expect(SplitMath.balanced(total: -9000, amounts: ["90.00"], edited: 0) == ["90.00"])
}
