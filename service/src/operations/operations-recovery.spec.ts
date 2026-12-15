/**
 * Original-attempt binding, evidence sufficiency and immutable recovery delivery.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-15
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  operationsRecoveryEntry,
  runOperationsRecovery,
} from "./operations-recovery.cli";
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

const cli = vi.hoisted(() => ({
  disconnect: vi.fn(),
  evidence: vi.fn(),
  recover: vi.fn(),
  delivered: vi.fn(),
  request: vi.fn(),
  mode: vi.fn(),
  configured: vi.fn(),
}));
vi.mock("../prisma", () => ({ prisma: { $disconnect: cli.disconnect } }));
vi.mock("./operations-outbox.repository", () => ({
  OperationsOutboxRepository: class {
    recoveryEvidence = cli.evidence;
    recoverFact = cli.recover;
    delivered = cli.delivered;
  },
}));
vi.mock("./operations-platform.client", () => ({
  OperationsPlatformClient: class {
    request = cli.request;
  },
}));
vi.mock("../platform/platform-s2s-token", () => ({
  PlatformS2sTokenProvider: class {
    mode = cli.mode;
    isConfigured = cli.configured;
  },
}));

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

// ============================================================================
// Exercise the real CLI parser and recovery logic with isolated manifest files.
// ============================================================================
describe("operations recovery command", () => {
  let directory: string,
    manifest: string,
    previousExit: typeof process.exitCode;
  beforeEach(async () => {
    vi.resetAllMocks();
    previousExit = process.exitCode;
    process.exitCode = undefined;
    directory = await mkdtemp(join(tmpdir(), "atlas-recovery-cli-"));
    manifest = join(directory, "references.json");
    await writeFile(manifest, JSON.stringify([reference]));
    vi.stubEnv(
      "DATABASE_URL",
      "postgresql://fixture:fixture@127.0.0.1/atlas_operations_cli",
    );
    vi.stubEnv("OPERATIONS_EXECUTION_ENABLED", "true");
    vi.stubEnv("PLATFORM_API_URL", "http://127.0.0.1:1");
    cli.evidence.mockResolvedValue(evidence());
    cli.recover.mockResolvedValue({ delivered: false });
    cli.disconnect.mockResolvedValue(undefined);
    cli.delivered.mockResolvedValue(undefined);
    cli.mode.mockReturnValue("bearer");
    cli.configured.mockReturnValue(true);
    cli.request.mockImplementation(
      async (_path: string, body: OperationsFact) => ({
        reservation_id: reference.reservation_id,
        source_event_id: body.source_event_id,
        fact_recorded: true,
      }),
    );
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    process.exitCode = previousExit;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });
  async function planHash(): Promise<string> {
    await runOperationsRecovery(["--manifest", manifest]);
    const output = JSON.parse(
      String(vi.mocked(console.log).mock.calls.at(-1)?.[0]),
    ) as { plan_sha256: string };
    return output.plan_sha256;
  }
  it("prints usage without opening storage or reading credentials", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await operationsRecoveryEntry(["--help"]);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("--expected-plan-sha256"),
    );
    expect(cli.evidence).not.toHaveBeenCalled();
    expect(cli.disconnect).not.toHaveBeenCalled();
  });
  it("defaults to a read-only plan with bounded database settings and no network calls", async () => {
    await runOperationsRecovery(["--manifest", manifest]);
    const url = new URL(process.env["DATABASE_URL"]!);
    expect(url.searchParams.get("options")).toContain(
      "default_transaction_read_only=on",
    );
    expect(url.searchParams.get("options")).toContain("statement_timeout=5000");
    expect(url.searchParams.get("application_name")).toBe(
      "atlas-original-attempt-recovery",
    );
    expect(cli.recover).not.toHaveBeenCalled();
    expect(cli.request).not.toHaveBeenCalled();
    expect(cli.disconnect).toHaveBeenCalledOnce();
    expect(String(vi.mocked(console.log).mock.calls[0]?.[0])).not.toContain(
      "fixture:fixture",
    );
  });
  it.each([
    [],
    ["--invalid"],
    ["--manifest"],
    ["--manifest", "--apply"],
    ["--manifest", "x", "--manifest", "y"],
    ["--apply", "--apply"],
    ["--manifest", "x", "--apply"],
    ["--manifest", "x", "--apply", "--expected-plan-sha256", "bad"],
    ["--manifest", "x", "--expected-plan-sha256", "a".repeat(64)],
  ])(
    "rejects malformed or ambiguous arguments before storage: %j",
    async (...args) => {
      await expect(runOperationsRecovery(args as string[])).rejects.toThrow();
      expect(cli.evidence).not.toHaveBeenCalled();
      expect(cli.recover).not.toHaveBeenCalled();
    },
  );
  it("rejects non-files, excessive manifests, malformed JSON and invalid database protocols", async () => {
    await expect(
      runOperationsRecovery(["--manifest", directory]),
    ).rejects.toThrow("bounded regular");
    await writeFile(manifest, "x".repeat(65537));
    await expect(
      runOperationsRecovery(["--manifest", manifest]),
    ).rejects.toThrow("bounded regular");
    await writeFile(manifest, "not-json");
    await expect(
      runOperationsRecovery(["--manifest", manifest]),
    ).rejects.toThrow();
    await writeFile(manifest, JSON.stringify([reference]));
    vi.stubEnv("DATABASE_URL", "https://example.test/not-a-database");
    await expect(
      runOperationsRecovery(["--manifest", manifest]),
    ).rejects.toThrow("PostgreSQL URL");
    expect(cli.evidence).not.toHaveBeenCalled();
  });
  it("requires configured delegated reporter and explicit execution enablement for apply", async () => {
    const args = [
      "--manifest",
      manifest,
      "--apply",
      "--expected-plan-sha256",
      "a".repeat(64),
    ];
    vi.stubEnv("OPERATIONS_EXECUTION_ENABLED", "false");
    await expect(runOperationsRecovery(args)).rejects.toThrow(
      "Configured operations reporter",
    );
    vi.stubEnv("OPERATIONS_EXECUTION_ENABLED", "true");
    cli.mode.mockReturnValue("header");
    await expect(runOperationsRecovery(args)).rejects.toThrow(
      "Configured operations reporter",
    );
    cli.mode.mockReturnValue("bearer");
    cli.configured.mockReturnValue(false);
    await expect(runOperationsRecovery(args)).rejects.toThrow(
      "Configured operations reporter",
    );
    cli.configured.mockReturnValue(true);
    vi.stubEnv("PLATFORM_API_URL", " ");
    await expect(runOperationsRecovery(args)).rejects.toThrow(
      "Configured operations reporter",
    );
    expect(cli.recover).not.toHaveBeenCalled();
    expect(cli.request).not.toHaveBeenCalled();
  });
  it("applies only the reviewed plan, prints a receipt and closes its database connection", async () => {
    const hash = await planHash();
    vi.stubEnv(
      "DATABASE_URL",
      "postgresql://fixture:fixture@127.0.0.1/atlas_operations_cli",
    );
    await runOperationsRecovery([
      "--manifest",
      manifest,
      "--apply",
      "--expected-plan-sha256",
      hash,
    ]);
    expect(cli.recover).toHaveBeenCalledOnce();
    expect(cli.request).toHaveBeenCalledOnce();
    expect(cli.delivered).toHaveBeenCalledWith(reference.reservation_id);
    expect(cli.disconnect).toHaveBeenCalledTimes(2);
    expect(String(vi.mocked(console.log).mock.calls.at(-1)?.[0])).toContain(
      '"status":"delivered"',
    );
    expect(process.exitCode).toBeUndefined();
  });
  it("reports unresolved evidence and failed delivery as incomplete, and sanitizes unexpected failures", async () => {
    const unknown = evidence();
    unknown.request.usage_source = "absent";
    cli.evidence.mockResolvedValue(unknown);
    let hash = await planHash();
    await runOperationsRecovery([
      "--manifest",
      manifest,
      "--apply",
      "--expected-plan-sha256",
      hash,
    ]);
    expect(process.exitCode).toBe(2);
    expect(cli.request).not.toHaveBeenCalled();
    cli.evidence.mockResolvedValue(evidence());
    hash = await planHash();
    cli.request.mockRejectedValue(new Error("unreachable"));
    await runOperationsRecovery([
      "--manifest",
      manifest,
      "--apply",
      "--expected-plan-sha256",
      hash,
    ]);
    expect(process.exitCode).toBe(2);
    expect(cli.delivered).not.toHaveBeenCalled();
    cli.evidence.mockRejectedValue(new Error("postgresql://secret:private@db"));
    await operationsRecoveryEntry(["--manifest", manifest]);
    expect(process.exitCode).toBe(1);
    expect(cli.disconnect).toHaveBeenCalledTimes(5);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("refused or failed"),
    );
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      "secret:private",
    );
  });
});
