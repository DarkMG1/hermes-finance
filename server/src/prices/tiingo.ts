import { z } from 'zod';
import { tiingoTicker } from '../prices.ts';
import { PriceError, type DailyPrice, type PricePort } from './port.ts';

const Row = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T|$)/), close: z.number().positive(), splitFactor: z.number().positive().optional(),
});

export function createTiingoClient(apiKey: string): PricePort {
  return {
    async dailyPrices(ticker, from, to): Promise<DailyPrice[]> {
      const url = `https://api.tiingo.com/tiingo/daily/${encodeURIComponent(tiingoTicker(ticker))}/prices?startDate=${from}&endDate=${to}`;
      const res = await fetch(url, { headers: { Authorization: `Token ${apiKey}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000) });
      if (res.status === 404 || res.status === 400) throw new PriceError('NOT_FOUND');
      if (!res.ok) throw new PriceError(`HTTP_${res.status}`);
      const rows: unknown = await res.json();
      if (!Array.isArray(rows)) throw new PriceError('NOT_FOUND');
      // a malformed or out-of-range row is dropped, never stored
      return rows.flatMap((raw) => {
        const r = Row.safeParse(raw);
        const date = r.success ? r.data.date.slice(0, 10) : '';
        return r.success && date >= from && date <= to ? [{ date, close: r.data.close, splitFactor: r.data.splitFactor ?? 1 }] : [];
      });
    },
  };
}
