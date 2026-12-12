-- Safe, scoped lifecycle metadata for explicitly tracked non-streaming calls.
CREATE TABLE IF NOT EXISTS reqlog.call_lifecycle (
 transport_attempt_id uuid PRIMARY KEY,
 request_id varchar(64) NOT NULL CHECK(request_id ~ '^[a-f0-9]{64}$'),
 task_id varchar(128) NOT NULL,
 tenant_id varchar(128) NOT NULL,
 workspace_id varchar(128) NOT NULL,
 product_code varchar(64) NOT NULL,
 actor_sub varchar(128) NOT NULL,
 state varchar(16) NOT NULL DEFAULT 'running' CHECK(state IN ('running','succeeded','failed','aborted')),
 events jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(events)='array' AND jsonb_array_length(events)<=128 AND octet_length(events::text)<=65536),
 sequence integer NOT NULL DEFAULT 0 CHECK(sequence>=0),
 created_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz,
 CHECK((state='running' AND finished_at IS NULL) OR (state<>'running' AND finished_at IS NOT NULL))
);
CREATE OR REPLACE FUNCTION reqlog.guard_call_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' AND current_user='atlas_svc' AND (NEW.state<>'running' OR NEW.sequence<>0
  OR NEW.events<>'[]'::jsonb OR NEW.finished_at IS NOT NULL)
 THEN RAISE EXCEPTION 'call_lifecycle_initial_state' USING ERRCODE='23514'; END IF;
 -- Only the owner-run fixed retention function may erase old event metadata.
 -- Scope, control tombstone, sequence and original terminal dates stay frozen.
 IF TG_OP='UPDATE' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
   AND OLD.state IN ('succeeded','failed','aborted') AND OLD.finished_at<now()-interval '30 days'
   AND NEW.events='[]'::jsonb AND (to_jsonb(NEW)-'events')=(to_jsonb(OLD)-'events') THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND (OLD.state<>'running' OR
 (NEW.transport_attempt_id,NEW.request_id,NEW.task_id,NEW.tenant_id,NEW.workspace_id,NEW.product_code,NEW.actor_sub,NEW.created_at)
 IS DISTINCT FROM (OLD.transport_attempt_id,OLD.request_id,OLD.task_id,OLD.tenant_id,OLD.workspace_id,OLD.product_code,OLD.actor_sub,OLD.created_at)
 OR NEW.sequence<OLD.sequence) THEN RAISE EXCEPTION 'call_lifecycle_frozen' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_call_lifecycle ON reqlog.call_lifecycle;
CREATE TRIGGER trg_call_lifecycle BEFORE INSERT OR UPDATE ON reqlog.call_lifecycle FOR EACH ROW EXECUTE FUNCTION reqlog.guard_call_lifecycle();
GRANT SELECT,INSERT ON reqlog.call_lifecycle TO atlas_svc;
REVOKE UPDATE,DELETE ON reqlog.call_lifecycle FROM atlas_svc;
GRANT UPDATE(state,events,sequence,finished_at) ON reqlog.call_lifecycle TO atlas_svc;

-- Reclaim at most 100 eligible event arrays when the next tracked run opens.
-- Keep the opaque identity/state tombstone to preserve same-key recovery.
CREATE INDEX IF NOT EXISTS call_lifecycle_event_retention ON reqlog.call_lifecycle(finished_at)
 WHERE state IN ('succeeded','failed','aborted') AND events<>'[]'::jsonb;
CREATE OR REPLACE FUNCTION reqlog.expire_call_lifecycle_events() RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 UPDATE reqlog.call_lifecycle SET events='[]'::jsonb WHERE ctid IN
  (SELECT ctid FROM reqlog.call_lifecycle WHERE state IN ('succeeded','failed','aborted')
   AND finished_at<now()-interval '30 days' AND events<>'[]'::jsonb
   ORDER BY finished_at LIMIT 100 FOR UPDATE SKIP LOCKED);
END $$;
REVOKE ALL ON FUNCTION reqlog.expire_call_lifecycle_events() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reqlog.expire_call_lifecycle_events() TO atlas_svc;
