import Foundation
import Testing
@testable import HermesKit

@Test func lockPolicyLocksOnLaunchAndAfterTheGracePeriod() {
    #expect(LockPolicy.shouldLock(enabled: true, awayFor: nil))
    #expect(!LockPolicy.shouldLock(enabled: true, awayFor: 29))
    #expect(LockPolicy.shouldLock(enabled: true, awayFor: 30))
    #expect(LockPolicy.shouldLock(enabled: true, awayFor: 3600))
}

@Test func lockPolicyNeverLocksWhenTurnedOff() {
    #expect(!LockPolicy.shouldLock(enabled: false, awayFor: nil))
    #expect(!LockPolicy.shouldLock(enabled: false, awayFor: 3600))
}

@Test func anOpenFinancialProfileLocksOnEveryReturnEvenWithTheLockOff() {
    #expect(LockPolicy.shouldLock(enabled: false, awayFor: 1, profileOpen: true))
    #expect(LockPolicy.shouldLock(enabled: true, awayFor: 1, profileOpen: true))
}

@Test func noTokenInMemoryLocksEvenWithTheLockOff() {
    #expect(LockPolicy.shouldLock(enabled: false, awayFor: nil, hasToken: false))
    #expect(LockPolicy.shouldLock(enabled: false, awayFor: 1, hasToken: false))
}

@Test func testModeNeverLocks() {
    #expect(!LockPolicy.shouldLock(enabled: true, awayFor: 3600, testMode: true))
    #expect(!LockPolicy.shouldLock(enabled: true, awayFor: nil, testMode: true))
    #expect(!LockPolicy.shouldLock(enabled: false, awayFor: 1, profileOpen: true, testMode: true))
    #expect(!LockPolicy.shouldLock(enabled: true, awayFor: 60, hasToken: false, testMode: true))
}

@Test func requestsWaitForTheNextUnlockAndFailOnceSignedOut() async throws {
    let session = SessionToken()
    let transport = FakeTransport([FakeTransport.json(200, "{}")])
    let client = APIClient(baseURL: testBase, session: session, transport: transport)
    let waiting = Task { try await client.getData("/v1/accounts") }
    try await Task.sleep(for: .milliseconds(50))
    #expect(transport.requests.isEmpty)
    session.set("t")
    _ = try await waiting.value
    #expect(transport.requests.first?.headers["Authorization"] == "Bearer t")

    session.set(nil)
    let locked = Task { try await client.getData("/v1/accounts") }
    try await Task.sleep(for: .milliseconds(50))
    session.end()
    await #expect(throws: ClientError.transport("signed out")) { try await locked.value }
    session.set("u")
    await #expect(throws: ClientError.transport("signed out")) { try await client.getData("/v1/accounts") }
    #expect(transport.requests.count == 1)
}

@Test func aCancelledWaitForTheTokenEndsWithNil() async throws {
    let session = SessionToken()
    let waiter = Task { await session.value() }
    try await Task.sleep(for: .milliseconds(50))
    waiter.cancel()
    #expect(await waiter.value == nil)
    session.set("t")
    #expect(await session.value() == "t")
}

@Test func cancellationBeforeAuthorizationDoesNotSendAWrite() async {
    let transport = FakeTransport([FakeTransport.json(200, "{}")])
    let client = APIClient(baseURL: testBase, token: "t", transport: transport)
    let write = Task {
        withUnsafeCurrentTask { $0?.cancel() }
        try await client.deleteTransaction(id: "t1", idempotencyKey: "k")
    }
    await #expect(throws: ClientError.self) { try await write.value }
    #expect(transport.requests.isEmpty)
}

@Test func multipleWaitersSurviveRelockAndSignOutIsTerminal() async throws {
    let token = SessionToken()
    let waiters = (0..<16).map { _ in Task { await token.value() } }
    try await Task.sleep(for: .milliseconds(50))
    token.set(nil)
    token.set("first")
    for waiter in waiters { #expect(await waiter.value == "first") }
    token.set(nil)
    let locked = Task { await token.value() }
    try await Task.sleep(for: .milliseconds(50))
    token.end()
    token.end()
    token.set("second")
    #expect(await locked.value == nil)
    #expect(await token.value() == nil)
}
