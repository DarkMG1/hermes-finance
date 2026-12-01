-- Where an investment transaction came from: NULL is Plaid; 'broker' a broker activity report import (only rows Plaid's history doesn't cover).
-- settle_date: an imported row's settle date, the day Plaid dates that trade.
ALTER TABLE investment_transactions ADD COLUMN source TEXT;
ALTER TABLE investment_transactions ADD COLUMN settle_date TEXT;
-- an entered lot for the shares of one imported "received" row (no cost in the report)
ALTER TABLE lot_entries ADD COLUMN received_id TEXT;
-- Plaid rows that already stand for an imported row a trim dropped: each covers one
CREATE TABLE import_matches (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE);
