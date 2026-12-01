import Foundation
import UIKit
import HermesKit
// swiftlint:disable:next duplicate_imports
import struct HermesKit.Category
import Observation
import UniformTypeIdentifiers

struct CSVConfirmation {
    let name: String
    let rows: Int
    let answer: (Bool) -> Void
}

enum ConnectError: LocalizedError {
    case badURL
    case faceID(String)
    var errorDescription: String? {
        switch self {
        case .badURL: "Enter the server address, starting with https://"
        case .faceID(let problem): problem
        }
    }
}

@Observable
@MainActor
final class AppModel {
    private(set) var client: APIClient?
    private(set) var reader: Reader?
    var categories: [Category] = []
    var accounts: [Account] = []
    var people: [Person] = []
    let receiptQueue = ReceiptQueue()
    private(set) var csvImports = CSVImportQueue()
    var importNote: String?
    /// A CSV waiting for the owner to confirm it; `answer` imports it (true) or drops it.
    private(set) var csvConfirmation: CSVConfirmation?
    var openedPDF: OpenedPDF?
    var profileGateOpen = false
    /// A question to start a new Ask chat with, unsent: the open sheet closes, Ask opens and takes it once.
    var askDraft: String?
    private var importWrites = WriteGuard()

    private let keychain = KeychainStore.hermes
    private var token: SessionToken?
    private let cache: ResponseCache
    // bumped on disconnect/reconnect so reads still in flight from the old connection are discarded
    private var session = 0
    private let referenceRefresh = ReferenceDataRefresh()

    init() {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        cache = ResponseCache(directory: caches.appending(path: "api-cache"))
        URLCache.shared.removeAllCachedResponses()
        receiptQueue.selectServer(nil)
        loadStoredConnection()
    }

    // The keychain and UserDefaults can't be read while the phone is locked (a prewarmed launch), so this
    // no-ops until protected data is available and is retried when the app becomes active.
    // With Face ID the token stays in the keychain until AppLock's unlock reads it; requests wait for it.
    func loadStoredConnection() {
        guard reader == nil, UIApplication.shared.isProtectedDataAvailable else { return }
        // files written before this release lack the stronger protection class
        if !UserDefaults.standard.bool(forKey: "cacheProtectedV2") {
            cache.clear()
            UserDefaults.standard.set(true, forKey: "cacheProtectedV2")
        }
        if UserDefaults.standard.object(forKey: "requireFaceID") as? Bool == false { AppLock.requireFaceID = false }
        UserDefaults.standard.removeObject(forKey: "requireFaceID")
        guard let url = URL(string: serverURL), !serverURL.isEmpty else {
            forgetToken()
            return
        }
        if AppLock.hasBiometricHardware { return configure(url: url, token: nil) }
        guard let token = keychain.read("apiToken") else { return }
        try? keychain.write("apiToken", token)
        configure(url: url, token: token)
    }

    /// The token AppLock read at an unlock, or nil when it locks.
    func setToken(_ value: String?) { token?.set(value) }

    private func forgetToken() {
        keychain.delete("apiToken")
        keychain.delete(KeychainStore.faceIDToken)
    }

    var serverURL: String { UserDefaults.standard.string(forKey: "serverURL") ?? "" }

    func connect(urlText: String, token: String) async throws {
        guard let url = URL(string: urlText.trimmingCharacters(in: .whitespacesAndNewlines)), url.scheme == "https", url.host() != nil else {
            throw ConnectError.badURL
        }
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        // the token is saved behind Face ID: with none to read it back, connecting would only sign out at the first unlock
        if AppLock.hasBiometricHardware, let problem = AppLock.faceIDProblem { throw ConnectError.faceID(problem) }
        _ = try await APIClient(baseURL: url, token: trimmedToken, transport: URLSessionTransport()).accounts()
        if AppLock.hasBiometricHardware {
            try keychain.writeProtected(KeychainStore.faceIDToken, trimmedToken)
            keychain.delete("apiToken")
        } else {
            try keychain.write("apiToken", trimmedToken)
        }
        UserDefaults.standard.set(url.absoluteString, forKey: "serverURL")
        configure(url: url, token: trimmedToken)
        await refreshReferenceData()
    }

    func disconnect() {
        session += 1
        csvConfirmation?.answer(false)
        let hadImports = !csvImports.files.isEmpty
        importNote = hadImports ? "Connect to a server before importing an Apple Card CSV." : nil
        for url in csvImports.files { removeInboxCSV(url) }
        csvImports = CSVImportQueue()
        openedPDF = nil
        importWrites = WriteGuard()
        referenceRefresh.invalidate()
        receiptQueue.selectServer(nil)
        URLCache.shared.removeAllCachedResponses()
        forgetToken()
        UserDefaults.standard.removeObject(forKey: "serverURL")
        cache.clear()
        token?.end()
        token = nil
        client = nil
        reader = nil
        categories = []
        accounts = []
        people = []
    }

    /// iOS's copy is gone once read, so nothing unredacted waits on disk behind Face ID; the pages wait in memory until the next
    /// background, or behind the lock while the financial profile is open.
    func openPDF(_ url: URL) {
        Task {
            let read = await Task.detached(priority: .userInitiated) { PDFFile.pages(url) }.value
            guard UIApplication.shared.applicationState != .background else { return }
            if case .pages(let pages, let count) = read, read.problem == nil {
                openedPDF = OpenedPDF(pages: pages, count: count)
            } else {
                importNote = read.problem
            }
        }
    }

    func queueCSV(_ result: Result<URL, Error>) {
        do {
            let opened = try result.get()
            guard opened.isFileURL else { return }
            let url = opened.standardizedFileURL
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let contentType = try? url.resourceValues(forKeys: [.contentTypeKey]).contentType
            guard CSVImportQueue.accepts(url, contentType: contentType) else {
                importNote = "Choose an Apple Card CSV file."
                removeInboxCSV(url)
                return
            }
            csvImports.add(url, fileExists: !isInboxCSV(url) || FileManager.default.fileExists(atPath: url.path()))
        } catch {
            importNote = errorMessage(error)
        }
    }

    func importCSV(ready: Bool) async {
        guard let url = csvImports.begin(ready: ready && importNote == nil) else { return }
        let current = session
        defer {
            if current == session {
                removeInboxCSV(url)
                csvImports.finish()
            }
        }
        guard let client else {
            importNote = "Connect to a server before importing an Apple Card CSV."
            return
        }
        do {
            let scoped = url.startAccessingSecurityScopedResource()
            let csv = try { defer { if scoped { url.stopAccessingSecurityScopedResource() } }; return try CSVImportQueue.read(url) }()
            // a file shared or opened into Hermes never posts until the owner sees what it is
            let confirmed = await withCheckedContinuation { done in
                var answered = false
                csvConfirmation = CSVConfirmation(name: url.lastPathComponent, rows: CSVImportQueue.rowCount(csv)) { ok in
                    guard !answered else { return }
                    answered = true
                    self.csvConfirmation = nil
                    done.resume(returning: ok)
                }
            }
            guard confirmed, current == session else { return }
            let imported = try await client.importAppleCard(csv: csv, idempotencyKey: importWrites.key)
            guard current == session else { return }
            importWrites.didSucceed()
            importNote = "\(imported.rows) rows: \(imported.added) new, \(imported.updated) already imported"
                + (imported.skippedBeforeCutover > 0 ? ", \(imported.skippedBeforeCutover) before the cutover" : "")
            await refreshReferenceData()
        } catch {
            guard current == session else { return }
            if case ClientError.api(409, let body) = error, body.code == "IDEMPOTENCY_KEY_REUSED" {
                importWrites.didSucceed()
                importNote = "The earlier import finished. Import this file again to add it."
                return
            }
            importWrites.didFail(error)
            importNote = importWrites.unresolved ? "Couldn't confirm the import. Import the same file again to finish." : errorMessage(error)
        }
    }

    private func isInboxCSV(_ url: URL) -> Bool {
        CSVImportQueue.isInboxCopy(url, documents: FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0])
    }

    func removeStaleInboxCSVs() {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let urls = (try? FileManager.default.contentsOfDirectory(at: documents.appending(path: "Inbox"),
                                                               includingPropertiesForKeys: [.isRegularFileKey])) ?? []
        for url in csvImports.staleInboxCopies(urls, documents: documents)
            where (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true {
            removeInboxCSV(url)
        }
    }

    private func removeInboxCSV(_ url: URL) {
        guard isInboxCSV(url), FileManager.default.fileExists(atPath: url.path()) else { return }
        do {
            try FileManager.default.removeItem(at: url)
        } catch {
            importNote = (importNote.map { $0 + "\n" } ?? "") + "Couldn't remove the copied CSV file."
        }
    }

    func refreshReferenceData(coalescing: Bool = false) async {
        guard let reader else { return }
        let current = session
        guard let loaded = await referenceRefresh.request(using: reader, coalescing: coalescing).value,
              referenceRefresh.isCurrent(loaded), current == session, !Task.isCancelled else { return }
        if let categories = loaded.categories { self.categories = categories }
        if let accounts = loaded.accounts { self.accounts = accounts }
        if let people = loaded.people { self.people = people }
    }

    func categoryName(_ id: String?) -> String {
        guard let id else { return "Uncategorized" }
        return categories.first { $0.id == id }?.name ?? "Uncategorized"
    }

    func accountName(_ id: String) -> String {
        accounts.first { $0.id == id }?.name ?? "Account"
    }

    func personName(_ id: String) -> String {
        people.first { $0.id == id }?.name ?? "Someone"
    }

    /// What a row or split line shows where its category would go.
    func tagLabel(personId: String?, categoryId: String?, amountCents: Int) -> String {
        TransactionLabel.tag(personName: personId.map(personName), categoryName: categoryName(categoryId), amountCents: amountCents)
    }

    private func configure(url: URL, token: String?) {
        session += 1
        referenceRefresh.invalidate()
        receiptQueue.selectServer(url)
        self.token?.end()
        let sessionToken = SessionToken(token)
        self.token = sessionToken
        let client = APIClient(baseURL: url, session: sessionToken, transport: URLSessionTransport())
        self.client = client
        reader = Reader(client: client, cache: cache)
    }
}
