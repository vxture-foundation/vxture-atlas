-- Durable operations facts belong to Atlas; platform accounting stays remote.
CREATE TABLE IF NOT EXISTS reqlog.operations_outbox (
  reservation_id uuid PRIMARY KEY,
  execution_id uuid NOT NULL,
  cost_subject_id uuid NOT NULL,
  environment varchar(16) NOT NULL CHECK(environment IN ('stable','beta')),
  fact jsonb,
  delivered_at timestamptz,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK(fact IS NULL OR jsonb_typeof(fact)='object')
);
CREATE INDEX IF NOT EXISTS idx_operations_outbox_pending ON reqlog.operations_outbox(created_at) WHERE delivered_at IS NULL;
CREATE OR REPLACE FUNCTION reqlog.guard_operations_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR NEW.reservation_id<>OLD.reservation_id OR NEW.execution_id<>OLD.execution_id
   OR NEW.cost_subject_id<>OLD.cost_subject_id OR NEW.environment<>OLD.environment OR NEW.created_at<>OLD.created_at
   OR (OLD.fact IS NOT NULL AND NEW.fact IS DISTINCT FROM OLD.fact)
 THEN RAISE EXCEPTION 'operations attempt history is immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='reqlog.operations_outbox'::regclass AND tgname='trg_operations_outbox_history') THEN
 CREATE TRIGGER trg_operations_outbox_history BEFORE UPDATE OR DELETE ON reqlog.operations_outbox FOR EACH ROW EXECUTE FUNCTION reqlog.guard_operations_outbox();
 END IF;
END $$;
GRANT SELECT,INSERT ON reqlog.operations_outbox TO atlas_svc;
REVOKE UPDATE,DELETE ON reqlog.operations_outbox FROM atlas_svc;
GRANT UPDATE(fact,delivered_at,lease_until,updated_at) ON reqlog.operations_outbox TO atlas_svc;
