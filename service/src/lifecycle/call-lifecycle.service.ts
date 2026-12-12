/** Scoped lifecycle facts contain no model or business content.
 * @package @atlas/service
 * @layer Domain
 * @category service
 */
import { Injectable, Optional, Inject } from "@nestjs/common";
import { prisma, type AtlasPrismaClient } from "../prisma";
import type { S2sAuthContext } from "../runtime/guards/s2s-auth.guard";
import { ModelRuntimeException } from "../runtime/runtime.errors";
import { isUuid } from "../uuid";

export const CALL_PHASES = ["received", "provider_dispatch", "adapter_fetch_started", "provider_returned", "provider_failed", "aborted"] as const;
export interface CallIdentity { transportAttemptId: string; requestId: string; taskId: string; tenantId: string; workspaceId: string; productCode: string; actorSub: string }
export type CallPhase = (typeof CALL_PHASES)[number];
export interface CallLifecycleEvent { sequence: number; phase: CallPhase; at: string; providerAttempt?: number; modelCode?: string; providerCode?: string }
export interface CallLifecycle { transportAttemptId: string; requestId: string; taskId: string; state: string; sequence: number; events: CallLifecycleEvent[]; createdAt: Date; finishedAt: Date | null; remoteStopAcknowledged: "unknown" }
@Injectable()
export class CallLifecycleService {
  constructor(@Optional() @Inject("CALL_LIFECYCLE_DB") private readonly db: Pick<AtlasPrismaClient, "$queryRawUnsafe"> = prisma) {}
  /** Claims, not header/body tenancy, determine the readable scope. */
  identity(auth: S2sAuthContext | undefined, taskId: unknown, requestId: unknown, transportAttemptId: unknown): CallIdentity {
    if (auth?.mode !== "obo" || !auth.tenantId || !auth.workspaceId || !auth.userId || auth.operations) throw new ModelRuntimeException(403,"CALL_LIFECYCLE_DENIED","Call lifecycle scope denied");
    if (typeof taskId !== "string" || !/^[a-zA-Z0-9:_-]{1,128}$/.test(taskId) || typeof requestId !== "string" || !/^[a-f0-9]{64}$/.test(requestId) || typeof transportAttemptId !== "string" || !isUuid(transportAttemptId)) throw new ModelRuntimeException(400,"CALL_LIFECYCLE_INVALID","Call lifecycle identity invalid");
    return { taskId, requestId, transportAttemptId, tenantId: auth.tenantId, workspaceId: auth.workspaceId, productCode: auth.callerProductCode, actorSub: auth.userId };
  }
  private async query<T = unknown>(sql: string, ...values: string[]): Promise<T> {
    try { return await this.db.$queryRawUnsafe<T>(sql, ...values); }
    catch { throw new ModelRuntimeException(503, "CALL_LIFECYCLE_UNAVAILABLE", "Call observation is unavailable"); }
  }
  private values(i: CallIdentity): string[] { return [i.transportAttemptId, i.requestId, i.taskId, i.tenantId, i.workspaceId, i.productCode, i.actorSub]; }
  /** An attempt ID cannot be replayed, even by the same owner: unknown outcomes require reading it. */
  async open(i: CallIdentity): Promise<void> {
    await this.query("SELECT reqlog.expire_call_lifecycle_events()::text");
    const rows = await this.query<{ transport_attempt_id: string }[]>(`INSERT INTO reqlog.call_lifecycle(transport_attempt_id,request_id,task_id,tenant_id,workspace_id,product_code,actor_sub) VALUES($1::uuid,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING transport_attempt_id`, ...this.values(i));
    if (rows.length !== 1) throw new ModelRuntimeException(409,"CALL_LIFECYCLE_ATTEMPT_USED","Read the existing call attempt");
    await this.event(i, "received");
  }
  /** Fixed phase and bounded route metadata only, with a monotonic sequence. */
  async event(i: CallIdentity, phase: CallPhase, providerAttempt?: number, modelCode?: string, providerCode?: string): Promise<void> {
    if (!CALL_PHASES.includes(phase) || providerAttempt !== undefined && (!Number.isSafeInteger(providerAttempt) || providerAttempt < 0 || providerAttempt > 63) ||
      [modelCode, providerCode].some(v => v !== undefined && !/^[a-zA-Z0-9_.:-]{1,128}$/.test(v))) throw new ModelRuntimeException(400,"CALL_LIFECYCLE_INVALID","Call lifecycle event invalid");
    const event = JSON.stringify({ phase, ...(providerAttempt === undefined ? {} : { providerAttempt }), ...(modelCode ? { modelCode } : {}), ...(providerCode ? { providerCode } : {}) });
    await this.query(`UPDATE reqlog.call_lifecycle SET sequence=sequence+1,events=(SELECT coalesce(jsonb_agg(e ORDER BY n),'[]'::jsonb) FROM jsonb_array_elements(events || ($8::jsonb || jsonb_build_object('sequence',sequence+1,'at',now()))) WITH ORDINALITY x(e,n) WHERE n>greatest(0,jsonb_array_length(events)+1-128)) WHERE transport_attempt_id=$1::uuid AND request_id=$2 AND task_id=$3 AND tenant_id=$4 AND workspace_id=$5 AND product_code=$6 AND actor_sub=$7 AND state='running' RETURNING sequence`, ...this.values(i), event);
  }
  /** Settling never claims that a remote supplier acknowledged the stop. */
  async close(i: CallIdentity, state: "succeeded" | "failed" | "aborted"): Promise<void> {
    await this.query(`UPDATE reqlog.call_lifecycle SET state=$8,finished_at=now() WHERE transport_attempt_id=$1::uuid AND request_id=$2 AND task_id=$3 AND tenant_id=$4 AND workspace_id=$5 AND product_code=$6 AND actor_sub=$7 AND state='running' RETURNING state`, ...this.values(i), state);
  }
  /** The same OBO owner may read only the one fully specified attempt. */
  async read(i: CallIdentity): Promise<CallLifecycle> {
    const rows = await this.query<CallLifecycle[]>(`SELECT transport_attempt_id AS "transportAttemptId",request_id AS "requestId",task_id AS "taskId",state,sequence,events,created_at AS "createdAt",finished_at AS "finishedAt" FROM reqlog.call_lifecycle WHERE transport_attempt_id=$1::uuid AND request_id=$2 AND task_id=$3 AND tenant_id=$4 AND workspace_id=$5 AND product_code=$6 AND actor_sub=$7`, ...this.values(i));
    if (!rows[0]) throw new ModelRuntimeException(404,"CALL_LIFECYCLE_NOT_FOUND","Call lifecycle unavailable");
    return { ...rows[0], remoteStopAcknowledged: "unknown" };
  }
}
