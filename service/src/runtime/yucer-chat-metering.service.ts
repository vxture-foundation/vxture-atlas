/**
 * Preserve measured Yucer chat facts; delivery retries never invoke a model.
 * @package @atlas/service
 * @layer Domain
 * @category metering
 * @author AI-Generated
 * @date 2026-12-14
 */
import { Inject, Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { prisma, type AtlasPrismaClient } from "../prisma";
import { PlatformEntitlementClient, type TokenReport, type TokenReportOutcome } from "../platform/platform-entitlement.client";
import type { S2sAuthContext } from "./guards/s2s-auth.guard";
import { metricsRegistry } from "./metrics.registry";
import { ProviderHttpError, ProviderCapabilityNotImplementedError } from "../providers/base.provider";
import { UpstreamCallFailure } from "../providers/upstream-failure";
import { dropFirstAcceptanceReceipt } from "./acceptance-control";

type StoredReport = Omit<TokenReport, "occurredAt"> & { occurredAt: string };
interface Scope {
  inferenceId: string;
  meteringRequestId: string;
  tenantId: string | null;
  workspaceId: string;
  actorSub: string;
  taskId: string;
  logicalRequestId: string;
}
interface PendingReport {
  inference_id: string;
  attempt_index: number;
  payload: StoredReport | null;
  receipt: TokenReportOutcome | null;
  delivered_at: Date | null;
  attempts?: number;
  task_id?: string;
  logical_request_id?: string;
  tenant_id?: string | null;
  workspace_id?: string;
  actor_sub?: string;
}
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const pending: TokenReportOutcome = { billed: false, notBilledBecause: "failed" };

/** An unknown deduction is never treated as a measured zero. */
export function tokenReceiptSettled(receipt: TokenReportOutcome): boolean {
  if (!receipt.billed || !receipt.tokenEventId) return false;
  const amount = receipt.creditsDeducted;
  if (receipt.creditSkipReason) return amount === undefined || amount === 0;
  return Number.isSafeInteger(amount) && amount! >= 0 && (amount === 0 || !!receipt.usageEventId);
}

@Injectable()
export class YucerChatMeteringService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(YucerChatMeteringService.name);
  private readonly scopes = new WeakMap<object, Scope>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private flushing = false;

  constructor(
    @Inject(PlatformEntitlementClient) private readonly platform: PlatformEntitlementClient,
    @Optional() @Inject("YUCER_CHAT_METERING_DB") private readonly db: Pick<AtlasPrismaClient, "$queryRawUnsafe"> = prisma,
  ) {}

  /** One inbound chat gets a distinct physical identity, never a replayed logical key. */
  async run<T>(request: { taskId?: string; requestId?: string }, auth: S2sAuthContext | undefined, call: () => Promise<T>): Promise<T> {
    if (auth?.callerProductCode !== "yucer" || auth.operations || !auth.workspaceId) return call();
    const actorSub = auth.mode === "obo" ? auth.userId : "service:yucer";
    if (!actorSub || !request.taskId) return call(); // Existing validation refuses incomplete identity.
    const inferenceId = randomUUID();
    const logicalRequestId = request.requestId?.trim() || randomUUID();
    request.requestId = logicalRequestId;
    const scope: Scope = {
      inferenceId, tenantId: auth.tenantId ?? null, workspaceId: auth.workspaceId, actorSub,
      taskId: request.taskId, logicalRequestId,
      meteringRequestId: digest(["atlas:yucer:chat:1", auth.tenantId ?? null, auth.workspaceId, actorSub, request.taskId, logicalRequestId, inferenceId]),
    };
    this.scopes.set(request, scope);
    // No auxiliary terminal write can replace a known successful answer.
    try { return await call(); }
    finally { this.scopes.delete(request); }
  }

  metadata(request: object): { inferenceId?: string; meteringRequestId?: string } {
    const scope = this.scopes.get(request);
    return scope ? { inferenceId: scope.inferenceId, meteringRequestId: scope.meteringRequestId } : {};
  }

  unknownSupplierOutcome(request: object, error: unknown): boolean {
    return this.scopes.has(request) && !(error instanceof ProviderHttpError || error instanceof UpstreamCallFailure ||
      error instanceof ProviderCapabilityNotImplementedError);
  }

  /** Persist only measured usage, not prompts, responses, tokens or credentials. */
  async report(request: object, report: TokenReport): Promise<TokenReportOutcome> {
    const scope = this.scopes.get(request);
    if (!scope) return this.platform.reportTokens(report);
    if (report.workspaceId !== scope.workspaceId || report.callerProductCode !== "yucer") {
      this.failure("scope"); return pending;
    }
    const stored: StoredReport = { ...report, requestId: scope.meteringRequestId, attemptIndex: report.attemptIndex ?? 0, occurredAt: report.occurredAt.toISOString() };
    let rows: PendingReport[];
    try {
      rows = await this.db.$queryRawUnsafe<PendingReport[]>(`INSERT INTO reqlog.yucer_chat_reports
        (inference_id,attempt_index,tenant_id,workspace_id,actor_sub,task_id,logical_request_id,metering_request_id,payload_hash,payload)
        VALUES($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
        ON CONFLICT(inference_id,attempt_index) DO UPDATE SET next_attempt_at=reqlog.yucer_chat_reports.next_attempt_at
        WHERE reqlog.yucer_chat_reports.payload_hash=EXCLUDED.payload_hash RETURNING *`,
        scope.inferenceId, stored.attemptIndex, scope.tenantId, scope.workspaceId, scope.actorSub, scope.taskId,
        scope.logicalRequestId, scope.meteringRequestId, digest(stored), JSON.stringify(stored));
    } catch {
      // Preserve the answer and make one normal report when local persistence
      // is unavailable. The missing durable recovery is explicitly observable.
      this.failure("persistence"); return this.send(stored);
    }
    if (rows.length !== 1) { this.failure("conflict"); return pending; }
    if (rows[0]!.delivered_at) return rows[0]!.receipt ?? pending;
    try {
      const row = await this.claim(scope.inferenceId, stored.attemptIndex);
      return row ? await this.deliver(row) : pending;
    } catch {
      this.failure("delivery_state"); return pending;
    }
  }

  private async send(report: StoredReport): Promise<TokenReportOutcome> {
    try { return await this.platform.reportTokens({ ...report, occurredAt: new Date(report.occurredAt) }); }
    catch { this.failure("transport"); return pending; }
  }

  private async claim(id?: string, index?: number): Promise<PendingReport | undefined> {
    const rows = await this.db.$queryRawUnsafe<PendingReport[]>(`WITH candidate AS (
      SELECT inference_id,attempt_index FROM reqlog.yucer_chat_reports
      WHERE delivered_at IS NULL AND payload IS NOT NULL AND attempts<8 AND next_attempt_at<=now()
        AND created_at>now()-interval '24 hours'
        AND ($1::uuid IS NULL OR inference_id=$1::uuid AND attempt_index=$2)
      ORDER BY created_at,attempt_index LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE reqlog.yucer_chat_reports o SET attempts=attempts+1,next_attempt_at=now()+interval '30 seconds'
      FROM candidate c WHERE o.inference_id=c.inference_id AND o.attempt_index=c.attempt_index RETURNING o.*`, id ?? null, index ?? null);
    return rows[0];
  }

  private async deliver(row: PendingReport): Promise<TokenReportOutcome> {
    if (!row.payload) return pending;
    const receipt = await this.send(row.payload);
    if (tokenReceiptSettled(receipt) && dropFirstAcceptanceReceipt(row)) {
      // The platform really committed. This single fixed QA attempt loses its
      // acknowledgement; the ordinary worker must recover the original key.
      metricsRegistry.incCounter("yucer_chat_acceptance_fault_total", { case: "receipt_loss" });
      this.logger.warn("AI05 controlled acknowledgement loss; original-key recovery required");
      return pending;
    }
    if (tokenReceiptSettled(receipt)) {
      try {
        await this.db.$queryRawUnsafe(`UPDATE reqlog.yucer_chat_reports SET delivered_at=now(),receipt=$3::jsonb
          WHERE inference_id=$1::uuid AND attempt_index=$2 AND delivered_at IS NULL RETURNING inference_id`,
          row.inference_id, row.attempt_index, JSON.stringify(receipt));
      } catch { this.failure("receipt_state"); }
    }
    // The caller receives the known receipt even if its local status save failed.
    return receipt;
  }

  private failure(reason: "scope" | "persistence" | "conflict" | "delivery_state" | "receipt_state" | "transport" | "worker"): void {
    metricsRegistry.incCounter("yucer_chat_report_failures_total", { reason });
    this.logger.error(`Yucer chat usage requires reconciliation: ${reason}`);
  }

  onModuleInit(): void { this.timer = setInterval(() => void this.flush(), 5000); this.timer.unref(); }
  onModuleDestroy(): void { if (this.timer) clearInterval(this.timer); }

  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (let count = 0; count < 20; count++) {
        const row = await this.claim();
        if (!row) break;
        await this.deliver(row);
      }
      await this.db.$queryRawUnsafe(`UPDATE reqlog.yucer_chat_reports SET payload=NULL WHERE (inference_id,attempt_index) IN
        (SELECT inference_id,attempt_index FROM reqlog.yucer_chat_reports WHERE delivered_at<now()-interval '30 days'
         AND payload IS NOT NULL LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING inference_id`);
      const [row] = await this.db.$queryRawUnsafe<{ pending: number; exhausted: number }[]>(`SELECT
        count(*)::int pending,
        count(*) FILTER(WHERE attempts=8 OR created_at<=now()-interval '24 hours')::int exhausted
        FROM reqlog.yucer_chat_reports WHERE delivered_at IS NULL`);
      metricsRegistry.setGauge("yucer_chat_report_records", row?.pending ?? 0, { state: "pending" });
      metricsRegistry.setGauge("yucer_chat_report_records", row?.exhausted ?? 0, { state: "exhausted" });
    } catch { this.failure("worker"); }
    finally { this.flushing = false; }
  }
}
