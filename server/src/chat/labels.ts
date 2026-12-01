const LABELS: Record<string, string> = {
  spending: 'Spending', expenses: 'Expenses', transactions: 'Transactions', transaction: 'Transaction', payee_history: 'Payee history', bills: 'Bills',
  reimbursements: 'Reimbursements', people: 'People', open_items: 'Open IOUs', net_worth: 'Net worth', investments: 'Investments', accounts: 'Accounts', categories: 'Categories',
  search_chats: 'Past chats', read_chat: 'Past chat', show_chart: 'Chart', tax_reference: 'Tax figures', web_search: 'Web search',
  profile: 'About me', jobs: 'Jobs', pay_stubs: 'Pay stubs', tax_years: 'Tax years',
  tax_projection: 'Tax projection', tax_what_if: 'What if', investment_activity: 'Investment activity', tax_lots: 'Tax lots',
  documents: 'Documents', document_pages: 'Document pages',
};

/** Tools whose failed call showed the owner nothing, so it gets no tool line. */
export const SILENT_FAILS = new Set(['show_chart', 'document_pages']);

/** Tools that read the financial profile: behind Face ID in Ask. */
export const PROFILE_TOOLS = new Set(['profile', 'jobs', 'pay_stubs', 'tax_years', 'tax_projection', 'tax_what_if', 'investment_activity', 'tax_lots', 'documents', 'document_pages', 'tax_reference']);

export function toolLabel(name: string, input: Record<string, unknown>): string {
  if ((name === 'search_chats' || name === 'web_search') && typeof input.query === 'string') return `${LABELS[name]} · ${input.query}`;
  const { from, to } = input;
  const span = from && to ? `${String(from)} – ${String(to)}` : from ? `Since ${String(from)}` : to ? `Through ${String(to)}` : undefined;
  const detail = [span, input.date ?? input.month, input.name, input.range, input.title].find((v) => typeof v === 'string');
  const shown = detail && /^\d{4}-\d{2}$/.test(detail)
    ? new Date(`${detail}-01T00:00:00Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : detail;
  return `${LABELS[name] ?? name}${shown ? ` · ${shown}` : ''}`;
}
