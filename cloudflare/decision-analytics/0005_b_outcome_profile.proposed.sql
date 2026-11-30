-- UNAPPLIED. Existing Stats D1 only, after 0002 + 0003. No legacy backfill.
CREATE TABLE outcome_conditional_documents (
  slot_id TEXT PRIMARY KEY NOT NULL REFERENCES outcome_public_slots(slot_id) ON DELETE RESTRICT,
  statement_hash TEXT NOT NULL UNIQUE CHECK(length(statement_hash)=64),
  statement TEXT NOT NULL CHECK(json_valid(statement)),
  signature TEXT NOT NULL,
  basis_pointer_statement TEXT NOT NULL CHECK(json_valid(basis_pointer_statement)),
  basis_pointer_signature TEXT NOT NULL
);
CREATE TRIGGER outcome_conditional_documents_immutable BEFORE UPDATE ON outcome_conditional_documents
BEGIN SELECT RAISE(ABORT,'outcome_conditional_document_immutable'); END;
CREATE TRIGGER outcome_conditional_documents_permanent BEFORE DELETE ON outcome_conditional_documents
BEGIN SELECT RAISE(ABORT,'outcome_conditional_document_permanent'); END;
-- Protect even an older writer or a rolled-back Worker after event_ids expires.
-- The initial relational transaction reserves event_ids BEFORE raw_admitted=1.
CREATE TRIGGER outcome_reserved_event_id BEFORE INSERT ON event_ids
WHEN EXISTS (SELECT 1 FROM outcome_effects e JOIN outcome_facts f ON f.report_id=e.report_id
  JOIN outcome_conditional_documents d ON d.slot_id=f.slot_id WHERE e.report_id=NEW.id AND e.raw_admitted=1)
BEGIN SELECT RAISE(ABORT,'outcome_reserved_event_id'); END;
