-- Known Yucer nonstream chat usage delivery; no model execution or response store.
-- @package @atlas/service
-- @layer Domain
-- @category database
-- @author AI-Generated
-- @date 2026-12-14
CREATE OR REPLACE FUNCTION reqlog.yucer_chat_receipt_settled(v jsonb) RETURNS boolean
 LANGUAGE sql IMMUTABLE AS $$
 SELECT (jsonb_typeof(v)='object' AND v->>'billed'='true' AND length(v->>'tokenEventId')>0 AND (
   ((v->>'creditSkipReason') IN ('no_rate','failed_attempt','pre_cutover')
     AND (NOT (v ? 'creditsDeducted') OR v->'creditsDeducted'='0'::jsonb))
   OR (NOT (v ? 'creditSkipReason') AND jsonb_typeof(v->'creditsDeducted')='number'
     AND (v->>'creditsDeducted')::numeric BETWEEN 0 AND 9007199254740991
     AND trunc((v->>'creditsDeducted')::numeric)=(v->>'creditsDeducted')::numeric
     AND ((v->>'creditsDeducted')::numeric=0 OR length(v->>'usageEventId')>0))
 )) IS TRUE
$$;
CREATE TABLE IF NOT EXISTS reqlog.yucer_chat_reports (
 inference_id uuid NOT NULL,
 attempt_index smallint NOT NULL CHECK(attempt_index>=0),
 tenant_id varchar(128),
 workspace_id varchar(128) NOT NULL,
 actor_sub varchar(128) NOT NULL,
 task_id varchar(128) NOT NULL,
 logical_request_id varchar(128) NOT NULL,
 metering_request_id varchar(64) NOT NULL CHECK(metering_request_id ~ '^[a-f0-9]{64}$'),
 payload_hash varchar(64) NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 payload jsonb CHECK(payload IS NULL OR (jsonb_typeof(payload)='object' AND octet_length(payload::text)<=8192)),
 receipt jsonb,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 8),
 next_attempt_at timestamptz NOT NULL DEFAULT now(),
 delivered_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(inference_id,attempt_index),
 UNIQUE(metering_request_id,attempt_index),
 CHECK(payload IS NOT NULL OR delivered_at IS NOT NULL),
 CHECK(delivered_at IS NULL OR reqlog.yucer_chat_receipt_settled(receipt) IS TRUE)
);
CREATE INDEX IF NOT EXISTS yucer_chat_reports_pending ON reqlog.yucer_chat_reports(next_attempt_at)
 WHERE delivered_at IS NULL AND attempts<8;
CREATE INDEX IF NOT EXISTS yucer_chat_reports_undelivered ON reqlog.yucer_chat_reports(created_at)
 WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS yucer_chat_reports_retention ON reqlog.yucer_chat_reports(delivered_at)
 WHERE delivered_at IS NOT NULL AND payload IS NOT NULL;
CREATE OR REPLACE FUNCTION reqlog.guard_yucer_chat_report() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' AND (NEW.attempts<>0 OR NEW.delivered_at IS NOT NULL OR NEW.receipt IS NOT NULL OR NEW.payload IS NULL) THEN
  RAISE EXCEPTION 'yucer_chat_report_initial_state' USING ERRCODE='23514';
 ELSIF TG_OP='UPDATE' THEN
  IF (to_jsonb(NEW)-'payload'-'receipt'-'attempts'-'next_attempt_at'-'delivered_at')
     IS DISTINCT FROM (to_jsonb(OLD)-'payload'-'receipt'-'attempts'-'next_attempt_at'-'delivered_at')
     OR NEW.attempts<OLD.attempts THEN RAISE EXCEPTION 'yucer_chat_report_identity_frozen' USING ERRCODE='23514'; END IF;
  IF NEW.payload IS DISTINCT FROM OLD.payload AND (NEW.payload IS NULL AND OLD.delivered_at IS NOT NULL AND OLD.delivered_at<now()-interval '30 days') IS NOT TRUE THEN
   RAISE EXCEPTION 'yucer_chat_report_payload_frozen' USING ERRCODE='23514'; END IF;
  IF OLD.delivered_at IS NOT NULL AND (to_jsonb(NEW)-'payload') IS DISTINCT FROM (to_jsonb(OLD)-'payload') THEN
   RAISE EXCEPTION 'yucer_chat_report_receipt_frozen' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_yucer_chat_report ON reqlog.yucer_chat_reports;
CREATE TRIGGER trg_yucer_chat_report BEFORE INSERT OR UPDATE ON reqlog.yucer_chat_reports
 FOR EACH ROW EXECUTE FUNCTION reqlog.guard_yucer_chat_report();
GRANT SELECT,INSERT ON reqlog.yucer_chat_reports TO atlas_svc;
REVOKE UPDATE,DELETE ON reqlog.yucer_chat_reports FROM atlas_svc;
GRANT UPDATE(payload,receipt,attempts,next_attempt_at,delivered_at) ON reqlog.yucer_chat_reports TO atlas_svc;
ALTER TABLE reqlog.request_records ADD COLUMN IF NOT EXISTS inference_id uuid;
ALTER TABLE reqlog.request_records ADD COLUMN IF NOT EXISTS metering_request_id varchar(64);
GRANT INSERT(inference_id,metering_request_id) ON reqlog.request_records TO atlas_svc;
