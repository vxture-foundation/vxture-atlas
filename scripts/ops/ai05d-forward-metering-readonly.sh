#!/usr/bin/env bash
# Fixed AI05-D new-task Atlas facts; no provider, billing or application action.
# @package @atlas/service
# @layer Infrastructure
# @category diagnostic
# @author AI-Generated
# @date 2026-12-12
set -euo pipefail

# --- Fixed query ------------------------------------------------------------
readonly_query() {
cat <<'AI05D_SQL'
BEGIN READ ONLY;
SET LOCAL statement_timeout='15000ms';
SET LOCAL lock_timeout='1000ms';
SELECT current_user='atlas_svc' AND current_setting('transaction_read_only')='on' AS readonly_role_ok \gset
\if :readonly_role_ok
WITH expected(ordinal,request_id) AS (VALUES
    (1, '1735f1d95d59a23dc98236ea068d429f07c4284d14275eb834404fb4f1139d8e'),
    (2, '6bc84377ef0b9cab9158acb9a51472e9066ec90f53b66acb6c0a61b50cfd3432')
), scoped AS (
 SELECT r.* FROM reqlog.request_records r JOIN expected x USING(request_id)
 WHERE r.task_id='a9ff5773-ba6b-4960-9f9e-b55207a78e52'
   AND r.tenant_id='00000000-0000-4000-a000-000000000200'::uuid
   AND r.workspace_id='00000000-0000-4000-a000-000000000210'::uuid
   AND r.product_code='yucer'
   AND r.created_at>='2026-12-14T03:20:00Z' AND r.created_at<'2026-12-14T03:40:00Z'
), facts AS (
 SELECT x.ordinal,x.request_id,
   (SELECT count(*) FROM scoped r WHERE r.request_id=x.request_id)::int AS row_count,
   (SELECT coalesce(jsonb_agg(jsonb_build_object(
     'status',CASE WHEN r.status IN ('success','error','timeout') THEN r.status ELSE 'unknown' END,
     'attemptIndex',r.attempt_index,
     'usageSource',CASE WHEN r.usage_source IN ('reported','partial','absent') THEN r.usage_source ELSE 'unknown' END,
     'input',r.input_tokens::text,'output',r.output_tokens::text,'total',r.total_tokens::text,
     'cacheRead',r.cached_input_tokens::text,'cacheWrite',r.cache_write_input_tokens::text,
     'billedAmount',r.billed_amount::text,'billingReceiptPresent',r.usage_event_id IS NOT NULL,
     'cancelledBy',CASE WHEN r.cancelled_by IN ('client','deadline') THEN r.cancelled_by ELSE NULL END,
     'startedAt',r.started_at,'createdAt',r.created_at,
     'model',CASE WHEN r.model_code ~ '^[A-Za-z0-9_.:-]{1,128}$' THEN r.model_code ELSE 'redacted' END,
     'provider',CASE WHEN r.provider_code ~ '^[A-Za-z0-9_.:-]{1,128}$' THEN r.provider_code ELSE 'redacted' END,
     'maxTokens',r.max_tokens,'streamed',r.streamed,
     'usageType',CASE WHEN r.usage_type IN ('normal','retry','test') THEN r.usage_type ELSE 'unknown' END
   ) ORDER BY r.created_at,r.id),'[]'::jsonb) FROM scoped r WHERE r.request_id=x.request_id) AS records,
   (SELECT coalesce(jsonb_agg(jsonb_build_object('transportAttemptId',l.transport_attempt_id,
      'state',l.state,'sequence',l.sequence,'finishedAt',l.finished_at) ORDER BY l.created_at),'[]'::jsonb)
    FROM reqlog.call_lifecycle l
    WHERE l.request_id=x.request_id AND l.task_id='a9ff5773-ba6b-4960-9f9e-b55207a78e52'
      AND l.tenant_id='00000000-0000-4000-a000-000000000200'
      AND l.workspace_id='00000000-0000-4000-a000-000000000210'
      AND l.product_code='yucer' AND l.actor_sub='usr_00000000-0000-4000-a000-000000000100'
      AND l.created_at>='2026-12-14T03:20:00Z' AND l.created_at<'2026-12-14T03:40:00Z') AS lifecycles
 FROM expected x
)
SELECT jsonb_build_object('diagnostic','ai05d-atlas-forward-requests/1','readOnly',true,
 'taskScopedRecordCount',(SELECT count(*) FROM reqlog.request_records
   WHERE task_id='a9ff5773-ba6b-4960-9f9e-b55207a78e52'
     AND tenant_id='00000000-0000-4000-a000-000000000200'::uuid
     AND workspace_id='00000000-0000-4000-a000-000000000210'::uuid AND product_code='yucer'
     AND created_at>='2026-12-14T03:20:00Z' AND created_at<'2026-12-14T03:40:00Z'),
 'requests',jsonb_agg(jsonb_build_object('ordinal',ordinal,'requestId',request_id,
   'rowCount',row_count,'records',records,'lifecycles',lifecycles) ORDER BY ordinal)) FROM facts;
\else
SELECT 1/0;
\endif
ROLLBACK;
AI05D_SQL
}

# --- Read-only execution ----------------------------------------------------
if [ "$#" -eq 1 ] && [ "$1" = --print-sql ]; then readonly_query; exit 0; fi
if [ "$#" -ne 0 ]; then echo AI05D_ARGUMENT_REFUSED >&2; exit 2; fi
# The existing database container and service role are used without credentials
# crossing the host/runner boundary. Authentication failure refuses the query;
# never fall back to postgres, change pg_hba, or create a new role.
if ! result="$(readonly_query | timeout --kill-after=5s 40s docker exec -i --user postgres \
  --env 'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=1000' \
  vx-atlas-postgres-db-prod sh -c '
    set +x
    test -n "${POSTGRES_DB:-}" || exit 2
    exec psql --username=atlas_svc --dbname="$POSTGRES_DB" --no-password -X -v ON_ERROR_STOP=1 -q -A -t
  ' 2>/dev/null)"; then echo AI05D_QUERY_REFUSED >&2; exit 1; fi
printf '%s\n' "$result"
