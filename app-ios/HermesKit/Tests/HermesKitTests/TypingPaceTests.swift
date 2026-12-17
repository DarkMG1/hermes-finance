import Testing
@testable import HermesKit

@Test func typingClosesCombinedEmphasisInSeparateRuns() {
    for span in ["***Note:** estimates only.*", "***Note:* estimates only.**", "***Save $10*12 months***"] {
        for target in [3, 13] {
            #expect(TypingPace.settle(Array(span + "\nNext "), target, complete: false) == span.count)
        }
    }
    #expect(TypingPace.settle(Array("***Note:** estimates only. "), 3, complete: false) == 0)
    #expect(TypingPace.settle(Array("***Note:** estimates\nonly "), 3, complete: false) == 0)
}

@Test func typingRevealsCardMasksWithoutWaitingForAParagraphBreak() {
    let card = "Visa ****1234"
    #expect(TypingPace.settle(Array(card + " was charged "), 7, complete: false) == card.count)
    let line = card + " was charged.\nThat brings the total to "
    #expect(TypingPace.next(text: line + "$200", shown: 0, elapsed: 1, ended: false) == line.count)
    let total = card + "\n**Total due**"
    #expect(TypingPace.settle(Array(total + " next "), 17, complete: false) == total.count)
    #expect(TypingPace.settle(Array(card + "\n**Total due "), 17, complete: false) == card.count + 1)
    let emphasized = "****1234 points****"
    #expect(TypingPace.settle(Array(emphasized + " next "), 3, complete: false) == emphasized.count)
}

@Test func typingTreatsFencedOperatorsAndPipesAsCode() {
    for fence in ["```", "  ````", "~~~"] {
        let prefix = fence + "python\nvalue = "
        let power = prefix + "(1 + rate)**years"
        let code = power + "\nprint(value)\n"
        #expect(TypingPace.settle(Array(code), power.count - 3, complete: false) == power.count)
        #expect(TypingPace.settle(Array(code + "| left | right "), code.count + 3, complete: false) == code.count + 6)
        let after = code + fence + "\n"
        #expect(TypingPace.settle(Array(after + "**Total due "), after.count + 3, complete: false) == after.count)
    }
    let nested = "````python\n```\ndef f(**kwargs):"
    #expect(TypingPace.settle(Array(nested + "\n    pass\n"), nested.count - 4, complete: false) == nested.count)
}

@Test func typingKeepsBoldAcrossADateButResetsBetweenOrderedItems() {
    let span = "**Pay by March\n15. Avoid fees.**"
    for target in [3, 21] {
        #expect(TypingPace.settle(Array(span + " next "), target, complete: false) == span.count)
        #expect(TypingPace.settle(Array("**Pay by March\n15. Avoid fees "), target, complete: false) == 0)
    }
    #expect(TypingPace.settle(Array("**Pay by March\n1. Avoid fees.** next "), 3, complete: false) == "**Pay".count)
    let item = "1. **Pay by March\n2. "
    #expect(TypingPace.settle(Array(item + "**Avoid fees** next "), item.count + 3, complete: false) == item.count + "**Avoid fees**".count)
}
