import Foundation

public enum TaxDeadline {
    /// The day a tax year's return, and its IRA contributions, are due: April 15 of the next year, moved past weekends and DC's April 16
    /// holiday as observed. The server's filingDeadline uses the same rule.
    public static func filing(taxYear: Int) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? calendar.timeZone
        var day = 15
        while day < 20, let date = calendar.date(from: DateComponents(year: taxYear + 1, month: 4, day: day)) {
            let weekday = calendar.component(.weekday, from: date) // 1 is Sunday
            let holiday = day == 16 || (day == 15 && weekday == 6) || (day == 17 && weekday == 2)
            if weekday != 1, weekday != 7, !holiday { break }
            day += 1
        }
        return "\(taxYear + 1)-04-\(day)"
    }
}
