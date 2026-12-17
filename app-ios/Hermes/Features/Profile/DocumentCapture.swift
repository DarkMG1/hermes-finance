import HermesKit
import PDFKit
import PhotosUI
import SwiftUI
import VisionKit

/// What the flow works on: the pages, in memory only, or none to enter the document by hand.
private struct Capture: Identifiable {
    let id = UUID()
    let kind: ProfileKind
    let pages: [UIImage]
    /// pages left off past the limit
    let dropped: Int
}

/// Where the pages come from, picked with the document type from the + menu.
enum CaptureSource: CaseIterable {
    case scan, photos, pdf, byHand

    var title: String {
        switch self {
        case .scan: "Scan"
        case .photos: "Choose photos"
        case .pdf: "Choose PDF"
        case .byHand: "Enter by hand"
        }
    }

    static var available: [CaptureSource] { allCases.filter { $0 != .scan || VNDocumentCameraViewController.isSupported } }
}

struct CaptureRequest: Equatable {
    let kind: ProfileKind
    let source: CaptureSource
    /// a PDF sent from another app, already in memory
    var opened: OpenedPDF?
}

/// A PDF sent from another app, in memory only: iOS's copy of it is deleted as soon as it's read.
struct OpenedPDF: Equatable, Sendable {
    let id = UUID()
    let pages: [UIImage]
    /// how many pages the file has
    let count: Int
    static func == (a: OpenedPDF, b: OpenedPDF) -> Bool { a.id == b.id }
}

enum PDFFile {
    enum Read: Sendable {
        /// the first pages and how many the file has
        case pages([UIImage], count: Int)
        case locked, unreadable

        var problem: String? {
            switch self {
            case .pages(let pages, _) where !pages.isEmpty: nil
            case .locked: "This PDF is locked. Remove the password and try again."
            default: "Couldn't open that PDF."
            }
        }
    }

    /// The first pages at about 200 dpi, the long side at most 2000 px (1400 px in a long file, so every page fits in memory). The importer
    /// opens the file in place (a security-scoped URL to the original); a provider or another app that hands over a copy puts it in this
    /// app's container, and that copy is deleted once read.
    nonisolated static func pages(_ url: URL) -> Read {
        let scoped = url.startAccessingSecurityScopedResource()
        defer {
            if scoped { url.stopAccessingSecurityScopedResource() }
            let home = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path + "/"
            if url.resolvingSymlinksInPath().path.hasPrefix(home) { try? FileManager.default.removeItem(at: url) }
        }
        guard let doc = PDFDocument(url: url) else { return .unreadable }
        guard !doc.isLocked else { return .locked }
        let longest: CGFloat = doc.pageCount > PageBudget.fullSizePages ? 1400 : 2000
        let pages = (0..<min(doc.pageCount, PageBudget.maxPages)).compactMap { i -> UIImage? in
            guard let page = doc.page(at: i) else { return nil }
            let bounds = page.bounds(for: .cropBox)
            let side = min(max(bounds.width, bounds.height) * 200 / 72, longest)
            // fits the square, applying the page's rotation and box origin; the image is scale 1 (checked on the simulator)
            return page.thumbnail(of: CGSize(width: side, height: side), for: .cropBox)
        }
        return .pages(pages, count: doc.pageCount)
    }
}

private struct DocumentCapture: ViewModifier {
    @Binding var request: CaptureRequest?
    let onSaved: () async -> Void
    @State private var chosen: ProfileKind?
    @State private var scanning = false
    /// the scanner's pages, shown once its cover has gone so the review sheet isn't asked for mid-dismissal
    @State private var scanned: [UIImage] = []
    @State private var choosingPhotos = false
    @State private var choosingPDF = false
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var capture: Capture?
    @State private var unreadable: String?
    @State private var opening = false

    func body(content: Content) -> some View {
        content
            // a Menu, not a dialog: iOS 26 anchors a dialog to its source view, and covers opened straight from one stuck
            .onChange(of: request) { _, wanted in if let wanted { open(wanted) } }
            .fullScreenCover(isPresented: $scanning, onDismiss: {
                if !scanned.isEmpty { show(scanned) }
                scanned = []
            }, content: {
                DocumentScanner(onPages: { pages in
                    scanned = pages
                    scanning = false
                })
                .ignoresSafeArea()
            })
            .photosPicker(isPresented: $choosingPhotos, selection: $pickerItems, maxSelectionCount: PageBudget.maxPages, matching: .images)
            .onChange(of: pickerItems) { _, items in
                guard !items.isEmpty else { return }
                pickerItems = []
                Task { await load(items) }
            }
            .fileImporter(isPresented: $choosingPDF, allowedContentTypes: [.pdf]) { result in
                guard case .success(let url) = result else { return }
                opening = true
                Task {
                    defer { opening = false }
                    let read = await Task.detached(priority: .userInitiated) { PDFFile.pages(url) }.value
                    if case .pages(let pages, let count) = read, read.problem == nil { show(pages, of: count) } else { unreadable = read.problem }
                }
            }
            .disabled(opening)
            .overlay {
                if opening {
                    ProgressView("Opening…").padding(Space.l).background(.regularMaterial, in: RoundedRectangle(cornerRadius: Radius.medium))
                }
            }
            .alert(unreadable ?? "", isPresented: Binding(get: { unreadable != nil }, set: { if !$0 { unreadable = nil } })) {}
            // every way out, a swipe included, refreshes: something may have been saved
            .sheet(item: $capture, onDismiss: { Task { await onSaved() } }, content: ProfileCaptureFlow.init(capture:))
    }

    private func open(_ wanted: CaptureRequest) {
        chosen = wanted.kind
        request = nil
        if let opened = wanted.opened { return show(opened.pages, of: opened.count) }
        switch wanted.source {
        case .scan: scanning = true
        case .photos: choosingPhotos = true
        case .pdf: choosingPDF = true
        case .byHand: show([])
        }
    }

    private func show(_ pages: [UIImage], of count: Int? = nil) {
        guard let chosen else { return }
        capture = Capture(kind: chosen, pages: Array(pages.prefix(PageBudget.maxPages)), dropped: max((count ?? pages.count) - PageBudget.maxPages, 0))
    }

    private func load(_ items: [PhotosPickerItem]) async {
        opening = true
        defer { opening = false }
        var pages: [UIImage] = []
        for item in items {
            guard let data = try? await item.loadTransferable(type: Data.self), let image = UIImage(data: data) else {
                unreadable = "Couldn't read that photo."
                return
            }
            pages.append(image)
        }
        show(pages)
    }
}

extension View {
    /// Setting `request` opens its source (scan, photos, PDF or by hand), then blacks out identifiers, reads the document and opens
    /// its review form; `onSaved` runs whenever the flow closes.
    func profileCapture(_ request: Binding<CaptureRequest?>, onSaved: @escaping () async -> Void) -> some View {
        modifier(DocumentCapture(request: request, onSaved: onSaved))
    }
}

/// Preview and read, then the review form, once per pay stub when the pages hold several; by hand goes straight to an empty form.
/// A re-read of a kept document starts at the review, every stub included: each saves as an update of the record it matched.
struct ProfileCaptureFlow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.profileDrafting) private var drafting
    @Environment(\.dismiss) private var dismiss
    private let capture: Capture
    /// what's left to review: pay stubs already saved, and an offer whose job is, are skipped
    @State private var reads: [ProfileReadResult] = []
    @State private var skipped: Int?
    @State private var at = 0
    /// the job picked on the stub before, offered on the next
    @State private var jobId: String?
    @State private var byHand = false
    /// reads skipped as already saved whose pages aren't attached yet, each with its own key so a retry isn't applied twice
    @State private var attach: [(read: ProfileReadResult, key: String)] = []
    @State private var attaching = false
    /// the saved job an offer's letter went to, and the read kept without a review, for a review of its values when asked for
    @State private var attachedTo: String?
    @State private var kept: ProfileReadResult?
    /// an offer's matched job went before its letter was attached: reviewed as a new job
    @State private var jobGone = false
    private let reread: Bool
    private let onSaved: (() -> Void)?

    fileprivate init(capture: Capture) {
        self.capture = capture
        reread = false
        onSaved = nil
    }

    init(reread: ProfileReadResult, onSaved: @escaping () -> Void) {
        capture = Capture(kind: reread.kind, pages: [], dropped: 0)
        _reads = State(initialValue: reread.reads)
        _skipped = State(initialValue: 0)
        self.reread = true
        self.onSaved = onSaved
    }

    var body: some View {
        Group {
            if !attach.isEmpty {
                attachView
            } else if at < reads.count {
                let read = reads[at]
                ProfileDraftForm(kind: capture.kind, draft: read.draft, uncertain: Set(read.uncertain), step: reads.count > 1 ? (at + 1, reads.count) : nil,
                                 jobId: jobId, note: at == 0 ? skippedNote : nil, documentId: read.documentId, recordId: jobGone ? nil : read.recordId,
                                 reread: reread, onSaved: onSaved, next: at + 1 < reads.count ? { jobId = $0; at += 1 } : nil)
                    .id(at)
            } else if let skipped {
                NavigationStack {
                    ContentUnavailableView(skipped == 1 ? "Already saved" : "All \(skipped) already saved", systemImage: "checkmark.circle",
                                           description: Text(capture.kind == .offer ? offerKept
                                               : capture.kind != .payStub ? sameKept
                                               : skipped == 1 ? "This pay stub is already saved." : "These pay stubs are already saved."))
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                            // the letter's values over the job's, when a revised letter or a job entered by hand needs them
                            if let kept { ToolbarItem(placement: .bottomBar) { Button("Review values") { reads = [kept]; self.skipped = 0 } } }
                        }
                }
            } else if byHand || capture.pages.isEmpty {
                ProfileDraftForm(kind: capture.kind, draft: .empty(capture.kind), uncertain: [])
            } else {
                RedactionPreview(kind: capture.kind, originals: capture.pages, dropped: capture.dropped,
                                 onRead: { read in
                                     // a fresh offer the server matched is its saved job's letter: kept with it, the job as it is
                                     let known = { (r: ProfileReadResult) in r.saved || (r.kind == .offer && r.recordId != nil) }
                                     reads = read.reads.filter { !known($0) }
                                     skipped = read.reads.count - reads.count
                                     attach = read.reads.filter(known).map { ($0, UUID().uuidString) }
                                     // the spinner from the first frame, not a flash of the failure
                                     attaching = !attach.isEmpty
                                     Task { await keep() }
                                 }, onByHand: { byHand = true })
            }
        }
        .modifier(TestModeBanner())
        .onAppear { drafting.wrappedValue = true }
        .onDisappear { drafting.wrappedValue = false }
    }

    /// Waits on the pages going to the stubs skipped as already saved, so what's shown next is true and the screen behind refreshes after.
    private var attachView: some View {
        NavigationStack {
            VStack(spacing: Space.m) {
                if attaching {
                    ProgressView("Attaching the pages…")
                } else {
                    InlineError(message: capture.kind == .offer ? "The letter wasn't attached to the saved job."
                        : attach.count == 1 ? "The pages weren't attached to 1 saved pay stub."
                        : "The pages weren't attached to \(attach.count) saved pay stubs.")
                    Button("Retry") { Task { await keep() } }
                }
            }
            .padding(Space.l)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Skip") { attach = [] }.disabled(attaching) } }
        }
    }

    /// Reads skipped as already saved still get these pages, as a re-scan of any other record does when saved.
    private func keep() async {
        attaching = true
        defer { attaching = false }
        guard let client = model.client else { return }
        var failed: [(read: ProfileReadResult, key: String)] = []
        for item in attach {
            guard let id = item.read.recordId, let documentId = item.read.documentId else { continue }
            do {
                switch item.read.draft {
                case .payStub(let body, _):
                    _ = try await client.patchPayStub(id: id, body: body, from: body, documentId: documentId, idempotencyKey: item.key)
                // nothing but the document: the job keeps every value it has
                case .offer:
                    let same = CreateJobBody()
                    let saved = try await client.patchJob(id: id, body: same, from: same, documentId: documentId, idempotencyKey: item.key)
                    (attachedTo, kept) = (saved.job.title ?? saved.job.employer, item.read)
                // the server kept the pages when it found the same values
                default: kept = item.read
                }
            } catch ClientError.api(status: 404, _) {
                // deleted meanwhile: nothing to attach to, so an offer is reviewed as a new job
                if capture.kind == .offer { (reads, skipped, jobGone) = ([item.read], 0, true) }
            } catch {
                failed.append(item)
            }
        }
        attach = failed
    }

    private let sameKept = "It's saved with these values. The pages are kept with it, in place of any kept before."

    private var offerKept: String {
        guard let attachedTo else { return "The letter wasn't kept. The saved job is as it was." }
        return "The letter is kept with \(attachedTo), in place of any kept before. The job's values are as they were."
    }

    private var skippedNote: String? {
        guard let skipped, skipped > 0 else { return nil }
        return skipped == 1 ? "Skipped 1 pay stub already saved." : "Skipped \(skipped) pay stubs already saved."
    }
}

extension ProfileKind {
    var title: String {
        switch self {
        case .taxReturn: "Tax return"
        case .taxForm: "W-2 or 1099"
        case .payStub: "Pay stub"
        case .offer: "Offer letter"
        case .w4: "W-4"
        case .stateW4: "State withholding form"
        }
    }
}

extension ProfileDraft {
    static func empty(_ kind: ProfileKind) -> ProfileDraft {
        switch kind {
        case .taxReturn: .taxReturn(TaxReturnBody())
        case .taxForm: .taxForm({ var f = TaxFormBody(); f.kind = "w2"; return f }())
        case .payStub: .payStub(PayStubBody(), employer: nil)
        case .offer: .offer(CreateJobBody(), grants: [])
        case .w4: .w4(W4Body(), employer: nil)
        case .stateW4: .stateW4(StateW4Body(), employer: nil)
        }
    }
}
