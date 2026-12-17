import Foundation

public enum JSONValue: Codable, Sendable, Equatable {
    case string(String), number(Double), bool(Bool), null, array([JSONValue]), object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() {
            self = .null
        } else if let v = try? c.decode(Bool.self) {
            self = .bool(v)
        } else if let v = try? c.decode(Double.self) {
            self = .number(v)
        } else if let v = try? c.decode(String.self) {
            self = .string(v)
        } else if let v = try? c.decode([JSONValue].self) {
            self = .array(v)
        } else {
            self = .object(try c.decode([String: JSONValue].self))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .bool(let v): try c.encode(v)
        case .null: try c.encodeNil()
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }
}

public struct ChatSummary: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let title: String
    public let createdAt: String
    public let updatedAt: String

    public static func titlePrefix(_ text: String) -> String {
        var units = 0
        return String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix {
            units += $0.utf16.count
            return units <= 60
        })
    }
}

public struct ChatList: Codable, Sendable { public let chats: [ChatSummary] }

/// `label` is absent from older servers; show the name then.
public struct ChatToolUse: Codable, Sendable, Equatable {
    public let name: String
    public let input: [String: JSONValue]
    public var label: String?
}

/// A `show_chart` tool use the app can draw; nil for any other tool or input it can't, which then shows as a plain tool line.
public struct ChatChart: Equatable, Sendable {
    public enum Kind: String, Sendable { case bar, line }
    public enum Unit: String, Sendable { case usdCents = "usd_cents", count, percent }
    public struct Point: Equatable, Sendable {
        public let label: String
        public let value: Double
    }

    public let kind: Kind
    public let title: String
    public let unit: Unit
    public let points: [Point]

    /// The server's show_chart schema (strict keys, lengths in UTF-16 units like JavaScript), so a chart it rejected shows as a plain line.
    public init?(_ tool: ChatToolUse) {
        guard tool.name == "show_chart", tool.input.count == 4,
              case .string(let kind)? = tool.input["kind"], let kind = Kind(rawValue: kind),
              case .string(let title)? = tool.input["title"], (1...60).contains(title.utf16.count),
              case .string(let unit)? = tool.input["unit"], let unit = Unit(rawValue: unit),
              case .array(let raw)? = tool.input["points"], (2...31).contains(raw.count) else { return nil }
        var points: [Point] = []
        for item in raw {
            // the bound keeps Money.format's Int conversion from trapping
            guard case .object(let point) = item, point.count == 2,
                  case .string(let label)? = point["label"], (1...24).contains(label.utf16.count),
                  case .number(let value)? = point["value"], abs(value) < 1e15, unit != .usdCents || value == value.rounded() else { return nil }
            points.append(Point(label: label, value: value))
        }
        (self.kind, self.title, self.unit, self.points) = (kind, title, unit, points)
    }

    /// `percent` values are percentage points (12.5 is 12.5%).
    public func format(_ value: Double) -> String {
        switch unit {
        case .usdCents: Money.format(Int(value.rounded()))
        case .count: value.formatted(.number.precision(.fractionLength(0...1)))
        case .percent: (value / 100).formatted(.percent.precision(.fractionLength(0...1)))
        }
    }

    /// Local dates when every label is YYYY-MM or YYYY-MM-DD, so a line can use a time axis.
    public var dates: [Date]? {
        let style = Date.ISO8601FormatStyle(timeZone: .current).year().month().day()
        var dates: [Date] = []
        for point in points {
            let day = point.label.count == 7 ? point.label + "-01" : point.label
            guard let date = try? Date(day, strategy: style), date.formatted(style) == day else { return nil }
            dates.append(date)
        }
        return dates
    }
}

public struct ChatMessage: Codable, Sendable, Identifiable, Equatable {
    public var id: String
    public var clientId: String?
    public var role: String
    public var text: String
    public var tools: [ChatToolUse]
    public var status: String
    public var errorCode: String?
    public var createdAt: String
    /// An answer that used financial profile data, read without the profile unlocked: its text and tools were left out. Absent from older servers.
    public var profileLocked: Bool?
}

/// A question to send; `profileUnlocked` only while the owner has passed Face ID for the profile this Ask visit.
public struct SendChatBody: Encodable, Sendable {
    public let clientId: String
    public let text: String
    public let profileUnlocked: Bool
    public init(clientId: String, text: String, profileUnlocked: Bool) {
        (self.clientId, self.text, self.profileUnlocked) = (clientId, text, profileUnlocked)
    }
}

public struct ChatDetail: Codable, Sendable {
    public let id: String
    public let title: String
    public let messages: [ChatMessage]
}

@MainActor
public final class ChatReads {
    private var generation = 0
    public private(set) var sendGeneration = 0

    public init() {}

    public func sent() {
        sendGeneration += 1
        generation += 1
    }

    @discardableResult
    public func stop(stream: Task<Void, Never>?, request: @escaping @MainActor () async -> Void,
                     reload: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let sent = sendGeneration
        return Task {
            await request()
            stream?.cancel()
            await stream?.value
            guard sent == sendGeneration else { return }
            await reload()
        }
    }

    public func load<Value>(sending: Bool = false, unlocked: () -> Bool, fetch: @MainActor (Bool) async throws -> Value) async throws -> Value? {
        guard !sending, !Task.isCancelled else { return nil }
        generation += 1
        let request = generation, open = unlocked()
        let result: Result<Value, Error>
        do { result = .success(try await fetch(open)) } catch { result = .failure(error) }
        guard request == generation, open == unlocked(), !Task.isCancelled else { return nil }
        return try result.get()
    }
}

public enum ChatStop: Sendable {
    case clientId(String), messageId(String)
}

public struct AiUsage: Codable, Sendable, Equatable {
    public let month: String
    public let costCents: Int
    public let backupActive: Bool
    /// The monthly AI budget; absent from an older server.
    public var capCents: Int?
}

public enum ChatEvent: Equatable, Sendable {
    case tool(name: String, label: String, input: [String: JSONValue]), text(String), done(messageId: String, status: String), error(code: String)
}

/// Feeds raw stream text in arbitrary chunks; returns the complete events seen so far.
public struct SSEParser: Sendable {
    private var buffer = ""
    public init() {}

    public mutating func feed(_ chunk: String) -> [ChatEvent] {
        buffer += chunk
        if buffer.contains("\r\n") { buffer = buffer.replacingOccurrences(of: "\r\n", with: "\n") }
        let blocks = buffer.split(separator: "\n\n", omittingEmptySubsequences: false)
        guard blocks.count > 1 else { return [] }
        buffer = String(blocks.last!)
        return blocks.dropLast().compactMap(Self.event)
    }

    private struct Data: Decodable {
        var name, label, text, messageId, status, code: String?
        var input: [String: JSONValue]?
    }

    /// The SSE spec strips one leading space after the colon, no more.
    static func dataValue(_ line: some StringProtocol) -> String {
        let value = line.dropFirst(5)
        return String(value.hasPrefix(" ") ? value.dropFirst() : value)
    }

    private static func event(_ block: Substring) -> ChatEvent? {
        var name = "", data: [String] = []
        for line in block.split(separator: "\n") {
            if line.hasPrefix("event:") {
                name = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("data:") {
                data.append(dataValue(line))
            }
        }
        guard !data.isEmpty, let d = try? JSONDecoder().decode(Data.self, from: Foundation.Data(data.joined(separator: "\n").utf8)) else { return nil }
        switch name {
        case "tool": return d.name.map { .tool(name: $0, label: d.label ?? $0, input: d.input ?? [:]) }
        case "text": return d.text.map { .text($0) }
        case "done": return d.messageId.map { .done(messageId: $0, status: d.status ?? "done") }
        case "error": return d.code.map { .error(code: $0) }
        default: return nil
        }
    }
}

/// The conversation the screen shows while an answer streams. Tools live on the message, so they survive its id change on done.
public struct ChatThread: Sendable, Equatable {
    public var messages: [ChatMessage]
    private var replacedFailureId: String?

    public init(_ detail: ChatDetail) { messages = detail.messages }
    public init() { messages = [] }

    public var isStreaming: Bool { messages.last?.status == "streaming" }

    public var holdsLockedProfile: Bool { messages.contains { $0.profileLocked == true } }

    public func canResync(from detail: ChatDetail) -> Bool {
        guard let local = messages.last(where: { $0.role == "user" }) else { return true }
        guard let saved = detail.messages.last(where: { $0.role == "user" }) else { return false }
        if saved.clientId != nil {
            let id = local.clientId ?? local.id
            return detail.messages.contains { $0.role == "user" && $0.clientId == id }
        }
        // Older servers omit clientId, so an earlier identical question must not erase Retry.
        if detail.messages.last?.id == replacedFailureId { return false }
        return saved.id == local.id || (saved.text == local.text && detail.messages.count >= messages.count)
    }

    public func stopTarget(local: Bool) -> ChatStop? {
        guard isStreaming, let answer = messages.last else { return nil }
        if local, let question = messages.dropLast().last { return .clientId(question.id) }
        return .messageId(answer.id)
    }

    /// Send turns into Stop where it stands, so a second tap meant for Send would stop the answer it just sent.
    /// Stop counts once 1.5 s have passed or the answer has started; with no `sentAt` (an answer from an earlier visit) it always counts.
    public func acceptsStop(sentAt: Date?, now: Date) -> Bool {
        guard let sentAt, let last = messages.last else { return true }
        return now.timeIntervalSince(sentAt) >= 1.5 || !last.text.isEmpty || !last.tools.isEmpty
    }

    public mutating func send(text: String, clientId: String, now: String) {
        guard !isStreaming else { return }
        if messages.last?.status == "failed" {
            let failed = messages.removeLast()
            // Repeated offline retries still replace the same saved failure.
            replacedFailureId = replacedFailureId ?? failed.id
            if messages.last?.role == "user" { messages.removeLast() }
        } else {
            replacedFailureId = nil
        }
        messages.append(ChatMessage(id: clientId, role: "user", text: text, tools: [], status: "done", errorCode: nil, createdAt: now))
        messages.append(ChatMessage(id: clientId + "-answer", role: "assistant", text: "", tools: [], status: "streaming", errorCode: nil, createdAt: now))
    }

    public mutating func apply(_ event: ChatEvent) {
        guard isStreaming else { return }
        switch event {
        case .tool(let name, let label, let input): messages[messages.count - 1].tools.append(ChatToolUse(name: name, input: input, label: label))
        case .text(let t): messages[messages.count - 1].text += t
        case .done(let id, let status): messages[messages.count - 1].id = id; messages[messages.count - 1].status = status
        case .error(let code): fail(code: code)
        }
    }

    public mutating func stop() {
        if isStreaming { messages[messages.count - 1].status = "stopped" }
    }

    public mutating func fail(code: String) {
        guard isStreaming else { return }
        messages[messages.count - 1].status = "failed"
        messages[messages.count - 1].errorCode = code
    }
}

extension APIClient {
    /// Without `profileUnlocked`, a title written after a chat got financial profile data reads "Locked chat".
    public func chats(profileUnlocked: Bool = false) async throws -> ChatList {
        try decode(try await getData("/v1/chats", query: profileUnlocked ? [URLQueryItem(name: "profileUnlocked", value: "1")] : []))
    }

    public func createChat(idempotencyKey: String) async throws -> ChatSummary {
        try await write("POST", "/v1/chats", body: [String: String](), key: idempotencyKey)
    }

    /// Without `profileUnlocked`, answers that used financial profile data come back empty and marked `profileLocked`.
    public func chat(id: String, profileUnlocked: Bool = false) async throws -> ChatDetail {
        try decode(try await getData("/v1/chats/\(id)", query: profileUnlocked ? [URLQueryItem(name: "profileUnlocked", value: "1")] : []))
    }

    @MainActor
    public func chatTitle(id: String, question: String, unlocked: () -> Bool) async -> (title: String, automatic: Bool)? {
        let open = unlocked()
        guard let detail = try? await chat(id: id, profileUnlocked: open), open == unlocked() else { return nil }
        let legacy = String(decoding: question.trimmingCharacters(in: .whitespacesAndNewlines).utf16.prefix(60), as: UTF16.self)
        return (detail.title, detail.title == ChatSummary.titlePrefix(question) || detail.title == legacy)
    }

    /// The owner's title (1 to 60 characters once trimmed); the automatic title never replaces it.
    public func renameChat(id: String, title: String) async throws {
        try await send("PATCH", "/v1/chats/\(id)", body: JSONEncoder().encode(["title": ChatSummary.titlePrefix(title)]), idempotencyKey: nil, timeout: 20)
    }

    public func deleteChat(id: String) async throws {
        try await send("DELETE", "/v1/chats/\(id)", body: nil, idempotencyKey: nil, timeout: 20)
    }

    /// Returns once the server has saved the running answer as stopped, or at once when nothing is running.
    public func stopChat(id: String, target: ChatStop? = nil) async throws {
        let query: [URLQueryItem] = switch target {
        case .clientId(let id): [URLQueryItem(name: "clientId", value: id)]
        case .messageId(let id): [URLQueryItem(name: "messageId", value: id)]
        case nil: []
        }
        try await send("POST", "/v1/chats/\(id)/stop", query: query, body: nil, idempotencyKey: nil, timeout: 30)
    }

    public func aiUsage() async throws -> AiUsage { try decode(try await getData("/v1/ai/usage")) }

    /// The app streams with URLSession itself (Linux Foundation has no byte streams); this keeps the token inside the client.
    public func streamRequest(path: String) async throws -> (url: URL, headers: [String: String]) {
        (baseURL.appending(path: path), ["Authorization": try await authorization(), "Accept": "text/event-stream", "Content-Type": "application/json"])
    }
}

/// Keep unfinished Markdown off screen until the text can render as a whole.
public enum TypingPace {
    /// Characters per second when the text keeps up.
    static let base = 90.0
    /// A longer run without spaces (a link, CJK) types through instead of waiting for its end.
    static let longestWord = 24

    public static func next(text: String, shown: Int, elapsed: TimeInterval, ended: Bool) -> Int {
        let chars = Array(text)
        let paced = pace(shown: shown, received: chars.count, elapsed: elapsed, ended: ended)
        if ended && paced == chars.count { return paced }
        return max(min(shown, chars.count), settle(chars, paced, complete: ended))
    }

    static func pace(shown: Int, received: Int, elapsed: TimeInterval, ended: Bool) -> Int {
        let backlog = received - shown
        guard backlog > 0 else { return received }
        let rate = max(base, Double(backlog) / (ended ? 0.1 : 0.33))
        return min(received, shown + max(1, Int((rate * elapsed).rounded(.up))))
    }

    /// Moves `target` forward past what it cuts, or back to where it starts; once it has moved back it only moves back, so it ends.
    static func settle(_ c: [Character], _ target: Int, complete: Bool) -> Int {
        var n = target, held = false
        while true {
            let next = step(c, n, complete: complete, held: held)
            if next == n || (held && next > n) { return n }
            held = held || next < n
            n = next
        }
    }

    private static func step(_ c: [Character], _ n: Int, complete: Bool, held: Bool) -> Int {
        guard n > 0 else { return n }
        if n < c.count, !c[n].isWhitespace, !c[n - 1].isWhitespace {
            let end = c[n...].firstIndex(where: \.isWhitespace) ?? c.count
            if end - n <= longestWord { return end }
        }
        if n == c.count, !complete, !c[n - 1].isWhitespace {
            let start = (c[..<n].lastIndex(where: \.isWhitespace) ?? -1) + 1
            if n - start < longestWord { return start }
        }
        let start = lineStart(c, n - 1)
        let first = contentStart(c, start)
        if first == c.count && !complete { return start }
        guard let paragraph = paragraph(c, at: start) else { return n }
        if first < c.count, c[first] == "|" { return tableRow(c, start: start, end: paragraph.upperBound, complete: complete) }
        return span(c, n, paragraph: paragraph, held: held, complete: complete)
    }

    private static func contentStart(_ c: [Character], _ start: Int) -> Int {
        var i = start
        while i < min(c.count, start + 3), c[i] == " " { i += 1 }
        return i
    }

    private static func tableRow(_ c: [Character], start: Int, end: Int, complete: Bool) -> Int {
        guard end < c.count else { return complete ? c.count : start }
        let separator = end + 1
        if start > 0, c[contentStart(c, lineStart(c, start - 1))] == "|" { return separator }
        let first = contentStart(c, separator)
        guard first < c.count else { return complete ? separator : start }
        guard c[first] == "|" else { return separator }
        if let close = c[separator...].firstIndex(where: \.isNewline) { return close + 1 }
        return complete ? c.count : start
    }

    private static func fenced(_ line: ArraySlice<Character>, opener: inout ArraySlice<Character>?) -> Bool {
        if let open = opener {
            if line.starts(with: open), line.drop(while: { $0 == open.first }).allSatisfy(\.isWhitespace) { opener = nil }
            return true
        }
        guard let first = line.first, first == "`" || first == "~" else { return false }
        let run = line.prefix { $0 == first }
        guard run.count >= 3, first != "`" || !line.dropFirst(run.count).contains("`") else { return false }
        opener = run
        return true
    }

    private static func orderedMarker(_ line: ArraySlice<Character>) -> Int? {
        let digits = line.prefix(9).prefix(while: \.isNumber)
        let rest = line.dropFirst(digits.count)
        guard !digits.isEmpty, let delimiter = rest.first, ".)".contains(delimiter),
              rest.dropFirst().first?.isWhitespace == true else { return nil }
        return Int(String(digits))
    }

    // Both sides of a cut need the same paragraph boundaries, and fenced lines have no inline Markdown.
    private static func paragraph(_ c: [Character], at start: Int) -> Range<Int>? {
        var line = 0, lower = 0, ordered = false
        var fence: ArraySlice<Character>?
        while line < c.count {
            let first = contentStart(c, line)
            guard first < c.count else { break }
            let end = c[first...].firstIndex(where: \.isNewline) ?? c.count
            let code = fenced(c[first..<end], opener: &fence)
            if code || c[first].isNewline || c[first] == "|" {
                if line > start { return lower..<line }
                if line == start { return code ? nil : line..<end }
                lower = end + 1
                ordered = false
            } else {
                let number = orderedMarker(c[first...])
                let bullet = "-+*".contains(c[first]) && c[(first + 1)...].first?.isWhitespace == true
                // Only an ordered list starting at one can interrupt ordinary prose.
                if bullet || (number != nil && (lower == line || ordered || number == 1)) {
                    if line > start { return lower..<line }
                    lower = line
                    ordered = number != nil
                }
            }
            line = end + 1
        }
        return lower..<c.count
    }

    private typealias Opener = (at: Int, run: Int)

    private static func isCardMask(_ c: [Character], _ opener: Opener) -> Bool {
        opener.run >= 4 && c[(opener.at + opener.run)...].prefix(while: \.isNumber).count == 4
    }

    private static func matchingOpener(_ open: [Opener], _ run: Int) -> Int? {
        var remaining = run
        for j in open.indices.reversed() {
            remaining -= open[j].run
            if remaining == 0 || open[j].run == run { return j }
        }
        return nil
    }

    private static func span(_ c: [Character], _ n: Int, paragraph: Range<Int>, held: Bool, complete: Bool) -> Int {
        var code: Int?, open: [Opener] = [], i = paragraph.lowerBound
        var result = n
        func close(_ at: Int, _ end: Int) {
            guard at < n, n < end else { return }
            result = held ? min(result, at) : end
        }
        while i < paragraph.upperBound && (i < n || code != nil || !open.isEmpty) {
            if c[i] == "`" {
                if let code { close(code, i + 1) }
                code = code == nil ? i : nil
                i += 1
            } else if code == nil, c[i] == "*" {
                let run = c[i...].prefix { $0 == "*" }.count
                let left = i > 0 ? c[i - 1] : " "
                let right = i + run < c.count ? c[i + run] : " "
                let closes = flanking(left, right), opens = flanking(right, left)
                if closes, !opens, open.last?.run == 3, run < 3 {
                    // Bold and italic can start together but end at different words.
                    open[open.count - 1].run -= run
                } else if closes, let j = matchingOpener(open, run) {
                    close(open[j].at, i + run)
                    open.removeSubrange(j...)
                } else if opens {
                    open.append((i, run))
                }
                i += run
            } else {
                i += 1
            }
        }
        if !complete, i == c.count {
            // A lone star on an earlier line can be multiplication or a footnote.
            let last = lineStart(c, i)
            let pending = open.first { ($0.at >= last || c[$0.at...].starts(with: "**")) && !isCardMask(c, $0) }
            if let at = pending?.at ?? code { return min(result, at) }
        }
        return result
    }

    private static func flanking(_ inside: Character, _ outside: Character) -> Bool {
        !inside.isWhitespace && (!(inside.isPunctuation || inside.isSymbol) || outside.isWhitespace || outside.isPunctuation || outside.isSymbol)
    }

    private static func lineStart(_ c: [Character], _ i: Int) -> Int {
        (c[..<i].lastIndex(where: \.isNewline) ?? -1) + 1
    }
}
