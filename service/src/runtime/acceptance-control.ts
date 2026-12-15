/**
 * Expiring faults for four fixed, owner-scoped usage acceptance requests only.
 * @package @atlas/service
 * @layer Domain
 * @category acceptance
 * @author AI-Generated
 * @date 2026-12-15
 */
import type { S2sAuthContext } from "./guards/s2s-auth.guard";
import { createHash } from "node:crypto";
import type { ChatRequest, ProviderChatResponse } from "../types/runtime.types";
import type { UpstreamUsageSnapshot } from "../providers/upstream-failure";
import { prisma, type AtlasPrismaClient } from "../prisma";
import { ModelRuntimeException } from "./runtime.errors";
import { metricsRegistry } from "./metrics.registry";
import { ACCEPTANCE_CASES, ACCEPTANCE_PLAN, ACCEPTANCE_SCOPE, acceptanceAllowed, acceptanceBudget, acceptanceIdentity, acceptanceInput, type AcceptanceCase } from "./acceptance-plan";

const refused = () => new ModelRuntimeException(502, "INFERENCE_RESULT_UNKNOWN", "Fixed acceptance request refused");

function ownerScope(auth: S2sAuthContext | undefined): boolean {
  return !!auth && auth.mode === "obo" && auth.callerProductCode === "yucer" && !auth.operations &&
    auth.tenantId === ACCEPTANCE_SCOPE.tenantId && auth.workspaceId === ACCEPTANCE_SCOPE.workspaceId && auth.userId === ACCEPTANCE_SCOPE.actorSub;
}

export function readAcceptancePlan(auth: S2sAuthContext | undefined, now = Date.now()) {
  if (!ownerScope(auth)) throw new ModelRuntimeException(404, "CALL_LIFECYCLE_NOT_FOUND", "Acceptance plan unavailable");
  return { plan: ACCEPTANCE_PLAN, active: acceptanceAllowed(ACCEPTANCE_SCOPE, now), cases: ACCEPTANCE_CASES, budget: acceptanceBudget(), evidence: "controlled-production-faults-not-natural-vendor-failures" };
}

export function controlledAcceptanceCase(request: Pick<ChatRequest, "requestId" | "taskId">, auth: S2sAuthContext | undefined, now = Date.now()): AcceptanceCase | null {
  if (request.taskId !== ACCEPTANCE_SCOPE.taskId) return null;
  const value = ACCEPTANCE_CASES.find(item => acceptanceIdentity(item).logicalCallId === request.requestId);
  if (!value) return null;
  if (!ownerScope(auth) || !acceptanceAllowed(ACCEPTANCE_SCOPE, now)) throw refused();
  return value;
}

/** The existing lifecycle tombstone bounds actual inferences across replicas. */
export async function guardAcceptanceAttempt(request: ChatRequest, auth: S2sAuthContext | undefined, transportAttemptId?: string,
  db: Pick<AtlasPrismaClient, "$queryRawUnsafe"> = prisma, now = Date.now()): Promise<void> {
  const value = controlledAcceptanceCase(request, auth, now);
  if (!value) return;
  const expected = acceptanceInput(value);
  if (!transportAttemptId || request.modelCode !== undefined || request.tools !== undefined || request.toolChoice !== undefined ||
    request.endpointCode !== expected.endpointCode || request.thinking !== "off" ||
    !Number.isSafeInteger(request.maxTokens) || request.maxTokens! <= 0 || request.maxTokens! > 64 ||
    !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs! <= 0 || request.timeoutMs! > 30_000 ||
    JSON.stringify(request.messages) !== JSON.stringify(expected.messages)) throw refused();
  const [row] = await db.$queryRawUnsafe<{ other_attempts: number }[]>(`SELECT count(*)::int other_attempts FROM reqlog.call_lifecycle
    WHERE task_id=$1 AND request_id=$2 AND tenant_id=$3 AND workspace_id=$4 AND product_code='yucer'
      AND actor_sub=$5 AND transport_attempt_id<>$6::uuid`, request.taskId, request.requestId,
    ACCEPTANCE_SCOPE.tenantId, ACCEPTANCE_SCOPE.workspaceId, ACCEPTANCE_SCOPE.actorSub, transportAttemptId);
  if (!row || row.other_attempts !== 0) throw refused();
}

/** Freeze the route's actual candidates without editing the global route. */
export function guardAcceptanceCandidates(request: ChatRequest, auth: S2sAuthContext | undefined, models: readonly { model: { modelCode: string; provider: string } }[], now = Date.now()): void {
  const value = controlledAcceptanceCase(request, auth, now);
  if (!value) return;
  const expected = value === "fallback" ? ["doubao-seed-2-0-lite-260428", "deepseek-v4-flash"] : ["deepseek-v4-flash"];
  const providers = value === "fallback" ? ["doubao", "deepseek"] : ["deepseek"];
  if (JSON.stringify(models.map(item => item.model.modelCode)) !== JSON.stringify(expected) ||
    JSON.stringify(models.map(item => item.model.provider)) !== JSON.stringify(providers)) throw refused();
}

/** Preserve the vendor receipt; deliberately fail the normalized handoff after input only. */
export function controlledPartialUsage(response: ProviderChatResponse): UpstreamUsageSnapshot {
  const actual = response.upstream?.rawUsage?.["prompt_tokens"];
  if (response.usageReported === false || !Number.isSafeInteger(actual) || (actual as number) < 0 || actual !== response.promptTokens) throw refused();
  return { promptTokens: actual as number };
}

export function dropFirstAcceptanceReceipt(row: { attempts?: number; task_id?: string; logical_request_id?: string; tenant_id?: string | null; workspace_id?: string; actor_sub?: string }, now = Date.now()): boolean {
  return row.attempts === 1 && row.task_id === ACCEPTANCE_SCOPE.taskId &&
    row.logical_request_id === acceptanceIdentity("receipt-loss").logicalCallId &&
    acceptanceAllowed({ tenantId: row.tenant_id ?? "", workspaceId: row.workspace_id ?? "", actorSub: row.actor_sub ?? "" }, now);
}

/** Same-owner metadata only; no prompts, responses, keys, URLs or raw vendor body. */
export async function acceptanceReadback(auth: S2sAuthContext | undefined, db: Pick<AtlasPrismaClient, "$queryRawUnsafe"> = prisma, now = Date.now()) {
  const plan = readAcceptancePlan(auth, now);
  const expected = ACCEPTANCE_CASES.map((value, ordinal) => ({ ordinal, value, logical: acceptanceIdentity(value).logicalCallId }));
  const facts = await db.$queryRawUnsafe<{ fact: unknown }[]>(`WITH expected AS (
    SELECT * FROM jsonb_to_recordset($5::jsonb) AS x(ordinal int,value text,logical text)
  ) SELECT jsonb_build_object('case',x.value,'logicalCallId',x.logical,
    'records',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'inferenceId',r.inference_id,'meteringRequestId',r.metering_request_id,'attemptIndex',r.attempt_index,
      'status',r.status,'usageSource',r.usage_source,'input',r.input_tokens::text,'output',r.output_tokens::text,
      'total',r.total_tokens::text,'cacheRead',r.cached_input_tokens::text,'cacheWrite',r.cache_write_input_tokens::text,
      'vendorInput',CASE WHEN jsonb_typeof(r.upstream_usage->'prompt_tokens')='number' THEN r.upstream_usage->'prompt_tokens' ELSE NULL END,
      'vendorOutput',CASE WHEN jsonb_typeof(r.upstream_usage->'completion_tokens')='number' THEN r.upstream_usage->'completion_tokens' ELSE NULL END,
      'vendorTotal',CASE WHEN jsonb_typeof(r.upstream_usage->'total_tokens')='number' THEN r.upstream_usage->'total_tokens' ELSE NULL END,
      'vendorCacheRead',CASE
        WHEN jsonb_typeof(r.upstream_usage->'prompt_tokens_details'->'cached_tokens')='number' THEN r.upstream_usage->'prompt_tokens_details'->'cached_tokens'
        WHEN jsonb_typeof(r.upstream_usage->'prompt_cache_hit_tokens')='number' THEN r.upstream_usage->'prompt_cache_hit_tokens' ELSE NULL END,
      'model',r.model_code,'provider',r.provider_code,'maxTokens',r.max_tokens,
      'startedAt',r.started_at,'createdAt',r.created_at) ORDER BY r.attempt_index,r.created_at)
      FROM (SELECT * FROM reqlog.request_records WHERE task_id=$4 AND request_id=x.logical
        AND tenant_id=$1::uuid AND workspace_id=$2::uuid AND product_code='yucer' ORDER BY created_at LIMIT 20) r),'[]'::jsonb),
    'reports',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'inferenceId',o.inference_id,'meteringRequestId',o.metering_request_id,'attemptIndex',o.attempt_index,
      'payloadHash',o.payload_hash,'attempts',o.attempts,'deliveredAt',o.delivered_at,'createdAt',o.created_at,
      'tokenEventId',o.receipt->>'tokenEventId',
      'tokens',jsonb_build_object('input',o.payload->'tokens'->>'input','output',o.payload->'tokens'->>'output',
        'cacheRead',o.payload->'tokens'->>'cacheRead','cacheWrite',o.payload->'tokens'->>'cacheWrite'),
      'outcome',o.payload->>'outcome')
      ORDER BY o.attempt_index,o.created_at)
      FROM (SELECT * FROM reqlog.yucer_chat_reports WHERE task_id=$4 AND logical_request_id=x.logical
        AND tenant_id=$1::text AND workspace_id=$2::text AND actor_sub=$3 ORDER BY created_at LIMIT 20) o),'[]'::jsonb),
    'lifecycles',coalesce((SELECT jsonb_agg(jsonb_build_object('transportAttemptId',l.transport_attempt_id,
      'state',l.state,'sequence',l.sequence,'events',l.events,'createdAt',l.created_at,'finishedAt',l.finished_at) ORDER BY l.created_at)
      FROM (SELECT * FROM reqlog.call_lifecycle WHERE task_id=$4 AND request_id=x.logical
        AND tenant_id=$1::text AND workspace_id=$2::text AND actor_sub=$3 AND product_code='yucer'
        ORDER BY created_at LIMIT 20) l),'[]'::jsonb)) fact
    FROM expected x ORDER BY x.ordinal`, ACCEPTANCE_SCOPE.tenantId, ACCEPTANCE_SCOPE.workspaceId,
    ACCEPTANCE_SCOPE.actorSub, ACCEPTANCE_SCOPE.taskId, JSON.stringify(expected));
  const owned = facts.map(row => {
    const fact = row.fact as { logicalCallId: string; records: { inferenceId: string; meteringRequestId: string }[] };
    return { ...fact, records: fact.records.filter(record => {
      const expectedKey = createHash("sha256").update(JSON.stringify(["atlas:yucer:chat:1", ACCEPTANCE_SCOPE.tenantId,
        ACCEPTANCE_SCOPE.workspaceId, ACCEPTANCE_SCOPE.actorSub, ACCEPTANCE_SCOPE.taskId, fact.logicalCallId, record.inferenceId])).digest("hex");
      return record.meteringRequestId === expectedKey;
    }) };
  });
  return { ...plan, facts: owned, controlledFaults: await metricsRegistry.acceptanceFaults(), perCaseLimit: 20 };
}
