#!/usr/bin/env bash
# Fixed AI05-D Atlas facts; no provider, billing or application action.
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
    (1, '9ff7b54055e36f711bc3060886d2f577415872e253d45c217c9151c5b8f39f77'),
    (2, '3a6302a37fc80307cec0627b58f48f64c7db11933b17c39822be16cdb3fd4461'),
    (3, 'bd9c947c4c557471959523c34b895ad374d212f306dc0e1ef0285945493739f0'),
    (4, 'd7fccd4744a0af7e95ffaed5686e8512913e6cf81476be963874e1f977bad7ba'),
    (5, '77029f0f146342b11df4c602c79856e819253fd055050697fce93c8837f0b624')
), scoped AS (
 SELECT r.* FROM reqlog.request_records r JOIN expected x USING(request_id)
 WHERE r.task_id='32d80b0b-2eba-4892-bfba-49bc938c4de3'
   AND r.tenant_id='00000000-0000-4000-a000-000000000200'::uuid
   AND r.workspace_id='00000000-0000-4000-a000-000000000210'::uuid
   AND r.product_code='yucer'
   AND r.created_at>='2026-12-12T19:00:00Z' AND r.created_at<'2026-12-13T05:10:00Z'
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
     'modelMatches',r.model_code='deepseek-v4-flash','providerMatches',r.provider_code='deepseek'
   ) ORDER BY r.created_at,r.id),'[]'::jsonb) FROM scoped r WHERE r.request_id=x.request_id) AS records,
   (SELECT coalesce(jsonb_agg(jsonb_build_object('transportAttemptId',l.transport_attempt_id,
      'state',l.state,'sequence',l.sequence,'finishedAt',l.finished_at) ORDER BY l.created_at),'[]'::jsonb)
    FROM reqlog.call_lifecycle l
    WHERE l.request_id=x.request_id AND l.task_id='32d80b0b-2eba-4892-bfba-49bc938c4de3'
      AND l.tenant_id='00000000-0000-4000-a000-000000000200'
      AND l.workspace_id='00000000-0000-4000-a000-000000000210'
      AND l.product_code='yucer' AND l.actor_sub='usr_00000000-0000-4000-a000-000000000100'
      AND l.created_at>='2026-12-12T19:00:00Z' AND l.created_at<'2026-12-13T05:10:00Z') AS lifecycles
 FROM expected x
)
SELECT jsonb_build_object('diagnostic','ai05d-atlas-fixed-requests/1','readOnly',true,
 'taskScopedRecordCount',(SELECT count(*) FROM reqlog.request_records
   WHERE task_id='32d80b0b-2eba-4892-bfba-49bc938c4de3'
     AND tenant_id='00000000-0000-4000-a000-000000000200'::uuid
     AND workspace_id='00000000-0000-4000-a000-000000000210'::uuid AND product_code='yucer'
     AND created_at>='2026-12-12T19:00:00Z' AND created_at<'2026-12-13T05:10:00Z'),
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
