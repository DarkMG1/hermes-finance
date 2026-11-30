import { Configuration, CountryCode, PlaidApi, PlaidEnvironments, Products, type LinkTokenCreateRequest, type LinkTokenGetSessionsResponse } from 'plaid';
import type { Config } from '../config.ts';
import { PlaidError, type LinkResult, type LinkTokenOpts, type PlaidAccount, type PlaidHoldings, type PlaidInvestmentTxn, type PlaidPort, type PlaidSecurity, type PlaidTxn, type SyncPage } from './port.ts';

const REDIRECT = 'hermesfinance://plaid-done';

function rethrow(e: unknown): never {
  const data = (e as { response?: { data?: { error_code?: string } } }).response?.data;
  throw new PlaidError(data?.error_code ?? 'PLAID_REQUEST_FAILED');
}

type RawSecurity = { security_id: string; name: string | null; ticker_symbol: string | null; type: string | null; is_cash_equivalent: boolean | null; close_price: number | null };
const mapSecurity = (s: RawSecurity): PlaidSecurity => ({
  securityId: s.security_id, name: s.name ?? null, ticker: s.ticker_symbol ?? null, type: s.type ?? null,
  isCash: s.is_cash_equivalent === true, closePrice: s.close_price ?? null,
});

type RawTxn = {
  transaction_id: string; account_id: string; amount: number; date: string; authorized_date?: string | null; name: string;
  merchant_name?: string | null; pending: boolean; pending_transaction_id?: string | null;
  personal_finance_category?: { primary: string; detailed: string } | null;
};

function mapTxn(t: RawTxn): PlaidTxn {
  return {
    transactionId: t.transaction_id, accountId: t.account_id, amount: t.amount, date: t.date,
    authorizedDate: t.authorized_date ?? null, name: t.name, merchantName: t.merchant_name ?? null, pending: t.pending,
    pendingTransactionId: t.pending_transaction_id ?? null, category: t.personal_finance_category?.detailed ?? null,
  };
}

// A link token can carry several sessions (e.g. an exit then a retry that succeeded); look at all of them.
export function mapLinkSessions(sessions: LinkTokenGetSessionsResponse[]): LinkResult {
  for (const s of sessions) {
    const add = s.results?.item_add_results?.[0];
    if (add) return { status: 'complete', publicToken: add.public_token, institutionName: add.institution?.name ?? null };
    if (s.on_success) return { status: 'complete', publicToken: s.on_success.public_token ?? null, institutionName: s.on_success.metadata?.institution?.name ?? null };
  }
  if (sessions.length === 0 || sessions.some((s) => !s.finished_at)) return { status: 'pending' };
  // a finished session with neither results nor exit is update mode
  return sessions.every((s) => s.exit) ? { status: 'exited' } : { status: 'complete', publicToken: null, institutionName: null };
}

/** Create links ask for Investments only where supported; an update adds consent for it when the item needs it. */
export function buildLinkTokenRequest(opts: LinkTokenOpts): LinkTokenCreateRequest {
  return {
    user: { client_user_id: 'owner' }, client_name: 'Hermes', country_codes: [CountryCode.Us], language: 'en',
    hosted_link: { completion_redirect_uri: REDIRECT },
    ...(opts.mode === 'update'
      ? { access_token: opts.accessToken, ...(opts.addInvestments ? { additional_consented_products: [Products.Investments] } : {}) }
      : { products: [Products.Transactions], optional_products: [Products.Investments], transactions: { days_requested: 730 } }),
  };
}

export function createPlaidClient(config: Config): PlaidPort {
  const api = new PlaidApi(new Configuration({
    basePath: PlaidEnvironments[config.plaid.env],
    baseOptions: { timeout: 30_000, headers: { 'PLAID-CLIENT-ID': config.plaid.clientId, 'PLAID-SECRET': config.plaid.secret } },
  }));

  return {
    async transactionsSync(accessToken, cursor): Promise<SyncPage> {
      try {
        const { data } = await api.transactionsSync({ access_token: accessToken, ...(cursor ? { cursor } : {}), count: 500 });
        return {
          added: data.added.map((t) => mapTxn(t as RawTxn)), modified: data.modified.map((t) => mapTxn(t as RawTxn)),
          removed: data.removed.map((r) => ({ transactionId: r.transaction_id })), nextCursor: data.next_cursor, hasMore: data.has_more,
        };
      } catch (e) { return rethrow(e); }
    },

    async accountsGet(accessToken): Promise<PlaidAccount[]> {
      try {
        const { data } = await api.accountsGet({ access_token: accessToken });
        return data.accounts.map((a) => ({
          accountId: a.account_id, name: a.official_name || a.name, mask: a.mask ?? null, type: String(a.type), subtype: a.subtype ? String(a.subtype) : null,
          currentBalance: a.balances.current ?? null, availableBalance: a.balances.available ?? null,
        }));
      } catch (e) { return rethrow(e); }
    },

    async recurringGet(accessToken) {
      try {
        const { data } = await api.transactionsRecurringGet({ access_token: accessToken });
        return data.outflow_streams.map((s) => ({
          streamId: s.stream_id, name: s.merchant_name || s.description, frequency: String(s.frequency),
          averageAmount: s.average_amount.amount ?? 0, lastAmount: s.last_amount.amount ?? 0, lastDate: s.last_date,
          nextDate: s.predicted_next_date ?? null, isActive: s.is_active, status: String(s.status),
          category: s.personal_finance_category?.detailed ?? null, transactionIds: s.transaction_ids,
        }));
      } catch (e) { return rethrow(e); }
    },

    async investmentsHoldingsGet(accessToken): Promise<PlaidHoldings> {
      try {
        const { data } = await api.investmentsHoldingsGet({ access_token: accessToken });
        return {
          holdings: data.holdings.map((h) => ({
            accountId: h.account_id, securityId: h.security_id, quantity: h.quantity,
            price: h.institution_price, value: h.institution_value, costBasis: h.cost_basis ?? null,
          })),
          securities: data.securities.map(mapSecurity),
        };
      } catch (e) { return rethrow(e); }
    },

    async investmentsTransactionsGet(accessToken, startDate, endDate) {
      try {
        const transactions: PlaidInvestmentTxn[] = [];
        const securities: PlaidSecurity[] = [];
        let accountIds: string[] | undefined;
        let total: number | undefined;
        for (let offset = 0; ;) {
          const { data } = await api.investmentsTransactionsGet({ access_token: accessToken, start_date: startDate, end_date: endDate, options: { count: 500, offset } });
          const covered = data.accounts.map((a) => a.account_id);
          if (total !== undefined && (total !== data.total_investment_transactions
            || covered.length !== accountIds!.length || covered.some((id) => !accountIds!.includes(id)))) {
            throw new PlaidError('INCOMPLETE_INVESTMENT_TRANSACTIONS');
          }
          accountIds ??= covered;
          total ??= data.total_investment_transactions;
          for (const t of data.investment_transactions) {
            transactions.push({
              id: t.investment_transaction_id, accountId: t.account_id, securityId: t.security_id ?? null, date: t.date,
              type: String(t.type), subtype: t.subtype ? String(t.subtype) : null, quantity: t.quantity, amount: t.amount, price: t.price ?? null,
            });
          }
          securities.push(...data.securities.map(mapSecurity));
          offset += data.investment_transactions.length;
          if (offset >= total) {
            if (offset !== total || new Set(transactions.map((t) => t.id)).size !== total) throw new PlaidError('INCOMPLETE_INVESTMENT_TRANSACTIONS');
            return { accountIds, transactions, securities };
          }
          if (data.investment_transactions.length === 0) throw new PlaidError('INCOMPLETE_INVESTMENT_TRANSACTIONS');
        }
      } catch (e) { return rethrow(e); }
    },

    async createLinkToken(opts) {
      const req = buildLinkTokenRequest(opts);
      try {
        const { data } = await api.linkTokenCreate(req);
        if (!data.hosted_link_url) throw new PlaidError('NO_HOSTED_LINK_URL');
        return { linkToken: data.link_token, hostedLinkUrl: data.hosted_link_url, expiration: data.expiration };
      } catch (e) { return e instanceof PlaidError ? Promise.reject(e) : rethrow(e); }
    },

    async getLinkResult(linkToken): Promise<LinkResult> {
      try {
        const { data } = await api.linkTokenGet({ link_token: linkToken });
        return mapLinkSessions(data.link_sessions ?? []);
      } catch (e) { return rethrow(e); }
    },

    async exchangePublicToken(publicToken) {
      try {
        const { data } = await api.itemPublicTokenExchange({ public_token: publicToken });
        return { accessToken: data.access_token, itemId: data.item_id };
      } catch (e) { return rethrow(e); }
    },

    async itemRemove(accessToken) {
      try { await api.itemRemove({ access_token: accessToken }); } catch (e) { rethrow(e); }
    },
  };
}
