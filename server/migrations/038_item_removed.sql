-- A bank the owner removed: Plaid's Item is gone, its accounts are hidden and its transactions stay.
ALTER TABLE items ADD COLUMN removed_at TEXT;
-- the accounts removal hid (not ones already hidden), so linking the same Item again shows only those
ALTER TABLE accounts ADD COLUMN hidden_by_removal INTEGER NOT NULL DEFAULT 0;
