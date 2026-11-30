-- A bank the owner removed: Plaid's Item is gone, its accounts are hidden and its transactions stay.
ALTER TABLE items ADD COLUMN removed_at TEXT;
