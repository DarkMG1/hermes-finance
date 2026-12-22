import Testing
@testable import HermesKit

@Test func offlineReaskRejectsTheReplacedFailureOnOlderServers() {
    let question = "How much did I spend on Synthetic Quill?"
    func rejected(_ id: String) -> ChatDetail {
        ChatDetail(id: "c", title: "", messages: [
            ChatMessage(id: "q-" + id, role: "user", text: question, tools: [], status: "done", createdAt: "n"),
            ChatMessage(id: "a-" + id, role: "assistant", text: "", tools: [], status: "failed", errorCode: "AI_CREDITS_EXHAUSTED", createdAt: "n"),
        ])
    }
    let stale = rejected("old")
    var thread = ChatThread(stale)
    for _ in 0..<2 {
        thread.send(text: question, clientId: "new-send", now: "n")
        thread.fail(code: "NETWORK")
        #expect(!thread.canResync(from: stale))
        #expect(thread.canResync(from: rejected("new")))
    }
}
