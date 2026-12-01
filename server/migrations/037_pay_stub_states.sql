-- A pay stub's state income tax lines (a stub can withhold for more than one state). wages_cents: that state's taxable wages when printed.
-- pay_stubs.state and state_cents stay for older app builds: the first line's state and the lines' total.
CREATE TABLE pay_stub_states (
  stub_id TEXT NOT NULL REFERENCES pay_stubs(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  withheld_cents INTEGER NOT NULL,
  wages_cents INTEGER,
  PRIMARY KEY (stub_id, state)
);
INSERT INTO pay_stub_states (stub_id, state, withheld_cents) SELECT id, state, state_cents FROM pay_stubs WHERE state IS NOT NULL;
-- the state a job is worked in (null: where the owner lives)
ALTER TABLE jobs ADD COLUMN state TEXT;
