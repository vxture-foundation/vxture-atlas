/**
 * Known report delivery under full Atlas DDL and real column permissions.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-14
 */
import { createHash, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma";
import type { AtlasPrismaClient } from "../prisma";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PlatformEntitlementClient, type TokenReport } from "../platform/platform-entitlement.client";
import type { S2sAuthContext } from "./guards/s2s-auth.guard";
import { YucerChatMeteringService } from "./yucer-chat-metering.service";
import { ModelRegistryRepository } from "../registry/model-registry.repository";
import { prisma } from "../prisma";
import type { RequestLogRecord } from "../reqlog/request-log.types";
import { CallLifecycleService } from "../lifecycle/call-lifecycle.service";
import { acceptanceReadback, guardAcceptanceAttempt } from "./acceptance-control";
import { ACCEPTANCE_SCOPE, acceptanceIdentity, acceptanceInput } from "./acceptance-plan";

const connection = process.env["ATLAS_YUCER_METERING_TEST_DATABASE_URL"];
describe.skipIf(!connection)("Yucer known-report recovery with actual PostgreSQL", () => {
  let db: AtlasPrismaClient, admin: PrismaClient;
  const auth: S2sAuthContext = { callerProductCode: "yucer", mode: "obo", scope: "tool:atlas", tenantId: randomUUID(), workspaceId: randomUUID(), userId: "alice" };
  const request = () => ({ requestId: randomUUID(), taskId: randomUUID(), prompt: "private text not persisted" });
  const report = (): TokenReport => ({ workspaceId: auth.workspaceId!, callerProductCode: "yucer", endUserId: "alice", requestId: "logical", attemptIndex: 0,
    occurredAt: new Date("2026-12-14T20:00:00Z"), tokens: { input: 7, output: 2, cacheRead: 1, cacheWrite: 0 }, modelCode: "synthetic", providerCode: "local" });
  const receipt = { billed: true, tokenEventId: "raw", creditsMicro: 3, creditsDeducted: 0 };
  const make = (database: Pick<AtlasPrismaClient, "$queryRawUnsafe"> = db) => {
    const platform = new PlatformEntitlementClient();
    const send = vi.spyOn(platform, "reportTokens").mockResolvedValue(receipt);
    return { service: new YucerChatMeteringService(platform, database), send };
  };
  beforeAll(() => {
    const url = new URL(connection!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !url.pathname.startsWith("atlas_yucer_", 1)) throw new Error("Explicit isolated Yucer metering database required");
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: connection, options: "-c role=atlas_svc" }) }) as unknown as AtlasPrismaClient;
    admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: connection }) });
  });
  afterAll(async () => { await db?.$disconnect(); await admin?.$disconnect(); });
  async function expireLease(inferenceId: string): Promise<void> {
    await admin.$executeRawUnsafe("UPDATE reqlog.yucer_chat_reports SET next_attempt_at=now() WHERE inference_id=$1::uuid", inferenceId);
  }

  it("controlled receipt loss commits once and the real outbox recovers the same payload without another supplier call", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-15T12:00:00Z"));
    try {
      const identity = { ...auth, tenantId: ACCEPTANCE_SCOPE.tenantId, workspaceId: ACCEPTANCE_SCOPE.workspaceId, userId: ACCEPTANCE_SCOPE.actorSub };
      const r = { requestId: acceptanceIdentity("receipt-loss").logicalCallId, taskId: ACCEPTANCE_SCOPE.taskId };
      const beforeFault = (await acceptanceReadback(identity, db, Date.now())).controlledFaults;
      const { service, send } = make(); let id = "", supplierCalls = 0;
      const output = await service.run(r, identity, async () => {
        supplierCalls++;
        id = service.metadata(r).inferenceId!;
        const outcome = await service.report(r, { ...report(), workspaceId: ACCEPTANCE_SCOPE.workspaceId, endUserId: ACCEPTANCE_SCOPE.actorSub });
        expect(outcome.billed).toBe(false);
        return "known synthetic answer";
      });
      expect(output).toBe("known synthetic answer");
      const original = send.mock.calls[0]![0];
      const [before] = await db.$queryRawUnsafe<{ attempts: number; delivered_at: Date | null; payload_hash: string }[]>(
        "SELECT attempts,delivered_at,payload_hash FROM reqlog.yucer_chat_reports WHERE inference_id=$1::uuid", id);
      expect(before?.attempts).toBe(1); expect(before?.delivered_at).toBeNull();
      await expireLease(id);
      await service.flush();
      const [after] = await db.$queryRawUnsafe<{ attempts: number; delivered_at: Date | null; payload_hash: string }[]>(
        "SELECT attempts,delivered_at,payload_hash FROM reqlog.yucer_chat_reports WHERE inference_id=$1::uuid", id);
      expect(after?.attempts).toBe(2); expect(after?.delivered_at).not.toBeNull();
      expect(after?.payload_hash).toBe(before?.payload_hash);
      expect(send).toHaveBeenCalledTimes(2); expect(send.mock.calls[1]![0]).toEqual(original);
      expect(supplierCalls).toBe(1);
      const afterFault = (await acceptanceReadback(identity, db, Date.now())).controlledFaults;
      expect(afterFault.processStartedAt).toBe(beforeFault.processStartedAt);
      expect(afterFault.receiptLosses).toBe(beforeFault.receiptLosses + 1);
      const readback = await acceptanceReadback(identity, db, Date.now());
      const fact = readback.facts.find(value => (value as { case?: string }).case === "receipt-loss") as unknown as {
        reports: { tokens: { input: string; output: string; cacheRead: string; cacheWrite: string } }[] };
      expect(fact.reports).toHaveLength(1);
      expect(fact.reports[0]!.tokens).toEqual({ input: "7", output: "2", cacheRead: "1", cacheWrite: "0" });
      for (const field of ["creditsDeducted", "creditsMicro", "wholeDue", "usageEventId", "rateInput"]) {
        expect(JSON.stringify(readback)).not.toContain(`"${field}":`);
      }
    } finally { clock.mockRestore(); }
  });

  it("fixed QA attempts retain a durable tombstone and scoped readback never returns another actor's physical record", async () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    const identity = { ...auth, tenantId: ACCEPTANCE_SCOPE.tenantId, workspaceId: ACCEPTANCE_SCOPE.workspaceId, userId: ACCEPTANCE_SCOPE.actorSub };
    const { inputBytes: _, ...body } = acceptanceInput("partial-usage");
    const r = { ...body, tenantId: ACCEPTANCE_SCOPE.tenantId, taskId: ACCEPTANCE_SCOPE.taskId, requestId: acceptanceIdentity("partial-usage").logicalCallId };
    const lifecycle = new CallLifecycleService(db);
    const first = lifecycle.identity(identity, r.taskId, r.requestId, randomUUID());
    await lifecycle.open(first);
    await guardAcceptanceAttempt(r, identity, first.transportAttemptId, db, now);
    await lifecycle.event(first, "provider_dispatch", 0, "deepseek-v4-flash", "deepseek");
    await lifecycle.close(first, "failed");
    const second = lifecycle.identity(identity, r.taskId, r.requestId, randomUUID());
    await lifecycle.open(second);
    await expect(guardAcceptanceAttempt(r, identity, second.transportAttemptId, db, now)).rejects.toThrow();
    await lifecycle.close(second, "failed");
    for (const actor of [ACCEPTANCE_SCOPE.actorSub, "another-actor"]) {
      const inference = randomUUID();
      const key = createHash("sha256").update(JSON.stringify(["atlas:yucer:chat:1", ACCEPTANCE_SCOPE.tenantId,
        ACCEPTANCE_SCOPE.workspaceId, actor, r.taskId, r.requestId, inference])).digest("hex");
      await db.$queryRawUnsafe(`INSERT INTO reqlog.request_records(request_id,tenant_id,workspace_id,product_code,task_id,
        inference_id,metering_request_id,attempt_index,status,usage_source,input_tokens,upstream_usage)
        VALUES($1,$2::uuid,$3::uuid,'yucer',$4,$5::uuid,$6,0,'error','partial',7,$7::jsonb) RETURNING id`,
        r.requestId, ACCEPTANCE_SCOPE.tenantId, ACCEPTANCE_SCOPE.workspaceId, r.taskId, inference, key,
        JSON.stringify({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 }));
    }
    const snapshot = await acceptanceReadback(identity, db, now);
    const partial = snapshot.facts.find(value => (value as { case?: string }).case === "partial-usage") as unknown as {
      records: { input: string; output: null; total: null; vendorInput: number; vendorOutput: number }[];
      reports: unknown[]; lifecycles: unknown[] };
    expect(partial.records).toHaveLength(1);
    expect(partial.records[0]).toMatchObject({ input: "7", output: null, total: null, vendorInput: 7, vendorOutput: 2 });
    expect(partial.reports).toHaveLength(0); expect(partial.lifecycles).toHaveLength(2);
    await expect(acceptanceReadback({ ...identity, userId: "other" }, db, now)).rejects.toThrow();
  });

  it("runs as nonsuperuser atlas_svc and persists only measured payload, no response or prompt", async () => {
    const [role] = await db.$queryRawUnsafe<{ name: string; super: boolean; bypass: boolean }[]>("SELECT current_user::text name,rolsuper super,rolbypassrls bypass FROM pg_roles WHERE rolname=current_user");
    expect(role).toEqual({ name: "atlas_svc", super: false, bypass: false });
    const { service } = make(), r = request(); let id = "";
    expect(await service.run(r, auth, async () => { id = service.metadata(r).inferenceId!; await service.report(r, report()); return "known answer"; })).toBe("known answer");
    const rows = await db.$queryRawUnsafe("SELECT to_jsonb(r) FROM reqlog.yucer_chat_reports r WHERE inference_id=$1::uuid", id);
    expect(JSON.stringify(rows)).not.toContain(r.prompt); expect(JSON.stringify(rows)).not.toContain("known answer");
    expect(service.metadata(r)).toEqual({});
  });
  it("separates actual invocations with the same logical identity and candidate ordinals within one invocation", async () => {
    const { service, send } = make(), r = request();
    for (let invocation = 0; invocation < 2; invocation++) await service.run(r, auth, async () => {
      await service.report(r, { ...report(), outcome: "failed" });
      await service.report(r, { ...report(), attemptIndex: 1, outcome: "served" });
    });
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[0]![0].requestId).toBe(send.mock.calls[1]![0].requestId);
    expect(send.mock.calls[2]![0].requestId).toBe(send.mock.calls[3]![0].requestId);
    expect(send.mock.calls[0]![0].requestId).not.toBe(send.mock.calls[2]![0].requestId);
    expect(send.mock.calls.map(c => c[0].attemptIndex)).toEqual([0, 1, 0, 1]);
  });
  it("after a lost C3 response a recreated service sends the same stored payload without another model call", async () => {
    const a = make(), r = request(); let id = "", supplierCalls = 0;
    a.send.mockResolvedValueOnce({ billed: false, notBilledBecause: "failed" });
    await a.service.run(r, auth, async () => { supplierCalls++; id = a.service.metadata(r).inferenceId!; await a.service.report(r, report()); });
    const original = a.send.mock.calls[0]![0]; await expireLease(id);
    const b = make(); await b.service.flush(); await b.service.flush();
    expect(b.send).toHaveBeenCalledExactlyOnceWith(original); expect(supplierCalls).toBe(1);
  });
  it("uses an atomic lease across competing delivery workers", async () => {
    const a = make(), r = request(); let id = "";
    a.send.mockResolvedValueOnce({ billed: false });
    await a.service.run(r, auth, async () => { id = a.service.metadata(r).inferenceId!; await a.service.report(r, report()); });
    await expireLease(id); const b = make(), c = make();
    await Promise.all([b.service.flush(), c.service.flush()]);
    expect(b.send.mock.calls.filter(x => x[0].requestId === a.send.mock.calls[0]![0].requestId).length +
      c.send.mock.calls.filter(x => x[0].requestId === a.send.mock.calls[0]![0].requestId).length).toBe(1);
  });
  it("refuses changed payload and foreign workspace before reporting again", async () => {
    const { service, send } = make(), r = request();
    await service.run(r, auth, async () => {
      await service.report(r, report());
      expect(await service.report(r, report())).toEqual(receipt);
      expect((await service.report(r, { ...report(), workspaceId: "foreign" })).billed).toBe(false);
      expect((await service.report(r, { ...report(), tokens: { ...report().tokens, output: 99 } })).billed).toBe(false);
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("preserves scope for personal/service calls and never enrolls other products or operations", async () => {
    const { service } = make();
    for (const identity of [auth, { ...auth, mode: "service" as const }, { ...auth, tenantId: undefined }, { ...auth, workspaceId: randomUUID() }]) {
      const { tenantId: _tenant, ...withoutTenant } = identity;
      const resolved = identity.tenantId ? identity : withoutTenant;
      const r = request(); await service.run(r, resolved, async () => { expect(service.metadata(r).inferenceId).toBeTruthy(); });
    }
    const r = request();
    await service.run(r, { ...auth, callerProductCode: "other" }, async () => { expect(service.metadata(r)).toEqual({}); });
    await service.run(r, { ...auth, operations: { executionToken: "secret", executionId: randomUUID(), costSubjectId: randomUUID(), environment: "stable", taskId: "task", callId: "call" } }, async () => { expect(service.metadata(r)).toEqual({}); });
  });
  it("does not turn a known model answer into a failure when persistence is unavailable", async () => {
    const broken = { $queryRawUnsafe: vi.fn().mockRejectedValue(new Error("unavailable")) } as unknown as Pick<AtlasPrismaClient, "$queryRawUnsafe">;
    const { service, send } = make(broken), r = request();
    expect(await service.run(r, auth, async () => { expect(await service.report(r, report())).toEqual(receipt); return "known answer"; })).toBe("known answer");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("preserves the known C3 receipt when only the local acknowledgement save fails", async () => {
    const database = { $queryRawUnsafe: vi.fn((sql: string, ...values: unknown[]) => {
      if (sql.includes("SET delivered_at=now()")) return Promise.reject(new Error("receipt write unavailable"));
      return db.$queryRawUnsafe(sql, ...values);
    }) } as unknown as Pick<AtlasPrismaClient, "$queryRawUnsafe">;
    const a = make(database), r = request(); let id = "";
    expect(await a.service.run(r, auth, async () => { id = a.service.metadata(r).inferenceId!; expect(await a.service.report(r, report())).toEqual(receipt); return "answer"; })).toBe("answer");
    await expireLease(id); const restarted = make(); await restarted.service.flush();
    expect(restarted.send).toHaveBeenCalledWith(a.send.mock.calls[0]![0]);
  });
  it("retains raw receipt pending until required integer-credit settlement is confirmed", async () => {
    const { service, send } = make(), r = request(); let id = "";
    send.mockResolvedValueOnce({ ...receipt, creditsDeducted: 1 });
    await service.run(r, auth, async () => { id = service.metadata(r).inferenceId!; await service.report(r, report()); });
    const [row] = await db.$queryRawUnsafe<{ delivered_at: Date | null }[]>("SELECT delivered_at FROM reqlog.yucer_chat_reports WHERE inference_id=$1::uuid", id);
    expect(row?.delivered_at).toBeNull();
    for (const sql of [
      "UPDATE reqlog.yucer_chat_reports SET payload=NULL,delivered_at=now(),receipt='{}'::jsonb WHERE inference_id=$1::uuid RETURNING inference_id",
      "UPDATE reqlog.yucer_chat_reports SET payload=NULL,delivered_at=now(),receipt='{\"billed\":true,\"tokenEventId\":\"raw\",\"creditsDeducted\":0}'::jsonb WHERE inference_id=$1::uuid RETURNING inference_id",
      "UPDATE reqlog.yucer_chat_reports SET delivered_at=now(),receipt='{\"billed\":true,\"tokenEventId\":\"raw\"}'::jsonb WHERE inference_id=$1::uuid RETURNING inference_id",
      "UPDATE reqlog.yucer_chat_reports SET delivered_at=now(),receipt='{\"billed\":true,\"tokenEventId\":\"raw\",\"creditsDeducted\":-1}'::jsonb WHERE inference_id=$1::uuid RETURNING inference_id",
    ]) await expect(db.$queryRawUnsafe(sql, id)).rejects.toThrow();
    for (const invalidReceipt of [null, {}, { billed: true, tokenEventId: "raw" }, { billed: true, tokenEventId: "raw", creditsDeducted: 0.5 }]) {
      await expect(db.$queryRawUnsafe("UPDATE reqlog.yucer_chat_reports SET delivered_at=now(),receipt=$2::jsonb WHERE inference_id=$1::uuid RETURNING inference_id", id, JSON.stringify(invalidReceipt))).rejects.toThrow();
    }
    const [unchanged] = await db.$queryRawUnsafe<{ payload: unknown; delivered_at: Date | null }[]>("SELECT payload,delivered_at FROM reqlog.yucer_chat_reports WHERE inference_id=$1::uuid", id);
    expect(unchanged?.payload).toBeTruthy(); expect(unchanged?.delivered_at).toBeNull();
  });
  it("freezes original identity/payload/receipt and forbids deletion under column grants", async () => {
    const { service } = make(), r = request(); let id = "";
    await service.run(r, auth, async () => { id = service.metadata(r).inferenceId!; await service.report(r, report()); });
    for (const sql of [
      "UPDATE reqlog.yucer_chat_reports SET actor_sub='other' WHERE inference_id=$1::uuid RETURNING inference_id",
      "UPDATE reqlog.yucer_chat_reports SET payload='{}'::jsonb WHERE inference_id=$1::uuid RETURNING inference_id",
      "UPDATE reqlog.yucer_chat_reports SET receipt='{}'::jsonb WHERE inference_id=$1::uuid RETURNING inference_id",
      "DELETE FROM reqlog.yucer_chat_reports WHERE inference_id=$1::uuid RETURNING inference_id",
    ]) await expect(db.$queryRawUnsafe(sql, id)).rejects.toThrow();
  });
  it("reads only exact log scope and never returns stored report payloads in the receipt projection", async () => {
    const { service } = make(), r = request(); let id = "";
    await service.run(r, auth, async () => { id = service.metadata(r).inferenceId!; await service.report(r, report()); });
    const repository = new ModelRegistryRepository();
    const source = { productCode: "yucer", inferenceId: id, requestId: r.requestId, workspaceId: auth.workspaceId!, taskId: r.taskId, attemptIndex: 0 } as RequestLogRecord;
    const query = vi.spyOn(prisma, "$queryRawUnsafe").mockImplementation((sql, ...values) => db.$queryRawUnsafe(sql, ...values));
    try {
      const rows = await repository.yucerChatDeliveries([source]); expect(rows).toHaveLength(1);
      expect(rows[0]?.receipt).toEqual(receipt); expect(JSON.stringify(rows)).not.toContain('"payload"');
      for (const change of [{ workspaceId: "other" }, { taskId: "other" }, { requestId: "other" }, { inferenceId: randomUUID() }, { attemptIndex: 1 }, { productCode: "other" }]) {
        expect(await repository.yucerChatDeliveries([{ ...source, ...change }])).toEqual([]);
      }
    } finally { query.mockRestore(); }
  });
  it("stops automatic reports after eight attempts or 24 hours, retaining unresolved facts", async () => {
    for (const expired of [false, true]) {
      const a = make(), r = request(); let id = "";
      a.send.mockResolvedValueOnce({ billed: false });
      await a.service.run(r, auth, async () => { id = a.service.metadata(r).inferenceId!; await a.service.report(r, report()); });
      await admin.$executeRawUnsafe("ALTER TABLE reqlog.yucer_chat_reports DISABLE TRIGGER trg_yucer_chat_report");
      try {
        await admin.$executeRawUnsafe(`UPDATE reqlog.yucer_chat_reports SET attempts=$2,next_attempt_at=now(),
          created_at=CASE WHEN $3 THEN now()-interval '25 hours' ELSE created_at END WHERE inference_id=$1::uuid`, id, expired ? 1 : 8, expired);
      } finally { await admin.$executeRawUnsafe("ALTER TABLE reqlog.yucer_chat_reports ENABLE TRIGGER trg_yucer_chat_report"); }
      const b = make(); await b.service.flush();
      expect(b.send.mock.calls.some(c => c[0].requestId === a.send.mock.calls[0]![0].requestId)).toBe(false);
      const [row] = await db.$queryRawUnsafe<{ payload: unknown; delivered_at: Date | null }[]>("SELECT payload,delivered_at FROM reqlog.yucer_chat_reports WHERE inference_id=$1::uuid", id);
      expect(row?.payload).toBeTruthy(); expect(row?.delivered_at).toBeNull();
    }
  });
  it("erases only old delivered payloads while keeping immutable receipts and identities", async () => {
    const a = make(), r = request(); let id = "";
    await a.service.run(r, auth, async () => { id = a.service.metadata(r).inferenceId!; await a.service.report(r, report()); });
    await admin.$executeRawUnsafe("ALTER TABLE reqlog.yucer_chat_reports DISABLE TRIGGER trg_yucer_chat_report");
    try { await admin.$executeRawUnsafe("UPDATE reqlog.yucer_chat_reports SET delivered_at=now()-interval '31 days' WHERE inference_id=$1::uuid", id); }
    finally { await admin.$executeRawUnsafe("ALTER TABLE reqlog.yucer_chat_reports ENABLE TRIGGER trg_yucer_chat_report"); }
    await make().service.flush();
    const [row] = await db.$queryRawUnsafe<{ payload: unknown; receipt: unknown; logical_request_id: string }[]>("SELECT payload,receipt,logical_request_id FROM reqlog.yucer_chat_reports WHERE inference_id=$1::uuid", id);
    expect(row?.payload).toBeNull(); expect(row?.receipt).toEqual(receipt); expect(row?.logical_request_id).toBe(r.requestId);
  });
});
