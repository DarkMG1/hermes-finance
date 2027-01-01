import Testing
@testable import HermesKit

@Test func aprilFifteenthCoversEveryWeekday() {
    for (year, day) in zip(2023...2033, [15, 15, 15, 15, 18, 17, 15, 15, 15, 18, 18]) {
        #expect(TaxDeadline.filing(taxYear: year) == "\(year + 1)-04-\(day)")
    }
}

@Test func theFilingDeadlineMovesPastWeekendsAndTheAprilHoliday() {
    #expect(TaxDeadline.filing(taxYear: 2026) == "2027-04-15", "a Thursday")
    #expect(TaxDeadline.filing(taxYear: 2027) == "2028-04-18", "Saturday, Sunday, then the holiday observed on Monday")
    #expect(TaxDeadline.filing(taxYear: 2028) == "2029-04-17", "Sunday, then the holiday on Monday")
    #expect(TaxDeadline.filing(taxYear: 2032) == "2033-04-18", "the holiday observed on Friday the 15th, then the weekend")
}
