export type Config = {
  dbPath: string;
  apiToken: string;
  tokenKey: Buffer;
  host: string;
  port: number;
  syncIntervalMs: number;
  gitSha: string;
  tiingoApiKey: string | null;
  /** ANTHROPIC_API_KEY: unset turns receipt reading off. */
  anthropicApiKey: string | null;
  /** ANTHROPIC_MODEL: the receipt reader's model. */
  anthropicModel: string;
  /** ANTHROPIC_API_KEY_BACKUP: used automatically for the rest of a month once the main key's credit runs out. */
  anthropicBackupKey: string | null;
  /** HERMES_CHAT_MODEL: the Ask chat's model. It must accept adaptive thinking with thinking.block_binding (as claude-opus-5-5 does): every chat request sends both. */
  chatModel: string;
  /** HERMES_TITLE_MODEL: names a chat after its first answer. */
  titleModel: string;
  /** HERMES_STATE_TAX_FILE: JSON of state tax figures by year and state code, kept on the server (which states says where the owner lives). */
  stateTaxFile: string | null;
  /** HERMES_AI_MONTHLY_CAP_USD: every Claude call is refused once this calendar month's recorded spend reaches it. */
  aiMonthlyCapUsd: number;
  /** HERMES_PLAID_ITEM_LIMIT: Plaid's lifetime count of production Items; a new link past it is refused. */
  plaidItemLimit: number;
  plaid: { clientId: string; secret: string; env: 'sandbox' | 'production' };
};

export function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`missing required env ${name}`);
  return v;
}

function intInRange(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer within its allowed range`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const apiToken = required(env, 'HERMES_API_TOKEN');
  if (apiToken.length < 32) throw new Error('HERMES_API_TOKEN must be at least 32 characters');
  const tokenKey = Buffer.from(required(env, 'HERMES_TOKEN_KEY'), 'base64');
  if (tokenKey.length !== 32) throw new Error('HERMES_TOKEN_KEY must be 32 bytes, base64-encoded');
  const plaidEnv = env.PLAID_ENV ?? 'production';
  if (plaidEnv !== 'sandbox' && plaidEnv !== 'production') throw new Error('PLAID_ENV must be sandbox or production');
  return {
    dbPath: required(env, 'HERMES_DB_PATH'),
    apiToken,
    tokenKey,
    host: env.HERMES_HOST ?? '127.0.0.1',
    port: intInRange(env, 'HERMES_PORT', 5010, 0, 65535),
    syncIntervalMs: intInRange(env, 'HERMES_SYNC_INTERVAL_MS', 6 * 60 * 60 * 1000, 60000, 2147483647),
    gitSha: env.HERMES_GIT_SHA ?? 'dev',
    tiingoApiKey: env.TIINGO_API_KEY?.trim() || null,
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || null,
    anthropicModel: env.ANTHROPIC_MODEL?.trim() || 'claude-sonnet-5-5',
    anthropicBackupKey: env.ANTHROPIC_API_KEY_BACKUP?.trim() || null,
    chatModel: env.HERMES_CHAT_MODEL?.trim() || 'claude-opus-5-5',
    titleModel: env.HERMES_TITLE_MODEL?.trim() || 'claude-haiku-5-5',
    stateTaxFile: env.HERMES_STATE_TAX_FILE?.trim() || null,
    aiMonthlyCapUsd: intInRange(env, 'HERMES_AI_MONTHLY_CAP_USD', 100, 0, 1_000_000),
    plaidItemLimit: intInRange(env, 'HERMES_PLAID_ITEM_LIMIT', 10, 0, 1000),
    plaid: { clientId: required(env, 'PLAID_CLIENT_ID'), secret: required(env, 'PLAID_SECRET'), env: plaidEnv },
  };
}
