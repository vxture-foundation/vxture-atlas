/**
 * Bounded recovery plans for original attempts; never invokes a model supplier.
 * @package @atlas/service
 * @layer Domain
 * @category recovery
 * @author AI-Generated
 * @date 2026-12-15
 */
import { createHash, randomUUID } from "node:crypto";
import type { OperationsFact } from "./operations.types";

// ============================================================================
// Only explicit history references enter a plan. Credentials never enter it.
// ============================================================================
export interface RecoveryReference {
  reservation_id: string;
  execution_id: string;
  cost_subject_id: string;
  environment: "stable" | "beta";
  request_log_id: string;
  error_log_id: string | null;
  call_id: string;
  attempt_index: number;
  product_code: string;
  provider_code: string;
  model_code: string;
}
export interface RecoveryEvidence {
  identity: Pick<
    RecoveryReference,
    "reservation_id" | "execution_id" | "cost_subject_id" | "environment"
  >;
  request: {
    id: string;
    request_id: string;
    attempt_index: number | null;
    product_code: string | null;
    provider_code: string | null;
    model_code: string | null;
    status: string | null;
    occurred_at: string;
    usage_source: string | null;
    input_tokens: string | null;
    output_tokens: string | null;
    total_tokens: string | null;
    cached_input_tokens: string | null;
    cache_write_input_tokens: string | null;
    upstream_request_id: string | null;
    input_image_count: number | null;
    billed_metric_key: string | null;
    dimension_status: Record<string, unknown> | null;
  };
  error: {
    id: string;
    request_id: string;
    provider_code: string | null;
    model_code: string | null;
    error_code: string | null;
  } | null;
  matching_requests: number;
  execution_intents: number;
  fact: OperationsFact | null;
  delivered: boolean;
}
export interface RecoveryItem {
  reference: RecoveryReference;
  evidence_sha256: string;
  status: "ready" | "unknown" | "recorded";
  reason: string;
  fact: OperationsFact | null;
}
export interface RecoveryPlan {
  version: 1;
  items: RecoveryItem[];
  plan_sha256: string;
}
export interface RecoveryStore {
  recoveryEvidence(reference: RecoveryReference): Promise<RecoveryEvidence>;
  recoverFact(
    reference: RecoveryReference,
    expectedEvidence: string,
    fact: OperationsFact,
  ): Promise<{ delivered: boolean }>;
  delivered(reservationId: string): Promise<void>;
}
export interface RecoveryClient {
  request<T>(
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<T>;
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const REFERENCE_KEYS = [
  "reservation_id",
  "execution_id",
  "cost_subject_id",
  "environment",
  "request_log_id",
  "error_log_id",
  "call_id",
  "attempt_index",
  "product_code",
  "provider_code",
  "model_code",
];
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
export function recoveryHash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
export function parseRecoveryReferences(value: unknown): RecoveryReference[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10)
    throw new Error("Recovery requires 1 to 10 explicit references");
  const references = value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error("Invalid recovery reference");
    const row = entry as Record<string, unknown>;
    if (
      Object.keys(row).length !== REFERENCE_KEYS.length ||
      REFERENCE_KEYS.some((k) => !Object.hasOwn(row, k))
    )
      throw new Error("Unexpected recovery reference fields");
    for (const key of [
      "reservation_id",
      "execution_id",
      "cost_subject_id",
      "request_log_id",
      "error_log_id",
    ])
      if (
        !(key === "error_log_id" && row[key] === null) &&
        (typeof row[key] !== "string" || !UUID.test(row[key]))
      )
        throw new Error("Invalid recovery UUID");
    for (const key of [
      "call_id",
      "product_code",
      "provider_code",
      "model_code",
    ])
      if (
        typeof row[key] !== "string" ||
        !/^[\x21-\x7e]{1,128}$/.test(row[key])
      )
        throw new Error("Invalid recovery identity");
    if (
      !["stable", "beta"].includes(String(row.environment)) ||
      !Number.isSafeInteger(row.attempt_index) ||
      Number(row.attempt_index) < 0 ||
      Number(row.attempt_index) > 32767
    )
      throw new Error("Invalid recovery scope");
    return Object.fromEntries(
      Object.entries(row).map(([k, v]) => [
        k,
        k.endsWith("_id") && k !== "call_id" && typeof v === "string"
          ? v.toLowerCase()
          : v,
      ]),
    ) as unknown as RecoveryReference;
  });
  if (
    new Set(references.map((r) => r.reservation_id)).size !==
      references.length ||
    new Set(references.map((r) => `${r.request_log_id}/${r.attempt_index}`))
      .size !== references.length
  )
    throw new Error("Duplicate recovery reference");
  return references;
}

// ============================================================================
// Missing observations remain unknown; only a proven local refusal implies zero.
// ============================================================================
export function localRejectionFact(
  occurredAt: Date,
  sourceEventId: string = randomUUID(),
): OperationsFact {
  return {
    source_event_id: sourceEventId,
    occurred_at: occurredAt.toISOString(),
    outcome: "failed",
    measurements: [
      "tokens.input",
      "tokens.output",
      "tokens.cache_write",
      "tokens.cache_read",
    ].map((metric) => ({ metric, amount: "0", unit: "token" })),
    provider_request_id: null,
    billing_status: "not_charged",
    price_evidence_ref: null,
  };
}
function eventId(hash: string): string {
  const bytes = Buffer.from(hash.slice(0, 32), "hex");
  bytes[6] = (bytes[6]! & 15) | 128;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function recoveryItem(
  reference: RecoveryReference,
  evidence: RecoveryEvidence,
): RecoveryItem {
  const r = evidence.request,
    error = evidence.error;
  if (evidence.delivered && evidence.fact === null)
    throw new Error("Delivered history has no immutable fact");
  const bound =
    (
      [
        "reservation_id",
        "execution_id",
        "cost_subject_id",
        "environment",
      ] as const
    ).every((k) => reference[k] === evidence.identity[k]) &&
    r.id === reference.request_log_id &&
    r.request_id === reference.call_id &&
    r.product_code === reference.product_code &&
    r.provider_code === reference.provider_code &&
    r.model_code === reference.model_code &&
    (r.attempt_index === reference.attempt_index ||
      (r.attempt_index === null &&
        reference.attempt_index === 0 &&
        evidence.matching_requests === 1 &&
        evidence.execution_intents === 1)) &&
    (reference.error_log_id === null
      ? error === null
      : error?.id === reference.error_log_id &&
        error.request_id === reference.call_id &&
        error.provider_code === reference.provider_code &&
        error.model_code === reference.model_code);
  if (
    !bound ||
    !Number.isFinite(Date.parse(r.occurred_at)) ||
    Date.parse(r.occurred_at) > Date.now() + 60000
  )
    throw new Error("Recovery evidence does not bind the original attempt");
  const evidenceHash = recoveryHash({
    reference,
    identity: evidence.identity,
    request: r,
    error,
    matching_requests: evidence.matching_requests,
    execution_intents: evidence.execution_intents,
  });
  const base = { reference, evidence_sha256: evidenceHash };
  const reasons = r.dimension_status ?? {};
  const notDispatched =
    r.status === "error" &&
    error?.error_code === "MODEL_NOT_IMPLEMENTED" &&
    r.usage_source === null &&
    r.upstream_request_id === null &&
    [
      r.input_tokens,
      r.output_tokens,
      r.total_tokens,
      r.cached_input_tokens,
      r.cache_write_input_tokens,
    ].every((v) => v === null) &&
    [
      "usage_source",
      "input_tokens",
      "output_tokens",
      "total_tokens",
      "upstream_request_id",
    ].every((k) => reasons[k] === "not_reached");
  const fact = notDispatched
    ? localRejectionFact(new Date(r.occurred_at), eventId(evidenceHash))
    : null;
  if (
    evidence.fact !== null &&
    (fact === null || recoveryHash(evidence.fact) !== recoveryHash(fact))
  )
    return {
      ...base,
      status: "recorded",
      reason: "immutable_fact_present",
      fact: null,
    };
  if (!fact)
    return {
      ...base,
      status: "unknown",
      reason: "supplier_evidence_incomplete",
      fact: null,
    };
  return {
    ...base,
    status: "ready",
    reason: notDispatched ? "local_not_dispatched" : "supplier_usage_reported",
    fact,
  };
}

// ============================================================================
// Apply rechecks evidence under the row lock and reuses the persisted event ID.
// ============================================================================
export class OperationsRecovery {
  constructor(
    private readonly store: RecoveryStore,
    private readonly client: RecoveryClient,
  ) {}
  async plan(value: unknown): Promise<RecoveryPlan> {
    const references = parseRecoveryReferences(value),
      items: RecoveryItem[] = [];
    for (const reference of references)
      items.push(
        recoveryItem(reference, await this.store.recoveryEvidence(reference)),
      );
    const payload = { version: 1 as const, items };
    return { ...payload, plan_sha256: recoveryHash(payload) };
  }
  async apply(value: unknown, expectedPlan: string) {
    if (!HASH.test(expectedPlan))
      throw new Error("Expected recovery plan SHA256 is required");
    const plan = await this.plan(value);
    if (plan.plan_sha256 !== expectedPlan)
      throw new Error("Recovery plan changed; no facts were written");
    const results: { reservation_id: string; status: string }[] = [];
    for (const item of plan.items) {
      const id = item.reference.reservation_id;
      if (!item.fact) {
        results.push({ reservation_id: id, status: item.status });
        continue;
      }
      const stored = await this.store.recoverFact(
        item.reference,
        item.evidence_sha256,
        item.fact,
      );
      if (stored.delivered) {
        results.push({ reservation_id: id, status: "already_delivered" });
        continue;
      }
      try {
        const receipt = await this.client.request<{
          reservation_id: string;
          source_event_id: string;
          fact_recorded: boolean;
        }>(`${id}/settle`, item.fact, {
          "idempotency-key": item.fact.source_event_id,
        });
        if (
          receipt.reservation_id !== id ||
          receipt.source_event_id !== item.fact.source_event_id ||
          receipt.fact_recorded !== true
        )
          throw new Error("Invalid operations receipt");
        await this.store.delivered(id);
        results.push({ reservation_id: id, status: "delivered" });
      } catch {
        results.push({ reservation_id: id, status: "pending_delivery" });
      }
    }
    return {
      plan_sha256: plan.plan_sha256,
      results,
      model_calls_dispatched: false,
    };
  }
}
