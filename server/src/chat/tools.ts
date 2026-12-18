import { z } from 'zod';
import { DocumentRecordType, ExpensesQuery, ProfileKind, TaxWhatIfChange, ListTransactionsQuery, NetWorthQuery, PayeeHistoryQuery, SpendingQuery } from '@hermes/shared';
import type { Deps } from '../deps.ts';
import { ApiError } from '../errors.ts';
import { getExpenses, getPayeeHistory, getReimbursements, getSpending } from '../cashflow.ts';
import { getTransaction, listAccounts, listCategories, listTransactions } from '../ledger.ts';
import { getRecurring } from '../recurring.ts';
import { getPerson, listPeople } from '../people.ts';
import { openItems, receiptIds, settlePerson } from '../ious.ts';
import { getNetWorth } from '../networth.ts';
import { localDay } from '../days.ts';
import { getHoldingHistory, getInvestments } from '../investments.ts';
import { getJob, getProfile, listJobs, payStubs, taxYears } from '../profile.ts';
import { openYears, project, whatIf } from '../tax/projection.ts';
import type { TaxProjection } from '../tax/types.ts';
import { buildLots, lotsView } from '../tax/lots.ts';
import { documentPage, getDocument, listDocuments, purgeUnlinked } from '../documents.ts';
import { PROFILE_TOOLS } from './labels.ts';
import { taxReference } from './tax-reference.ts';
import { chatUsesProfile, getChat, searchChats } from './store.ts';

export type ToolDef = { name: string; description: string; input_schema: Record<string, unknown> };
type Block = Record<string, unknown>;
/** An image the live answer sends, and the text a stored turn keeps in its place (images are never stored or replayed). */
export type ToolImage = { block: Block; stored: Block };
type Pages = { content: string; images: ToolImage[] };
const pagesOf = (pageCount: number, pages?: unknown[]) => [...new Set(pages ?? Array.from({ length: Math.min(4, pageCount) }, (_, i) => i + 1))] as number[];
/** The pages a document_pages call would show, counted before any is read so a call over the per-answer cap reads none. */
export const pagesWanted = (d: Deps, input: Record<string, unknown>) =>
  pagesOf((typeof input.id === 'string' && getDocument(d.db, input.id)?.pageCount) || 0, Array.isArray(input.pages) ? input.pages : undefined).length;
export const RESULT_MAX = 20_000;

/** What the tools know about the request: the conversation being answered, and whether the owner unlocked the financial profile for it. */
export type ToolContext = { chatId?: string; profileUnlocked?: boolean };
type Entry = { def: ToolDef; schema: z.ZodType; run: (deps: Deps, q: unknown, today: string, ctx: ToolContext) => unknown };

export const jsonSchema = (s: z.ZodType): Record<string, unknown> => {
  const out: Record<string, unknown> = z.toJSONSchema(s, { io: 'input' });
  delete out.$schema;
  return out;
};
const Range = NetWorthQuery.shape.range;
const Day = ListTransactionsQuery.shape.from;
const Empty = z.object({}).strict();
const CENTS = 'All amounts are integer cents.';

const entry = <T extends z.ZodType>(name: string, description: string, schema: T, run: (deps: Deps, q: z.output<T>, today: string, ctx: ToolContext) => unknown,
  input_schema = jsonSchema(schema)): [string, Entry] =>
  [name, { def: { name, description, input_schema }, schema, run: run as Entry['run'] }];

/** A security named by id or by ticker: its ids. heldIn: only that account's holdings with shares (a sale); otherwise any security with the ticker. */
const securityIds = (db: Deps['db'], security: string, heldIn?: string): string[] => (db.prepare('SELECT 1 FROM securities WHERE id = ?').get(security) ? [security]
  : heldIn === undefined ? db.prepare('SELECT id FROM securities WHERE upper(ticker) = upper(?)').pluck().all(security) as string[]
    : db.prepare(`SELECT DISTINCT s.id FROM securities s JOIN holdings h ON h.security_id = s.id
        WHERE h.quantity > 0 AND h.account_id = ? AND upper(s.ticker) = upper(?)`).pluck().all(heldIn, security) as string[]);
/** A what-if sale may name its security by ticker; one that fits several holdings is refused, one that fits none is left for the plan to block. */
const byTicker = (db: Deps['db'], change: TaxWhatIfChange): TaxWhatIfChange => (change.sell ? { ...change, sell: change.sell.map((s) => {
  const ids = securityIds(db, s.securityId, s.accountId);
  if (ids.length > 1) throw new ApiError(400, 'INVALID_REQUEST', `securityId: ${ids.length} holdings in this account have the ticker ${s.securityId}; use a securityId from tax_lots`, 'securityId');
  return ids.length ? { ...s, securityId: ids[0]! } : s;
}) } : change);

const MONEY: [string, Entry][] = [
  entry('spending', 'Money in, out and net for a month or year, with spending by category (out is spending, refunds reduce it); same numbers as the Spending tab.', SpendingQuery,
    (d, q) => getSpending(d.db, q), {
      type: 'object', properties: { period: { type: 'string', enum: ['month', 'year'] }, date: { type: 'string', description: 'YYYY-MM for a month, YYYY for a year' } },
      required: ['period', 'date'], additionalProperties: false,
    }),
  entry('expenses', 'The rows behind a month or year of spending (kind out) or income (kind in), each split line its own row, optionally for one category; pages with cursor.', ExpensesQuery,
    (d, q) => getExpenses(d.db, q)),
  entry('transactions', 'Bank transactions newest first (amount negative is money out), filtered by account, category, person, dates or text; pages with cursor.', ListTransactionsQuery,
    (d, q, today) => listTransactions(d.db, q, today)),
  entry('transaction', 'One transaction in full, with its split lines, person and notes.', z.object({ id: z.string().min(1) }).strict(),
    (d, q, today) => getTransaction(d.db, q.id, today)),
  entry('payee_history', "One payee's or one bill's spending by month with its rows and totals; same numbers as the payee History screen (give name or recurringId).", PayeeHistoryQuery,
    (d, q, today) => getPayeeHistory(d.db, q, today)),
  entry('bills', 'Recurring bills and subscriptions: upcoming charges, the monthly total and what is due this week.', z.object({ includeHidden: z.boolean().optional() }).strict(),
    (d, q, today) => getRecurring(d.db, today, q.includeHidden === true)),
  entry('reimbursements', 'Reimbursement money out and back in per month, with the unpaid amount and the rows.', Empty, (d, _q, today) => getReimbursements(d.db, today)),
  entry('people', 'People the owner shares money with and each running balance (positive: they owe the owner); give id for one person with their history.', z.object({ id: z.string().min(1).optional() }).strict(),
    (d, q) => (q.id ? getPerson(d.db, q.id) : listPeople(d.db, true))),
  entry('open_items', 'Charges each person still owes the owner for, oldest first, with what is left and the paybacks linked to each; give personId for one person.',
    z.object({ personId: z.string().min(1).optional() }).strict(),
    (d, q) => {
      const receipts = receiptIds(d.db);
      return listPeople(d.db, true).filter((p) => !q.personId || p.id === q.personId)
        .map((p) => ({ personId: p.id, name: p.name, items: openItems(settlePerson(d.db, p.id), receipts) }))
        .filter((p) => p.items.length);
    }),
  entry('net_worth', 'Daily net worth history over a range with the current value and the change, hidden accounts left out; give accountIds (from accounts) and/or type for those accounts\' daily balance alone, e.g. to find which account moved.',
    NetWorthQuery.extend({ accountIds: z.array(z.string().min(1)).min(1).max(50).optional(), type: z.enum(['depository', 'credit', 'loan', 'investment', 'other']).optional() }).strict(),
    (d, { range, ...filter }, today) => getNetWorth(d.db, range, today, filter)),
  entry('investments', 'Investment holdings with value, cost basis and gain; give holding (a holding key) for that holding\'s value history over range (default 1y). Trades, dividends and contributions are in investment_activity, not in transactions.',
    z.object({ holding: z.string().min(1).optional(), range: Range.optional() }).strict(),
    (d, q, today) => (q.holding ? getHoldingHistory(d.db, q.holding, q.range ?? '1y', today) : getInvestments(d.db))),
  entry('accounts', 'Bank, card and investment accounts with current balances.', Empty, (d) => listAccounts(d.db)),
  entry('categories', 'The spending and income categories transactions can have.', Empty, (d) => listCategories(d.db)),
];
// a message too long for one result is cut to this many JSON characters, so read_chat drops old messages, never the newest
const MESSAGE_MAX = 15_000;
const clip = (text: string): string => {
  let n = text.length;
  while (JSON.stringify(text.slice(0, n)).length > MESSAGE_MAX) n = Math.floor(n * 0.8);
  return n < text.length ? `${text.slice(0, n)}… [message cut]` : text;
};

const PROFILE: [string, Entry][] = [
  entry('profile', "The owner's own details: state, filing status, birth year, dependents, retirement saving, HSA, whether a full-time student and whether someone else can claim them as a dependent this year, and a note; fields are null until set.", Empty, (d) => getProfile(d.db)),
  entry('jobs', 'Jobs (current, past or offer) with yearly or monthly salary or hourly rate and weekly hours, bonus and equity; give id for one job in full with its equity grants, next vest dates, pay stubs, tax forms, W-4 and state withholding forms. '
    + "A job has paySchedule (weekly, biweekly, semimonthly or monthly) and payDays (days of the month, 31 = the last day); when none is stored, proposedPaySchedule and proposedPayDays are Hermes's guess from its stubs, not yet confirmed by the owner. "
    + "reimburserPersonId: the person (see people) who repays this job's expenses through payroll, or null.",
    z.object({ id: z.string().min(1).optional() }).strict(), (d, q, today) => (q.id ? getJob(d.db, q.id, today) : listJobs(d.db))),
  entry('pay_stubs', 'Pay stubs newest first, optionally for one job (jobId) and pay dates from/to, with ytd: year-to-date totals per job and calendar year (all stubs of that job from Jan 1 through the latest returned pay date that year, even when from is later). Each stub has the state its income tax went to. For a question about withholding, also open the job (jobs with id): its W-4 and state withholding forms explain what was withheld. '
    + "Each stub has a kind: regular, bonus (a one-off that pays for no days) or final (the job's last check; nothing more is projected for that job). "
    + "reimbursementCents: the part of otherPayCents that repaid expenses (null: not stated); it is never wages or income, and once its deposit is split it is a payback from the job's reimburser.",
    z.object({ from: Day, to: Day, jobId: z.string().min(1).optional() }).strict(), (d, q) => payStubs(d.db, q)),
  entry('tax_years', 'Tax returns and W-2/1099 forms by year, with the federal effective tax rate. claimedAsDependent on a return: someone could claim the owner as a dependent that year (it also shows as a dependent-sized standard deduction or exemption).', Empty, (d) => taxYears(d.db)),
];

// assumptions repeats the notes' text for older apps; JSON leaves an undefined key out
const once = (p: TaxProjection) => ({ ...p, assumptions: undefined });

const ENTRIES = new Map<string, Entry>([
  ...[...MONEY, ...PROFILE].map(([name, e]): [string, Entry] => [name, { ...e, def: { ...e.def, description: `${e.def.description} ${CENTS}` } }]),
  entry('tax_projection', 'Use for tax questions. The owner\'s projected tax for a year (default: the first open year, the prior year until Apr 15): withholding, balance due or refund, ways to save and heads-up items, with the assumptions behind it. year: at most next year. complete false: a state return has no figures, so its tax is missing from combinedBalanceCents (say so). Use it for any tax amount. ' + CENTS,
    z.object({ year: z.number().int().min(2000).max(2100).optional() }).strict(),
    (d, q, today) => once(project(d, q.year ?? openYears(today)[0]!, today))),
  entry('tax_what_if', 'Use for tax questions. The tax projection for a year before and after a change (sell shares by account and security: securityId as in tax_lots or investment_activity, or the ticker; extra withholding; scenario edits), with the change in the combined balance (deltaCents, positive is better) and the planned sales (term, wash-sale disallowed loss, and longTermOn: the first day a short-term lot would be long-term). A sale it marks blocked changes nothing: say what is missing. year: at most next year. ' + CENTS,
    z.object({ year: z.number().int().min(2000).max(2100), change: TaxWhatIfChange }).strict(),
    (d, q, today) => {
      const r = whatIf(d, q.year, today, byTicker(d.db, q.change));
      return { ...r, before: once(r.before), after: once(r.after) };
    }),
  entry('investment_activity', 'Stored investment transactions (buys, sells, dividends, contributions) newest first with ticker and account name, filtered by dates, accountId or type, plus sales: realized sales in the range with term and wash-sale disallowed loss. cashCents is cash in (+) or out (-) of the account. quantity is in shares: an option contract counts as 100. imported: the row came from a broker report the owner imported. In a Roth IRA a cash row with subtype contribution that is not imported is the broker\'s match on a deposit, not the owner\'s own deposit; an imported one is the owner\'s deposit (tax_projection has the owner\'s contributions). ' + CENTS,
    z.object({ from: Day.optional(), to: Day.optional(), accountId: z.string().min(1).optional(), type: z.string().min(1).optional() }).strict(),
    (d, q, today) => {
      const rows = d.db.prepare(`SELECT t.id, t.date, t.type, t.subtype, t.quantity, -t.amount_cents AS cashCents, t.price_cents AS priceCents, t.account_id AS accountId, a.name AS account,
          t.security_id AS securityId, s.ticker, s.name AS securityName, t.source IS NOT NULL AS imported
        FROM investment_transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN securities s ON s.id = t.security_id
        WHERE (? IS NULL OR t.date >= ?) AND (? IS NULL OR t.date <= ?) AND (? IS NULL OR t.account_id = ?) AND (? IS NULL OR t.type = ?)
        ORDER BY t.date DESC, t.id DESC`).all(...[q.from, q.to, q.accountId, q.type].flatMap((v) => [v ?? null, v ?? null]));
      const sales = buildLots(d.db, today).sales.filter((x) => (!q.from || x.date >= q.from) && (!q.to || x.date <= q.to) && (!q.accountId || x.accountId === q.accountId));
      const tickers = new Map((d.db.prepare('SELECT id, ticker FROM securities').all() as { id: string; ticker: string | null }[]).map((r) => [r.id, r.ticker]));
      const accounts = new Map((d.db.prepare('SELECT id, name FROM accounts').all() as { id: string; name: string }[]).map((r) => [r.id, r.name]));
      return { transactions: (rows as { imported: number }[]).map((r) => ({ ...r, imported: !!r.imported })), sales: sales.map((x) => ({ ...x, ticker: tickers.get(x.securityId) ?? null, account: accounts.get(x.accountId) ?? null })) };
    }),
  entry('tax_lots', 'Tax lots as {lots, methods, inferred, basisMatched, basisUnavailable, unresolved}, optionally for one account or security (securityId or a ticker). lots: shares with acquired date, quantity, cost and whether the lot is known, entered or unverified (unverified: bought before the trade history, or the history doesn\'t match the holding; such shares can\'t be planned for a sale). methods: each account\'s lot-matching method (fifo, hifo or specific); inferred: true when the owner didn\'t set it; basisMatched: the inferred method reproduces the broker\'s cost basis (false: FIFO by default). basisUnavailable: no usable broker cost basis. unresolved: all shares bought before the trade history that no entered lot covers, per account and security where past sales took some (a fully sold position too; transfers out are no sale): those sales count no gain until the owner enters their purchase date and cost on the Tax screen. ' + CENTS,
    z.object({ accountId: z.string().min(1).optional(), securityId: z.string().min(1).optional() }).strict(),
    (d, q, today) => {
      const v = lotsView(buildLots(d.db, today));
      const ids = q.securityId ? securityIds(d.db, q.securityId) : null;
      const mine = (x: { accountId: string; securityId: string }) => (!q.accountId || x.accountId === q.accountId) && (!ids || ids.includes(x.securityId));
      const accounts = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([id]) => !q.accountId || id === q.accountId));
      return { lots: v.lots.filter(mine), methods: accounts(v.methods), inferred: accounts(v.inferred), basisMatched: accounts(v.basisMatched),
        basisUnavailable: accounts(v.basisUnavailable ?? {}), unresolved: v.unresolved.filter(mine) };
    }),
  entry('documents', 'Kept documents (the redacted pages of pay stubs, W-2/1099s, W-4s, state withholding forms, tax returns and offers the owner scanned), newest first, each with its page count and the records saved from it; give recordType and recordId for one record\'s documents, or kind.',
    z.object({ recordType: DocumentRecordType.optional(), recordId: z.string().min(1).optional(), kind: ProfileKind.optional() }).strict()
      .refine((q) => !q.recordType === !q.recordId, { message: 'give recordType and recordId together', path: ['recordId'] }),
    (d, q) => {
      purgeUnlinked(d.db, d.now());
      // a read never saved isn't the owner's yet
      return { documents: listDocuments(d.db, q.recordType && q.recordId ? { recordType: q.recordType, recordId: q.recordId } : undefined)
        .filter((doc) => doc.links.length && (!q.kind || doc.kind === q.kind))
        .map((doc) => ({ ...doc, links: doc.links.map((l) => ({ ...l, description: describe(d, l.recordType, l.recordId) })) })) };
    }),
  entry('document_pages', 'Shows you pages of a kept document (id from documents) as images, at most 4 per call and 8 per answer (pages 1-based; default the first 4). Each page costs tokens: use it only when the stored numbers (pay_stubs, jobs, tax_years) don\'t answer the question.',
    z.object({ id: z.string().min(1), pages: z.array(z.number().int().min(1)).min(1).max(4).optional() }).strict(),
    (d, q): Pages | null => {
      purgeUnlinked(d.db, d.now());
      const doc = getDocument(d.db, q.id);
      if (!doc?.links.length) return null;
      const pages = pagesOf(doc.pageCount, q.pages);
      const images = pages.map((n) => {
        const jpeg = documentPage(d.db, doc.id, n);
        if (!jpeg) throw new ApiError(404, 'NOT_FOUND', `page ${n}: the document has ${doc.pageCount} pages`);
        return { block: { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } },
          stored: { type: 'text', text: `[document pages shown earlier: ${doc.id} p.${n}]` } };
      });
      return { content: `Document ${doc.id} (${doc.kind}, kept ${doc.createdAt.slice(0, 10)}): pages ${pages.join(', ')} of ${doc.pageCount}.`, images };
    }),
  entry('search_chats', "Searches the owner's own earlier conversations with you (questions and your answers) for messages containing every word of query, optionally between from and to; returns each match's chatId, title, date and a snippet with the words in [brackets]. Without query (e.g. for \"our last chat\"), lists the most recently active chats newest first, each with its first question as the snippet and that question's date (from and to then apply to that date).",
    z.object({ query: z.string().max(200).regex(/[\p{L}\p{N}]/u, 'query has no words to search for').optional(), from: Day, to: Day, limit: z.number().int().min(1).max(20).optional() }).strict(),
    (d, q, _today, ctx) => searchChats(d.db, { ...q, limit: q.limit ?? 10 }, ctx.chatId, !ctx.profileUnlocked)),
  entry('read_chat', "One of the owner's own earlier conversations with you in full (id is a chatId from search_chats): each message's role, date and text.",
    z.object({ id: z.string().min(1) }).strict(), (d, q, _today, ctx) => {
      if (!ctx.profileUnlocked && chatUsesProfile(d.db, q.id)) throw new ApiError(403, 'PROFILE_LOCKED', LOCKED);
      const chat = getChat(d.db, q.id);
      return chat && { id: chat.id, title: chat.title, createdAt: chat.createdAt,
        messages: chat.messages.map((m) => ({ role: m.role, date: localDay(new Date(m.createdAt)), text: clip(m.text) })) };
    }),
  entry('tax_reference', 'Published tax figures for a year: federal brackets, standard deductions, IRA, Social Security, education credit and student loan interest limits, and the state figures the server has. Use these instead of figures from memory; a year not listed has none yet. All amounts are integer cents.',
    z.object({ year: z.number().int().min(2000).max(2100) }).strict(), (d, q) => taxReference(q.year, d.config.stateTaxFile)),
  entry('show_chart', 'Shows the owner a bar or line chart above your answer, at most 2 per answer. Every value must come from a tool result in this conversation. For unit usd_cents values are integer cents; for unit percent values are percentage points (12.5 = 12.5%).',
    z.object({ kind: z.enum(['bar', 'line']), title: z.string().min(1).max(60), unit: z.enum(['usd_cents', 'count', 'percent']),
      points: z.array(z.object({ label: z.string().min(1).max(24), value: z.number() }).strict()).min(2).max(31) }).strict()
      .refine((c) => c.unit !== 'usd_cents' || c.points.every((p) => Number.isInteger(p.value)), { message: 'usd_cents values must be integer cents', path: ['points'] }),
    () => ({ shown: true })),
]);

const RECORD: Record<DocumentRecordType, string> = {
  pay_stub: `SELECT 'Pay stub ' || s.pay_date || COALESCE(', ' || j.employer, '') FROM pay_stubs s LEFT JOIN jobs j ON j.id = s.job_id WHERE s.id = @id`,
  tax_form: `SELECT CASE kind WHEN 'w2' THEN 'W-2' WHEN 'other' THEN 'Tax form' ELSE replace(upper(kind), '_', '-') END || ' ' || year || ', ' || payer FROM tax_forms WHERE id = @id`,
  tax_return: `SELECT 'Tax return ' || year || ' ' || jurisdiction FROM tax_returns WHERE id = @id`,
  job: `SELECT 'Job, ' || employer FROM jobs WHERE id = @id`,
  w4: `SELECT 'W-4, ' || employer FROM jobs WHERE id = @id`,
  state_w4: `SELECT 'State W-4 ' || substr(@id, instr(@id, ':') + 1) || ', ' || employer FROM jobs WHERE id = substr(@id, 1, instr(@id, ':') - 1)`,
};
const describe = (d: Deps, type: DocumentRecordType, id: string): string | null =>
  (d.db.prepare(RECORD[type]).pluck().get({ id }) as string | undefined) ?? null;

export const TOOLS: ToolDef[] = [...ENTRIES.values()].map((e) => e.def);
const LOCKED = 'the financial profile is locked; ask the owner to unlock it, then ask again';

const ARRAY_KEYS = ['documents', 'transactions', 'rows', 'items', 'points', 'holdings', 'history', 'messages', 'results', 'stubs', 'sales', 'lots', 'unresolved', 'waysToSave', 'headsUp', 'returns'];
/** Text from the bank, Plaid or the document reader: always capped. The owner's own notes are cut only to fit an oversized result. */
const OUTSIDE_KEYS = new Set(['name', 'payee', 'bankDescription', 'merchantName', 'employer', 'payer', 'title']);
const TEXT_KEYS = new Set([...OUTSIDE_KEYS, 'notes', 'note', 'matchText']);

// every string loses its control characters (tabs and newlines stay); text under keys over cap is cut, and cut.any says so
const shorten = (v: unknown, cap: number, keys = TEXT_KEYS, cut = { any: false }): unknown => (typeof v === 'string' ? v.replace(/[^\P{Cc}\t\n]/gu, '')
  : Array.isArray(v) ? v.map((x) => shorten(x, cap, keys, cut))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => {
    const y = shorten(x, cap, keys, cut);
    if (!(keys.has(k) && typeof y === 'string' && y.length > cap)) return [k, y];
    cut.any = true;
    return [k, `${y.slice(0, cap)}…`];
  }))
    : v);

/** Fits a result under RESULT_MAX; outside text is always cut to 500 characters first, and the result says so (a list cut goes under items). Paged results are re-run with half the limit so nextCursor
 * stays the function's own, then long text is shortened further; a page never drops rows (nextCursor points past them). Other arrays are trimmed, largest first; points (oldest first) keep the newest. */
function fit(e: Entry, deps: Deps, input: Record<string, unknown>, today: string, ctx: ToolContext, result: unknown): string {
  const cut = { any: false };
  const tidy = (r: unknown) => shorten(r, 500, OUTSIDE_KEYS, cut);
  result = tidy(result);
  const CUT = { truncated: true, cutNote: 'Long bank or document text cut at 500 characters (ends in …).' };
  let s = JSON.stringify(!cut.any ? result : Array.isArray(result) ? { items: result, ...CUT } : { ...(result as object), ...CUT });
  if (s.length <= RESULT_MAX) return s;
  const NOTE = { truncated: true, cutNote: e.def.name === 'read_chat' ? 'Oldest messages left out.' : 'Result cut; narrow the dates or filters.' };
  let out = result;
  let limit = typeof input.limit === 'number' ? input.limit : 0;
  while (s.length > RESULT_MAX && limit > 1) {
    limit = Math.floor(limit / 2);
    out = tidy(e.run(deps, { ...input, limit }, today, ctx));
    s = JSON.stringify({ ...(out as object), ...NOTE });
  }
  if (out && typeof out === 'object') {
    let obj: Record<string, unknown> = Array.isArray(out) ? { items: out, ...NOTE } : { ...(out as Record<string, unknown>), ...NOTE };
    s = JSON.stringify(obj);
    for (const cap of [500, 100]) if (s.length > RESULT_MAX) { obj = shorten(obj, cap) as typeof obj; s = JSON.stringify(obj); }
    const arrays = () => ('nextCursor' in obj ? [] : ARRAY_KEYS.filter((k) => Array.isArray(obj[k]) && (obj[k] as unknown[]).length));
    while (s.length > RESULT_MAX && arrays().length) {
      const k = arrays().sort((x, y) => (obj[y] as unknown[]).length - (obj[x] as unknown[]).length)[0]!;
      const a = obj[k] as unknown[];
      // a lone entry (one person's open charges) keeps itself and gives up its own list first
      const one = a.length === 1 && a[0] && typeof a[0] === 'object' ? a[0] as Record<string, unknown> : null;
      const inner = one && ARRAY_KEYS.find((x) => Array.isArray(one[x]) && (one[x] as unknown[]).length);
      const n = Math.floor(((inner ? one[inner] : a) as unknown[]).length * 0.8);
      obj[k] = inner ? [{ ...one, [inner]: (one[inner] as unknown[]).slice(0, n) }] : k === 'points' || k === 'messages' ? a.slice(a.length - n) : a.slice(0, n);
      s = JSON.stringify(obj);
    }
    if (s.length <= RESULT_MAX) return s;
  }
  let n = RESULT_MAX;
  const raw = JSON.stringify(out);
  do { n = Math.floor(n * 0.8); s = JSON.stringify({ truncated: true, partial: raw.slice(0, n) }); } while (s.length > RESULT_MAX);
  return s;
}

/** profile: the result holds financial profile data, from a profile tool or from a past chat that held it, so the asking chat now does too.
 *  images: document_pages' pages, sent after content as tool_result blocks. */
export function runTool(deps: Deps, name: string, input: unknown, ctx: ToolContext = {}): { content: string; isError: boolean; profile?: boolean; images?: ToolImage[] } {
  const fail = (error: string) => ({ content: JSON.stringify({ error }), isError: true });
  const e = ENTRIES.get(name);
  if (!e) return fail(`unknown tool ${name}`);
  if (PROFILE_TOOLS.has(name) && !ctx.profileUnlocked) return fail(LOCKED);
  const parsed = e.schema.safeParse(input ?? {});
  if (!parsed.success) return fail(z.prettifyError(parsed.error));
  try {
    const today = localDay(deps.now());
    const result = e.run(deps, parsed.data, today, ctx);
    if (result == null) return fail('not found');
    if (name === 'document_pages') return { ...(result as Pages), isError: false, profile: true };
    const profile = PROFILE_TOOLS.has(name) || (name === 'read_chat' && chatUsesProfile(deps.db, (parsed.data as { id: string }).id))
      || (name === 'search_chats' && (result as { results: { chatId: string }[] }).results.some((h) => chatUsesProfile(deps.db, h.chatId)));
    return { content: fit(e, deps, parsed.data as Record<string, unknown>, today, ctx, result), isError: false, ...(profile ? { profile } : {}) };
  } catch (err) {
    return fail(err instanceof ApiError ? err.message : 'tool failed');
  }
}
