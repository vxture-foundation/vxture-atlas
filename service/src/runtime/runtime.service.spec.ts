import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAiCompatibleProvider } from "../providers/openai-compatible.provider";
import { upstreamHealth } from "../health/upstream-health";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { HttpStatus, Logger } from "@nestjs/common";

import { YucerChatMeteringService } from "./yucer-chat-metering.service";
import { ACCEPTANCE_SCOPE, acceptanceIdentity, acceptanceInput } from "./acceptance-plan";
import { prisma } from "../prisma";
import { CallLifecycleService } from "../lifecycle/call-lifecycle.service";
import { PlatformEntitlementClient } from "../platform/platform-entitlement.client";
import { ModelRuntimeService } from "./runtime.service";
import { ModelCircuitBreakerService } from "./model-circuit-breaker.service";
import { UpstreamCallFailure } from "../providers/upstream-failure";
import { ProviderHttpError } from "../providers/base.provider";
import { metricsRegistry } from "./metrics.registry";
import {
  ModelRateLimiterService,
  rateLimitKey,
} from "../quota/model-rate-limiter.service";
import {
  MODEL_RUNTIME_ERROR_CODES,
  ModelRuntimeException,
  isModelRuntimeErrorCode,
  isRetryable,
} from "./runtime.errors";
import { resolveApiKey } from "./resolve-api-key";
import { errorFrame } from "../types/runtime.types";
import { V1_REQUEST_CONTRACT } from "./request-contract";
import type {
  AiModelRecord,
  ChatRequest,
  StreamEvent,
} from "../types/runtime.types";

// ── helpers ───────────────────────────────────────────────────────────────────

let loggerLogSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  loggerLogSpy = vi
    .spyOn(Logger.prototype, "log")
    .mockImplementation(() => undefined);
});

afterEach(() => {
  loggerLogSpy.mockRestore();
  delete process.env["ATLAS_SECRET_KEY"];
});

// Direct instantiation — constructor deps are unused by the methods under test.
/* eslint-disable @typescript-eslint/no-explicit-any */
const svc = new ModelRuntimeService(
  null as any,
  null as any,
  null as any,
  null as any,
  null as any,
  null as any,
  null as any,
  null as any,
);
/* eslint-enable @typescript-eslint/no-explicit-any */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const validate = (req: unknown): void => (svc as any).validateChatRequest(req);

function makeModel(overrides: Partial<AiModelRecord> = {}): AiModelRecord {
  return {
    id: "model-1",
    providerId: null,
    modelCode: "gpt-4o",
    modelName: "GPT-4o",
    provider: "openai",
    endpointUrl: "https://api.openai.com/v1",
    protocol: "openai",
    modelType: "chat",
    description: null,
    contextWindow: null,
    maxOutputTokens: null,
    capabilities: ["chat"],
    supportsStreaming: true,
    sort: 999,
    isActive: true,
    // A model with no key source is now refused before any upstream call
    // (the vault is the only source, ADR-003). A fixture without this is not a
    // servable model, which is why 59 tests failed the moment that hole closed.
    config: { managedKeyAlias: "test-key" },
    providerConfig: null,
    providerActive: true,
    createdBy: null,
    updatedBy: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    deprecatedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

/**
 * A real UUID, and load-bearing: `tenantId` is refused at the boundary unless
 * it is one (#198 section 4). The old fixture value `"tenant-1"` would now be
 * rejected, which is the point - the attribution column is `uuid`, so anything
 * else was being written NULL and vanishing from every tenant report.
 */
function makeRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
    // product_251 X-2: required on every /v1 call since 2026-08-16.
    taskId: "task-fixture",
    modelCode: "gpt-4o",
    messages: [{ role: "user", content: "Hello" }],
    ...overrides,
  };
}

// ── validateChatRequest ───────────────────────────────────────────────────────

describe("validateChatRequest", () => {
/**
 * product_251 X-2: `taskId` is required. The other tests in this file all send
 * one now, so they prove a request WITH it is not blocked - not that a request
 * without it is refused. That is this test's whole job, and it exists on all
 * four surfaces because the last pre-log fix in this repo covered chat only
 * while claiming to fix the class.
 */
  it("refuses a request with no taskId", () => {
    expect(() => validate({ ...makeRequest(), taskId: undefined })).toThrow(
      ModelRuntimeException,
    );
    expect(() => validate({ ...makeRequest(), taskId: "  " })).toThrow(
      ModelRuntimeException,
    );
  });

  it("throws when tenantId is missing", () => {
    expect(() => validate({ ...makeRequest(), tenantId: "" })).toThrow(
      ModelRuntimeException,
    );
  });

  it("throws when tenantId is whitespace", () => {
    expect(() => validate({ ...makeRequest(), tenantId: "   " })).toThrow(
      ModelRuntimeException,
    );
  });

  it("throws when modelCode is missing", () => {
    expect(() => validate({ ...makeRequest(), modelCode: "" })).toThrow(
      ModelRuntimeException,
    );
  });

  it("throws when modelCode is whitespace", () => {
    expect(() => validate({ ...makeRequest(), modelCode: "  " })).toThrow(
      ModelRuntimeException,
    );
  });

  it("throws when both modelCode and taskProfile are missing", () => {
    expect(() =>
      validate({ ...makeRequest(), modelCode: undefined }),
    ).toThrow(ModelRuntimeException);
  });

  it("accepts a taskProfile in place of modelCode", () => {
    expect(() =>
      validate({
        ...makeRequest(),
        modelCode: undefined,
        taskProfile: "summarization",
      }),
    ).not.toThrow();
  });

  it("throws when applicationId is empty", () => {
    expect(() =>
      validate({
        ...makeRequest(),
        applicationId: "",
        applicationType: "workflow",
      }),
    ).toThrow(ModelRuntimeException);
  });

  it("throws when applicationId is provided without applicationType", () => {
    expect(() =>
      validate({
        ...makeRequest(),
        applicationId: "550e8400-e29b-41d4-a716-446655440000",
      }),
    ).toThrow(ModelRuntimeException);
  });

  it("throws when applicationType is provided without applicationId or legacy agentId", () => {
    expect(() =>
      validate({
        ...makeRequest(),
        applicationType: "workflow",
      }),
    ).toThrow(ModelRuntimeException);
  });

  it("accepts legacy agentId without applicationType", () => {
    expect(() =>
      validate({
        ...makeRequest(),
        agentId: "550e8400-e29b-41d4-a716-446655440000",
      }),
    ).not.toThrow();
  });

  it("accepts explicit application scope", () => {
    expect(() =>
      validate({
        ...makeRequest(),
        applicationId: "550e8400-e29b-41d4-a716-446655440001",
        applicationType: "api_client",
      }),
    ).not.toThrow();
  });

  it("throws when messages is an empty array", () => {
    expect(() => validate({ ...makeRequest(), messages: [] })).toThrow(
      ModelRuntimeException,
    );
  });

  it("throws when a message has an invalid role", () => {
    expect(() =>
      validate({
        ...makeRequest(),
        messages: [{ role: "bot", content: "hi" }],
      }),
    ).toThrow(ModelRuntimeException);
  });

  it("throws when a user message has empty content", () => {
    expect(() =>
      validate({ ...makeRequest(), messages: [{ role: "user", content: "" }] }),
    ).toThrow(ModelRuntimeException);
  });

  it("throws when a user message has whitespace-only content", () => {
    expect(() =>
      validate({
        ...makeRequest(),
        messages: [{ role: "user", content: "   " }],
      }),
    ).toThrow(ModelRuntimeException);
  });

  it("accepts an assistant message with empty content when toolCalls are present", () => {
    const req = makeRequest({
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tc-1", name: "get_weather", arguments: {} }],
        },
      ],
    });
    expect(() => validate(req)).not.toThrow();
  });

  it("does not throw for a well-formed request", () => {
    expect(() => validate(makeRequest())).not.toThrow();
  });

  it("does not throw for a multi-turn conversation", () => {
    const req = makeRequest({
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello!" },
        { role: "user", content: "What is 2+2?" },
      ],
    });
    expect(() => validate(req)).not.toThrow();
  });

  it("refuses a non-UUID tenantId at the boundary", () => {
    // Accepting it was never harmless: the attribution column is `uuid`, so it
    // was written NULL and the traffic vanished from every tenant-dimension
    // report with nothing raised (#198 section 4).
    try {
      validate({ ...makeRequest(), tenantId: "org-acme/ws-main" });
      throw new Error("expected a rejection");
    } catch (error) {
      expect((error as ModelRuntimeException).getResponse()).toMatchObject({
        code: "INVALID_TENANT_ID",
        retryable: false,
      });
    }
  });

  it("still distinguishes absent from malformed", () => {
    // Two different caller mistakes, two different codes. Collapsing them
    // would send someone who forgot the field looking for a formatting bug.
    const codeFor = (tenantId: string): string => {
      try {
        validate({ ...makeRequest(), tenantId });
        return "none";
      } catch (error) {
        return (
          (error as ModelRuntimeException).getResponse() as { code: string }
        ).code;
      }
    };
    expect(codeFor("")).toBe("TENANT_ID_REQUIRED");
    expect(codeFor("org-acme/ws-main")).toBe("INVALID_TENANT_ID");
  });

  // product_251 X-1. The per-case tests above only assert THAT a request is
  // rejected; this asserts WHAT the caller is told, which is the part they
  // actually branch on. Before X-1 these all came back as Nest's bare
  // `{statusCode, message, error}` - no code at all - and a consumer had to
  // match on message text.
  it.each([
    [{ tenantId: "" }, "TENANT_ID_REQUIRED"],
    [{ modelCode: undefined }, "TARGET_SELECTOR_REQUIRED"],
    [
      { applicationId: "", applicationType: "workflow" as const },
      "APPLICATION_ID_REQUIRED",
    ],
    [
      { applicationId: "550e8400-e29b-41d4-a716-446655440000" },
      "APPLICATION_TYPE_REQUIRED",
    ],
    [{ applicationType: "workflow" as const }, "APPLICATION_ID_REQUIRED"],
    [{ usageType: "test" as const }, "USAGE_TYPE_INVALID"],
    [{ messages: [] }, "CHAT_MESSAGES_REQUIRED"],
    [
      { messages: [{ role: "bot" as unknown as "user", content: "hi" }] },
      "CHAT_MESSAGES_INVALID",
    ],
  ])("rejects %o with a vocabulary code", (patch, expectedCode) => {
    try {
      validate({ ...makeRequest(), ...patch });
      throw new Error(`expected ${expectedCode}, got no rejection`);
    } catch (error) {
      expect(error).toBeInstanceOf(ModelRuntimeException);
      expect((error as ModelRuntimeException).getResponse()).toMatchObject({
        code: expectedCode,
        retryable: false,
      });
    }
  });
});

// ── error vocabulary (product_251 X-1) ────────────────────────────────────────

describe("the published error vocabulary", () => {
  it("classifies every code, so `retryable` is never undefined on the wire", () => {
    for (const code of MODEL_RUNTIME_ERROR_CODES) {
      expect(typeof isRetryable(code)).toBe("boolean");
    }
  });

  it("puts `retryable` on the response body, not only on the class", () => {
    const error = new ModelRuntimeException(
      HttpStatus.TOO_MANY_REQUESTS,
      "RATE_LIMITED",
      "slow down",
      { retryAfterMs: 1_200 },
    );
    expect(error.getResponse()).toEqual({
      code: "RATE_LIMITED",
      message: "slow down",
      retryable: true,
      retryAfterMs: 1_200,
    });
  });

  it("separates a technical rate gate from a commercial quota ceiling", () => {
    // Both mean "not now", but only one is worth retrying unattended: retrying
    // a spent quota just floods the caller's own queue.
    expect(isRetryable("RATE_LIMITED")).toBe(true);
    expect(isRetryable("QUOTA_EXCEEDED")).toBe(false);
  });

  it("rejects a code that is not in the vocabulary", () => {
    expect(isModelRuntimeErrorCode("QUOTA_EXHAUSTED")).toBe(false);
    expect(isModelRuntimeErrorCode("overloaded_error")).toBe(false);
    expect(isModelRuntimeErrorCode("QUOTA_EXCEEDED")).toBe(true);
  });
});

// ── resolveApiKey ─────────────────────────────────────────────────────────────

describe("resolveApiKey - the vault is the only source", () => {
  /**
   * `config.apiKeyEnvVar` was the pre-vault path (ADR-003 replaced it) and this
   * function kept it as a fallback, leaving a credential with two sources.
   * Removed 2026-08-17; production carried zero models on it.
   *
   * The seven cases that used to live here all asserted the env path, plus the
   * `return ""` fallthrough for a model with no key source at all - which is
   * the more interesting removal: such a model called upstream with an EMPTY
   * key, and the 401 that came back was reported as PROVIDER_UNAVAILABLE. A
   * configuration hole arrived wearing an upstream outage's face.
   */
  const vaultKey = (value: string | null) =>
    vi.fn().mockResolvedValue(value);

  it("resolves through the vault when managedKeyAlias is set", async () => {
    const resolveManagedKey = vaultKey("sk-managed-456");

    const apiKey = await resolveApiKey(
      { resolveManagedKey },
      makeModel({ provider: "doubao", config: { managedKeyAlias: "primary" } }),
    );

    expect(apiKey).toBe("sk-managed-456");
    expect(resolveManagedKey).toHaveBeenCalledWith("doubao", "primary");
  });

  it("refuses a model with no key source instead of calling with an empty key", async () => {
    // The behaviour this change exists for. Previously: "" and a live upstream
    // call. Now: refused here, naming the model, before any request is made.
    await expect(
      resolveApiKey({ resolveManagedKey: vaultKey(null) }, makeModel({ config: null })),
    ).rejects.toMatchObject({ response: { code: "PROVIDER_UNAVAILABLE" } });
  });

  it("says how to fix it, and does not point at the retired env path", async () => {
    let message = "";
    try {
      await resolveApiKey({ resolveManagedKey: vaultKey(null) }, makeModel({ config: null }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("POST /capability/provider-keys");
    expect(message).toContain("only source");
  });

  it("ignores a leftover apiKeyEnvVar rather than honouring it", async () => {
    // A model row may still carry the old key. It must not resolve - two
    // sources for one credential is the thing the vault exists to prevent.
    process.env["LEGACY_KEY"] = "sk-from-env";
    await expect(
      resolveApiKey(
        { resolveManagedKey: vaultKey(null) },
        makeModel({ config: { apiKeyEnvVar: "LEGACY_KEY" } }),
      ),
    ).rejects.toMatchObject({ response: { code: "PROVIDER_UNAVAILABLE" } });
    delete process.env["LEGACY_KEY"];
  });

  it("refuses when the alias resolves to no active key", async () => {
    await expect(
      resolveApiKey(
        { resolveManagedKey: vaultKey(null) },
        makeModel({ provider: "doubao", config: { managedKeyAlias: "gone" } }),
      ),
    ).rejects.toMatchObject({ response: { code: "PROVIDER_UNAVAILABLE" } });
  });

  it('lets an endpoint-local provider serve with no key at all', async () => {
    // P1 regression guard: "private"/"custom"/"self-hosted" bake the credential
    // into the endpoint, so there is no key to resolve and no hole to report.
    for (const provider of ["private", "custom", "self-hosted"]) {
      expect(
        await resolveApiKey(
          { resolveManagedKey: vaultKey(null) },
          makeModel({ provider, config: null }),
        ),
      ).toBe("");
    }
  });
});

// ── runtime flow ─────────────────────────────────────────────────────────────

describe("ModelRuntimeService runtime flow", () => {
  function makeRuntime(
    overrides: {
      registry?: Record<string, unknown>;
      router?: Record<string, unknown>;
      quota?: Record<string, unknown>;
      chatMetering?: YucerChatMeteringService;
      lifecycle?: CallLifecycleService;
    } = {},
  ): {
    service: ModelRuntimeService;
    provider: {
      chat: ReturnType<typeof vi.fn>;
      chatStream: ReturnType<typeof vi.fn>;
    };
    fallbackProvider: {
      chat: ReturnType<typeof vi.fn>;
      chatStream: ReturnType<typeof vi.fn>;
    };
    quota: { assertAllowed: ReturnType<typeof vi.fn> };
    requestLog: {
      record: ReturnType<typeof vi.fn>;
      recordError: ReturnType<typeof vi.fn>;
    };
    entitlements: {
      resolve: ReturnType<typeof vi.fn>;
      reportTokens: ReturnType<typeof vi.fn>;
    };
    circuitBreaker: ModelCircuitBreakerService;
    rateLimiter: ModelRateLimiterService;
  } {
    const primary = makeModel({
      modelCode: "primary-model",
      provider: "primary",
      endpointUrl: "https://primary.example/v1",
      config: { managedKeyAlias: "test-key", fallbackModelCodes: ["fallback-model"] },
    });
    const fallback = makeModel({
      id: "model-2",
      modelCode: "fallback-model",
      provider: "fallback",
      endpointUrl: "https://fallback.example/v1",
    });
    const provider = {
      chat: vi.fn().mockResolvedValue({
        content: "primary response",
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      }),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text", delta: "primary stream" };
        yield {
          type: "done",
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      }),
    };
    const fallbackProvider = {
      chat: vi.fn().mockResolvedValue({
        content: "fallback response",
        promptTokens: 8,
        completionTokens: 4,
        totalTokens: 12,
      }),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text", delta: "fallback stream" };
        yield {
          type: "done",
          usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 },
        };
      }),
    };
    const registry = {
      getActiveModel: vi.fn((modelCode: string) => {
        if (modelCode === "primary-model") return Promise.resolve(primary);
        if (modelCode === "fallback-model") return Promise.resolve(fallback);
        return Promise.reject(
          new ModelRuntimeException(
            HttpStatus.NOT_FOUND,
            "MODEL_NOT_ROUTABLE",
            "missing model",
            { modelCode },
          ),
        );
      }),
      ...overrides.registry,
    };
    const router = {
      // resolve() 现在收整行模型（protocol 参与分发），不再只收 provider code。
      resolve: vi.fn((model: { provider: string }) =>
        model.provider === "fallback" ? fallbackProvider : provider,
      ),
      ...overrides.router,
    };
    const quota = {
      assertAllowed: vi.fn().mockResolvedValue({}),
      ...overrides.quota,
    };
    const providerKeys = {
      resolveKey: vi.fn().mockResolvedValue("sk-test-vault"),
    };
    // Real writes are covered in request-log.service.spec.ts; here the
    // point is that the runtime calls it, and that a logging failure never
    // propagates into the response.
    const requestLog = {
      record: vi.fn().mockResolvedValue(undefined),
      recordError: vi.fn().mockResolvedValue(undefined),
    };
    // The token report is covered in its own cases; default to "not
    // billed" so the pre-existing assertions stay about routing/fallback.
    const entitlements = {
      resolve: vi.fn().mockResolvedValue({ kind: "not-configured" }),
      reportTokens: vi.fn().mockResolvedValue({ billed: false }),
    };
    const circuitBreaker = new ModelCircuitBreakerService();
    const rateLimiter = new ModelRateLimiterService();

    return {
      requestLog,
      entitlements,
      service: new ModelRuntimeService(
        registry as never,
        router as never,
        quota as never,
        providerKeys as never,
        requestLog as never,
        entitlements as never,
        circuitBreaker,
        rateLimiter,
        undefined,
        overrides.lifecycle,
        overrides.chatMetering,
      ),
      provider,
      fallbackProvider,
      quota,
      circuitBreaker,
      rateLimiter,
    };
  }

  describe("Yucer nonstream measured-report delivery", () => {
    const auth = { mode: "obo" as const, scope: "tool:atlas", callerProductCode: "yucer", tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8", workspaceId: "workspace", userId: "alice" };
    function accounting() {
      const platform = new PlatformEntitlementClient();
      const send = vi.spyOn(platform, "reportTokens").mockResolvedValue({ billed: true, tokenEventId: "raw", creditsDeducted: 0 });
      const db = { $queryRawUnsafe: vi.fn().mockRejectedValue(new Error("isolated local queue unavailable")) };
      return { service: new YucerChatMeteringService(platform, db as never), send, db };
    }
    it("retains a known answer when auxiliary usage persistence fails", async () => {
      const a = accounting(), h = makeRuntime({ chatMetering: a.service });
      const result = await h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "logical" }), auth);
      expect(result.message.content).toBe("primary response");
      expect(h.provider.chat).toHaveBeenCalledTimes(1); expect(h.fallbackProvider.chat).not.toHaveBeenCalled();
      expect(a.send).toHaveBeenCalledTimes(1); expect(h.entitlements.reportTokens).not.toHaveBeenCalled();
      expect(h.requestLog.record.mock.calls[0]?.[0]).toMatchObject({ status: "success", meteringRequestId: a.send.mock.calls[0]![0].requestId });
    });
    it.each(["close", "provider_returned"])("delivers the known answer if only lifecycle %s acknowledgement fails", async failedPhase => {
      const a = accounting();
      const lifecycle = new CallLifecycleService({ $queryRawUnsafe: vi.fn(async (sql: string, ...values: unknown[]) => {
        if (failedPhase === "close" && sql.includes("finished_at=now()") || failedPhase === "provider_returned" && sql.includes("events=") && String(values[7]).includes("provider_returned")) throw new Error("completion metadata unavailable");
        if (sql.includes("INSERT INTO reqlog.call_lifecycle")) return [{ transport_attempt_id: "fixture" }];
        return [];
      }) } as never);
      const h = makeRuntime({ chatMetering: a.service, lifecycle });
      const result = await h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "a".repeat(64) }), auth, undefined, "12345678-1234-4123-8123-123456789abc");
      expect(result.message.content).toBe("primary response");
      expect(h.provider.chat).toHaveBeenCalledTimes(1); expect(h.fallbackProvider.chat).not.toHaveBeenCalled();
    });
    it("reports complete failed facts and fallback served facts under one physical invocation and distinct candidates", async () => {
      const a = accounting(), h = makeRuntime({ chatMetering: a.service });
      h.provider.chat.mockRejectedValue(new UpstreamCallFailure("measured failure", { promptTokens: 10, completionTokens: 3, totalTokens: 13, cachedInputTokens: 2 }));
      const result = await h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "logical" }), auth);
      expect(result.message.content).toBe("fallback response"); expect(a.send).toHaveBeenCalledTimes(2);
      expect(a.send.mock.calls[0]![0]).toMatchObject({ attemptIndex: 0, outcome: "failed", tokens: { input: 8, output: 3, cacheRead: 2, cacheWrite: 0 } });
      expect(a.send.mock.calls[1]![0]).toMatchObject({ attemptIndex: 1 });
      expect(a.send.mock.calls[0]![0].requestId).toBe(a.send.mock.calls[1]![0].requestId);
      expect(a.send.mock.calls[0]![0].requestId).not.toBe("logical");
      expect(h.requestLog.record.mock.calls[0]?.[0]).toMatchObject({ usageSource: "reported", inputTokens: 10, outputTokens: 3 });
    });
    it("keeps partial failed usage NULL rather than reporting invented dimensions", async () => {
      const a = accounting(), h = makeRuntime({ chatMetering: a.service });
      h.provider.chat.mockRejectedValue(new UpstreamCallFailure("partial failure", { promptTokens: 7 }));
      await h.service.chat(makeRequest({ modelCode: "primary-model" }), auth);
      expect(a.send).toHaveBeenCalledTimes(1); expect(a.send.mock.calls[0]![0].attemptIndex).toBe(1);
      const row = h.requestLog.record.mock.calls[0]![0]; expect(row.usageSource).toBe("partial"); expect(row.outputTokens).toBeUndefined();
    });
    it("does not dispatch fallback after an ambiguous supplier transport outcome", async () => {
      const a = accounting(), h = makeRuntime({ chatMetering: a.service });
      h.provider.chat.mockRejectedValue(new TypeError("fetch failed after supplier accepted"));
      await expect(h.service.chat(makeRequest({ modelCode: "primary-model" }), auth)).rejects.toMatchObject({ code: "INFERENCE_RESULT_UNKNOWN" });
      expect(h.provider.chat).toHaveBeenCalledTimes(1); expect(h.fallbackProvider.chat).not.toHaveBeenCalled(); expect(a.send).not.toHaveBeenCalled();
    });
    it("leaves streaming and other product reports on their original path", async () => {
      const a = accounting(), h = makeRuntime({ chatMetering: a.service });
      await h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "other-logical" }), { ...auth, callerProductCode: "other" });
      expect(a.send.mock.calls[0]![0].requestId).toBe("other-logical"); expect(a.db.$queryRawUnsafe).not.toHaveBeenCalled();
      for await (const _event of h.service.chatStream(makeRequest({ modelCode: "primary-model", requestId: "stream-logical" }), auth)) { /* Observe completion. */ }
      expect(a.send.mock.calls[1]![0].requestId).toBe("stream-logical"); expect(a.db.$queryRawUnsafe).not.toHaveBeenCalled();
    });
    it("fixed partial-delivery injection preserves the actual vendor receipt, records NULL output and never falls back or charges invented usage", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-15T12:00:00Z"));
      const guardQuery = vi.spyOn(prisma, "$queryRawUnsafe").mockResolvedValue([{ other_attempts: 0 }]);
      try {
        const a = accounting();
        const lifecycle = new CallLifecycleService({ $queryRawUnsafe: vi.fn(async (sql: string) =>
          sql.includes("INSERT INTO") ? [{ transport_attempt_id: "fixture" }] : []) } as never);
        const model = makeModel({ modelCode: "deepseek-v4-flash", provider: "deepseek", config: { managedKeyAlias: "test-key",
          wire: { thinking: { off: { thinking: { type: "disabled" } } } } } });
        const h = makeRuntime({ chatMetering: a.service, lifecycle, registry: {
          resolveEndpoint: vi.fn().mockResolvedValue({ modelCode: model.modelCode, fallbackModelCodes: [] }),
          getActiveModel: vi.fn().mockResolvedValue(model),
        } });
        h.provider.chat.mockResolvedValue({ content: "synthetic", promptTokens: 7, completionTokens: 2, totalTokens: 9, usageReported: true,
          upstream: { rawUsage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } } });
        const { inputBytes: _, ...body } = acceptanceInput("partial-usage");
        await expect(h.service.chat({ ...body, tenantId: ACCEPTANCE_SCOPE.tenantId, taskId: ACCEPTANCE_SCOPE.taskId,
          requestId: acceptanceIdentity("partial-usage").logicalCallId }, { callerProductCode: "yucer", mode: "obo", scope: "tool:atlas",
          tenantId: ACCEPTANCE_SCOPE.tenantId, workspaceId: ACCEPTANCE_SCOPE.workspaceId, userId: ACCEPTANCE_SCOPE.actorSub }, undefined,
          "12345678-1234-4123-8123-123456789abc")).rejects.toMatchObject({ code: "INFERENCE_RESULT_UNKNOWN" });
        expect(h.provider.chat).toHaveBeenCalledTimes(1);
        expect(h.fallbackProvider.chat).not.toHaveBeenCalled();
        expect(a.send).not.toHaveBeenCalled();
        expect(h.requestLog.record).toHaveBeenCalledTimes(1);
        expect(h.requestLog.record.mock.calls[0]![0]).toMatchObject({ usageSource: "partial", inputTokens: 7,
          upstreamUsage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } });
        expect(h.requestLog.record.mock.calls[0]![0].outputTokens).toBeUndefined();
      } finally { guardQuery.mockRestore(); clock.mockRestore(); }
    });
  });

  describe("completed stream health", () => {
    beforeEach(() => upstreamHealth.resetForTests());
    afterEach(() => upstreamHealth.resetForTests());

    async function drain(events: StreamEvent[]) {
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield* events;
      });
      for await (const _event of h.service.chatStream(makeRequest({ modelCode: "primary-model" }))) {
        // Consume completion so health and usage bookkeeping run.
      }
      return h;
    }

    it("degrades after three empty streams and recovers on real text", async () => {
      for (let i = 0; i < 3; i++) await drain([{ type: "done", finishReason: "stop" }]);
      expect(upstreamHealth.modelState("primary-model")).toBe("degraded");
      await drain([{ type: "text", delta: "answer" }, { type: "done" }]);
      expect(upstreamHealth.modelState("primary-model")).toBe("ok");
    });

    it("counts an iterator with no frames and whitespace-only answers as empty", async () => {
      await drain([]);
      await drain([{ type: "text", delta: " \n" }, { type: "done" }]);
      await drain([{ type: "reasoning", delta: "thinking" }, { type: "done", finishReason: "stop" }]);
      expect(upstreamHealth.modelState("primary-model")).toBe("degraded");
    });

    it("does not blame or clear health for a reasoning-only exhausted output budget", async () => {
      for (let i = 0; i < 3; i++) await drain([{ type: "done" }]);
      await drain([{ type: "reasoning", delta: "thinking" }, { type: "done", finishReason: "length" }]);
      expect(upstreamHealth.modelState("primary-model")).toBe("degraded");
    });

    it("counts a tool call as a usable answer and preserves usage accounting", async () => {
      for (let i = 0; i < 3; i++) await drain([{ type: "done" }]);
      const h = await drain([
        { type: "tool_call", toolCall: { id: "call-1", name: "lookup", arguments: {} } },
        { type: "done", usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 } },
      ]);
      expect(upstreamHealth.modelState("primary-model")).toBe("ok");
      expect(h.requestLog.record).toHaveBeenCalledWith(expect.objectContaining({ totalTokens: 5, toolCallsMade: 1 }));
    });

    it("still counts an exhausted stream without reasoning as empty", async () => {
      for (let i = 0; i < 3; i++) await drain([{ type: "done", finishReason: "length" }]);
      expect(upstreamHealth.modelState("primary-model")).toBe("degraded");
    });

    it("recognizes reasoning usage when the provider sends no reasoning delta", async () => {
      for (let i = 0; i < 3; i++) await drain([{
        type: "done", finishReason: "length",
        usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5, reasoningTokens: 3 },
      }]);
      expect(upstreamHealth.modelState("primary-model")).toBeUndefined();
    });
  });

  // The gap this validation could have created, closed in the same change.
  //
  // validateChatRequest runs before the in-flight gauge and before the first
  // reqlog write, so everything it refuses leaves no row, no error record and
  // no log line. Tightening a rule without this would have traded one silent
  // failure (#198 section 4: the traffic vanishes from tenant reports) for
  // another (the traffic vanishes entirely, and nobody can tell who still
  // needs to migrate).
  it("counts a pre-log rejection against the product that sent it", async () => {
    const { service } = makeRuntime();
    const before = await metricsRegistry.scrape();

    await expect(
      service.chat(makeRequest({ tenantId: "org-acme/ws-main" }), {
        callerProductCode: "vxtpl",
        workspaceId: "ws-1",
      } as never),
    ).rejects.toMatchObject({ code: "INVALID_TENANT_ID" });

    const after = await metricsRegistry.scrape();
    expect(after).toContain("model_request_rejections_total");
    expect(after).toContain('code="INVALID_TENANT_ID"');
    expect(after).toContain('product="vxtpl"');
    expect(after).not.toBe(before);
  });

  it("counts a routing rejection too, not just a validation one", async () => {
    // The blind spot is the position in the request path, not the kind of
    // check: resolveRoute throws before the gauge and before the first log
    // line exactly as validation does. ENDPOINT_NOT_ROUTABLE is also what a
    // caller sees the moment an operator deactivates an endpoint, which is
    // when "who is still calling this" actually gets asked.
    const resolveEndpoint = vi
      .fn()
      .mockRejectedValue(
        new ModelRuntimeException(
          HttpStatus.NOT_FOUND,
          "ENDPOINT_NOT_ROUTABLE",
          "no live endpoint",
        ),
      );
    const { service } = makeRuntime({ registry: { resolveEndpoint } });

    await expect(
      service.chat(
        {
        taskId: "task-fixture",
          ...makeRequest(),
          modelCode: undefined,
          endpointCode: "chat/default",
        } as unknown as ChatRequest,
        { callerProductCode: "karda", workspaceId: "ws-1" } as never,
      ),
    ).rejects.toMatchObject({ code: "ENDPOINT_NOT_ROUTABLE" });

    const scrape = await metricsRegistry.scrape();
    expect(scrape).toContain('code="ENDPOINT_NOT_ROUTABLE"');
    expect(scrape).toContain('product="karda"');
  });

  it("throws grant denied before provider call", async () => {
    const { service, provider, entitlements } = makeRuntime({
      quota: {
        assertAllowed: vi
          .fn()
          .mockRejectedValue(
            new ModelRuntimeException(
              HttpStatus.FORBIDDEN,
              "NOT_ENTITLED",
              "no grant",
            ),
          ),
      },
    });

    await expect(
      service.chat(makeRequest({ modelCode: "primary-model" })),
    ).rejects.toMatchObject({ code: "NOT_ENTITLED" });
    expect(provider.chat).not.toHaveBeenCalled();
    expect(entitlements.reportTokens).not.toHaveBeenCalled();
  });

  // The trap the X-1 rename walked into: `runtimeStatusFromError` compares the
  // error code against a literal. While `readRuntimeErrorCode` returned
  // `string | null`, retiring the old code left that comparison compiling
  // happily and silently reclassified every refusal as `provider_error` - so
  // reqlog and `model_requests_total{status=...}` would have read as an
  // upstream outage while Atlas was in fact rejecting on permissions.
  // Narrowing the return type to the vocabulary makes it a compile error;
  // this states the intent for whoever is tempted to widen it back.
  it("records an entitlement refusal under its own error code, not as a provider failure", async () => {
    const { service, requestLog } = makeRuntime({
      quota: {
        assertAllowed: vi
          .fn()
          .mockRejectedValue(
            new ModelRuntimeException(
              HttpStatus.FORBIDDEN,
              "NOT_ENTITLED",
              "no grant reaches this model",
            ),
          ),
      },
    });

    await expect(
      service.chat(makeRequest({ modelCode: "primary-model" })),
    ).rejects.toMatchObject({ code: "NOT_ENTITLED" });

    expect(requestLog.recordError).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: "NOT_ENTITLED" }),
    );
  });

  it("throws quota exceeded before provider call", async () => {
    const { service, provider, entitlements } = makeRuntime({
      quota: {
        assertAllowed: vi
          .fn()
          .mockRejectedValue(
            new ModelRuntimeException(
              HttpStatus.FORBIDDEN,
              "QUOTA_EXCEEDED",
              "quota exhausted",
            ),
          ),
      },
    });

    await expect(
      service.chat(makeRequest({ modelCode: "primary-model" })),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    expect(provider.chat).not.toHaveBeenCalled();
    expect(entitlements.reportTokens).not.toHaveBeenCalled();
  });

  // Found 2026-08-18, still true until 2026-09-30: the quota gate throws
  // RATE_LIMITED without a requestId, so enrichRuntimeError rebuilt it - and
  // the rebuild copied only modelCode/provider. retryAfterMs never reached the
  // body, so RetryAfterFilter never sent the Retry-After header either.
  it("keeps retryAfterMs when a rate-limit refusal is enriched with the requestId", async () => {
    const { service } = makeRuntime({
      quota: {
        assertAllowed: vi
          .fn()
          .mockRejectedValue(
            new ModelRuntimeException(
              HttpStatus.TOO_MANY_REQUESTS,
              "RATE_LIMITED",
              "slow down",
              { modelCode: "primary-model", retryAfterMs: 1_200 },
            ),
          ),
      },
    });

    const error: unknown = await service
      .chat(makeRequest({ modelCode: "primary-model" }))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ModelRuntimeException);
    expect((error as ModelRuntimeException).getResponse()).toMatchObject({
      code: "RATE_LIMITED",
      retryAfterMs: 1_200,
      requestId: expect.any(String),
    });
  });

  it("falls back to configured model when primary provider fails", async () => {
    const { service, provider, fallbackProvider, requestLog } = makeRuntime();
    provider.chat.mockRejectedValueOnce(new Error("primary unavailable"));

    const response = await service.chat(
      makeRequest({
        modelCode: "primary-model",
        requestId: "request-1",
      }),
    );

    expect(provider.chat).toHaveBeenCalledTimes(1);
    expect(fallbackProvider.chat).toHaveBeenCalledTimes(1);
    expect(response.modelCode).toBe("fallback-model");
    expect(response.message.content).toBe("fallback response");
    expect(requestLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "request-1",
        status: "success",
        modelCode: "fallback-model",
      }),
    );
  });

  describe("circuit breaker", () => {
    it("skips a tripped primary and goes straight to the fallback, without calling its provider", async () => {
      const { service, provider, fallbackProvider, circuitBreaker } =
        makeRuntime();
      for (let i = 0; i < 5; i += 1) {
        circuitBreaker.recordFailure("primary-model");
      }

      const response = await service.chat(
        makeRequest({ modelCode: "primary-model", requestId: "request-1" }),
      );

      expect(provider.chat).not.toHaveBeenCalled();
      expect(fallbackProvider.chat).toHaveBeenCalledTimes(1);
      expect(response.modelCode).toBe("fallback-model");
    });

    it("still tries a tripped candidate when it is the last one left, rather than failing the request outright", async () => {
      const { service, provider, fallbackProvider, circuitBreaker } =
        makeRuntime();
      for (let i = 0; i < 5; i += 1) {
        circuitBreaker.recordFailure("primary-model");
        circuitBreaker.recordFailure("fallback-model");
      }

      const response = await service.chat(
        makeRequest({ modelCode: "primary-model", requestId: "request-1" }),
      );

      expect(provider.chat).not.toHaveBeenCalled();
      expect(fallbackProvider.chat).toHaveBeenCalledTimes(1);
      expect(response.modelCode).toBe("fallback-model");
    });

    it("records a provider failure against the breaker on every fallback, tripping it after repeated failures", async () => {
      const { service, provider, circuitBreaker } = makeRuntime();
      provider.chat.mockRejectedValue(new Error("primary unavailable"));

      for (let i = 0; i < 5; i += 1) {
        await service.chat(
          makeRequest({ modelCode: "primary-model", requestId: `request-${i}` }),
        );
      }

      expect(circuitBreaker.isTripped("primary-model")).toBe(true);
    });

    // Liaison 40-2609291955. Once bodies up to MAX_REQUEST_BODY_BYTES get
    // through, an over-context or over-size request reaches the upstream and
    // comes back 400/413. Counted as a provider failure and labelled
    // retryable, one caller's retries would trip the model for every product.
    it("does not count an upstream content refusal against the breaker, and answers it as non-retryable", async () => {
      const { service, provider, fallbackProvider, circuitBreaker } =
        makeRuntime();
      const refusal = new ProviderHttpError(
        "primary request failed with status 400",
        400,
        "primary",
        '{"error":{"message":"This model\'s maximum context length is 131072 tokens"}}',
      );
      provider.chat.mockRejectedValue(refusal);
      fallbackProvider.chat.mockRejectedValue(
        new ProviderHttpError("fallback 413", 413, "fallback", "request too large"),
      );

      let last: unknown;
      for (let i = 0; i < 6; i += 1) {
        last = await service
          .chat(makeRequest({ modelCode: "primary-model", requestId: `r-${i}` }))
          .catch((error: unknown) => error);
      }

      expect(circuitBreaker.isTripped("primary-model")).toBe(false);
      expect(circuitBreaker.isTripped("fallback-model")).toBe(false);
      // Still failed over: a fallback with a larger window may take it.
      expect(fallbackProvider.chat).toHaveBeenCalledTimes(6);
      expect(last).toBeInstanceOf(ModelRuntimeException);
      const error = last as ModelRuntimeException;
      expect(error.getStatus()).toBe(422);
      expect(error.getResponse()).toMatchObject({
        code: "UPSTREAM_REJECTED_REQUEST",
        retryable: false,
        provider: "fallback",
      });
      expect((error.getResponse() as { message: string }).message).toContain(
        "request too large",
      );
    });

    // B6: the caller's total budget. Real 1s deadlines (the floor), so these
    // run on real timers; each asserts everything it can in one wait.
    describe("timeoutMs (B6)", () => {
      /** Hangs until the signal fires, then rejects with its reason - what fetch does. */
      const hangUntilAborted = (req: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          req.signal?.addEventListener("abort", () => reject(req.signal?.reason));
        });

      it("cancels the upstream call when the budget runs out: 504 DEADLINE_EXCEEDED, no fallback, no breaker count", async () => {
        const { service, provider, fallbackProvider, circuitBreaker, requestLog } = makeRuntime();
        provider.chat.mockImplementation(hangUntilAborted);
        const recordFailure = vi.spyOn(circuitBreaker, "recordFailure");

        const error = (await service
          .chat(makeRequest({ modelCode: "primary-model", requestId: "d1", timeoutMs: 1000 }))
          .catch((e: unknown) => e)) as ModelRuntimeException;

        expect(error.getStatus()).toBe(504);
        expect(error.getResponse()).toMatchObject({ code: "DEADLINE_EXCEEDED", retryable: false });
        expect(provider.chat.mock.calls[0]?.[0].signal).toBeInstanceOf(AbortSignal);
        expect(fallbackProvider.chat).not.toHaveBeenCalled();
        expect(recordFailure).not.toHaveBeenCalled();
        // Usage-record batch 2 (H4): the row says the budget cut it, not a fault.
        expect(requestLog.record).toHaveBeenCalledWith(
          expect.objectContaining({ requestId: "d1", cancelledBy: "deadline", streamed: false }),
        );
      });

      it("on a stream: reported as the budget (not a disconnect), and no fallback starts on a spent budget", async () => {
        const { service, provider, fallbackProvider } = makeRuntime();
        // Deadline fires before any output, so the "partial output already
        // sent" rule does not stop the fallback - only the deadline check can.
        provider.chatStream.mockImplementation(async function* (req: { signal?: AbortSignal }) {
          await hangUntilAborted(req);
        });
        // The controller always passes a client signal on a stream.
        const client = new AbortController();

        let caught: unknown;
        try {
          for await (const _ of service.chatStream(
            makeRequest({ modelCode: "primary-model", requestId: "d2", timeoutMs: 1000 }),
            undefined,
            client.signal,
          )) {
            // drain
          }
        } catch (error) {
          caught = error;
        }

        expect((caught as ModelRuntimeException).getResponse()).toMatchObject({ code: "DEADLINE_EXCEEDED" });
        expect(fallbackProvider.chatStream).not.toHaveBeenCalled();
      });

      it.each([0, 999, 600_001, 1500.5])("refuses timeoutMs %s before any upstream call", async (timeoutMs) => {
        const { service, provider } = makeRuntime();

        const error = (await service
          .chat(makeRequest({ modelCode: "primary-model", requestId: "d3", timeoutMs }))
          .catch((e: unknown) => e)) as ModelRuntimeException;

        expect(error.getResponse()).toMatchObject({ code: "CHAT_TIMEOUT_INVALID" });
        expect(provider.chat).not.toHaveBeenCalled();
      });

      it("adds no deadline when none was asked - today's behaviour", async () => {
        const { service, provider } = makeRuntime();

        await service.chat(makeRequest({ modelCode: "primary-model", requestId: "d4" }));

        expect(provider.chat.mock.calls[0]?.[0]).not.toHaveProperty("signal");
      });
    });

    describe("tool-compatible routing (#141)", () => {
      const tools = [{ name: "lookup", description: "Lookup a company", parameters: { type: "object" } }];
      function withTools(primarySupports: boolean, fallbackSupports: boolean) {
        return makeRuntime({ registry: {
          getActiveModel: vi.fn(async (code: string) => makeModel({
            modelCode: code,
            provider: code === "primary-model" ? "primary" : "fallback",
            config: {
              managedKeyAlias: "test-key",
              fallbackModelCodes: code === "primary-model" ? ["fallback-model"] : [],
              wire: { supports: { tools: code === "primary-model" ? primarySupports : fallbackSupports } },
            },
          })),
        } });
      }

      it.each([false, true])("uses a compatible fallback without calling an incompatible primary (stream=%s)", async (stream) => {
        const { service, provider, fallbackProvider, requestLog } = withTools(false, true);
        const req = makeRequest({ modelCode: "primary-model", tools, toolChoice: "auto" });
        if (stream) {
          const events = [];
          for await (const event of service.chatStream(req)) events.push(event);
          expect(events.some((event) => event.type === "done")).toBe(true);
          expect(fallbackProvider.chatStream).toHaveBeenCalledTimes(1);
        } else {
          expect((await service.chat(req)).modelCode).toBe("fallback-model");
          expect(fallbackProvider.chat).toHaveBeenCalledWith(expect.objectContaining({ tools, toolChoice: "auto" }));
        }
        expect(provider.chat).not.toHaveBeenCalled();
        expect(provider.chatStream).not.toHaveBeenCalled();
        expect(requestLog.record).toHaveBeenCalledWith(expect.objectContaining({ attemptIndex: 1 }));
      });

      it("sends tool definitions to a real HTTP upstream after skipping the incompatible primary", async () => {
        const bodies: Record<string, unknown>[] = [];
        const upstream = createServer(async (req, res) => {
          let raw = "";
          for await (const chunk of req) raw += String(chunk);
          bodies.push(JSON.parse(raw) as Record<string, unknown>);
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: null,
            tool_calls: [{ id: "lookup-1", type: "function", function: { name: "lookup", arguments: "{}" } }],
          }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
        });
        await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
        const endpointUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
        try {
          const adapter = new OpenAiCompatibleProvider();
          const { service, requestLog } = makeRuntime({ registry: {
            getActiveModel: vi.fn(async (code: string) => makeModel({
              modelCode: code, endpointUrl,
              config: { managedKeyAlias: "test-key", fallbackModelCodes: code === "primary-model" ? ["fallback-model"] : [],
                wire: { supports: { tools: code !== "primary-model" } } },
            })),
          }, router: { resolve: () => adapter } });
          const response = await service.chat(makeRequest({ modelCode: "primary-model", tools, toolChoice: "required" }));
          expect(response.modelCode).toBe("fallback-model");
          expect(response.message.toolCalls).toEqual([{ id: "lookup-1", name: "lookup", arguments: {} }]);
          expect(bodies).toHaveLength(1);
          expect(bodies[0]).toMatchObject({ model: "fallback-model", tool_choice: "required", tools: [{ type: "function", function: { name: "lookup" } }] });
          expect(requestLog.record).toHaveBeenCalledWith(expect.objectContaining({ modelCode: "fallback-model", attemptIndex: 1 }));
        } finally {
          upstream.closeAllConnections();
          await new Promise<void>((resolve, reject) => upstream.close((err) => err ? reject(err) : resolve()));
        }
      });

      it("refuses an entirely incompatible chain before spend and records the refusal", async () => {
        const { service, provider, fallbackProvider, quota, requestLog } = withTools(false, false);
        await expect(service.chat(makeRequest({ modelCode: "primary-model", tools })))
          .rejects.toMatchObject({ code: "TOOL_CALLING_UNSUPPORTED" });
        expect(provider.chat).not.toHaveBeenCalled();
        expect(fallbackProvider.chat).not.toHaveBeenCalled();
        expect(quota.assertAllowed).not.toHaveBeenCalled();
        expect(requestLog.recordError).toHaveBeenCalled();
      });

      it("never downgrades to a text-only fallback after a compatible primary fails", async () => {
        const { service, provider, fallbackProvider } = withTools(true, false);
        provider.chat.mockRejectedValue(new Error("primary down"));
        await expect(service.chat(makeRequest({ modelCode: "primary-model", tools }))).rejects.toBeDefined();
        expect(fallbackProvider.chat).not.toHaveBeenCalled();
      });

      it("leaves ordinary chat available on a text-only model", async () => {
        const { service, provider } = withTools(false, false);
        await service.chat(makeRequest({ modelCode: "primary-model" }));
        expect(provider.chat).toHaveBeenCalledTimes(1);
      });

      it("checks toolChoice support separately from tool definitions", async () => {
        const model = makeModel({ config: { managedKeyAlias: "test-key", wire: { supports: { tools: true, toolChoice: false } } } });
        const { service, provider } = makeRuntime({ registry: { getActiveModel: vi.fn(async () => model) } });
        await expect(service.chat(makeRequest({ modelCode: "primary-model", tools, toolChoice: "required" })))
          .rejects.toMatchObject({ code: "TOOL_CALLING_UNSUPPORTED" });
        expect(provider.chat).not.toHaveBeenCalled();
      });

      it("recognizes tool-result continuation even when definitions are omitted", async () => {
        const { service, provider } = withTools(false, true);
        await service.chat(makeRequest({ modelCode: "primary-model", messages: [
          { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "lookup", arguments: {} }] },
          { role: "tool", content: "Company report", toolCallId: "call-1" },
        ] }));
        expect(provider.chat).not.toHaveBeenCalled();
      });
    });

    // ADR-009: thinking is a per-call parameter, honoured through the
    // model's config.wire.thinking or refused - never silently dropped.
    describe("thinking (ADR-009)", () => {
      const BOTH = { off: { thinking: { type: "disabled" } }, on: { thinking: { type: "enabled" } } };
      function withWire(
        primaryThinking: Record<string, unknown> | undefined,
        fallbackThinking: Record<string, unknown> | undefined,
      ) {
        const primary = makeModel({
          modelCode: "primary-model",
          provider: "primary",
          config: {
            managedKeyAlias: "test-key",
            fallbackModelCodes: ["fallback-model"],
            ...(primaryThinking ? { wire: { thinking: primaryThinking } } : {}),
          },
        });
        const fallback = makeModel({
          id: "model-2",
          modelCode: "fallback-model",
          provider: "fallback",
          config: {
            managedKeyAlias: "test-key",
            ...(fallbackThinking ? { wire: { thinking: fallbackThinking } } : {}),
          },
        });
        return makeRuntime({
          registry: {
            getActiveModel: vi.fn((code: string) =>
              Promise.resolve(code === "primary-model" ? primary : fallback),
            ),
          },
        });
      }

      it("refuses a mode the primary cannot run, before any upstream call", async () => {
        const { service, provider } = withWire({ on: {} }, BOTH);

        const error = (await service
          .chat(makeRequest({ modelCode: "primary-model", requestId: "t1", thinking: "off" }))
          .catch((e: unknown) => e)) as ModelRuntimeException;

        expect(error.getStatus()).toBe(422);
        expect(error.getResponse()).toMatchObject({
          code: "THINKING_MODE_UNSUPPORTED",
          retryable: false,
          modelCode: "primary-model",
        });
        expect(provider.chat).not.toHaveBeenCalled();
      });

      it("passes the mode to the adapter and echoes it", async () => {
        const { service, provider } = withWire(BOTH, BOTH);

        const response = await service.chat(
          makeRequest({ modelCode: "primary-model", requestId: "t2", thinking: "off" }),
        );

        expect(provider.chat).toHaveBeenCalledWith(expect.objectContaining({ thinking: "off" }));
        expect(response.thinking).toBe("off");
      });

      it("skips a fallback that cannot run the mode, rather than serving it the default", async () => {
        const { service, provider, fallbackProvider } = withWire(BOTH, undefined);
        provider.chat.mockRejectedValue(new Error("primary down"));

        await service
          .chat(makeRequest({ modelCode: "primary-model", requestId: "t3", thinking: "off" }))
          .catch(() => undefined);

        expect(fallbackProvider.chat).not.toHaveBeenCalled();
      });

      it("echoes null and sends no mode when none was asked - today's behaviour", async () => {
        const { service, provider } = withWire(undefined, undefined);

        const response = await service.chat(makeRequest({ modelCode: "primary-model", requestId: "t4" }));

        expect(response.thinking).toBeNull();
        expect(provider.chat.mock.calls[0]?.[0]).not.toHaveProperty("thinking");
      });

      it("refuses a value outside the vocabulary instead of treating it as not asked", async () => {
        const { service, provider } = withWire(BOTH, BOTH);

        const error = (await service
          .chat(makeRequest({ modelCode: "primary-model", requestId: "t5", thinking: "auto" as never }))
          .catch((e: unknown) => e)) as ModelRuntimeException;

        expect(error.getStatus()).toBe(400);
        expect(error.getResponse()).toMatchObject({ code: "CHAT_THINKING_INVALID" });
        expect(provider.chat).not.toHaveBeenCalled();
      });
    });

    // ADR-008: the narrower code when the refusal is recognisably a context
    // overflow - same status, same handling, only the code differs.
    it("answers a recognised context overflow as CONTEXT_LENGTH_EXCEEDED, with the same handling", async () => {
      const { service, provider, fallbackProvider, circuitBreaker } = makeRuntime();
      const overflow = new ProviderHttpError(
        "status 400",
        400,
        "primary",
        JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length is 131072 tokens" } }),
      );
      provider.chat.mockRejectedValue(overflow);
      fallbackProvider.chat.mockRejectedValue(overflow);

      let last: unknown;
      for (let i = 0; i < 6; i += 1) {
        last = await service
          .chat(makeRequest({ modelCode: "primary-model", requestId: `o-${i}` }))
          .catch((error: unknown) => error);
      }

      expect(circuitBreaker.isTripped("primary-model")).toBe(false);
      expect(fallbackProvider.chat).toHaveBeenCalledTimes(6);
      expect((last as ModelRuntimeException).getStatus()).toBe(422);
      expect((last as ModelRuntimeException).getResponse()).toMatchObject({
        code: "CONTEXT_LENGTH_EXCEEDED",
        retryable: false,
      });
    });

    // Walkthrough 2026-09-30: a thinking model that spent a tiny maxTokens on
    // reasoning was PROVIDER_UNAVAILABLE, retryable and breaker-counted.
    it("answers an exhausted output budget as the caller's, not the provider's", async () => {
      const { service, provider, fallbackProvider, circuitBreaker } = makeRuntime();
      const exhausted = () =>
        new UpstreamCallFailure("primary returned invalid response: output budget exhausted", { completionTokens: 8 }, {
          outputBudgetExhausted: true,
        });
      provider.chat.mockRejectedValue(exhausted());
      fallbackProvider.chat.mockRejectedValue(exhausted());
      const recordFailure = vi.spyOn(circuitBreaker, "recordFailure");

      const error = (await service
        .chat(makeRequest({ modelCode: "primary-model", requestId: "ob-1" }))
        .catch((e: unknown) => e)) as ModelRuntimeException;

      expect(error.getStatus()).toBe(422);
      expect(error.getResponse()).toMatchObject({ code: "OUTPUT_BUDGET_EXHAUSTED", retryable: false });
      expect(recordFailure).not.toHaveBeenCalled();
    });

    // TD-055: a provider's own wording, added in config, with no release.
    it("recognises an overflow by a signature from the model's provider config", async () => {
      const refusal = () =>
        new ProviderHttpError("400", 400, "primary", JSON.stringify({ error: { code: "NEWVENDOR_TOO_LONG", message: "x" } }));
      const withSignature = makeModel({
        modelCode: "primary-model",
        provider: "primary",
        config: { managedKeyAlias: "test-key" },
        providerConfig: { wire: { contextOverflow: [{ code: "NEWVENDOR_TOO_LONG" }] } },
      });
      const { service, provider } = makeRuntime({
        registry: { getActiveModel: vi.fn(() => Promise.resolve(withSignature)) },
      });
      provider.chat.mockRejectedValue(refusal());

      const error = (await service
        .chat(makeRequest({ modelCode: "primary-model", requestId: "cfg-1" }))
        .catch((e: unknown) => e)) as ModelRuntimeException;

      expect(error.getResponse()).toMatchObject({ code: "CONTEXT_LENGTH_EXCEEDED" });

      // Same refusal without the configured signature: the generic code.
      const bare = makeRuntime({
        registry: { getActiveModel: vi.fn(() => Promise.resolve({ ...withSignature, providerConfig: null })) },
      });
      bare.provider.chat.mockRejectedValue(refusal());
      const plain = (await bare.service
        .chat(makeRequest({ modelCode: "primary-model", requestId: "cfg-2" }))
        .catch((e: unknown) => e)) as ModelRuntimeException;
      expect(plain.getResponse()).toMatchObject({ code: "UPSTREAM_REJECTED_REQUEST" });
    });

    it("keeps the vendor's wording in the message, bounded", async () => {
      const { service, provider, fallbackProvider } = makeRuntime();
      provider.chat.mockRejectedValue(
        new ProviderHttpError("x", 400, "primary", `context length ${"z".repeat(5000)}`),
      );
      fallbackProvider.chat.mockRejectedValue(
        new ProviderHttpError("x", 400, "fallback", `context length ${"z".repeat(5000)}`),
      );

      const error = (await service
        .chat(makeRequest({ modelCode: "primary-model", requestId: "r" }))
        .catch((e: unknown) => e)) as ModelRuntimeException;
      const { message } = error.getResponse() as { message: string };

      expect(message).toContain("context length");
      expect(message.length).toBeLessThan(400);
    });

    // 429 left this list on 2026-10-01 (owner): see the RATE_LIMITED tests below.
    it.each([401, 402, 403, 404, 500, 503])(
      "still counts an upstream %i against the breaker - a platform or capacity fault every caller shares",
      async (status) => {
        const { service, provider, circuitBreaker } = makeRuntime();
        provider.chat.mockRejectedValue(
          new ProviderHttpError(`status ${status}`, status, "primary", ""),
        );

        for (let i = 0; i < 5; i += 1) {
          await service
            .chat(makeRequest({ modelCode: "primary-model", requestId: `r-${i}` }))
            .catch(() => undefined);
        }

        expect(circuitBreaker.isTripped("primary-model")).toBe(true);
      },
    );

    // Production, 2026-10-01 evening: Doubao answered 429 under one caller's
    // burst, the breaker took it out for 30 s, every request fell through to a
    // DeepSeek account answering 402, and 180 of 188 calls failed - each one
    // marked retryable, so the caller retried into the same wall.
    it("answers an upstream 429 as RATE_LIMITED with the vendor's wait, and does not trip the breaker", async () => {
      const { service, provider, fallbackProvider, circuitBreaker } = makeRuntime();
      provider.chat.mockRejectedValue(
        new ProviderHttpError("busy", 429, "primary", "", 7_000),
      );
      fallbackProvider.chat.mockRejectedValue(
        new ProviderHttpError("busy", 429, "fallback", "", 7_000),
      );

      let last: ModelRuntimeException | undefined;
      for (let i = 0; i < 6; i += 1) {
        last = (await service
          .chat(makeRequest({ modelCode: "primary-model", requestId: `rl-${i}` }))
          .catch((e: unknown) => e)) as ModelRuntimeException;
      }

      expect(last?.code).toBe("RATE_LIMITED");
      expect(last?.getResponse()).toMatchObject({ retryable: true, retryAfterMs: 7_000 });
      expect(circuitBreaker.isTripped("primary-model")).toBe(false);
    });

    it("answers an upstream 402 as UPSTREAM_ACCOUNT_REFUSED - not retryable, the owner has to act", async () => {
      const { service, provider, fallbackProvider } = makeRuntime();
      provider.chat.mockRejectedValue(new ProviderHttpError("pay", 402, "primary", ""));
      fallbackProvider.chat.mockRejectedValue(new ProviderHttpError("pay", 402, "fallback", ""));

      const error = (await service
        .chat(makeRequest({ modelCode: "primary-model", requestId: "acct" }))
        .catch((e: unknown) => e)) as ModelRuntimeException;

      expect(error.code).toBe("UPSTREAM_ACCOUNT_REFUSED");
      expect(error.getResponse()).toMatchObject({ retryable: false });
      expect((error.getResponse() as { message: string }).message).toContain("payment required");
    });

    it("reports the retryable failure when the chain mixes a throttled primary and a dead-account fallback", async () => {
      const { service, provider, fallbackProvider } = makeRuntime();
      provider.chat.mockRejectedValue(new ProviderHttpError("busy", 429, "primary", "", 2_000));
      fallbackProvider.chat.mockRejectedValue(new ProviderHttpError("pay", 402, "fallback", ""));

      const error = (await service
        .chat(makeRequest({ modelCode: "primary-model", requestId: "mixed" }))
        .catch((e: unknown) => e)) as ModelRuntimeException;

      // A retry succeeds once the primary has room; the 402 would say give up.
      expect(error.code).toBe("RATE_LIMITED");
      expect(error.getResponse()).toMatchObject({ retryable: true });
      expect(fallbackProvider.chat).toHaveBeenCalled();
    });

    // ADR-013: real calls feed the vendor model's durable health.
    it("records each vendor model's health from the calls it serves", async () => {
      upstreamHealth.resetForTests();
      const { service, provider } = makeRuntime();
      provider.chat.mockRejectedValue(new ProviderHttpError("pay", 402, "primary", "Insufficient Balance"));

      await service.chat(makeRequest({ modelCode: "primary-model", requestId: "health-1" }));

      expect(upstreamHealth.modelState("primary-model")).toBe("account_refused");
      expect(upstreamHealth.modelState("fallback-model")).toBe("ok");
      upstreamHealth.resetForTests();
    });

    it("applies the same rule on the streaming path", async () => {
      const { service, provider, fallbackProvider, circuitBreaker } =
        makeRuntime();
      const refuse = async function* (): AsyncGenerator<StreamEvent> {
        throw new ProviderHttpError("413", 413, "primary", "payload too large");
      };
      provider.chatStream.mockImplementation(refuse);
      fallbackProvider.chatStream.mockImplementation(refuse);

      let last: unknown;
      for (let i = 0; i < 6; i += 1) {
        try {
          for await (const _ of service.chatStream(
            makeRequest({ modelCode: "primary-model", requestId: `s-${i}` }),
          )) {
            // drain
          }
        } catch (error) {
          last = error;
        }
      }

      expect(circuitBreaker.isTripped("primary-model")).toBe(false);
      expect((last as ModelRuntimeException).getResponse()).toMatchObject({
        code: "UPSTREAM_REJECTED_REQUEST",
        retryable: false,
      });
    });

    it("resets the breaker on a successful call, not just leaving the failure count as-is", async () => {
      const { service, circuitBreaker } = makeRuntime();
      for (let i = 0; i < 4; i += 1) {
        circuitBreaker.recordFailure("primary-model");
      }

      await service.chat(
        makeRequest({ modelCode: "primary-model", requestId: "request-1" }),
      );

      circuitBreaker.recordFailure("primary-model");
      expect(circuitBreaker.isTripped("primary-model")).toBe(false);
    });
  });

  describe("rate-limit concurrency release", () => {
    // Acquiring the slot happens inside QuotaService.assertAllowed (mocked
    // here as a no-op, covered separately in quota.service.spec.ts) -
    // what's under test here is only that ModelRuntimeService releases it
    // afterwards, on every path, using the same key the acquire side would
    // have used.
    it("releases the concurrency slot after a successful call", async () => {
      const { service, rateLimiter } = makeRuntime();
      const releaseSpy = vi.spyOn(rateLimiter, "releaseConcurrency");

      await service.chat(
        makeRequest({ modelCode: "primary-model", requestId: "request-1" }),
      );

      expect(releaseSpy).toHaveBeenCalledWith(
        rateLimitKey("model-1", "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8"),
      );
    });

    it("releases the concurrency slot after a provider failure, not just on success", async () => {
      const { service, provider, rateLimiter } = makeRuntime();
      provider.chat.mockRejectedValueOnce(new Error("primary unavailable"));
      const releaseSpy = vi.spyOn(rateLimiter, "releaseConcurrency");

      await service.chat(
        makeRequest({ modelCode: "primary-model", requestId: "request-1" }),
      );

      // Primary (model-1) failed and released before falling through to the
      // fallback (model-2), which then succeeds and releases too.
      expect(releaseSpy).toHaveBeenCalledWith(
        rateLimitKey("model-1", "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8"),
      );
      expect(releaseSpy).toHaveBeenCalledWith(
        rateLimitKey("model-2", "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8"),
      );
    });
  });

  it("logs structured metadata without prompt or response content", async () => {
    const { service } = makeRuntime();

    await service.chat(
      makeRequest({
        modelCode: "primary-model",
        requestId: "request-observe-1",
        applicationId: "application-1",
        applicationType: "workflow",
        messages: [{ role: "user", content: "sensitive prompt content" }],
      }),
    );

    const serializedLogs = loggerLogSpy.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .join("\n");
    expect(serializedLogs).toContain('"request_id":"request-observe-1"');
    expect(serializedLogs).toContain('"tenant_id":"2a4271d4-ac9a-4fa6-b479-4f71d8e996e8"');
    expect(serializedLogs).toContain('"application_id":"application-1"');
    expect(serializedLogs).toContain('"application_type":"workflow"');
    expect(serializedLogs).toContain('"model_code":"primary-model"');
    expect(serializedLogs).not.toContain("sensitive prompt content");
    expect(serializedLogs).not.toContain("primary response");
  });

  it("does not log provider key reference or provider key value", async () => {
    process.env["ATLAS_SECRET_KEY"] = "secret-provider-key-value";
    const secretBackedModel = makeModel({
      modelCode: "primary-model",
      provider: "primary",
      endpointUrl: "https://primary.example/v1",
      config: { managedKeyAlias: "test-key", apiKeyEnvVar: "ATLAS_SECRET_KEY" },
    });
    const { service } = makeRuntime({
      registry: {
        getActiveModel: vi.fn(() => Promise.resolve(secretBackedModel)),
      },
    });

    await service.chat(
      makeRequest({
        modelCode: "primary-model",
        requestId: "request-secret-log-1",
      }),
    );

    const serializedLogs = loggerLogSpy.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .join("\n");
    expect(serializedLogs).toContain('"request_id":"request-secret-log-1"');
    expect(serializedLogs).not.toContain("ATLAS_SECRET_KEY");
    expect(serializedLogs).not.toContain("secret-provider-key-value");
  });

  it("resolves modelCode from taskProfile when modelCode is omitted", async () => {
    const resolveModelCodeForTaskProfile = vi
      .fn()
      .mockResolvedValue("primary-model");
    const { service } = makeRuntime({
      registry: { resolveModelCodeForTaskProfile },
    });

    const { modelCode: _omit, ...requestWithoutModelCode } = makeRequest({
      taskProfile: "summarization",
      applicationId: "app-1",
      applicationType: "agent",
    });
    const response = await service.chat(requestWithoutModelCode);

    expect(response.modelCode).toBe("primary-model");
    expect(resolveModelCodeForTaskProfile).toHaveBeenCalledWith({
      tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
      taskProfile: "summarization",
      applicationId: "app-1",
      applicationType: "agent",
    });
  });

  it("does not write usage when all provider candidates fail", async () => {
    const { service, provider, fallbackProvider, requestLog, entitlements } =
      makeRuntime();
    provider.chat.mockRejectedValueOnce(new Error("primary unavailable"));
    fallbackProvider.chat.mockRejectedValueOnce(new Error("fallback down"));

    await expect(
      service.chat(makeRequest({ modelCode: "primary-model" })),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(requestLog.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "success" }),
    );
    expect(entitlements.reportTokens).not.toHaveBeenCalled();
  });

  // ── C3 consume ─────────────────────────────────────────────────────────
  it("bills realized tokens and records that it was billed", async () => {
    const h = makeRuntime();
    h.entitlements.reportTokens.mockResolvedValue({ billed: true });

    await h.service.chat(
      {
        taskId: "task-fixture", modelCode: "primary-model", messages: [{ role: "user", content: "hi" }], tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8" } as never,
      { workspaceId: "ws-1", mode: "obo", userId: "usr_11111111-1111-4111-8111-111111111111" } as never,
    );

    // ADR-013: realized tokens in the platform's four dimensions, with the
    // instant the call started; no metric and no amount - the conversion to
    // credits is the platform's, under an operator-set rate.
    expect(h.entitlements.reportTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        endUserId: "11111111-1111-4111-8111-111111111111",
        requestId: expect.any(String),
        occurredAt: expect.any(Date),
        modelCode: "primary-model",
        tokens: {
          input: expect.any(Number),
          output: expect.any(Number),
          cacheWrite: expect.any(Number),
          cacheRead: expect.any(Number),
        },
      }),
    );
    const sent = h.entitlements.reportTokens.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent).not.toHaveProperty("metric");
    expect(sent).not.toHaveProperty("amount");
    const logged = h.requestLog.record.mock.calls[0]?.[0] as {
      billedMetricKey?: string;
    };
    expect(logged.billedMetricKey).toBe("atlas.chat");
  });

  it("echoes the platform's usage event id into the request log when returned", async () => {
    // 210 §4: usage_event_id is the platform's usage_events id echoed back.
    // The contract field is pending platform-side; the client parses it
    // defensively, and this asserts the thread-through once it appears.
    const h = makeRuntime();
    h.entitlements.reportTokens.mockResolvedValue({
      billed: true,
      usageEventId: "3a7b1a4e-0000-4000-8000-000000000001",
    });

    await h.service.chat(
      {
        taskId: "task-fixture", modelCode: "primary-model", messages: [{ role: "user", content: "hi" }], tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8" } as never,
      { workspaceId: "ws-1" } as never,
    );

    const logged = h.requestLog.record.mock.calls[0]?.[0] as {
      usageEventId?: string;
    };
    expect(logged.usageEventId).toBe("3a7b1a4e-0000-4000-8000-000000000001");
  });

  it("still serves and records the request when billing fails", async () => {
    // A served inference must not become an error because accounting failed;
    // the absent billedAmount is the reconciliation signal instead.
    const h = makeRuntime();
    h.entitlements.reportTokens.mockResolvedValue({ billed: false });

    await expect(
      h.service.chat(
        {
        taskId: "task-fixture", modelCode: "primary-model", messages: [{ role: "user", content: "hi" }], tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8" } as never,
        { workspaceId: "ws-1" } as never,
      ),
    ).resolves.toBeTruthy();

    const logged = h.requestLog.record.mock.calls[0]?.[0] as {
      billedMetricKey?: string;
    };
    expect(logged.billedMetricKey).toBeUndefined();
  });

  it("does not attempt to bill when the token carries no workspace", async () => {
    const h = makeRuntime();

    await h.service.chat({
        taskId: "task-fixture",
      modelCode: "primary-model",
      messages: [{ role: "user", content: "hi" }],
      tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
    } as never);

    expect(h.entitlements.reportTokens).not.toHaveBeenCalled();
  });

  // Endpoint routing. The registry harness above gives
  // "primary-model" a config.fallbackModelCodes of ["fallback-model"], which
  // is exactly what must NOT apply when the route came from an endpoint.
  describe("endpoint routing", () => {
    it("resolves endpointCode to the endpoint's primary model", async () => {
      const h = makeRuntime({
        registry: {
          resolveEndpoint: vi.fn().mockResolvedValue({
            modelCode: "primary-model",
            fallbackModelCodes: [],
          }),
        },
      });

      const res = await h.service.chat({
        taskId: "task-fixture",
        endpointCode: "chat/default",
        messages: [{ role: "user", content: "hi" }],
        tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
      } as never);

      expect(res.modelCode).toBe("primary-model");
      expect(h.provider.chat).toHaveBeenCalledTimes(1);
    });

    it("uses the ENDPOINT's fallback, not the model's config chain", async () => {
      // The endpoint says "no fallback". The model's own config says
      // ["fallback-model"]. If the model's chain leaked through, the failing
      // primary would be retried on the fallback provider and this would
      // resolve instead of throwing - which is the two-authorities bug.
      const h = makeRuntime({
        registry: {
          resolveEndpoint: vi.fn().mockResolvedValue({
            modelCode: "primary-model",
            fallbackModelCodes: [],
          }),
        },
      });
      h.provider.chat.mockRejectedValue(new Error("primary is down"));

      await expect(
        h.service.chat({
        taskId: "task-fixture",
          endpointCode: "chat/default",
          messages: [{ role: "user", content: "hi" }],
          tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
        } as never),
      ).rejects.toMatchObject({ response: { code: "PROVIDER_UNAVAILABLE" } });

      expect(h.fallbackProvider.chat).not.toHaveBeenCalled();
    });

    it("fails over along the endpoint's own chain when it declares one", async () => {
      const h = makeRuntime({
        registry: {
          resolveEndpoint: vi.fn().mockResolvedValue({
            modelCode: "primary-model",
            fallbackModelCodes: ["fallback-model"],
          }),
        },
      });
      h.provider.chat.mockRejectedValue(new Error("primary is down"));

      const res = await h.service.chat({
        taskId: "task-fixture",
        endpointCode: "chat/default",
        messages: [{ role: "user", content: "hi" }],
        tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
      } as never);

      expect(res.modelCode).toBe("fallback-model");
      expect(h.fallbackProvider.chat).toHaveBeenCalledTimes(1);
    });

    it("prefers an explicit modelCode over endpointCode", async () => {
      const resolveEndpoint = vi.fn();
      const h = makeRuntime({ registry: { resolveEndpoint } });

      await h.service.chat({
        taskId: "task-fixture",
        modelCode: "primary-model",
        endpointCode: "chat/default",
        messages: [{ role: "user", content: "hi" }],
        tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
      } as never);

      expect(resolveEndpoint).not.toHaveBeenCalled();
    });
  });

  // Reqlog attribution of the routing decision.
  describe("endpoint attribution in the request log", () => {
    it("records the endpoint that routed the call", async () => {
      const h = makeRuntime({
        registry: {
          resolveEndpoint: vi.fn().mockResolvedValue({
            modelCode: "primary-model",
            fallbackModelCodes: [],
          }),
        },
      });

      await h.service.chat({
        taskId: "task-fixture",
        endpointCode: "chat/default",
        messages: [{ role: "user", content: "hi" }],
        tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
      } as never);

      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({ endpointCode: "chat/default" }),
      );
    });

    it("does NOT credit an endpoint that lost precedence to modelCode", async () => {
      // The caller named both. modelCode won, so the endpoint did not route
      // this call - crediting it would inflate that endpoint's metered volume
      // with traffic it never directed.
      const h = makeRuntime({ registry: { resolveEndpoint: vi.fn() } });

      await h.service.chat({
        taskId: "task-fixture",
        modelCode: "primary-model",
        endpointCode: "chat/default",
        messages: [{ role: "user", content: "hi" }],
        tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
      } as never);

      const logged = h.requestLog.record.mock.calls[0]?.[0] as {
        endpointCode?: string;
      };
      expect(logged.endpointCode).toBeUndefined();
    });

    it("keeps the endpoint on the row when the call fails", async () => {
      // An endpoint's error rate is only computable if failures carry the
      // same attribution successes do.
      const h = makeRuntime({
        registry: {
          resolveEndpoint: vi.fn().mockResolvedValue({
            modelCode: "primary-model",
            fallbackModelCodes: [],
          }),
        },
      });
      h.provider.chat.mockRejectedValue(new Error("primary is down"));

      await expect(
        h.service.chat({
        taskId: "task-fixture",
          endpointCode: "chat/default",
          messages: [{ role: "user", content: "hi" }],
          tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
        } as never),
      ).rejects.toBeDefined();

      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "error",
          endpointCode: "chat/default",
        }),
      );
      expect(h.requestLog.recordError).toHaveBeenCalledWith(
        expect.objectContaining({ endpointCode: "chat/default" }),
      );
    });

    it("attributes a fallback hop to the endpoint that routed it", async () => {
      // Failover stays inside the same entry point - the row must not lose the
      // endpoint just because the primary model did.
      const h = makeRuntime({
        registry: {
          resolveEndpoint: vi.fn().mockResolvedValue({
            modelCode: "primary-model",
            fallbackModelCodes: ["fallback-model"],
          }),
        },
      });
      h.provider.chat.mockRejectedValue(new Error("primary is down"));

      await h.service.chat({
        taskId: "task-fixture",
        endpointCode: "chat/default",
        messages: [{ role: "user", content: "hi" }],
        tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
      } as never);

      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "success",
          modelCode: "fallback-model",
          endpointCode: "chat/default",
        }),
      );
    });
  });

  // ── chatStream semantics ───────────────────────────────────────────────
  describe("chatStream semantics", () => {
    async function collect(
      gen: AsyncGenerator<StreamEvent>,
    ): Promise<StreamEvent[]> {
      const events: StreamEvent[] = [];
      for await (const event of gen) events.push(event);
      return events;
    }

    it("records a success row with no token fields and skips consume when the stream completes without a usage frame", async () => {
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "text", delta: "hello" };
        yield { type: "done" };
      });

      const events = await collect(
        h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "stream-1" }),
          { workspaceId: "ws-1" } as never,
        ),
      );

      expect(events).toEqual([
        { type: "text", delta: "hello" },
        // `modelCode` rides on every done frame now - see the "who answered"
        // block below for why it is not optional in practice.
        { type: "done", modelCode: "primary-model", thinking: null },
      ]);
      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "stream-1",
          status: "success",
          modelCode: "primary-model",
        }),
      );
      const row = h.requestLog.record.mock.calls[0]?.[0] as {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
      };
      expect(row.inputTokens).toBeUndefined();
      expect(row.outputTokens).toBeUndefined();
      expect(row.totalTokens).toBeUndefined();
      // No realized amount -> nothing to consume, even with a workspace.
      expect(h.entitlements.reportTokens).not.toHaveBeenCalled();
    });

    it("fails over on an in-stream error before any output, without leaking the error frame to the client", async () => {
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "error", code: "UPSTREAM_ERROR", message: "boom" };
      });

      const events = await collect(
        h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "stream-2" }),
        ),
      );

      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(events).toContainEqual({ type: "text", delta: "fallback stream" });
      expect(h.fallbackProvider.chatStream).toHaveBeenCalledTimes(1);
      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "success",
          modelCode: "fallback-model",
        }),
      );
    });

    it("forwards an in-stream error after partial output, records the failure, and does NOT fall back", async () => {
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "text", delta: "partial" };
        yield { type: "error", code: "UPSTREAM_ERROR", message: "mid-stream" };
      });

      const events = await collect(
        h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "stream-3" }),
        ),
      );

      expect(events).toEqual([
        { type: "text", delta: "partial" },
        { type: "error", code: "UPSTREAM_ERROR", message: "mid-stream" },
      ]);
      expect(h.fallbackProvider.chatStream).not.toHaveBeenCalled();
      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "error",
          modelCode: "primary-model",
        }),
      );
      expect(h.requestLog.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ status: "success" }),
      );
      expect(h.requestLog.recordError).toHaveBeenCalledWith(
        expect.objectContaining({ modelCode: "primary-model" }),
      );
      expect(h.entitlements.reportTokens).not.toHaveBeenCalled();
    });

    it("does not continue to the fallback when the provider throws after partial output", async () => {
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "text", delta: "partial" };
        throw new Error("connection reset");
      });

      const events: StreamEvent[] = [];
      const consumeStream = async (): Promise<void> => {
        for await (const event of h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "stream-4" }),
        )) {
          events.push(event);
        }
      };

      // Partial output already reached the client - the stream must end with
      // the error, not splice a second answer from the fallback.
      await expect(consumeStream()).rejects.toMatchObject({
        code: "PROVIDER_UNAVAILABLE",
      });
      expect(events).toEqual([{ type: "text", delta: "partial" }]);
      expect(h.fallbackProvider.chatStream).not.toHaveBeenCalled();
    });

    // product_251 X-2: the same task must be recoverable from BOTH outcomes.
    // Recording it only on success would make a task's failed step invisible -
    // and "where did this task fail" is half the reason the key exists.
    it("carries taskId onto the reqlog row for a successful chat", async () => {
      const h = makeRuntime();
      h.provider.chat.mockResolvedValue({
        content: "ok",
        promptTokens: 1,
        completionTokens: 1,
        totalTokens: 2,
      });

      await h.service.chat(
        makeRequest({
          modelCode: "primary-model",
          requestId: "req-ok",
          taskId: "task_01JQ8Z3M6F",
        }),
        { workspaceId: "ws-1" } as never,
      );

      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "task_01JQ8Z3M6F", status: "success" }),
      );
    });

    it("carries taskId onto the reqlog row when the call fails too", async () => {
      const h = makeRuntime();
      h.provider.chat.mockRejectedValue(new Error("upstream down"));
      h.fallbackProvider.chat.mockRejectedValue(new Error("fallback down"));

      await expect(
        h.service.chat(
          makeRequest({
            modelCode: "primary-model",
            requestId: "req-fail",
            taskId: "task_01JQ8Z3M6F",
          }),
          { workspaceId: "ws-1" } as never,
        ),
      ).rejects.toBeDefined();

      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "task_01JQ8Z3M6F", status: "error" }),
      );
    });

    it("writes no token fields and skips consume when the upstream reported no usage (usageReported: false)", async () => {
      const h = makeRuntime();
      h.provider.chat.mockResolvedValue({
        content: "ok",
        // Placeholder counts - the flag says the upstream never reported
        // usage, so these must NOT be written as realized tokens.
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        usageReported: false,
      });

      await h.service.chat(
        makeRequest({ modelCode: "primary-model", requestId: "unreported-1" }),
        { workspaceId: "ws-1" } as never,
      );

      expect(h.entitlements.reportTokens).not.toHaveBeenCalled();
      const row = h.requestLog.record.mock.calls[0]?.[0] as {
        status?: string;
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        billedMetricKey?: string;
      };
      expect(row.status).toBe("success");
      expect(row.inputTokens).toBeUndefined();
      expect(row.outputTokens).toBeUndefined();
      expect(row.totalTokens).toBeUndefined();
      expect(row.billedMetricKey).toBeUndefined();
    });

    it('rejects usageType "production" with 400 before any provider call', async () => {
      const h = makeRuntime();

      await expect(
        h.service.chat(makeRequest({ usageType: "production" as never })),
      ).rejects.toThrow(ModelRuntimeException);
      expect(h.provider.chat).not.toHaveBeenCalled();
      expect(h.provider.chatStream).not.toHaveBeenCalled();
    });

    it('rejects usageType "test" - reserved for the operator probe, not callers', async () => {
      const h = makeRuntime();

      await expect(
        h.service.chat(makeRequest({ usageType: "test" })),
      ).rejects.toThrow(ModelRuntimeException);
      expect(h.provider.chat).not.toHaveBeenCalled();
    });

    it("forwards a recoverable UPSTREAM_FRAME_UNPARSEABLE frame and keeps the stream (and its usage) alive", async () => {
      const h = makeRuntime();
      const recordFailure = vi.spyOn(h.circuitBreaker, "recordFailure");
      h.provider.chatStream.mockImplementation(async function* () {
        yield errorFrame("UPSTREAM_FRAME_UNPARSEABLE", "bad chunk");
        yield { type: "text", delta: "recovered" };
        yield {
          type: "done",
          usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
        };
      });

      const events = await collect(
        h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "stream-pf" }),
        ),
      );

      expect(events[0]).toEqual({
        type: "error",
        code: "UPSTREAM_FRAME_UNPARSEABLE",
        message: "bad chunk",
        retryable: true,
      });
      expect(events).toContainEqual({ type: "text", delta: "recovered" });
      expect(h.fallbackProvider.chatStream).not.toHaveBeenCalled();
      expect(recordFailure).not.toHaveBeenCalled();
      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "stream-pf",
          status: "success",
          totalTokens: 7,
        }),
      );
    });

    it("treats a client abort as CLIENT_ABORTED: no breaker failure, no fallback, row recorded", async () => {
      const h = makeRuntime();
      const recordFailure = vi.spyOn(h.circuitBreaker, "recordFailure");
      const abort = new AbortController();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "text", delta: "partial" };
        abort.abort();
        throw new Error("This operation was aborted");
      });

      const events = await collect(
        h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "stream-ab" }),
          undefined,
          abort.signal,
        ),
      );

      expect(events).toEqual([{ type: "text", delta: "partial" }]);
      expect(recordFailure).not.toHaveBeenCalled();
      expect(h.fallbackProvider.chatStream).not.toHaveBeenCalled();
      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "stream-ab", status: "error" }),
      );
      expect(h.requestLog.recordError).toHaveBeenCalledWith(
        expect.objectContaining({ errorCode: "CLIENT_ABORTED" }),
      );
      // Usage-record batch 2 (H4, A4, A5, D4): who cut it short, and when the
      // attempt started and first reached the caller.
      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "stream-ab",
          cancelledBy: "client",
          streamed: true,
          startedAt: expect.any(Date),
          firstTokenAt: expect.any(Date),
        }),
      );
    });
  });

  describe("cost splits reach the metering row (TD-047)", () => {
    it("writes the cached and reasoning counts the adapter reported", async () => {
      const h = makeRuntime();
      h.provider.chat.mockResolvedValue({
        content: "pong",
        promptTokens: 84,
        completionTokens: 227,
        totalTokens: 311,
        cachedInputTokens: 20,
        reasoningTokens: 211,
      });

      await h.service.chat(
        makeRequest({ modelCode: "primary-model", requestId: "splits-1" }),
        { workspaceId: "ws-1" } as never,
      );

      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({ cachedInputTokens: 20, reasoningTokens: 211 }),
      );
    });

    it("omits them when the upstream reported no splits", async () => {
      const h = makeRuntime();
      h.provider.chat.mockResolvedValue({
        content: "pong",
        promptTokens: 12,
        completionTokens: 3,
        totalTokens: 15,
      });

      await h.service.chat(
        makeRequest({ modelCode: "primary-model", requestId: "splits-2" }),
        { workspaceId: "ws-1" } as never,
      );

      const row = h.requestLog.record.mock.calls[0]?.[0] as {
        cachedInputTokens?: number;
        reasoningTokens?: number;
      };
      expect(row.cachedInputTokens).toBeUndefined();
      expect(row.reasoningTokens).toBeUndefined();
    });

    it("writes no splits when usage itself was never reported", async () => {
      // usageReported:false already blanks the token columns; the splits are
      // subsets of those and must not survive the blanking.
      const h = makeRuntime();
      h.provider.chat.mockResolvedValue({
        content: "pong",
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        cachedInputTokens: 4,
        reasoningTokens: 2,
        usageReported: false,
      });

      await h.service.chat(
        makeRequest({ modelCode: "primary-model", requestId: "splits-3" }),
        { workspaceId: "ws-1" } as never,
      );

      const row = h.requestLog.record.mock.calls[0]?.[0] as {
        inputTokens?: number;
        cachedInputTokens?: number;
        reasoningTokens?: number;
      };
      expect(row.inputTokens).toBeUndefined();
      expect(row.cachedInputTokens).toBeUndefined();
      expect(row.reasoningTokens).toBeUndefined();
    });
  });

  // ── usage-record batch 1 (ADR-010, checklist A3 C4 E3 E4 G1 G2 H3) ─────
  //
  // Atlas reports raw usage and the platform prices it with rules operators
  // change at will. A fact the row never received cannot be re-derived when a
  // rule changes, so these are the facts that must reach it on every path.
  describe("the usage record carries what the vendor said", () => {
    const upstream = {
      upstreamRequestId: "msg_01abc",
      upstreamModel: "claude-sonnet-4-5-20250929",
      nativeFinishReason: "pause_turn",
      rawUsage: { input_tokens: 10, cache_creation_input_tokens: 20 },
    };

    it("writes the vendor id, model, raw usage, cache writes and source on a success row", async () => {
      const h = makeRuntime();
      h.provider.chat.mockResolvedValue({
        content: "pong",
        promptTokens: 30,
        completionTokens: 3,
        totalTokens: 33,
        cacheWriteInputTokens: 20,
        cacheWrite1hInputTokens: 5,
        upstream,
      });

      await h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "rec-1" }));

      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          usageSource: "reported",
          upstreamRequestId: "msg_01abc",
          upstreamModel: "claude-sonnet-4-5-20250929",
          upstreamUsage: { input_tokens: 10, cache_creation_input_tokens: 20 },
          cacheWriteInputTokens: 20,
          cacheWrite1hInputTokens: 5,
          nativeFinishReason: "pause_turn",
          // Unmapped vendor reason: normalized word is 'other', the vendor's
          // own word survives beside it.
          finishReason: "other",
        }),
      );
    });

    it("keeps the normalized reason when the adapter mapped one", async () => {
      const h = makeRuntime();
      h.provider.chat.mockResolvedValue({
        content: "pong",
        promptTokens: 1,
        completionTokens: 1,
        totalTokens: 2,
        finishReason: "length",
        upstream: { nativeFinishReason: "max_tokens" },
      });

      await h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "rec-2" }));

      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({ finishReason: "length", nativeFinishReason: "max_tokens" }),
      );
    });

    it("marks a served call whose upstream reported no usage as 'absent', and writes no cache split", async () => {
      const h = makeRuntime();
      h.provider.chat.mockResolvedValue({
        content: "pong",
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheWriteInputTokens: 9,
        usageReported: false,
      });

      await h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "rec-3" }));

      const row = h.requestLog.record.mock.calls[0]?.[0] as {
        usageSource?: string;
        cacheWriteInputTokens?: number;
      };
      expect(row.usageSource).toBe("absent");
      expect(row.cacheWriteInputTokens).toBeUndefined();
    });

    it("records the stream's vendor facts and keeps them off the caller's done frame", async () => {
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "text", delta: "hi" };
        yield {
          type: "done",
          usage: { promptTokens: 4, completionTokens: 1, totalTokens: 5 },
          finishReason: "stop",
          upstream: { upstreamRequestId: "chatcmpl-9", upstreamModel: "deepseek-v4-pro" },
        };
      });

      const events: StreamEvent[] = [];
      for await (const event of h.service.chatStream(
        makeRequest({ modelCode: "primary-model", requestId: "rec-4" }),
      )) {
        events.push(event);
      }

      const done = events.at(-1) as Record<string, unknown>;
      // Vendor ids and raw usage are not part of the caller contract.
      expect(done).not.toHaveProperty("upstream");
      expect(h.requestLog.record).toHaveBeenCalledWith(
        expect.objectContaining({
          usageSource: "reported",
          upstreamRequestId: "chatcmpl-9",
          upstreamModel: "deepseek-v4-pro",
          finishReason: "stop",
        }),
      );
    });

    it("marks a failed attempt that reached the upstream and got nothing back as 'absent'", async () => {
      const h = makeRuntime();
      h.provider.chat.mockRejectedValueOnce(new Error("socket hang up"));

      await h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "rec-5" }));

      const failed = h.requestLog.record.mock.calls
        .map(([entry]) => entry as { status?: string; usageSource?: string })
        .find((row) => row.status === "error");
      expect(failed?.usageSource).toBe("absent");
    });

    it("carries the vendor facts of a failed attempt the vendor charged for", async () => {
      const h = makeRuntime();
      h.provider.chat.mockRejectedValueOnce(
        new UpstreamCallFailure(
          "empty model response",
          { promptTokens: 84, completionTokens: 16, totalTokens: 100 },
          { upstream: { upstreamRequestId: "chatcmpl-empty", nativeFinishReason: "length" } },
        ),
      );

      await h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "rec-6" }));

      const failed = h.requestLog.record.mock.calls
        .map(([entry]) => entry as Record<string, unknown>)
        .find((row) => row["status"] === "error");
      expect(failed).toMatchObject({
        usageSource: "reported",
        upstreamRequestId: "chatcmpl-empty",
        nativeFinishReason: "length",
      });
    });

    it("leaves the source unset on a gate refusal, which never reached an upstream", async () => {
      const h = makeRuntime({
        quota: {
          assertAllowed: vi
            .fn()
            .mockRejectedValue(
              new ModelRuntimeException(HttpStatus.FORBIDDEN, "QUOTA_EXCEEDED", "quota exhausted"),
            ),
        },
      });

      await expect(
        h.service.chat(makeRequest({ modelCode: "primary-model", requestId: "rec-7" })),
      ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });

      const row = h.requestLog.record.mock.calls[0]?.[0] as { usageSource?: string };
      expect(row.usageSource).toBeUndefined();
    });

    // Usage-record batch 2 (A4, C1, C5, D1, D3, D4).
    it("writes what the caller asked for and which key the call went out on", async () => {
      // A model that can run thinking "off" - without a mapping ADR-009
      // refuses the mode before any call, which is the right answer and not
      // this test's subject.
      const model = makeModel({
        modelCode: "primary-model",
        provider: "primary",
        config: {
          managedKeyAlias: "test-key",
          wire: { thinking: { off: { thinking: { type: "disabled" } } } },
        },
      });
      const h = makeRuntime({
        registry: { getActiveModel: vi.fn(() => Promise.resolve(model)) },
      });
      h.provider.chat.mockResolvedValue({
        content: "pong",
        promptTokens: 1,
        completionTokens: 1,
        totalTokens: 2,
      });

      await h.service.chat(
        makeRequest({
          modelCode: "primary-model",
          requestId: "facts-1",
          thinking: "off",
          maxTokens: 64,
        }),
      );

      const row = h.requestLog.record.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(row).toMatchObject({
        selectorKind: "model",
        selectorValue: "primary-model",
        thinkingMode: "off",
        maxTokens: 64,
        streamed: false,
        providerKeyAlias: "test-key",
      });
      expect(row["startedAt"]).toBeInstanceOf(Date);
      // Non-stream: there is no first token to time.
      expect(row["firstTokenAt"]).toBeUndefined();
      expect(row["cancelledBy"]).toBeUndefined();
    });

    // Usage-record batch 3 (B8, C9, D5, D6).
    it("writes message and tool counts, the token jti and the behaviour fingerprint", async () => {
      const h = makeRuntime();
      h.provider.chat.mockResolvedValue({
        content: "",
        toolCalls: [{ id: "c1", name: "search", arguments: {} }],
        promptTokens: 1,
        completionTokens: 1,
        totalTokens: 2,
      });

      await h.service.chat(
        makeRequest({
          modelCode: "primary-model",
          requestId: "facts-3",
          tools: [{ name: "search", description: "d", parameters: {} }],
        }),
        { jti: "jti-123", callerProductCode: "karda" } as never,
      );

      const row = h.requestLog.record.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(row).toMatchObject({
        messageCount: 1,
        toolCount: 1,
        toolCallsMade: 1,
        tokenJti: "jti-123",
      });
      expect(typeof row["modelBehaviorVersion"]).toBe("string");
    });

    it("times the first streamed event after the attempt started", async () => {
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "text", delta: "hi" };
        yield { type: "done", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
      });

      for await (const _ of h.service.chatStream(
        makeRequest({ modelCode: "primary-model", requestId: "facts-2" }),
      )) {
        // drain
      }

      const row = h.requestLog.record.mock.calls[0]?.[0] as {
        startedAt?: Date;
        firstTokenAt?: Date;
        streamed?: boolean;
      };
      expect(row.streamed).toBe(true);
      expect(row.firstTokenAt).toBeInstanceOf(Date);
      expect((row.firstTokenAt as Date).getTime()).toBeGreaterThanOrEqual(
        (row.startedAt as Date).getTime(),
      );
    });
  });

  // ── who answered ───────────────────────────────────────────────────────
  //
  // Routing by taskProfile/endpointCode means the caller did not name a model.
  // That is the point of it - an operator repoints a task profile and the
  // product ships nothing. The cost is that the product cannot otherwise notice
  // it was repointed: same request, different model, no error, no version
  // change. Every non-streaming surface has always echoed the resolved code; a
  // stream had nowhere to say it.
  describe("chatStream reports which model answered", () => {
    async function collect(
      gen: AsyncGenerator<StreamEvent>,
    ): Promise<StreamEvent[]> {
      const events: StreamEvent[] = [];
      for await (const event of gen) events.push(event);
      return events;
    }

    it("puts the resolved model code on the done frame", async () => {
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "text", delta: "hi" };
        yield { type: "done", usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } };
      });

      const events = await collect(
        h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "who-1" }),
        ),
      );

      expect(events.at(-1)).toMatchObject({
        type: "done",
        modelCode: "primary-model",
      });
    });

    it("always sets it, even when the adapter reported no usage", async () => {
      // The type marks it optional because an ADAPTER cannot fill it - it knows
      // the vendor's upstream name, not the registry code. This test is what
      // makes "always present on /v1" a guarantee rather than a sentence in a
      // doc comment.
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "done" };
      });

      const events = await collect(
        h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "who-2" }),
        ),
      );

      const done = events.at(-1) as { modelCode?: string };
      expect(done.modelCode).toBe("primary-model");
    });

    it("reports the FALLBACK after a failover, not the model that was tried first", async () => {
      // The whole value of the field: it says what actually served. Reporting
      // the requested model here would be worse than reporting nothing - the
      // consumer would compare it against last time, see no change, and
      // conclude nothing moved on the run where everything moved.
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "error", code: "UPSTREAM_ERROR", message: "boom" };
      });
      h.fallbackProvider.chatStream.mockImplementation(async function* () {
        yield { type: "text", delta: "from fallback" };
        yield { type: "done" };
      });

      const events = await collect(
        h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "who-3" }),
        ),
      );

      expect(events.at(-1)).toMatchObject({
        type: "done",
        modelCode: "fallback-model",
      });
    });

    it("leaves every other frame untouched", async () => {
      // Additive means additive: a text frame that grew a field would break
      // consumers that compare frames structurally.
      const h = makeRuntime();
      h.provider.chatStream.mockImplementation(async function* () {
        yield { type: "text", delta: "a" };
        yield { type: "done" };
      });

      const events = await collect(
        h.service.chatStream(
          makeRequest({ modelCode: "primary-model", requestId: "who-4" }),
        ),
      );

      expect(events[0]).toEqual({ type: "text", delta: "a" });
    });
  });

  // ── the published request contract names THIS surface ──────────────────────
  //
  // check-request-contract.mjs proves every "missing input" code is published
  // somewhere; it cannot prove the rule was filed under the right path. A rule
  // on the wrong surface is exactly as useless to a consumer as a missing one,
  // and chat is where that would bite hardest - it is the only surface that
  // attributes by tenantId while the other three use workspaceId.
  describe("/v1/chat matches its published request rules", () => {
    const RULES = V1_REQUEST_CONTRACT["/v1/chat"] ?? [];

    it("publishes at least one rule for this surface", () => {
      expect(RULES.length).toBeGreaterThan(0);
    });

    it.each(
      RULES.filter((rule) => rule.kind !== "requiredWith").map((rule) => [
        rule.code,
        rule.fields,
      ]),
    )(
      "answers %s when the published fields are absent",
      async (code, fields) => {
        const h = makeRuntime();
        const body = makeRequest() as unknown as Record<string, unknown>;
        for (const field of fields as string[]) delete body[field];

        await expect(
          h.service.chat(body as never, { workspaceId: "ws-1" } as never),
        ).rejects.toMatchObject({ response: { code } });
      },
    );
  });

  /**
   * TD-037. The chat surface wrote ONE row per logical request; the S2S surface
   * wrote one per attempt. Same table, two grains, so nothing counted across both
   * was comparable - and chat's failed candidates, which cost real provider money
   * and real latency, existed only in logs and a Prometheus counter.
   *
   * These cases are about the grain and about the one thing the grain change is
   * most likely to break: C3 consume must stay ONE per logical request. It is
   * keyed on `requestId`, which every row in a chain shares, so consuming per
   * attempt would either bill retries or - because the kernel deduplicates on
   * that key - bill the FIRST attempt's tokens instead of the successful one's.
   * Both are wrong and neither would fail anything.
   */
  describe("TD-037: one request_records row per attempt", () => {
    function failingPrimary() {
      return makeRuntime({
        router: {
          resolve: vi.fn((model: { provider: string }) => {
            if (model.provider === "primary") {
              return {
                chat: vi.fn().mockRejectedValue(new Error("upstream exploded")),
                chatStream: vi.fn(),
              };
            }
            return {
              chat: vi.fn().mockResolvedValue({
                content: "fallback response",
                promptTokens: 8,
                completionTokens: 4,
                totalTokens: 12,
              }),
              chatStream: vi.fn(),
            };
          }),
        },
      });
    }

    it("records the failed candidate as its own row, ahead of the success", async () => {
      const { service, requestLog } = failingPrimary();

      await service.chat(makeRequest({ modelCode: "primary-model" }));

      const rows = requestLog.record.mock.calls.map(([entry]) => entry);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        attemptIndex: 0,
        status: "error",
        modelCode: "primary-model",
      });
      expect(rows[1]).toMatchObject({
        attemptIndex: 1,
        status: "success",
        modelCode: "fallback-model",
      });
      // One logical request: every row in the chain carries the same id, which
      // is what makes the chain reconstructable and what C3 keys on.
      expect(rows[0].requestId).toBe(rows[1].requestId);
    });

    it("consumes ONCE across a failover, not once per attempt", async () => {
      const { service, entitlements } = failingPrimary();

      await service.chat(makeRequest({ modelCode: "primary-model" }));

      expect(entitlements.reportTokens.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it("does not relabel usage_type - that word belongs to the caller", async () => {
      // TD-037's own recovery note suggested marking non-first attempts
      // `usage_type='retry'`. That word is already taken: `ChatRequest.usageType`
      // lets a PRODUCT say "this is my second call for this task", which is a
      // different fact from "Atlas's second candidate for this one call". X-4
      // does not allow one word to carry both, so the ordinal carries it instead.
      const { service, requestLog } = failingPrimary();

      await service.chat(makeRequest({ modelCode: "primary-model" }));

      for (const [entry] of requestLog.record.mock.calls) {
        expect(entry.usageType).toBe("normal");
      }
    });

    it("writes N rows when every candidate fails, not N+1", async () => {
      // The terminal path used to write the only row. Now that each attempt
      // writes its own, a terminal row would be an extra record of a failure
      // already counted - landing in the very rollups this change exists to make
      // comparable.
      const { service, requestLog } = makeRuntime({
        router: {
          resolve: vi.fn(() => ({
            chat: vi.fn().mockRejectedValue(new Error("upstream exploded")),
            chatStream: vi.fn(),
          })),
        },
      });

      await expect(
        service.chat(makeRequest({ modelCode: "primary-model" })),
      ).rejects.toBeDefined();

      const rows = requestLog.record.mock.calls.map(([entry]) => entry);
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r.attemptIndex)).toEqual([0, 1]);
      expect(rows.every((r) => r.status === "error")).toBe(true);
    });

    it("records the streaming candidate that failed before a byte was sent", async () => {
      // The streaming loop is where this change is riskiest: once bytes are on
      // the wire a fallback cannot answer into the same response, so the code
      // has two exits - fail over (nothing yielded yet) and give up (partial
      // output already sent). Only the first produces a chain, and only the
      // first is what these rows describe.
      const { service, requestLog } = makeRuntime({
        router: {
          resolve: vi.fn((model: { provider: string }) => {
            if (model.provider === "primary") {
              return {
                chat: vi.fn(),
                // Throws before yielding anything, so failover is still legal.
                chatStream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
                  throw new Error("upstream exploded");
                  yield { type: "text", delta: "never" };
                }),
              };
            }
            return {
              chat: vi.fn(),
              chatStream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
                yield { type: "text", delta: "fallback stream" };
                yield {
                  type: "done",
                  usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 },
                };
              }),
            };
          }),
        },
      });

      const events: unknown[] = [];
      for await (const event of service.chatStream(
        makeRequest({ modelCode: "primary-model", requestId: "stream-chain" }),
      )) {
        events.push(event);
      }

      const rows = requestLog.record.mock.calls.map(([entry]) => entry);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        attemptIndex: 0,
        status: "error",
        modelCode: "primary-model",
      });
      expect(rows[1]).toMatchObject({
        attemptIndex: 1,
        status: "success",
        modelCode: "fallback-model",
      });
      expect(rows[0].requestId).toBe(rows[1].requestId);
      // The caller still got exactly one answer, from the fallback.
      expect(events.length).toBeGreaterThan(0);
    });

    it("writes N streaming rows when every candidate fails, not N+1", async () => {
      const { service, requestLog } = makeRuntime({
        router: {
          resolve: vi.fn(() => ({
            chat: vi.fn(),
            chatStream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
              throw new Error("upstream exploded");
              yield { type: "text", delta: "never" };
            }),
          })),
        },
      });

      await expect(
        (async () => {
          for await (const _ of service.chatStream(
            makeRequest({ modelCode: "primary-model", requestId: "stream-dead" }),
          )) {
            // drained only so the generator runs to its failure
          }
        })(),
      ).rejects.toBeDefined();

      const rows = requestLog.record.mock.calls.map(([entry]) => entry);
      expect(rows.map((r) => r.attemptIndex)).toEqual([0, 1]);
      expect(rows.every((r) => r.status === "error")).toBe(true);
    });

    it("records a streaming candidate refused by quota with its ordinal", async () => {
      // The gate refusal path never reaches a provider, so it has no latency to
      // report - the shared helper takes it as absent rather than writing a 0
      // that would claim the upstream answered instantly.
      const { service, requestLog } = makeRuntime({
        quota: {
          assertAllowed: vi
            .fn()
            .mockRejectedValue(
              new ModelRuntimeException(
                HttpStatus.FORBIDDEN,
                "QUOTA_EXCEEDED",
                "quota exhausted",
              ),
            ),
        },
      });

      await expect(
        (async () => {
          for await (const _ of service.chatStream(
            makeRequest({ modelCode: "primary-model", requestId: "stream-quota" }),
          )) {
            // no events are expected
          }
        })(),
      ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });

      const rows = requestLog.record.mock.calls.map(([entry]) => entry);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ attemptIndex: 0, status: "error" });
      expect(rows[0].latencyMs).toBeUndefined();
    });

    it("records what a failed attempt cost, when the upstream reported it", async () => {
      // TD-037's remaining half. A thinking model that spends its whole output
      // budget on the reasoning chain answers 200 with a full usage object and
      // no content. The attempt was already visible; this is its cost.
      const { service, requestLog } = makeRuntime({
        router: {
          resolve: vi.fn((model: { provider: string }) => {
            if (model.provider === "primary") {
              return {
                chat: vi
                  .fn()
                  .mockRejectedValue(
                    new UpstreamCallFailure("empty model response", {
                      promptTokens: 84,
                      completionTokens: 16,
                      totalTokens: 100,
                      reasoningTokens: 16,
                    }),
                  ),
                chatStream: vi.fn(),
              };
            }
            return {
              chat: vi.fn().mockResolvedValue({
                content: "fallback response",
                promptTokens: 8,
                completionTokens: 4,
                totalTokens: 12,
              }),
              chatStream: vi.fn(),
            };
          }),
        },
      });

      await service.chat(makeRequest({ modelCode: "primary-model" }));

      const rows = requestLog.record.mock.calls.map(([entry]) => entry);
      expect(rows[0]).toMatchObject({
        attemptIndex: 0,
        status: "error",
        inputTokens: 84,
        outputTokens: 16,
        totalTokens: 100,
        reasoningTokens: 16,
      });
      // Recorded, not billed: nothing was consumed for a failed attempt, so the
      // row is the reconciliation signal rather than a charge.
      expect(rows[0].billedAmount).toBeUndefined();
    });

    it("leaves the columns absent when the failure reported nothing", async () => {
      // A timeout measures nothing. NULL is the honest answer, and a 0 would
      // make an unmeasured attempt look free.
      const { service, requestLog } = failingPrimary();

      await service.chat(makeRequest({ modelCode: "primary-model" }));

      const rows = requestLog.record.mock.calls.map(([entry]) => entry);
      expect(rows[0].status).toBe("error");
      expect(rows[0].inputTokens).toBeUndefined();
      expect(rows[0].outputTokens).toBeUndefined();
      expect(rows[0].totalTokens).toBeUndefined();
    });

    it("does not suppress the row of a candidate refused before the provider", async () => {
      // The terminal guard must not over-reach. A quota refusal on the first
      // candidate writes its row from inside the loop and throws, so exactly
      // one row exists and it carries attempt 0 - not zero rows because the
      // guard swallowed it, and not two because the terminal path added one.
      //
      // What this case deliberately does NOT cover: a request that fails
      // routing before any candidate exists writes no row at all. That is the
      // pre-log rejection shape (`PreLogRejection`) - validation happens before
      // the write, so a refused call leaves metrics and no reqlog row by
      // construction. Pre-existing, documented, and untouched here.
      const { service, requestLog } = makeRuntime({
        quota: {
          assertAllowed: vi
            .fn()
            .mockRejectedValue(
              new ModelRuntimeException(
                HttpStatus.FORBIDDEN,
                "QUOTA_EXCEEDED",
                "quota exhausted",
              ),
            ),
        },
      });

      await expect(
        service.chat(makeRequest({ modelCode: "primary-model" })),
      ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });

      const rows = requestLog.record.mock.calls.map(([entry]) => entry);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ attemptIndex: 0, status: "error" });
    });
  });
});
