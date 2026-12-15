/** @package @atlas/service @layer Domain @category test @author AI-Generated @date 2026-12-15 */
import { describe, expect, it, vi } from "vitest";
import { ACCEPTANCE_CASES, ACCEPTANCE_EXPIRES_AT, ACCEPTANCE_SCOPE, acceptanceIdentity, acceptanceInput } from "./acceptance-plan";
import { controlledAcceptanceCase, controlledPartialUsage, dropFirstAcceptanceReceipt, guardAcceptanceAttempt, guardAcceptanceCandidates, readAcceptancePlan } from "./acceptance-control";
import type { S2sAuthContext } from "./guards/s2s-auth.guard";
import type { AtlasPrismaClient } from "../prisma";
import type { ProviderChatResponse } from "../types/runtime.types";

const now = Date.parse("2026-12-15T12:00:00Z");
const auth: S2sAuthContext = { mode: "obo", scope: "tool:atlas", callerProductCode: "yucer", tenantId: ACCEPTANCE_SCOPE.tenantId,
  workspaceId: ACCEPTANCE_SCOPE.workspaceId, userId: ACCEPTANCE_SCOPE.actorSub };
const request = (value: (typeof ACCEPTANCE_CASES)[number]) => {
  const { inputBytes: _, ...body } = acceptanceInput(value);
  return { ...body, tenantId: ACCEPTANCE_SCOPE.tenantId, taskId: ACCEPTANCE_SCOPE.taskId, requestId: acceptanceIdentity(value).logicalCallId };
};
const database = (count: number) => ({ $queryRawUnsafe: vi.fn().mockResolvedValue([{ other_attempts: count }]) }) as unknown as Pick<AtlasPrismaClient, "$queryRawUnsafe">;
describe("fixed production acceptance controls", () => {
  it("normal tasks and random logical keys never activate faults", () => {
    expect(controlledAcceptanceCase({ taskId: "normal", requestId: acceptanceIdentity("receipt-loss").logicalCallId }, auth, now)).toBeNull();
    expect(controlledAcceptanceCase({ taskId: ACCEPTANCE_SCOPE.taskId, requestId: "random" }, auth, now)).toBeNull();
  });
  it("refuses foreign tenancy, actor, product, service and operations identities", () => {
    for (const change of [{ tenantId: "other" }, { workspaceId: "other" }, { userId: "other" }, { callerProductCode: "other" },
      { mode: "service" as const }, { operations: {} as NonNullable<S2sAuthContext["operations"]> }]) {
      const changed = { ...auth, ...change };
      expect(() => readAcceptancePlan(changed, now)).toThrow();
      expect(() => controlledAcceptanceCase(request("receipt-loss"), changed, now)).toThrow();
    }
    expect(() => readAcceptancePlan(undefined, now)).toThrow();
  });
  it("expires at the fixed boundary and never turns an expired fixed case into an ordinary call", () => {
    expect(() => controlledAcceptanceCase(request("partial-usage"), auth, ACCEPTANCE_EXPIRES_AT)).toThrow();
    expect(readAcceptancePlan(auth, ACCEPTANCE_EXPIRES_AT).active).toBe(false);
  });
  it("requires real tracked admission and accepts only the frozen technical input", async () => {
    const db = database(0);
    await guardAcceptanceAttempt(request("fallback"), auth, "00000000-0000-4000-a000-000000000999", db, now);
    await expect(guardAcceptanceAttempt(request("fallback"), auth, undefined, db, now)).rejects.toThrow();
    for (const patch of [{ maxTokens: 65 }, { maxTokens: 0 }, { timeoutMs: 30_001 }, { modelCode: "other" },
      { tools: [] }, { thinking: "on" as const }, { endpointCode: "chat/reasoning" }, { messages: [{ role: "user" as const, content: "private input" }] }]) {
      await expect(guardAcceptanceAttempt({ ...request("fallback"), ...patch }, auth, "00000000-0000-4000-a000-000000000999", db, now)).rejects.toThrow();
    }
    expect(db.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });
  it("any prior physical attempt consumes that fixed model budget, even with a lost result", async () => {
    await expect(guardAcceptanceAttempt(request("receipt-loss"), auth, "00000000-0000-4000-a000-000000000999", database(1), now)).rejects.toThrow();
  });
  it("route changes fail closed before candidate spending", () => {
    const models = (codes: string[]) => codes.map(modelCode => ({ model: { modelCode, provider: modelCode === "deepseek-v4-flash" ? "deepseek" : "doubao" } }));
    expect(() => guardAcceptanceCandidates(request("fallback"), auth, models(["doubao-seed-2-0-lite-260428", "deepseek-v4-flash"]), now)).not.toThrow();
    for (const candidates of [["deepseek-v4-flash"], ["other", "deepseek-v4-flash"], ["doubao-seed-2-0-lite-260428", "deepseek-v4-flash", "other"]]) {
      expect(() => guardAcceptanceCandidates(request("fallback"), auth, models(candidates), now)).toThrow();
    }
  });
  it("partial handoff carries only a genuinely stated input dimension and does not mutate the original vendor receipt", () => {
    const response = { content: "synthetic", promptTokens: 7, completionTokens: 2, totalTokens: 9, usageReported: true,
      upstream: { rawUsage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } } } as ProviderChatResponse;
    const before = JSON.stringify(response);
    expect(controlledPartialUsage(response)).toEqual({ promptTokens: 7 });
    expect(JSON.stringify(response)).toBe(before);
    for (const changed of [{ ...response, usageReported: false }, { ...response, upstream: {} },
      { ...response, promptTokens: 8 }, { ...response, upstream: { rawUsage: { prompt_tokens: -1 } } }]) {
      expect(() => controlledPartialUsage(changed)).toThrow();
    }
  });
  it("ack loss affects exactly the first fixed scoped report, leaving recovery and other receipts intact", () => {
    const row = { attempts: 1, task_id: ACCEPTANCE_SCOPE.taskId, logical_request_id: acceptanceIdentity("receipt-loss").logicalCallId,
      tenant_id: ACCEPTANCE_SCOPE.tenantId, workspace_id: ACCEPTANCE_SCOPE.workspaceId, actor_sub: ACCEPTANCE_SCOPE.actorSub };
    expect(dropFirstAcceptanceReceipt(row, now)).toBe(true);
    for (const patch of [{ attempts: 2 }, { attempts: 0 }, { logical_request_id: acceptanceIdentity("fallback").logicalCallId },
      { actor_sub: "other" }, { workspace_id: "other" }, { tenant_id: null }, { task_id: "other" }]) {
      expect(dropFirstAcceptanceReceipt({ ...row, ...patch }, now)).toBe(false);
    }
    expect(dropFirstAcceptanceReceipt(row, ACCEPTANCE_EXPIRES_AT)).toBe(false);
    expect(dropFirstAcceptanceReceipt({}, now)).toBe(false);
  });
});
