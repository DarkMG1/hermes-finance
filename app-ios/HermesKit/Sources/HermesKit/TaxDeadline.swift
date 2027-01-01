import Foundation

public enum TaxDeadline {
    /// The day a tax year's return, and its IRA contributions, are due: April 15 of the next year, moved past weekends and DC's April 16
    /// holiday as observed. The server's filingDeadline uses the same rule.
    public static func filing(taxYear: Int) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? calendar.timeZone
        let april15 = calendar.date(from: DateComponents(year: taxYear + 1, month: 4, day: 15))
        let day = switch april15.map({ calendar.component(.weekday, from: $0) }) {
        case 1: 17
        case 6, 7: 18
        default: 15
        }
        return "\(taxYear + 1)-04-\(day)"
    }
}
