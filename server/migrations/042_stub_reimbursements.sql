-- the part of other_pay_cents that repaid expenses (null: not stated; saved before 2.5.0)
ALTER TABLE pay_stubs ADD COLUMN reimbursement_cents INTEGER;
-- who reimburses this job's expenses through payroll: a person from IOUs (people are archived, never deleted)
ALTER TABLE jobs ADD COLUMN reimburser_person_id TEXT REFERENCES people(id);
