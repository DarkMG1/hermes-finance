import Foundation

public final class APIClient: Sendable {
    public let baseURL: URL
    let token: SessionToken
    private let transport: any HTTPTransport

    public convenience init(baseURL: URL, token: String, transport: any HTTPTransport) {
        self.init(baseURL: baseURL, session: SessionToken(token), transport: transport)
    }

    public init(baseURL: URL, session: SessionToken, transport: any HTTPTransport) {
        self.baseURL = baseURL
        self.token = session
        self.transport = transport
    }

    func authorization() async throws -> String {
        guard let token = await token.value() else { throw ClientError.transport("signed out") }
        guard !Task.isCancelled else { throw ClientError.transport("cancelled") }
        return "Bearer \(token)"
    }

    public func getData(_ path: String, query: [URLQueryItem] = []) async throws -> Data {
        try await send("GET", path, query: query, body: nil, idempotencyKey: nil, timeout: 20).body
    }

    public func decode<T: Decodable>(_ data: Data) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw ClientError.decoding(String(describing: error)) }
    }

    func write<B: Encodable, T: Decodable>(_ method: String, _ path: String, body: B, key: String, timeout: TimeInterval = 30) async throws -> T {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let data = try encoder.encode(body)
        return try decode(try await send(method, path, body: data, idempotencyKey: key, timeout: timeout).body)
    }

    @discardableResult
    func send(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Data?, contentType: String = "application/json",
              idempotencyKey: String?, timeout: TimeInterval, extraHeaders: [String: String] = [:]) async throws -> HTTPResponse {
        guard var components = URLComponents(url: baseURL.appending(path: path), resolvingAgainstBaseURL: false) else {
            throw ClientError.transport("bad server address")
        }
        if !query.isEmpty { components.queryItems = query }
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = components.url else { throw ClientError.transport("bad server address") }
        var headers = extraHeaders.merging(["Authorization": try await authorization(), "Accept": "application/json"]) { $1 }
        if body != nil { headers["Content-Type"] = contentType }
        if let idempotencyKey { headers["Idempotency-Key"] = idempotencyKey }
        let response: HTTPResponse
        do {
            response = try await transport.send(HTTPRequest(method: method, url: url, headers: headers, body: body, timeout: timeout))
        } catch {
            throw ClientError.transport(String(describing: error))
        }
        guard (200..<300).contains(response.status) else {
            let body = (try? JSONDecoder().decode(APIErrorBody.self, from: response.body))
                ?? APIErrorBody(code: "HTTP_\(response.status)", message: "Unexpected server response (\(response.status)).")
            throw ClientError.api(status: response.status, body: body)
        }
        return response
    }
}

/// The API token while Hermes is unlocked. A request made while it's locked waits for the next unlock; once signed out it fails.
public final class SessionToken: @unchecked Sendable {
    private let lock = NSLock()
    private var token: String?
    private var ended = false
    private var waiting: [UUID: CheckedContinuation<String?, Never>] = [:]

    public init(_ token: String? = nil) { self.token = token }

    /// nil when Hermes locks: requests from then on wait for the next token.
    public func set(_ token: String?) { update(token, ending: false) }
    public func end() { update(nil, ending: true) }

    private func update(_ token: String?, ending: Bool) {
        let resumed: [CheckedContinuation<String?, Never>] = lock.withLock {
            guard !ended else { return [] }
            ended = ending
            self.token = token
            guard token != nil || ended else { return [] }
            defer { waiting = [:] }
            return Array(waiting.values)
        }
        resumed.forEach { $0.resume(returning: token) }
    }

    /// A cancelled wait ends with nil.
    func value() async -> String? {
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { done in
                lock.lock()
                if token == nil && !ended && !Task.isCancelled {
                    waiting[id] = done
                    lock.unlock()
                } else {
                    let token = token
                    lock.unlock()
                    done.resume(returning: token)
                }
            }
        } onCancel: {
            lock.withLock { waiting.removeValue(forKey: id) }?.resume(returning: nil)
        }
    }
}
