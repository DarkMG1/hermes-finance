import HermesKit
import SwiftUI

/// Pick whose money a row or line is. `nil` means the owner's own ("Me").
/// Pick-many (`picked`): rows tick on and off until Done; the none row stands for `ItemShares.me`.
struct PersonPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Binding var selection: String?
    /// nil: someone must be chosen
    var noneTitle: String? = "Me"
    var title = "For"
    var picked: Binding<Set<String>>?
    /// archived people listed anyway (Itemize: anyone already on an item)
    var listed: Set<String> = []
    var onDone: () -> Void = {}
    @State private var adding = false
    /// archived people already picked when it opened stay listed after unticking
    @State private var kept: Set<String> = []
    @State private var query = ""
    /// the people picked last on this iPhone, newest first
    @AppStorage("recentPeople") private var recent = ""

    var body: some View {
        let people = model.people.filter { !$0.archived || $0.id == selection || kept.contains($0.id) || listed.contains($0.id) }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        let found = people.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }
        let recents = recent.split(separator: ",").compactMap { id in people.first { $0.id == id } }
        List {
            if let noneTitle, query.isEmpty { Button { choose(nil) } label: { SelectionRow(title: noneTitle, selected: isPicked(nil)) } }
            // a long list: the few used lately come first, and search finds the rest
            if query.isEmpty, !recents.isEmpty, people.count > Self.recentCount {
                Section("Recent") { ForEach(recents) { row($0) } }
            }
            Section(query.isEmpty && people.count > Self.recentCount ? "Everyone" : "") {
                ForEach(found) { row($0) }
                if found.isEmpty, !query.isEmpty { Text("No one by that name").textStyle(.subhead, color: Palette.secondaryText) }
                Button("New person…") { adding = true }
            }
        }
        .searchable(text: $query)
        .themedForm()
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let picked {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { onDone(); dismiss() }.disabled(!DraftItem.canSplitAll(with: picked.wrappedValue))
                }
            }
        }
        .onAppear { if kept.isEmpty { kept = picked?.wrappedValue ?? [] } }
        .sheet(isPresented: $adding) {
            // stays on this list after adding, with the new person ticked, so two sheets never dismiss at once
            PersonSheet(person: nil) { created in
                guard let created else { return await model.refreshReferenceData() }
                if let picked { picked.wrappedValue.insert(created.id) } else { selection = created.id }
            }
        }
    }

    private static let recentCount = 4

    private func row(_ person: Person) -> some View {
        Button { choose(person.id) } label: { SelectionRow(title: person.name, selected: isPicked(person.id)) }
    }

    private func isPicked(_ id: String?) -> Bool { picked.map { $0.wrappedValue.contains(id ?? ItemShares.me) } ?? (selection == id) }

    private func choose(_ id: String?) {
        if let picked {
            let key = id ?? ItemShares.me
            if picked.wrappedValue.remove(key) != nil { return }
            picked.wrappedValue.insert(key)
        }
        if let id { recent = ([id] + recent.split(separator: ",").map(String.init).filter { $0 != id }).prefix(Self.recentCount).joined(separator: ",") }
        guard picked == nil else { return }
        selection = id
        dismiss()
    }
}

extension PersonPicker {
    init(picked: Binding<Set<String>>, noneTitle: String?, title: String, listed: Set<String> = [], onDone: @escaping () -> Void = {}) {
        self.init(selection: .constant(nil), noneTitle: noneTitle, title: title, picked: picked, listed: listed, onDone: onDone)
    }
}
