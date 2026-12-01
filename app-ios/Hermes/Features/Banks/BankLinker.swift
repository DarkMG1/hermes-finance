import AuthenticationServices
import Foundation
import HermesKit
import Observation

@Observable
@MainActor
final class BankLinker {
    var busy = false
    var error: String?
    var note: String?

    func add(model: AppModel, authenticate: (URL) async throws -> URL) async {
        await run(.create, model: model, authenticate: authenticate)
    }

    /// What linking one more bank costs, said before it starts; nil items: an older server that doesn't count them.
    static func linkMessage(_ items: PlaidItems?) -> String {
        guard let items else { return "Plaid allows a limited number of bank links, and each new bank uses one for good." }
        let left = max(items.limit - items.used, 0)
        return left == 0 ? "All \(items.limit) bank links are used." : "\(left) of \(items.limit) bank links left. Removing a bank doesn't give its link back."
    }

    func remove(_ bank: Bank, model: AppModel) async {
        guard let client = model.client else { return }
        busy = true
        error = nil
        note = nil
        defer { busy = false }
        do {
            try await client.removeBank(itemId: bank.itemId, idempotencyKey: UUID().uuidString)
            note = "\(bank.institutionName) is removed."
            await model.refreshReferenceData()
        } catch {
            self.error = errorMessage(error)
        }
    }

    func reconnect(itemId: String, model: AppModel, authenticate: (URL) async throws -> URL) async {
        await run(.update(itemId: itemId), model: model, authenticate: authenticate)
    }

    private func run(_ body: LinkSessionBody, model: AppModel, authenticate: (URL) async throws -> URL) async {
        guard let client = model.client else { return }
        busy = true
        error = nil
        note = nil
        defer { busy = false }
        do {
            let session = try await client.createLinkSession(body, idempotencyKey: UUID().uuidString)
            guard let url = URL(string: session.url) else { throw ClientError.decoding("bad link address") }
            // Closing the sheet early is not proof of cancelling: the bank may already be linked, so always ask the server.
            // Plaid never reports an exit for a sheet the user closed, so only check briefly in that case.
            var closedEarly = false
            do {
                _ = try await authenticate(url)
            } catch let authError as ASWebAuthenticationSessionError where authError.code == .canceledLogin {
                closedEarly = true
            } catch {
                self.error = errorMessage(error)
                return
            }
            switch try await finishLink(client: client, sessionId: session.sessionId, key: UUID().uuidString, maxAttempts: closedEarly ? 3 : 30) {
            case .linked(let bank): note = "\(bank.institutionName) is connected."
            case .cancelled: note = "Bank linking was cancelled."
            case .stillPending:
                note = closedEarly
                    ? "Linking didn't finish. If your bank isn't connected, try again."
                    : "Still finishing with your bank. Check back in a minute."
            }
            await model.refreshReferenceData()
        } catch {
            self.error = errorMessage(error)
        }
    }
}
