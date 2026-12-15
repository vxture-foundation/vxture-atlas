/**
 * Fixed, expiring production acceptance plan. No caller-provided prompt or route.
 * @package @atlas/service
 * @layer Domain
 * @category acceptance
 * @author AI-Generated
 * @date 2026-12-15
 */
import { createHash } from "node:crypto";

export const ACCEPTANCE_PLAN = "ai05d-production-20261215";
export const ACCEPTANCE_SCOPE = Object.freeze({
  tenantId: "00000000-0000-4000-a000-000000000200",
  workspaceId: "00000000-0000-4000-a000-000000000210",
  actorSub: "usr_00000000-0000-4000-a000-000000000100",
  taskId: "a9ff5773-ba6b-4960-9f9e-b55207a78e52",
});
export const ACCEPTANCE_EXPIRES_AT = Date.parse("2026-12-19T08:00:00Z");
export const ACCEPTANCE_CASES = ["transport-unknown", "fallback", "partial-usage", "receipt-loss", "carry-1", "carry-2"] as const;
export type AcceptanceCase = (typeof ACCEPTANCE_CASES)[number];

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

export function acceptanceIdentity(value: AcceptanceCase) {
  const digest = sha(`${ACCEPTANCE_PLAN}:${value}`);
  return {
    logicalCallId: digest,
    requestId: `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
    questionHash: sha(`${ACCEPTANCE_PLAN}:fixed-input:${value}`),
  };
}

export function acceptanceCase(value: unknown): AcceptanceCase | null {
  return typeof value === "string" && ACCEPTANCE_CASES.some(item => item === value) ? value as AcceptanceCase : null;
}

export function acceptanceAllowed(identity: { tenantId: string; workspaceId: string; actorSub: string }, now: number): boolean {
  return Number.isFinite(now) && now >= Date.parse("2026-12-15T00:00:00Z") && now < ACCEPTANCE_EXPIRES_AT &&
    identity.tenantId === ACCEPTANCE_SCOPE.tenantId && identity.workspaceId === ACCEPTANCE_SCOPE.workspaceId &&
    identity.actorSub === ACCEPTANCE_SCOPE.actorSub;
}

/** Synthetic technical input only. Byte caps apply before any model request. */
export function acceptanceInput(value: AcceptanceCase) {
  const carry = value.startsWith("carry-");
  const padding = carry ? Array.from({ length: 320 }, (_, i) => sha(`${ACCEPTANCE_PLAN}:${value}:${i}`)).join(" ") : "";
  const content = `Synthetic AI05 acceptance. No tools or business actions. Reply only AI05-OK.\n${padding}`;
  const inputBytes = Buffer.byteLength(content, "utf8");
  if (inputBytes > 21_000) throw Error("acceptance_input_budget");
  return {
    endpointCode: value === "fallback" ? "chat/fast" : "chat/default",
    thinking: "off" as const,
    maxTokens: 64,
    timeoutMs: 30_000,
    messages: [{ role: "user" as const, content }],
    inputBytes,
  };
}

/** Each deployed route must be checked for <=2 candidates before execution. */
export function acceptanceBudget() {
  const cases = ACCEPTANCE_CASES.map(value => ({ value, ...acceptanceIdentity(value), ...acceptanceInput(value) }));
  // The fallback case has at most two candidates. Other fixed routes have one.
  const candidates = cases.reduce((sum, item) => sum + (item.value === "fallback" ? 2 : 1), 0);
  return {
    modelRequests: cases.length,
    maxProviderCandidates: candidates,
    maxOutputTokens: candidates * 64,
    inputBytesAcrossCandidates: cases.reduce((sum, item) => sum + item.inputBytes * (item.value === "fallback" ? 2 : 1), 0),
    backgroundModelRequests: 0,
    businessWrites: 0,
  };
}
