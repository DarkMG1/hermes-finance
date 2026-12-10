import HermesKit
import SwiftUI

/// One input on a review form, read from and written into its body by key path. `key` is the body's JSON name, as `uncertain` lists it.
struct DraftField<B> {
    enum Kind {
        case money(WritableKeyPath<B, Int?>, signed: Bool = false)
        case whole(WritableKeyPath<B, Int?>)
        case number(WritableKeyPath<B, Double?>)
        case date(WritableKeyPath<B, String?>)
        case text(WritableKeyPath<B, String?>)
        /// "federal" or a state code
        case code(WritableKeyPath<B, String?>)
        case choice(WritableKeyPath<B, String?>, [(value: String, label: String)])
        case flag(WritableKeyPath<B, Bool?>)
        /// a pay stub's state lines, one per text line: code|withheld|wages
        case lines(WritableKeyPath<B, [StubStateLine]>)
        /// a job's pay days, as "15, last"
        case days(WritableKeyPath<B, [Int]?>)
    }

    let key: String
    let label: String
    let kind: Kind
    /// a choice the server needs: no "None"
    var required = false

    func text(_ body: B) -> String {
        switch kind {
        case .money(let p, _): FieldText.cents(body[keyPath: p])
        case .whole(let p): body[keyPath: p].map(String.init) ?? ""
        case .number(let p): FieldText.number(body[keyPath: p])
        case .date(let p), .text(let p), .code(let p), .choice(let p, _): body[keyPath: p] ?? ""
        case .flag(let p): body[keyPath: p].map { $0 ? "yes" : "no" } ?? ""
        case .lines(let p): body[keyPath: p].map { [$0.state ?? "", FieldText.cents($0.withheldCents), FieldText.cents($0.wagesCents)].joined(separator: "|") }
            .joined(separator: "\n")
        case .days(let p): PaySchedule.daysText(body[keyPath: p])
        }
    }

    /// Rows left blank drop out; every row needs a code, unless it's the only one (a stub saved without a state).
    static func lines(_ text: String) -> [StubStateLine]? {
        let rows = text.split(separator: "\n")
            .map { $0.split(separator: "|", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) } }
            .filter { $0.contains { !$0.isEmpty } }
        var out: [StubStateLine] = []
        for row in rows {
            let cell = { (i: Int) in i < row.count ? row[i] : "" }
            let withheld = cell(1).isEmpty ? nil : FieldText.cents(cell(1), signed: false)
            let wages = cell(2).isEmpty ? nil : FieldText.cents(cell(2), signed: false)
            guard cell(1).isEmpty || withheld != nil, cell(2).isEmpty || wages != nil, !cell(0).isEmpty || rows.count == 1 else { return nil }
            out.append(StubStateLine(state: cell(0).isEmpty ? nil : FieldText.code(cell(0)), withheldCents: withheld, wagesCents: wages))
        }
        return out
    }

    /// Writes what the text means into `body` (empty is nil); false when it doesn't parse.
    func apply(_ text: String, to body: inout B) -> Bool {
        func put<T>(_ p: WritableKeyPath<B, T?>, _ parse: (String) -> T?) -> Bool {
            let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
            // a required choice left blank keeps Save off
            guard !t.isEmpty else { body[keyPath: p] = nil; return !required }
            guard let v = parse(t) else { return false }
            body[keyPath: p] = v
            return true
        }
        switch kind {
        case .money(let p, let signed): return put(p) { FieldText.cents($0, signed: signed) }
        case .whole(let p): return put(p, FieldText.whole)
        case .number(let p): return put(p, FieldText.number)
        case .date(let p): return put(p, FieldText.date)
        case .text(let p), .choice(let p, _): return put(p) { $0 }
        case .code(let p): return put(p, FieldText.code)
        case .flag(let p): return put(p) { $0 == "yes" }
        case .days(let p): return put(p, PaySchedule.days)
        case .lines(let p):
            guard let lines = Self.lines(text) else { return false }
            body[keyPath: p] = lines
            return true
        }
    }

    /// Empty text counts: the server says which fields it needs.
    func parses(_ text: String) -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return true }
        return switch kind {
        case .money(_, let signed): FieldText.cents(t, signed: signed) != nil
        case .whole: FieldText.whole(t) != nil
        case .number: FieldText.number(t) != nil
        case .date: FieldText.date(t) != nil
        case .text, .code, .choice, .flag: true
        case .lines: Self.lines(t) != nil
        case .days: PaySchedule.days(t) != nil
        }
    }

    var hint: String {
        switch kind {
        case .money: "Enter an amount like 1,234.56"
        case .whole: "Enter a whole number"
        case .number: "Enter a number"
        case .date: "Enter a date like 2026-01-31"
        case .text, .code, .choice, .flag: ""
        case .lines: "Each state needs a code; amounts like 1,234.56"
        case .days: "Days of the month like 15, last"
        }
    }

    var options: [(value: String, label: String)]? {
        switch kind {
        case .choice(_, let options): options
        case .flag: [("yes", "Yes"), ("no", "No")]
        default: nil
        }
    }

    static func texts(_ fields: [DraftField], _ body: B) -> [String: String] {
        Dictionary(uniqueKeysWithValues: fields.map { ($0.key, $0.text(body)) })
    }

    /// `base` with every field's text, or nil when one doesn't parse.
    static func build(_ fields: [DraftField], _ texts: [String: String], _ base: B) -> B? {
        var body = base
        return fields.allSatisfy { $0.apply(texts[$0.key] ?? "", to: &body) } ? body : nil
    }
}

struct DraftFields<B>: View {
    let fields: [DraftField<B>]
    @Binding var texts: [String: String]
    let uncertain: Set<String>

    var body: some View {
        ForEach(fields, id: \.key) { field in
            let text = Binding { texts[field.key] ?? "" } set: { texts[field.key] = $0 }
            Group {
                if let options = field.options {
                    Picker(field.label, selection: text) {
                        if !field.required || text.wrappedValue.isEmpty { Text(field.required ? "Choose" : "None").tag("") }
                        ForEach(options, id: \.value) { Text($0.label).tag($0.value) }
                    }
                } else if case .lines = field.kind {
                    StateLinesEditor(text: text, error: field.parses(text.wrappedValue) ? nil : field.hint)
                } else if field.key == "note" {
                    NotesField(text: text, label: field.label)
                } else {
                    Field(label: field.label, error: field.parses(text.wrappedValue) ? nil : field.hint) {
                        TextField(field.label, text: text)
                            .keyboardType(Self.keyboard(field.kind))
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(Self.isCode(field.kind) ? .characters : .sentences)
                    }
                }
            }
            // what Claude wasn't sure of stands out until checked
            .listRowBackground(uncertain.contains(field.key) ? Palette.loss.opacity(0.15) : nil)
            .accessibilityHint(uncertain.contains(field.key) ? "Not sure this was read right; check it against the document" : "")
        }
    }

    private static func isCode(_ kind: DraftField<B>.Kind) -> Bool { if case .code = kind { true } else { false } }

    private static func keyboard(_ kind: DraftField<B>.Kind) -> UIKeyboardType {
        switch kind {
        case .money(_, let signed): signed ? .numbersAndPunctuation : .decimalPad
        case .whole: .numberPad
        case .number: .decimalPad
        case .date: .numbersAndPunctuation
        case .text, .code, .choice, .flag, .lines, .days: .default
        }
    }
}

/// A pay stub's state lines as rows of code, withheld and wages if printed, kept as the text DraftField.lines reads.
private struct StateLinesEditor: View {
    @Binding var text: String
    let error: String?
    /// One per row, so removing a row never hands its fields to the next one
    @State private var ids: [UUID] = []

    var body: some View {
        let rows = text.isEmpty ? [] : text.components(separatedBy: "\n").map { $0.components(separatedBy: "|") }
        let keys = ids.count == rows.count ? ids : rows.map { _ in UUID() }
        ForEach(Array(zip(keys, rows.indices)), id: \.0) { _, i in
            Field(label: "State tax \(i + 1)") {
                HStack {
                    TextField("State", text: cell(rows, i, 0)).textInputAutocapitalization(.characters)
                    TextField("Withheld", text: cell(rows, i, 1)).keyboardType(.decimalPad)
                    TextField("Wages if printed", text: cell(rows, i, 2)).keyboardType(.decimalPad)
                    Button("Remove state", systemImage: "minus.circle", role: .destructive) {
                        ids = keys.enumerated().filter { $0.offset != i }.map(\.element)
                        text = join(rows.enumerated().filter { $0.offset != i }.map(\.element))
                    }
                    .labelStyle(.iconOnly).buttonStyle(.borderless)
                }
                .autocorrectionDisabled()
            }
        }
        Button("Add state") {
            ids = keys + [UUID()]
            text = join(rows + [["", "", ""]])
        }
        .onChange(of: rows.count, initial: true) { _, count in if ids.count != count { ids = rows.map { _ in UUID() } } }
        if let error { InlineError(message: error) }
    }

    private func join(_ rows: [[String]]) -> String { rows.map { $0.joined(separator: "|") }.joined(separator: "\n") }

    private func cell(_ rows: [[String]], _ i: Int, _ j: Int) -> Binding<String> {
        Binding { j < rows[i].count ? rows[i][j] : "" } set: { value in
            var rows = rows
            while rows[i].count <= j { rows[i].append("") }
            rows[i][j] = value.replacingOccurrences(of: "|", with: "").replacingOccurrences(of: "\n", with: "")
            text = join(rows)
        }
    }
}
