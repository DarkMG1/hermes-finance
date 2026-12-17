import HermesKit
import SwiftUI

/// A kept document's pages, pinch to zoom; Re-read reads them again into the records saved from them, Delete drops the pages only.
struct DocumentViewer: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let document: KeptDocument
    /// pages only, no Re-read or Delete: for a screen whose own record those would change behind it
    var readOnly = false
    @State private var pages: [Int: UIImage] = [:]
    @State private var index = 0
    /// a re-read's or delete's error, or the document being gone
    @State private var error: String?
    @State private var pageErrors: [Int: String] = [:]
    /// bumped by Retry, so the page load runs again and is cancelled like any other when paging on
    @State private var retry = 0
    /// a re-read saved something, so closing its review closes this too and the list behind refreshes
    @State private var saved = false
    @State private var gone = false
    @State private var reading = false
    @State private var deleting = false
    @State private var reread: ProfileReadResult?
    @State private var confirmingDelete = false
    @State private var writes = WriteGuard()

    var body: some View {
        NavigationStack {
            VStack(spacing: Space.m) {
                if let image = pages[index] {
                    ZoomView(page: index, oneFingerPan: true) { Image(uiImage: image).resizable().scaledToFit() }
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("Page \(index + 1) of \(document.pageCount)")
                } else {
                    Spacer()
                    if pageErrors[index] == nil && !gone { ProgressView() }
                    Spacer()
                }
                InlineError(message: error ?? pageErrors[index])
                if pages[index] == nil, pageErrors[index] != nil, !gone { Button("Retry") { retry += 1 } }
                if document.pageCount > 1 {
                    HStack {
                        Button { index -= 1 } label: { Image(systemName: "chevron.left") }
                            .disabled(index == 0)
                            .accessibilityLabel("Previous page")
                        Spacer()
                        Text("Page \(index + 1) of \(document.pageCount)").textStyle(.subhead)
                        Spacer()
                        Button { index += 1 } label: { Image(systemName: "chevron.right") }
                            .disabled(index == document.pageCount - 1)
                            .accessibilityLabel("Next page")
                    }
                }
                if reading { HStack { ProgressView(); Text("Reading…").textStyle(.subhead, color: Palette.secondaryText) } }
            }
            .padding(Space.l)
            .frame(maxWidth: .infinity)
            .background(Palette.background)
            .navigationTitle(document.kind.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() }.disabled(reading || deleting) }
                if !readOnly {
                    ToolbarItemGroup(placement: .bottomBar) {
                        Button("Re-read") { Task { await readAgain() } }.disabled(reading || deleting || gone)
                        Spacer()
                        Button("Delete document", role: .destructive) { confirmingDelete = true }
                            .disabled(reading || deleting || gone)
                            .confirmationDialog("Delete document?", isPresented: $confirmingDelete, titleVisibility: .visible) {
                                Button("Delete", role: .destructive) { Task { await delete() } }
                            } message: { Text("The pages are deleted. The saved numbers stay.") }
                    }
                }
            }
        }
        .modifier(TestModeBanner())
        .interactiveDismissDisabled(reading || deleting)
        .task(id: [index, retry]) { await loadPage() }
        // the review saves each draft as an update of the record it matched
        .sheet(isPresented: Binding(get: { reread != nil }, set: { if !$0 { reread = nil } }), onDismiss: { if saved { dismiss() } }, content: {
            if let reread { ProfileCaptureFlow(reread: reread) { saved = true } }
        })
    }

    private func loadPage() async {
        let page = index
        guard !gone, pages[page] == nil, let client = model.client else { return }
        pageErrors[page] = nil
        do {
            let data = try await client.documentPage(id: document.id, page: page + 1)
            if let image = UIImage(data: data) { pages[page] = image } else if !Task.isCancelled { pageErrors[page] = "Couldn't show this page." }
        } catch {
            // paged on before it arrived
            if Task.isCancelled { return }
            if case .api(status: 404, _) = error as? ClientError { show(error) } else { pageErrors[page] = errorMessage(error) }
        }
    }

    private func readAgain() async {
        guard !reading, !deleting, let client = model.client else { return }
        reading = true
        error = nil
        defer { reading = false }
        do {
            let read = try await client.rereadDocument(id: document.id)
            if read.reads.isEmpty { error = "Couldn't read this." } else { reread = read }
        } catch {
            show(error, RedactionPreview.readProblem(error))
        }
    }

    private func delete() async {
        guard !reading, !deleting, let client = model.client else { return }
        deleting = true
        defer { deleting = false }
        do {
            try await client.deleteDocument(id: document.id, idempotencyKey: writes.key)
            writes.didSucceed()
            dismiss()
        } catch {
            writes.didFail(error)
            self.error = writes.unresolved ? "Couldn't confirm the delete. Delete again to retry; it won't be applied twice." : errorMessage(error)
        }
    }

    /// A 404: the document was deleted (or never saved and purged); the row behind refreshes when this closes.
    private func show(_ error: Error, _ message: String? = nil) {
        if case .api(status: 404, _) = error as? ClientError {
            gone = true
            self.error = "This document is no longer available."
        } else {
            self.error = message ?? errorMessage(error)
        }
    }
}

extension View {
    /// A "View document" row under this one when its record has kept pages; `onChange` runs when the viewer closes (a re-read may have
    /// updated records, a delete removed the pages), so the screen reloads its records and documents. `readOnly` shows the pages alone.
    func keptDocument(_ document: KeptDocument?, readOnly: Bool = false, onChange: @escaping () async -> Void = {}) -> some View {
        modifier(KeptDocumentRow(document: document, readOnly: readOnly, onChange: onChange))
    }
}

extension [KeptDocument] {
    /// Each record's document, newest first wins; a screen fetches the list once per load.
    var byLink: [DocumentLink: KeptDocument] {
        Dictionary(flatMap { d in d.links.map { ($0, d) } }, uniquingKeysWith: { newer, _ in newer })
    }
}

private struct KeptDocumentRow: ViewModifier {
    let document: KeptDocument?
    let readOnly: Bool
    let onChange: () async -> Void
    /// kept apart from `document`, so a reload behind the open viewer doesn't empty it
    @State private var viewing: KeptDocument?

    func body(content: Content) -> some View {
        content.sheet(item: $viewing, onDismiss: { Task { await onChange() } }, content: { DocumentViewer(document: $0, readOnly: readOnly) })
        if let document {
            Button("View document") { viewing = document }
        }
    }
}
