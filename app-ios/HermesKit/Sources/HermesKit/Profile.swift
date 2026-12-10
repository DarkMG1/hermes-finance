import Foundation

// Bodies double as read drafts and as the editable part of saved rows, so every field is optional: a draft may miss any of them,
// and the server answers 400 with the field when a required one is missing. Enum-valued fields are the server's raw strings.

/// About me. Also the GET /v1/profile reply.
public struct PutProfileBody: Codable, Sendable, Equatable {
    public var state: String?
    public var filingStatus: String?
    public var birthYear: Int?
    public var dependents: Int?
    public var retirementPct: Double?
    public var retirementKind: String?
    /// has a health savings account
    public var hsa: Bool?
    public var note: String?
    /// this year: a full-time student, and someone else can claim the owner as a dependent (both decide education credits)
    public var fullTimeStudent: Bool?
    public var claimedAsDependent: Bool?
    public init() {}
}

public typealias Profile = PutProfileBody

public struct CreateJobBody: Codable, Sendable, Equatable {
    public var employer: String?
    public var title: String?
    /// offered, accepted, declined, current or past
    public var status: String?
    public var startDate: String?
    public var endDate: String?
    /// annual base pay
    public var baseCents: Int?
    /// the pay as stated when it's monthly (an internship's often is)
    public var monthlyCents: Int?
    public var hourlyCents: Int?
    public var hoursPerWeek: Double?
    public var bonusTargetPct: Double?
    public var signingBonusCents: Int?
    public var relocationCents: Int?
    public var note: String?
    /// the state it's worked in; nil: where the owner lives (and from a server before it)
    public var state: String?
    /// weekly, biweekly, semimonthly or monthly; nil: none stated yet (and from a server before it)
    public var paySchedule: String?
    /// days of the month for semimonthly (two) and monthly (one); 31 is the month's last day
    public var payDays: [Int]?
    /// who pays back this job's expenses: a person from IOUs; nil: no one (and from a server before it)
    public var reimburserPersonId: String?
    public init() {}

    /// Pay days typed with no schedule picked confirm the proposed one.
    public func scheduled(proposed: String?) -> CreateJobBody {
        var body = self
        if paySchedule == nil, payDays != nil { body.paySchedule = proposed }
        return body
    }

    /// Why the server would refuse these pay days. Days left as `original` has them are not sent: a new schedule alone clears them there.
    public func payDaysProblem(from original: CreateJobBody) -> String? {
        guard let payDays, payDays != original.payDays else { return nil }
        switch paySchedule {
        case nil: return "Pick the pay schedule first"
        case "semimonthly": return payDays.count == 2 ? nil : "Twice a month has two pay days"
        case "monthly": return payDays.count == 1 ? nil : "Every month has one pay day"
        default: return "Only twice a month and every month have pay days"
        }
    }
}

/// How often a job pays, as the server's raw strings.
public enum PaySchedule {
    public static let options: [(value: String, label: String)] = [
        ("weekly", "Every week"), ("biweekly", "Every two weeks"), ("semimonthly", "Twice a month"), ("monthly", "Every month"),
    ]

    public static func label(_ value: String?) -> String? { options.first { $0.value == value }?.label }

    public static func daysText(_ days: [Int]?) -> String { (days ?? []).map { $0 == 31 ? "last" : String($0) }.joined(separator: ", ") }

    /// One or two different days of the month, 1 to 31 or "last", sorted; nil for anything else.
    public static func days(_ text: String) -> [Int]? {
        let words = text.lowercased().split { $0 == "," || $0.isWhitespace }.filter { $0 != "and" }
        let days = words.compactMap { $0 == "last" ? 31 : Int($0).flatMap { (1...31).contains($0) ? $0 : nil } }
        return days.count == words.count && (1...2).contains(days.count) && Set(days).count == days.count ? days.sorted() : nil
    }
}

public struct GrantBody: Codable, Sendable, Equatable {
    /// rsu or option
    public var kind: String?
    public var shares: Double?
    public var valueCents: Int?
    /// options only: the price per share
    public var strikeCents: Int?
    public var grantDate: String?
    public var cliffMonths: Int?
    public var vestMonths: Int?
    public var vestEveryMonths: Int?
    public init() {}
}

/// Left-out deduction lines and other pay are 0; gross minus every line plus other pay must equal net within a cent.
public struct PayStubBody: Codable, Sendable, Equatable {
    public var jobId: String?
    public var payDate: String?
    public var periodStart: String?
    public var periodEnd: String?
    public var grossCents: Int?
    public var federalCents: Int?
    public var stateCents: Int?
    public var socialSecurityCents: Int?
    public var medicareCents: Int?
    public var retirementCents: Int?
    public var otherDeductionsCents: Int?
    /// after-tax additions (reimbursements, stipends)
    public var otherPayCents: Int?
    /// the part of other pay that pays back expenses; nil: not stated (a stub from before it); a read's 0: the stub has no such line
    public var reimbursementCents: Int?
    public var netCents: Int?
    public var ytdGrossCents: Int?
    /// the first state line's code; stateCents is the lines' total
    public var state: String?
    /// every state income tax line, first first; nil from a server before them
    public var states: [StubStateLine]?
    /// regular, bonus or final; nil from a server before kinds, and on a read whose page shows neither a bonus nor a final-pay line
    public var kind: String?
    /// write-only, from a read: the schedule the stub shows, which the server gives its job when the job has none
    public var paySchedule: String?
    public init() {}

    public static let kinds: [(value: String, label: String)] = [("regular", "Regular"), ("bonus", "Bonus"), ("final", "Final")]

    /// The kind an edit shows; setting what it already shows writes nothing, so a stub from an older server sends no kind until changed.
    public var kindOrRegular: String? {
        get { kind ?? "regular" }
        set { if newValue != kindOrRegular { kind = newValue } }
    }

    /// What a save sends: a new stub (`saved` nil) always states the reimbursement, an empty one as 0. An edit states it only once the
    /// stub has: nil on a stub from before reimbursements stays nil (the job's list offers its other pay instead); a cleared one is 0.
    public func stated(from saved: PayStubBody?) -> PayStubBody {
        var body = self
        if saved == nil || saved?.reimbursementCents != nil { body.reimbursementCents = reimbursementCents ?? 0 }
        return body
    }

    /// The kind a review starts from: a re-read that shows none keeps the saved stub's.
    public static func reviewKind(read: String?, saved: String?) -> String { read ?? saved ?? "regular" }

    /// The lines an edit starts from (a stub from before them has its single state as one). Setting them sets state and stateCents too;
    /// one line without printed wages keeps the single fields alone, so a server from before the lines takes it; no lines clear all three.
    public var stateLines: [StubStateLine] {
        get { states.flatMap { $0.isEmpty ? nil : $0 } ?? (state == nil && stateCents == nil ? [] : [StubStateLine(state: state, withheldCents: stateCents)]) }
        set {
            guard newValue != stateLines else { return }
            let single = newValue.count == 1 && newValue[0].wagesCents == nil
            states = single || newValue.isEmpty ? nil : newValue
            state = newValue.first?.state
            stateCents = newValue.isEmpty ? nil : single ? newValue[0].withheldCents : newValue.reduce(0) { $0 + ($1.withheldCents ?? 0) }
        }
    }

    /// What net would need to change by for the stub to balance (the server allows a cent either way); nil until gross and net are set.
    public var imbalanceCents: Int? {
        guard let grossCents, let netCents else { return nil }
        let deductions = [federalCents, stateCents, socialSecurityCents, medicareCents, retirementCents, otherDeductionsCents].reduce(0) { $0 + ($1 ?? 0) }
        return grossCents - deductions + (otherPayCents ?? 0) - netCents
    }

    /// Why Save stays off: the lines don't add up to net, or year to date is less than this period.
    public var balanceProblem: String? {
        if let off = imbalanceCents, let net = netCents, abs(off) > 1 {
            return "Off by \(Money.format(abs(off))): gross minus deductions plus other pay is \(Money.format(net + off)), net is \(Money.format(net))"
        }
        if let ytd = ytdGrossCents, let gross = grossCents, ytd < gross { return "Gross year to date is less than gross pay" }
        if let reimbursementCents, reimbursementCents > (otherPayCents ?? 0) { return "Reimbursement is more than other pay" }
        return nil
    }
}

/// One state income tax line on a pay stub: this period's withholding and, when printed, that state's taxable wages.
public struct StubStateLine: Codable, Sendable, Equatable {
    public var state: String?
    public var withheldCents: Int?
    public var wagesCents: Int?
    public init(state: String? = nil, withheldCents: Int? = nil, wagesCents: Int? = nil) {
        self.state = state
        self.withheldCents = withheldCents
        self.wagesCents = wagesCents
    }
}

public struct TaxFormBody: Codable, Sendable, Equatable {
    public var jobId: String?
    public var year: Int?
    /// w2, 1099_nec, 1099_int, 1099_div, 1099_b, 1099_misc or other
    public var kind: String?
    public var payer: String?
    /// wages (W-2 box 1), box 1, or the form's total
    public var amountCents: Int?
    public var federalWithheldCents: Int?
    public var state: String?
    public var stateWithheldCents: Int?
    public var ssWagesCents: Int?
    public var medicareWagesCents: Int?
    public init() {}
}

/// A job's W-4; saving replaces the job's last one, a left-out field becoming null.
public struct W4Body: Codable, Sendable, Equatable {
    public var signedOn: String?
    /// step 1(c): single (or married filing separately), married_joint or head_of_household
    public var filingStatus: String?
    /// step 2(c) checked
    public var multipleJobs: Bool?
    /// step 3's total
    public var dependentsCents: Int?
    /// steps 4(a), 4(b) and 4(c); the extra withholding is per pay period
    public var otherIncomeCents: Int?
    public var deductionsCents: Int?
    public var extraWithholdingCents: Int?
    public var exempt: Bool?
    public init() {}
}

/// A job's state withholding certificate (a state withholding form); saving replaces the job's form for that state.
public struct StateW4Body: Codable, Sendable, Equatable {
    /// the 2-letter code: which state's form, so it goes in the request's path
    public var state: String?
    public var signedOn: String?
    /// single, married or head_of_household
    public var filingStatus: String?
    public var allowances: Int?
    /// for estimated deductions (the form's worksheet for them)
    public var additionalAllowances: Int?
    /// per pay period
    public var extraWithholdingCents: Int?
    public var exempt: Bool?
    public init() {}
}

/// Upserts by year + jurisdiction ("federal" or a 2-letter state code).
public struct TaxReturnBody: Codable, Sendable, Equatable {
    public var year: Int?
    public var jurisdiction: String?
    public var filingStatus: String?
    public var wagesCents: Int?
    public var totalIncomeCents: Int?
    public var agiCents: Int?
    /// standard or itemized
    public var deductionKind: String?
    public var deductionCents: Int?
    public var taxableIncomeCents: Int?
    public var totalTaxCents: Int?
    public var creditsCents: Int?
    public var withholdingCents: Int?
    /// positive refund, negative owed
    public var refundCents: Int?
    public var capitalGainsCents: Int?
    public var capitalLossCarryoverCents: Int?
    /// the carryover worksheet's short-term and long-term lines
    public var capitalLossCarryoverShortCents: Int?
    public var capitalLossCarryoverLongCents: Int?
    /// the "someone can claim you as a dependent" box, or a state return's dependent exemption
    public var claimedAsDependent: Bool?
    public init() {}
}

/// A saved row: its id around the fields the owner edits; `fields` is what an edit form starts from and diffs against.
@dynamicMemberLookup
public struct Saved<Fields: Codable & Sendable & Equatable>: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    /// pay stubs only: the linked deposits (a paycheck split across accounts has several)
    public let transactionIds: [String]
    public let fields: Fields

    private enum Keys: String, CodingKey { case id, transactionIds }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        transactionIds = try c.decodeIfPresent([String].self, forKey: .transactionIds) ?? []
        fields = try Fields(from: decoder)
    }

    public func encode(to encoder: Encoder) throws {
        try fields.encode(to: encoder)
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encode(transactionIds, forKey: .transactionIds)
    }

    public subscript<T>(dynamicMember path: KeyPath<Fields, T>) -> T { fields[keyPath: path] }
}

public typealias Job = Saved<CreateJobBody>
public typealias EquityGrant = Saved<GrantBody>
public typealias PayStub = Saved<PayStubBody>
public typealias TaxForm = Saved<TaxFormBody>
public typealias TaxReturn = Saved<TaxReturnBody>

public struct VestEvent: Codable, Sendable, Hashable {
    public let date: String
    public let shares: Double?
    public let valueCents: Int?
    public let grantId: String
}

@dynamicMemberLookup
public struct JobDetail: Codable, Sendable, Equatable {
    public let job: Job
    public let grants: [EquityGrant]
    /// the next few vest dates across the job's grants
    public let nextVests: [VestEvent]
    /// newest first
    public let stubs: [PayStub]
    public let forms: [TaxForm]
    /// nil without one, or from a server before 2.2.1
    public let w4: W4Body?
    /// by state; none from a server before 2.2.1
    public let stateW4s: [StateW4Body]
    /// the schedule guessed from the regular stubs while none is stored, and the pay days while none are
    public let proposedPaySchedule: String?
    public let proposedPayDays: [Int]?
    /// the latest stub, when the job has left and a check is still projected: is it the final one?
    public let suggestFinalStubId: String?
    public let stubAfterFinal: Bool
    /// who reimburses the job, when someone does
    public let reimburser: Person?
    /// the stubs whose single unsplit deposit can be split into pay and a payback from the reimburser, newest first
    public let reimbursementSplits: [ReimbursementSplit]
    /// ids of the stubs with a reimbursement that can't be offered: paid in several deposits, or the deposit no longer matches the net
    public let reimbursementByHand: [String]?

    private enum Keys: String, CodingKey {
        case grants, nextVests, stubs, forms, w4, stateW4s, proposedPaySchedule, proposedPayDays, suggestFinalStubId, stubAfterFinal
        case reimburser, reimbursementSplits, reimbursementByHand
    }

    public init(from decoder: Decoder) throws {
        job = try Job(from: decoder)
        let c = try decoder.container(keyedBy: Keys.self)
        grants = try c.decode([EquityGrant].self, forKey: .grants)
        nextVests = try c.decode([VestEvent].self, forKey: .nextVests)
        stubs = try c.decode([PayStub].self, forKey: .stubs)
        forms = try c.decode([TaxForm].self, forKey: .forms)
        w4 = try c.decodeIfPresent(W4Body.self, forKey: .w4)
        stateW4s = try c.decodeIfPresent([StateW4Body].self, forKey: .stateW4s) ?? []
        proposedPaySchedule = try c.decodeIfPresent(String.self, forKey: .proposedPaySchedule)
        proposedPayDays = try c.decodeIfPresent([Int].self, forKey: .proposedPayDays)
        suggestFinalStubId = try c.decodeIfPresent(String.self, forKey: .suggestFinalStubId)
        stubAfterFinal = try c.decodeIfPresent(Bool.self, forKey: .stubAfterFinal) ?? false
        reimburser = try c.decodeIfPresent(Person.self, forKey: .reimburser)
        reimbursementSplits = try c.decodeIfPresent([ReimbursementSplit].self, forKey: .reimbursementSplits) ?? []
        reimbursementByHand = try c.decodeIfPresent([String].self, forKey: .reimbursementByHand)
    }

    public func encode(to encoder: Encoder) throws {
        try job.encode(to: encoder)
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(grants, forKey: .grants)
        try c.encode(nextVests, forKey: .nextVests)
        try c.encode(stubs, forKey: .stubs)
        try c.encode(forms, forKey: .forms)
        try c.encodeIfPresent(w4, forKey: .w4)
        try c.encode(stateW4s, forKey: .stateW4s)
        try c.encodeIfPresent(proposedPaySchedule, forKey: .proposedPaySchedule)
        try c.encodeIfPresent(proposedPayDays, forKey: .proposedPayDays)
        try c.encodeIfPresent(suggestFinalStubId, forKey: .suggestFinalStubId)
        try c.encode(stubAfterFinal, forKey: .stubAfterFinal)
        try c.encodeIfPresent(reimburser, forKey: .reimburser)
        try c.encode(reimbursementSplits, forKey: .reimbursementSplits)
        try c.encodeIfPresent(reimbursementByHand, forKey: .reimbursementByHand)
    }

    public subscript<T>(dynamicMember path: KeyPath<CreateJobBody, T>) -> T { job.fields[keyPath: path] }

    /// Under the Reimbursed by row: what the owner has to do before reimbursements can be tracked; nil with nothing to do.
    public var reimburserNote: String? {
        if let reimburser, reimburser.archived { return "\(reimburser.name) is archived: pick someone else" }
        // a stub from before reimbursements states none: its other pay is what the list would offer
        let stated = stubs.contains { ($0.reimbursementCents ?? $0.otherPayCents ?? 0) > 0 }
        return job.fields.reimburserPersonId == nil && stated ? "Pick who reimburses you to track this" : nil
    }

    /// twice a month or monthly: the schedules with pay days
    private var schedule: (value: String, hasDays: Bool)? {
        (job.fields.paySchedule ?? proposedPaySchedule).map { ($0, ["semimonthly", "monthly"].contains($0)) }
    }

    /// What Confirm saves: the job with what is proposed where nothing is stored; nil with nothing to confirm.
    public var confirmedSchedule: CreateJobBody? {
        var body = job.fields
        body.paySchedule = schedule?.value
        if schedule?.hasDays == true { body.payDays = body.payDays ?? proposedPayDays }
        return body == job.fields ? nil : body
    }

    /// Twice a month or monthly with no pay days stored or proposed: the projection assumes them, so the owner should set them.
    public var payDaysUnset: Bool { schedule?.hasDays == true && job.fields.payDays == nil && proposedPayDays == nil }

    /// The Pay schedule row: what is stored, a guess ending in "confirm?", or assumed days said to be assumed; nil with no schedule at all.
    public var payScheduleText: String? {
        guard let schedule else { return nil }
        let days = (job.fields.payDays ?? proposedPayDays).map(PaySchedule.daysText) ?? (schedule.value == "monthly" ? "day not set" : "assuming 15, last")
        return (PaySchedule.label(schedule.value) ?? schedule.value) + (schedule.hasDays ? " · \(days)" : "") + (confirmedSchedule == nil ? "" : ": confirm?")
    }
}

public struct TaxYears: Codable, Sendable, Equatable {
    public struct Year: Codable, Sendable, Equatable {
        public let year: Int
        public let returns: [TaxReturn]
        public let forms: [TaxForm]
        /// the federal return's total tax / total income; nil without one
        public let effectiveRate: Double?
    }
    public let years: [Year]
}

/// The pay stub linked to a deposit: only its id, its figures are read behind Face ID.
public struct PayStubSummary: Codable, Sendable, Hashable {
    public let id: String
}

/// Deposits a pay stub can link: bank deposits within 3 days of its pay date, at most its net, closest first; `suggestions` are single
/// deposits and pairs that add up to the net, as ids into `deposits`.
public struct PayStubMatches: Codable, Sendable {
    public let deposits: [LedgerTransaction]
    public let suggestions: [[String]]
    /// per deposit that linking can split into pay and a payback from the job's reimburser; nil with none, or from a server before them
    public let reimbursementSplits: [ReimbursementSplit]?
    /// why a stub with a reimbursement has no split: "pick" (the job names no reimburser), "archived" or "pending" (the deposit hasn't posted)
    public let reimbursementHint: String?

    /// The hint in words; nil with none, or one from a newer server.
    public var reimbursementHintText: String? {
        ["pick": "Pick who reimburses you to track this", "archived": "The reimburser is archived: pick someone else on the job.",
         "pending": "Split it from the job once the deposit posts"][reimbursementHint ?? ""]
    }

    /// The split on offer when exactly this one deposit is selected.
    public func split(for selected: Set<String>) -> ReimbursementSplit? {
        selected.count == 1 ? reimbursementSplits?.first { selected.contains($0.transactionId) } : nil
    }
}

public enum ProfileKind: String, Codable, Sendable, CaseIterable {
    case taxReturn = "tax_return", taxForm = "tax_form", payStub = "pay_stub", offer, w4, stateW4 = "state_w4"
}

/// What Claude read off a document for the owner to review; nothing is stored until it is saved. A pay stub's job and a form's
/// job are left for the owner to pick (the stub's employer helps); an offer has no status.
public enum ProfileDraft: Sendable, Equatable {
    case taxReturn(TaxReturnBody)
    case taxForm(TaxFormBody)
    case payStub(PayStubBody, employer: String?)
    case offer(CreateJobBody, grants: [GrantBody])
    case w4(W4Body, employer: String?)
    case stateW4(StateW4Body, employer: String?)
}

public struct ProfileReadResult: Decodable, Sendable, Equatable {
    public let kind: ProfileKind
    public let draft: ProfileDraft
    /// field names Claude is unsure of
    public let uncertain: [String]
    /// Each document read, in page order: a PDF can hold a run of pay stubs. Just this one for any other kind, or from a server before 2.2.1.
    private let documents: [ProfileReadResult]
    /// one of several pay stubs, already saved (same pay date, gross and net); any other kind: the saved record has every value read,
    /// and the server has kept these pages with it
    public let saved: Bool
    /// the kept pages of this read, to send with the saves; nil from a server before kept documents
    public let documentId: String?
    /// the saved record this draft updates (PATCH, or the PUT of that job, state or year); nil: a new one
    public let recordId: String?

    private enum Keys: String, CodingKey { case kind, draft, uncertain, stubs, saved, documentId, recordId }
    private enum DraftKeys: String, CodingKey { case employer, grants }

    private init(kind: ProfileKind, draft: ProfileDraft, uncertain: [String], saved: Bool, documentId: String?, recordId: String?) {
        self.kind = kind
        self.draft = draft
        self.uncertain = uncertain
        self.saved = saved
        self.documentId = documentId
        self.recordId = recordId
        documents = []
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        kind = try c.decode(ProfileKind.self, forKey: .kind)
        (draft, uncertain) = try Self.read(c, kind)
        saved = try c.decodeIfPresent(Bool.self, forKey: .saved) ?? false
        documentId = try c.decodeIfPresent(String.self, forKey: .documentId)
        recordId = try c.decodeIfPresent(String.self, forKey: .recordId)
        if kind == .payStub, var stubs = try? c.nestedUnkeyedContainer(forKey: .stubs) {
            var all: [ProfileReadResult] = []
            while !stubs.isAtEnd {
                let one = try stubs.nestedContainer(keyedBy: Keys.self)
                let (draft, uncertain) = try Self.read(one, kind)
                let saved = try one.decodeIfPresent(Bool.self, forKey: .saved) ?? false
                all.append(ProfileReadResult(kind: kind, draft: draft, uncertain: uncertain, saved: saved, documentId: documentId,
                                             recordId: try one.decodeIfPresent(String.self, forKey: .recordId)))
            }
            documents = all
        } else {
            documents = []
        }
    }

    /// The draft and uncertain fields in `c`.
    private static func read(_ c: KeyedDecodingContainer<Keys>, _ kind: ProfileKind) throws -> (ProfileDraft, [String]) {
        let uncertain = try c.decodeIfPresent([String].self, forKey: .uncertain) ?? []
        let extra = try c.nestedContainer(keyedBy: DraftKeys.self, forKey: .draft)
        let draft: ProfileDraft = switch kind {
        case .taxReturn: .taxReturn(try c.decode(TaxReturnBody.self, forKey: .draft))
        case .taxForm: .taxForm(try c.decode(TaxFormBody.self, forKey: .draft))
        case .payStub: .payStub(try c.decode(PayStubBody.self, forKey: .draft), employer: try extra.decodeIfPresent(String.self, forKey: .employer))
        case .offer: .offer(try c.decode(CreateJobBody.self, forKey: .draft), grants: try extra.decodeIfPresent([GrantBody].self, forKey: .grants) ?? [])
        case .w4: .w4(try c.decode(W4Body.self, forKey: .draft), employer: try extra.decodeIfPresent(String.self, forKey: .employer))
        case .stateW4: .stateW4(try c.decode(StateW4Body.self, forKey: .draft), employer: try extra.decodeIfPresent(String.self, forKey: .employer))
        }
        return (draft, uncertain)
    }

    /// Every document to review: the stubs when there are several, else this one.
    public var reads: [ProfileReadResult] { documents.isEmpty ? [self] : documents }
}

/// What a save links its record to, in a GET /v1/documents filter: a W-4's recordId is its job id, a state form's "<job id>:<state>".
public struct DocumentLink: Codable, Sendable, Hashable {
    public enum RecordType: String, Codable, Sendable {
        case taxReturn = "tax_return", taxForm = "tax_form", payStub = "pay_stub", job, w4, stateW4 = "state_w4"
    }
    public let recordType: RecordType
    public let recordId: String
    public init(recordType: RecordType, recordId: String) {
        self.recordType = recordType
        self.recordId = recordId
    }
}

/// The redacted pages of one read, kept with the records saved from it; pages are fetched one by one, numbered from 1.
public struct KeptDocument: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: ProfileKind
    public let createdAt: String
    public let pageCount: Int
    public let links: [DocumentLink]
}

/// Saves with the read's kept document; when the server no longer has it (purged unsaved or deleted: 400 on `documentId`), saves again
/// without it under its own key, since the numbers matter more than the pages.
public func savingDocument<T>(_ documentId: String?, key: String, isolation: isolated (any Actor)? = #isolation,
                              _ save: (String?, String) async throws -> T) async throws -> T {
    do {
        return try await save(documentId, key)
    } catch ClientError.api(status: 400, let body) where documentId != nil && body.field == "documentId" {
        return try await save(nil, key + "-nodoc")
    }
}

/// `body` as JSON with the read's kept document, which the server links to the saved record.
func keeping<B: Encodable>(_ body: B, _ documentId: String?) throws -> [String: JSONValue] {
    var out = try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(body))
    out["documentId"] = documentId.map(JSONValue.string)
    return out
}

/// An edit as JSON: fields the owner cleared go out as null; `keepUnchanged: false` leaves out what still matches `original`.
/// With no `original` and `keepUnchanged`, every empty field goes out as null, so a merge on the server keeps nothing the body left blank.
func edit<B: Encodable>(_ body: B, from original: B?, keepUnchanged: Bool) throws -> [String: JSONValue] {
    func object(_ b: B) throws -> [String: JSONValue] { try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(b)) }
    let new = try object(body), old = try original.map(object) ?? [:]
    var out = keepUnchanged ? new : new.filter { old[$0.key] != $0.value }
    for key in old.keys where new[key] == nil { out[key] = .null }
    if original == nil, keepUnchanged {
        for case let key? in Mirror(reflecting: body).children.map(\.label) where out[key] == nil { out[key] = .null }
    }
    return out
}
