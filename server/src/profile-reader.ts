import { z } from 'zod';
import { payDaysFit, ProfileDrafts, ProfileUncertain, type ProfileKind, type ProfileReadResult, type StubState } from '@hermes/shared';
import type { Deps } from './deps.ts';
import { ApiError } from './errors.ts';
import { ReaderError } from './receipt-reader.ts';
import { AI_SPENT, ClaudeError, type Claude } from './chat/anthropic.ts';
import { jsonSchema } from './chat/tools.ts';

export type ProfileReadOutput = ProfileReadResult & { model: string };
export interface ProfileReader { read(kind: ProfileKind, pages: Buffer[]): Promise<ProfileReadOutput> }

// The app's Redaction rules, so what the photo boxes the text blanks: the app redacts the photo first, this catches what Claude still read.
// SSN/ITIN or EIN shaped, bounded by digits only (a label glued on, "SSN000-00-0000", still counts); separators: hyphen, en or em dash,
// dot, or a run of spaces; an SSN has both or neither, so a ZIP+4 (00000-0000) is kept; nine digits each split by spaces (a form's
// one-digit-per-cell box); a `$` before or `.digit` after makes it an amount.
const SEP = '(?:[-\u2013\u2014.]| +)';
const IDENTIFIER = new RegExp(`(?<![\\d$])(?:\\d{3}(?:${SEP}\\d{2}${SEP}|\\d{2})\\d{4}|\\d{2}${SEP}\\d{7}|\\d(?: +\\d){8})(?!\\d|\\.\\d)`);
// with an identifier's label: any run of 5+ digits, spaces and dashes (not a date), like the app's digits under such a label
const ID_KEYWORD = /\b(?:social security|ssn|itin|taxpayer identification|identifying number|employer identification|ein)\b/i;
const DIGIT_RUN = /(?<![\d$]|\d[.,])\d[\d \-\u2013\u2014]*\d(?!\d|[.,]\d)/g;
// account and routing numbers: with one of these words, 8 to 17 digits in a run or in groups split by spaces or hyphens (not a date)
const KEYWORD = /\b(?:accounts?|acct|routing|aba|rtn)\b/i;
const RUN = /(?<![\d$]|\d[.,])\d{8,17}(?!\d|[.,]\d)/;
const GROUPS = /(?<![\d$]|\d[.,])\d{3,}(?:[ -]\d{2,}){1,4}(?!\d|[.,]\d)/g;
const DATE = /^\d{4}[- ]\d{1,2}[- ]\d{1,2}$/;
const grouped = (m: string) => { const n = m.replace(/\D/g, '').length; return n >= 8 && n <= 17 && !DATE.test(m); };
const labelled = (m: string) => m.replace(/\D/g, '').length >= 5 && !DATE.test(m);
const sensitive = (s: string) => IDENTIFIER.test(s) || (ID_KEYWORD.test(s) && [...s.matchAll(DIGIT_RUN)].some((m) => labelled(m[0]))) || (KEYWORD.test(s) && (RUN.test(s) || [...s.matchAll(GROUPS)].some((m) => grouped(m[0]))));
export const scrubIdentifiers = <T>(v: T): T => (typeof v === 'string' ? (sensitive(v) ? null : v)
  : Array.isArray(v) ? v.map(scrubIdentifiers)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubIdentifiers(x)])) : v) as T;

const active = new WeakSet<Deps['db']>();

/** One read at a time per server; nothing is stored. */
export async function readProfile(deps: Deps, kind: ProfileKind, pages: Buffer[]): Promise<ProfileReadResult> {
  if (!deps.profileReader) throw new ApiError(503, 'READER_NOT_CONFIGURED', 'document reading is not set up');
  if (active.has(deps.db)) throw new ApiError(409, 'READ_IN_PROGRESS', 'another document is being read');
  active.add(deps.db);
  try {
    const r = await deps.profileReader.read(kind, pages);
    const clean = (x: { draft: object; uncertain: string[] }) => ({ draft: scrubIdentifiers(x.draft), uncertain: x.uncertain.filter((k) => Object.hasOwn(x.draft, k)) });
    // pay days that don't fit the schedule read could not be saved
    if (r.kind === 'offer' && !payDaysFit(r.draft.paySchedule, r.draft.payDays)) r.draft.payDays = null;
    if (r.kind !== 'pay_stub') return { kind: r.kind, ...clean(r) } as ProfileReadResult;
    // the same test as the duplicate refusal, without the job: the review skips what's already saved
    const saved = deps.db.prepare('SELECT 1 FROM pay_stubs WHERE pay_date = ? AND gross_cents = ? AND net_cents = ?');
    const stubs = r.stubs.map((s) => {
      // never 'regular': a re-read then can't downgrade a kind the owner set
      // a reimbursement above the other pay read could not be saved: blank, and flagged for the owner
      const over = (s.draft.reimbursementCents ?? 0) > (s.draft.otherPayCents ?? 0);
      const draft = { ...s.draft, kind: s.draft.kind === 'regular' ? null : s.draft.kind, ...(over && { reimbursementCents: null }) };
      return { ...clean({ draft, uncertain: over ? [...new Set([...s.uncertain, 'reimbursementCents'])] : s.uncertain }), saved: !!saved.get(draft.payDate, draft.grossCents, draft.netCents) };
    });
    return { kind: r.kind, draft: stubs[0]!.draft, uncertain: stubs[0]!.uncertain, stubs } as ProfileReadResult;
  } catch (e) {
    const code = e instanceof ReaderError ? e.code : 'UNKNOWN';
    if (Object.hasOwn(AI_SPENT, code)) throw new ApiError(402, code, AI_SPENT[code]!);
    if (code === 'INVALID_OUTPUT') throw new ApiError(422, 'UNREADABLE', "couldn't read this document");
    console.error(`[hermes] profile read failed code=${code}`);
    throw new ApiError(502, 'READ_FAILED', "couldn't read this document");
  } finally {
    active.delete(deps.db);
  }
}

const KINDS: Record<ProfileKind, [label: string, hints: string]> = {
  tax_return: ['tax return', "jurisdiction: 'federal' for a federal return, else the 2-letter state code. refundCents: positive for a refund, negative when tax is owed. "
    + "claimedAsDependent: true when the 'someone can claim you as a dependent' box is checked (on a state return, when the dependent exemption is claimed), false when it isn't. "
    + 'capitalLossCarryoverShortCents and capitalLossCarryoverLongCents: the short-term and long-term lines of the capital loss carryover worksheet (carried to next year), as positive amounts.'],
  tax_form: ['W-2 or 1099 form', 'kind: w2 for a W-2, else the 1099 type. payer: the employer or payer name. amountCents: W-2 box 1 wages, else box 1 or the total.'],
  pay_stub: ['pay stub', 'The pages may hold several pay stubs: put each in stubs, in page order, once each (a stub over two pages is one entry). '
    + 'Amounts are for that stub\'s pay period; ytdGrossCents is the year-to-date gross. otherDeductionsCents: the sum of every deduction and tax '
    + 'without its own field (local tax, disability, insurance, HSA and the rest). otherPayCents: after-tax additions such as reimbursements. '
    + 'reimbursementCents: the part of otherPayCents that repays expenses the employee paid (expense reimbursement, mileage, travel); never null: 0 when the stub has no reimbursement line; '
    + 'a stipend or allowance is not one; never more than otherPayCents. '
    + 'Gross minus all deductions plus otherPayCents must equal netCents. states: every state income tax line on the stub, '
    + 'each with its 2-letter state code, withheldCents for this pay period (not year to date) and wagesCents: that state\'s taxable wages for this period when '
    + 'the stub prints them, else null. stateCents: the lines\' total; state: the first line\'s code. employer: the employer name. '
    + "kind: 'bonus' when the stub pays only a bonus or another one-off amount with no regular pay (a payout of unused time off alone is one); 'final' only when the stub says final pay, termination or last check; "
    + "null in every other case, and for a stub with regular pay plus a bonus (never 'regular'). "
    + 'paySchedule: weekly, biweekly, semimonthly or monthly only when the stub says how often it pays (never worked out from its pay period or dates), else null.'],
  w4: ['W-4 form', "signedOn: the date signed. filingStatus: step 1(c), 'single' for single or married filing separately. multipleJobs: true when step 2(c) is checked. "
    + 'dependentsCents: the step 3 total. otherIncomeCents, deductionsCents, extraWithholdingCents: steps 4(a), 4(b) and 4(c). exempt: true when Exempt is written below step 4(c). '
    + 'employer: the employer name in the employers only section, if filled in.'],
  state_w4: ['state withholding certificate', "state: the 2-letter code of the state whose form this is. signedOn: the date signed. "
    + "filingStatus: 'single', 'married' or 'head_of_household'. Read the numbers written on the certificate itself, not the worksheets or instructions. "
    + 'allowances: the regular withholding allowances (from the regular allowances worksheet); when only a total is filled in, use it here. '
    + 'additionalAllowances: allowances for estimated deductions (from the estimated deductions worksheet). A box left blank is null; a written 0 is 0. '
    + 'extraWithholdingCents: the additional amount withheld each pay period. exempt: true when exemption is claimed. employer: the employer name, if filled in.'],
  offer: ['offer letter', 'baseCents: the annual base salary as stated, null for monthly or hourly pay or any letter without a yearly figure (never work one out). monthlyCents: the monthly salary as stated (internship offers often give one). hourlyCents: the hourly rate as stated. hoursPerWeek: the weekly hours as stated (20 for 40 hours every 2 weeks). bonusTargetPct: a percent (15 for 15%). signingBonusCents: a one-time sign-on bonus. relocationCents: a one-time amount for moving, housing or travel, whatever the letter calls it (relocation, lump sum, stipend); never also in signingBonusCents. state: the 2-letter code of the state of the work location, null when remote or not stated. grants: each equity grant; vestMonths is the whole vesting length, vestEveryMonths the interval after the cliff. '
    + 'paySchedule: weekly, biweekly (every two weeks), semimonthly (twice a month) or monthly only when the letter says how often it pays, else null. '
    + 'payDays: for semimonthly or monthly pay, the days of the month it is paid when stated, one or two numbers with 31 for the last day; else null.'],
};

type MessagesReply = { content?: { type: string; name?: string; input?: unknown }[] };

export function createAnthropicProfileReader(claude: Claude, model: string): ProfileReader {
  return {
    async read(kind, pages) {
      const name = `record_${kind}`;
      const [label, hints] = KINDS[kind];
      const one = (ProfileDrafts[kind] as z.ZodObject).extend({ uncertain: ProfileUncertain });
      // a PDF exported from payroll often holds a whole run of pay stubs; a malformed one is dropped, not the rest
      const schema = kind === 'pay_stub' ? z.object({ stubs: z.array(one.nullable().catch(null)).transform((s) => s.filter((x) => x !== null).slice(0, 30)) }) : one;
      let reply: MessagesReply;
      try {
        reply = (await claude.messages('profile', {
          // Sonnet 5.5 refuses a forced tool_choice ("tool"/"any"), so the instructions ask for the call
          model, max_tokens: kind === 'pay_stub' ? 16384 : 8192,
          tools: [{ name, description: kind === 'pay_stub' ? 'Record every pay stub in the pages, one entry per pay date.' : `Record the fields read from the ${label}.`,
            input_schema: jsonSchema(schema) }],
          messages: [{ role: 'user', content: [
            ...pages.map((p) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: p.toString('base64') } })),
            { type: 'text', text: `Read this ${label}. Amounts in integer cents. Dates YYYY-MM-DD. Leave a field null when absent. ${hints}
Never return SSNs, ITINs, EINs or account numbers. List field names you are unsure of in uncertain. Call ${name} once.` },
          ] }],
        })).reply as MessagesReply;
      } catch (e) {
        // a reply that isn't JSON is a transport fault, not an unreadable document
        throw e instanceof ClaudeError ? new ReaderError(e.code === 'INVALID_OUTPUT' ? 'BAD_REPLY' : e.code) : e;
      }
      const content = reply.content;
      const call = Array.isArray(content) ? content.find((c) => c.type === 'tool_use' && c.name === name) : undefined;
      const parsed = schema.safeParse(call?.input);
      if (!parsed.success) throw new ReaderError('INVALID_OUTPUT');
      if (kind === 'pay_stub') {
        const stubs = (parsed.data as { stubs: ({ uncertain: string[]; states: StubState[] | null } & Record<string, unknown>)[] }).stubs.map(({ uncertain, ...draft }) =>
          // the lines decide the single fields, so the stub balances on what was read per state
          ({ draft: draft.states?.length ? { ...draft, stateCents: draft.states.reduce((n, l) => n + l.withheldCents, 0), state: draft.states[0]!.state } : draft, uncertain, saved: false }));
        if (!stubs.length) throw new ReaderError('INVALID_OUTPUT');
        return { kind, draft: stubs[0]!.draft, uncertain: stubs[0]!.uncertain, stubs, model } as ProfileReadOutput;
      }
      const { uncertain, ...draft } = parsed.data as { uncertain: string[] } & Record<string, unknown>;
      // a letter that doesn't state one of these comes back as 0 despite the instruction; 0 would read as an offer of nothing
      if (kind === 'offer') for (const k of ['baseCents', 'monthlyCents', 'hourlyCents', 'bonusTargetPct', 'signingBonusCents', 'relocationCents']) if ((draft as Record<string, unknown>)[k] === 0) (draft as Record<string, unknown>)[k] = null;
      return { kind, draft, uncertain, model } as ProfileReadOutput;
    },
  };
}
