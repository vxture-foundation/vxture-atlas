/**
 * Original-attempt binding, evidence sufficiency and immutable recovery delivery.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-15
 */
import { describe, expect, it, vi } from "vitest";
import {
  OperationsRecovery,
  parseRecoveryReferences,
  recoveryHash,
  recoveryItem,
  type RecoveryEvidence,
  type RecoveryReference,
  type RecoveryStore,
} from "./operations-recovery";
import type { OperationsFact } from "./operations.types";

const reference: RecoveryReference = {
  reservation_id: "11111111-1111-4111-8111-111111111111",
  execution_id: "22222222-2222-4222-8222-222222222222",
  cost_subject_id: "33333333-3333-4333-8333-333333333333",
  request_log_id: "44444444-4444-4444-8444-444444444444",
  error_log_id: "55555555-5555-4555-8555-555555555555",
  call_id: "original-call",
  attempt_index: 0,
  environment: "stable",
  product_code: "product",
  provider_code: "vendor",
  model_code: "model",
};
function evidence(): RecoveryEvidence {
  return {
    identity: {
      reservation_id: reference.reservation_id,
      execution_id: reference.execution_id,
      cost_subject_id: reference.cost_subject_id,
      environment: "stable",
    },
    request: {
      id: reference.request_log_id,
      request_id: reference.call_id,
      attempt_index: null,
      product_code: "product",
      provider_code: "vendor",
      model_code: "model",
      status: "error",
      occurred_at: "2026-12-01T07:38:55.998000Z",
      usage_source: null,
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      cached_input_tokens: null,
      cache_write_input_tokens: null,
      upstream_request_id: null,
      input_image_count: null,
      billed_metric_key: null,
      dimension_status: Object.fromEntries(
        [
          "usage_source",
          "input_tokens",
          "output_tokens",
          "total_tokens",
          "upstream_request_id",
        ].map((k) => [k, "not_reached"]),
      ),
    },
    error: {
      id: reference.error_log_id!,
      request_id: reference.call_id,
      provider_code: "vendor",
      model_code: "model",
      error_code: "MODEL_NOT_IMPLEMENTED",
    },
    matching_requests: 1,
    execution_intents: 1,
    fact: null,
    delivered: false,
  };
}
function fixture(initial = evidence()) {
  let state = initial;
  const store: RecoveryStore = {
    recoveryEvidence: vi.fn(async () => structuredClone(state)),
    recoverFact: vi.fn(async (_reference, hash, fact) => {
      const current = recoveryItem(reference, state);
      if (
        current.evidence_sha256 !== hash ||
        current.status !== "ready" ||
        recoveryHash(current.fact) !== recoveryHash(fact)
      )
        throw new Error("changed evidence");
      state.fact = structuredClone(fact);
      return { delivered: state.delivered };
    }),
    delivered: vi.fn(async () => {
      state.delivered = true;
    }),
  };
  const request = vi.fn(
    async (
      _path: string,
      body?: unknown,
      _headers?: Record<string, string>,
    ) => ({
      reservation_id: reference.reservation_id,
      source_event_id: (body as OperationsFact).source_event_id,
      fact_recorded: true,
    }),
  );
  const client = {
    async request<T>(
      path: string,
      body?: unknown,
      headers?: Record<string, string>,
    ): Promise<T> {
      return (await request(path, body, headers)) as T;
    },
  };
  return {
    store,
    request,
    client,
    recovery: new OperationsRecovery(store, client),
    state: () => state,
    replace: (value: RecoveryEvidence) => {
      state = value;
    },
  };
}

// ============================================================================
// Validation rejects broad selection and ambiguous or mismatched original records.
// ============================================================================
describe("operations original-attempt recovery", () => {
  it("requires bounded exact references and rejects duplicates and extra fields", () => {
    expect(parseRecoveryReferences([reference])).toEqual([reference]);
    for (const input of [
      [],
      Array.from({ length: 11 }, () => reference),
      [reference, reference],
      [{ ...reference, execution_token: "secret" }],
      [{ ...reference, attempt_index: -1 }],
      [{ ...reference, environment: "production" }],
      [{ ...reference, request_log_id: "bad" }],
      [{ ...reference, call_id: "with spaces" }],
    ])
      expect(() => parseRecoveryReferences(input)).toThrow();
  });
  it("only plans a fully witnessed local not-dispatched refusal, with deterministic event identity", async () => {
    const f = fixture(),
      first = await f.recovery.plan([reference]),
      again = await f.recovery.plan([reference]);
    expect(first).toEqual(again);
    expect(first.items[0]).toMatchObject({
      status: "ready",
      reason: "local_not_dispatched",
      fact: { billing_status: "not_charged", outcome: "failed" },
    });
    expect(
      first.items[0]!.fact!.measurements.every((m) => m.amount === "0"),
    ).toBe(true);
    expect(f.store.recoverFact).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });
  it.each([
    "execution_id",
    "cost_subject_id",
    "environment",
    "reservation_id",
  ] as const)("rejects mismatched %s", (key) => {
    const e = evidence();
    Object.assign(e.identity, { [key]: "wrong" });
    expect(() => recoveryItem(reference, e)).toThrow("does not bind");
  });
  it("rejects a different call, product, provider, model, attempt or error record", () => {
    for (const [key, value] of [
      ["request_id", "other-call"],
      ["product_code", "other-product"],
      ["provider_code", "other-provider"],
      ["model_code", "other-model"],
      ["attempt_index", 1],
    ] as const) {
      const e = evidence();
      Object.assign(e.request, { [key]: value });
      expect(() => recoveryItem(reference, e)).toThrow("does not bind");
    }
    const e = evidence();
    e.error!.request_id = "other-call";
    expect(() => recoveryItem(reference, e)).toThrow("does not bind");
    for (const key of ["matching_requests", "execution_intents"] as const) {
      const ambiguous = evidence();
      ambiguous[key] = 2;
      expect(() => recoveryItem(reference, ambiguous)).toThrow("does not bind");
    }
  });
  it("retains unknown for 429, timeout, incomplete or contradictory no-dispatch evidence", async () => {
    const variants: RecoveryEvidence[] = [];
    for (const code of ["RATE_LIMITED", "PROVIDER_UNAVAILABLE", null]) {
      const e = evidence();
      e.error!.error_code = code;
      e.request.usage_source = "absent";
      variants.push(e);
    }
    const reached = evidence();
    reached.request.dimension_status!["input_tokens"] = "not_reported";
    variants.push(reached);
    const upstream = evidence();
    upstream.request.upstream_request_id = "supplier-request";
    variants.push(upstream);
    const partial = evidence();
    partial.request.input_tokens = "1";
    variants.push(partial);
    for (const e of variants) {
      const f = fixture(e),
        plan = await f.recovery.plan([reference]);
      expect(plan.items[0]).toMatchObject({ status: "unknown", fact: null });
      expect(
        (await f.recovery.apply([reference], plan.plan_sha256)).results[0]
          ?.status,
      ).toBe("unknown");
      expect(f.store.recoverFact).not.toHaveBeenCalled();
      expect(f.request).not.toHaveBeenCalled();
    }
  });
  it("does not reconstruct paid supplier accounting from a request-log estimate", () => {
    const e = evidence();
    Object.assign(e.request, {
      attempt_index: 0,
      usage_source: "reported",
      input_tokens: "1887",
      output_tokens: "8192",
      total_tokens: "10079",
      cached_input_tokens: "128",
      upstream_request_id: "supplier-request",
      dimension_status: { cache_write_input_tokens: "not_supported" },
    });
    e.error!.error_code = "OUTPUT_BUDGET_EXHAUSTED";
    expect(recoveryItem(reference, e)).toMatchObject({
      status: "unknown",
      fact: null,
    });
  });
  it("leaves already recorded or settled history unchanged", async () => {
    const e = evidence();
    e.fact = {
      ...recoveryItem(reference, e).fact!,
      source_event_id: "66666666-6666-4666-8666-666666666666",
    };
    e.delivered = true;
    const f = fixture(e),
      plan = await f.recovery.plan([reference]);
    expect(plan.items[0]).toMatchObject({ status: "recorded", fact: null });
    await f.recovery.apply([reference], plan.plan_sha256);
    expect(f.store.recoverFact).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });
  it("refuses an unreviewed or stale plan before any local or remote write", async () => {
    const f = fixture(),
      plan = await f.recovery.plan([reference]);
    await expect(f.recovery.apply([reference], "bad")).rejects.toThrow(
      "SHA256",
    );
    const changed = evidence();
    changed.request.dimension_status!["input_tokens"] = "not_reported";
    f.replace(changed);
    await expect(
      f.recovery.apply([reference], plan.plan_sha256),
    ).rejects.toThrow("plan changed");
    expect(f.store.recoverFact).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });
  it("retries the same persisted event after failed delivery and skips after acknowledgement", async () => {
    const f = fixture(),
      plan = await f.recovery.plan([reference]);
    f.request.mockRejectedValueOnce(new Error("network lost"));
    expect(
      (await f.recovery.apply([reference], plan.plan_sha256)).results[0]
        ?.status,
    ).toBe("pending_delivery");
    const first = structuredClone(f.state().fact);
    const restarted = new OperationsRecovery(f.store, f.client);
    expect(
      (await restarted.apply([reference], plan.plan_sha256)).results[0]?.status,
    ).toBe("delivered");
    expect(f.state().fact).toEqual(first);
    expect(
      (await restarted.apply([reference], plan.plan_sha256)).results[0]?.status,
    ).toBe("already_delivered");
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls.map((c) => c[2]?.["idempotency-key"])).toEqual([
      first!.source_event_id,
      first!.source_event_id,
    ]);
    expect(
      f.request.mock.calls.every(
        (c) => c[0] === `${reference.reservation_id}/settle`,
      ),
    ).toBe(true);
  });
  it("refuses changed evidence under the row lock and mismatched platform acknowledgements", async () => {
    const f = fixture(),
      plan = await f.recovery.plan([reference]);
    vi.mocked(f.store.recoverFact).mockRejectedValueOnce(
      new Error("changed evidence"),
    );
    await expect(
      f.recovery.apply([reference], plan.plan_sha256),
    ).rejects.toThrow("changed evidence");
    expect(f.request).not.toHaveBeenCalled();
    f.request.mockResolvedValueOnce({
      reservation_id: "other",
      source_event_id: plan.items[0]!.fact!.source_event_id,
      fact_recorded: true,
    });
    expect(
      (await f.recovery.apply([reference], plan.plan_sha256)).results[0]
        ?.status,
    ).toBe("pending_delivery");
    expect(f.store.delivered).not.toHaveBeenCalled();
  });
});
