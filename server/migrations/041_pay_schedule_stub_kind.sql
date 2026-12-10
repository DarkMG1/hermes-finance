-- How often a job pays (null: not confirmed; Hermes proposes one from its regular stubs) and, for semimonthly and monthly, its pay
-- days of the month as a JSON array of one or two integers 1-31 (31: the last day).
ALTER TABLE jobs ADD COLUMN pay_schedule TEXT CHECK (pay_schedule IN ('weekly', 'biweekly', 'semimonthly', 'monthly'));
ALTER TABLE jobs ADD COLUMN pay_days TEXT;
-- regular: pays its period; bonus: wages in its year, pays for no days; final: the job's last check
ALTER TABLE pay_stubs ADD COLUMN kind TEXT NOT NULL DEFAULT 'regular' CHECK (kind IN ('regular', 'bonus', 'final'));
