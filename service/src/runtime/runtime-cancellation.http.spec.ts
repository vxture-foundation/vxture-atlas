import { randomUUID } from "node:crypto";
import { CallLifecycleService, type CallIdentity, type CallPhase } from "../lifecycle/call-lifecycle.service";
/**
 * Non-streaming cancellation crosses the real HTTP socket and provider fetch.
 * @package @atlas/service
 * @layer Domain
 * @category test
 */
import "reflect-metadata";

import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LifecycleObservationError } from "../providers/base.provider";
import { OpenAiCompatibleProvider } from "../providers/openai-compatible.provider";
import { UpstreamCallFailure } from "../providers/upstream-failure";
import { ModelRateLimiterService } from "../quota/model-rate-limiter.service";
import type { AiModelRecord, ChatRequest, ProviderChatRequest } from "../types/runtime.types";
import { ModelCircuitBreakerService } from "./model-circuit-breaker.service";
import { ModelRuntimeController } from "./runtime.controller";
import { ModelRuntimeException } from "./runtime.errors";
import { ModelRuntimeService } from "./runtime.service";
import type { S2sAuthContext } from "./guards/s2s-auth.guard";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function within(promise: Promise<unknown>, ms = 1000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
const answer = { content: "completed", ...usage };
function chatRequest(requestId: string, overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    tenantId: "2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",
    taskId: "local-cancellation-test",
    requestId,
    modelCode: "primary",
    messages: [{ role: "user", content: requestId }],
    ...overrides,
  };
}

function fixture(endpointUrl = "http://127.0.0.1:1/v1", lifecycle?: CallLifecycleService) {
  const model: AiModelRecord = {
    id: "primary-id", providerId: null, modelCode: "primary", modelName: "Local fixture",
    modelType: "chat", provider: "private", endpointUrl, protocol: "openai", description: null,
    contextWindow: null, maxOutputTokens: 100, capabilities: ["chat"], supportsStreaming: true,
    sort: 1, isActive: true, config: { fallbackModelCodes: ["fallback"] }, providerConfig: null,
    providerActive: true, createdBy: null, updatedBy: null, createdAt: new Date(0),
    updatedAt: new Date(0), deprecatedAt: null, deletedAt: null,
  };
  const provider = { chat: vi.fn(async (_request: ProviderChatRequest) => answer) };
  const fallback = { chat: vi.fn(async () => answer) };
  const registry = { getActiveModel: vi.fn(async (code: string) => code === "primary"
    ? model : { ...model, id: "fallback-id", modelCode: "fallback", config: null }) };
  const router = { resolve: (row: AiModelRecord) => row.modelCode === "primary" ? provider : fallback };
  const quota = { assertAllowed: vi.fn(async () => undefined) };
  const keys = { resolveKey: vi.fn(async () => "test-key") };
  const logs = { record: vi.fn(async (_row: unknown) => undefined), recordError: vi.fn(async (_row: unknown) => undefined) };
  const entitlements = {
    resolve: vi.fn(async () => ({ kind: "not-configured" })),
    reportTokens: vi.fn(async () => ({ billed: false })),
  };
  const breaker = new ModelCircuitBreakerService();
  const recordFailure = vi.spyOn(breaker, "recordFailure");
  const reservation = { reservation_id: "local-reservation", state: "held", revision: "1" };
  const operations = {
    begin: vi.fn(async () => reservation),
    finish: vi.fn(async (..._args: unknown[]) => undefined),
  };
  const service = new ModelRuntimeService(registry as never, router as never, quota as never,
    keys as never, logs as never, entitlements as never, breaker, new ModelRateLimiterService(), operations as never, lifecycle);
  return { service, provider, fallback, quota, logs, entitlements, recordFailure, operations, reservation };
}

afterEach(() => vi.restoreAllMocks());

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

/**
 * The wire bridge calls the actual controller and runtime with isolated stores.
 * Authentication is covered by the existing authenticated HTTP suite; this
 * fixture uses no token, real database, remote provider, or production identity.
 */
async function httpFixture(stage: "headers" | "body" | "complete" | "concurrent", tracked = false) {
  vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  const entered = deferred();
  const upstreamClosed = deferred();
  const upstream = createServer((req, res) => {
    let input = "";
    req.on("data", (part: Buffer) => { input += part.toString(); });
    req.on("end", () => {
      const body = JSON.parse(input) as { messages: Array<{ content: string }> };
      if (stage === "complete" || (stage === "concurrent" && body.messages[0]?.content === "keep")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: answer.content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
        return;
      }
      res.on("close", () => { if (!res.writableFinished) upstreamClosed.resolve(); });
      if (stage === "body") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"choices":[');
      }
      entered.resolve();
    });
  });
  const upstreamUrl = await listen(upstream);
  const events: {phase:CallPhase;identity:CallIdentity}[]=[];
  const states: string[]=[];
  const transportAttemptId=randomUUID();
  const lifecycle = new CallLifecycleService();
  vi.spyOn(lifecycle,"open").mockResolvedValue();
  vi.spyOn(lifecycle,"event").mockImplementation(async(identity,phase)=>{events.push({phase,identity});});
  vi.spyOn(lifecycle,"close").mockImplementation(async(_id,state)=>{states.push(state);});
  const h = fixture(`${upstreamUrl}/v1`,lifecycle);
  const adapter = new OpenAiCompatibleProvider();
  h.provider.chat.mockImplementation((input) => adapter.chat(input));
  const controller = new ModelRuntimeController(h.service, {} as never);
  const finished = deferred();
  let listenerCountAfterFinish: number | undefined;
  const inflight: Promise<void>[] = [];
  const server = createServer((req, res) => {
    let input = "";
    req.on("data", (part: Buffer) => { input += part.toString(); });
    req.on("end", () => {
      // The real ServerResponse close event remains intact; only Express.json
      // is supplied because the controller uses that response helper.
      const response = Object.assign(res, {
        json(value: unknown): ServerResponse { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); return res; },
      });
      const pending = controller.chat(JSON.parse(input) as ChatRequest, response as never, {headers:req.headers,s2sAuth:tracked ? {callerProductCode:"yucer",mode:"obo",scope:"tool:atlas",tenantId:"2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",workspaceId:"workspace",userId:"alice"} : undefined} as never)
        .catch(() => { if (!res.destroyed) { res.statusCode = 500; res.end(); } })
        .finally(() => { listenerCountAfterFinish = res.listenerCount("close"); finished.resolve(); });
      inflight.push(pending);
    });
  });
  const base = await listen(server);
  function send(id: string) {
    const result = deferred<{ status: number | undefined; body: string }>();
    const req = httpRequest(`${base}/v1/chat`, { method: "POST", headers: { "content-type": "application/json",...(tracked ? {"x-vxture-transport-attempt":transportAttemptId} : {}) } }, (res) => {
      let body = "";
      res.on("data", (part: Buffer) => { body += part.toString(); });
      res.on("end", () => result.resolve({ status: res.statusCode, body }));
    });
    req.on("error", () => {}); // destroying the test socket is deliberate
    req.end(JSON.stringify(chatRequest(id)));
    return { req, result: result.promise };
  }
  return {
    ...h, entered, upstreamClosed, finished, send, events, states, transportAttemptId,
    listenerCount: () => listenerCountAfterFinish,
    cleanup: async () => {
      await close(upstream);
      await close(server);
      await Promise.allSettled(inflight);
    },
  };
}

describe("non-streaming HTTP caller cancellation", () => {
  it("persists exact transport/provider-dispatch facts before cancellation and settles once without fallback",async()=>{
    const h=await httpFixture("headers",true);
    try {
      const caller=h.send("a".repeat(64));
      expect(await within(h.entered.promise)).toBe(true);
      expect(h.events.map(e=>e.phase)).toEqual(["provider_dispatch","adapter_fetch_started"]);
      expect(h.events.every(e=>e.identity.transportAttemptId===h.transportAttemptId && e.identity.actorSub==="alice" && e.identity.productCode==="yucer")).toBe(true);
      caller.req.destroy();
      expect(await within(h.upstreamClosed.promise)).toBe(true);expect(await within(h.finished.promise)).toBe(true);
      expect(h.states).toEqual(["aborted"]);expect(h.events.at(-1)?.phase).toBe("aborted");
      expect(h.fallback.chat).not.toHaveBeenCalled();expect(h.logs.record).toHaveBeenCalledOnce();
      expect(h.logs.record.mock.calls[0]?.[0]).not.toHaveProperty("totalTokens");
    } finally {await h.cleanup();}
  });

  it.each(["headers", "body"] as const)("closes provider transport while %s are pending and records unknown usage once", async (stage) => {
    const h = await httpFixture(stage);
    try {
      const caller = h.send("cancel");
      expect(await within(h.entered.promise)).toBe(true);
      caller.req.destroy();
      expect(await within(h.upstreamClosed.promise)).toBe(true);
      expect(await within(h.finished.promise)).toBe(true);
      expect(h.provider.chat.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expect(h.fallback.chat).not.toHaveBeenCalled();
      expect(h.recordFailure).not.toHaveBeenCalled();
      expect(h.logs.record).toHaveBeenCalledTimes(1);
      expect(h.logs.record).toHaveBeenCalledWith(expect.objectContaining({ requestId: "cancel", status: "error", cancelledBy: "client", streamed: false }));
      const row = h.logs.record.mock.calls[0]?.[0];
      expect(row).not.toHaveProperty("inputTokens");
      expect(row).not.toHaveProperty("outputTokens");
      expect(row).not.toHaveProperty("totalTokens");
      expect(h.logs.recordError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorCode: "CLIENT_ABORTED" }));
      expect(h.entitlements.reportTokens).not.toHaveBeenCalled();
      expect(h.listenerCount()).toBe(0);
    } finally { await h.cleanup(); }
  });

  it("keeps normal response close successful without abort or duplicate accounting", async () => {
    const h = await httpFixture("complete");
    try {
      const result = await h.send("normal").result;
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toMatchObject({ message: { content: answer.content }, usage });
      expect(await within(h.finished.promise)).toBe(true);
      expect(h.provider.chat.mock.calls[0]?.[0].signal).toBeInstanceOf(AbortSignal);
      expect(h.provider.chat.mock.calls[0]?.[0].signal?.aborted).toBe(false);
      expect(h.logs.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "normal", status: "success", inputTokens: 10, outputTokens: 5, totalTokens: 15 }));
      expect(h.logs.recordError).not.toHaveBeenCalled();
      expect(h.listenerCount()).toBe(0);
    } finally { await h.cleanup(); }
  });

  it("isolates a disconnected socket from a concurrent successful request", async () => {
    const h = await httpFixture("concurrent");
    try {
      const cancelled = h.send("cancel");
      expect(await within(h.entered.promise)).toBe(true);
      const kept = h.send("keep");
      cancelled.req.destroy();
      expect(await within(h.upstreamClosed.promise)).toBe(true);
      expect((await kept.result).status).toBe(200);
      await vi.waitFor(() => expect(h.logs.record).toHaveBeenCalledTimes(2));
      expect(h.logs.record.mock.calls.map(([row]) => row)).toEqual(expect.arrayContaining([
        expect.objectContaining({ requestId: "cancel", status: "error", cancelledBy: "client" }),
        expect.objectContaining({ requestId: "keep", status: "success", inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
      ]));
      expect(h.fallback.chat).not.toHaveBeenCalled();
    } finally { await h.cleanup(); }
  });

  it("preserves a measured provider completion if the socket closes during accounting", async () => {
    const h = await httpFixture("complete");
    const recording = deferred();
    const release = deferred();
    h.logs.record.mockImplementation(async () => { recording.resolve(); await release.promise; });
    try {
      const caller = h.send("completed-before-close");
      expect(await within(recording.promise)).toBe(true);
      caller.req.destroy();
      await vi.waitFor(() => expect(h.provider.chat.mock.calls[0]?.[0].signal?.aborted).toBe(true));
      release.resolve();
      expect(await within(h.finished.promise)).toBe(true);
      expect(h.logs.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "completed-before-close", status: "success", inputTokens: 10, outputTokens: 5, totalTokens: 15 }));
      expect(h.logs.recordError).not.toHaveBeenCalled();
      expect(h.fallback.chat).not.toHaveBeenCalled();
      expect(h.listenerCount()).toBe(0);
    } finally { release.resolve(); await h.cleanup(); }
  });
});

describe("non-streaming cancellation runtime boundaries", () => {
  it("does not dispatch an already cancelled request", async () => {
    const h = fixture();
    await expect(h.service.chat(chatRequest("pre"), undefined, AbortSignal.abort())).rejects.toMatchObject({ code: "CLIENT_ABORTED" });
    expect(h.provider.chat).not.toHaveBeenCalled();
    expect(h.fallback.chat).not.toHaveBeenCalled();
    expect(h.logs.record).toHaveBeenCalledTimes(1);
  });

  it("retains measured partial usage when a cancelled provider reports it", async () => {
    const h = fixture();
    const caller = new AbortController();
    const partial = { promptTokens: 4, completionTokens: 2, totalTokens: 6 };
    h.provider.chat.mockImplementation(async () => { caller.abort(); throw new UpstreamCallFailure("caller left", partial); });
    await expect(h.service.chat(chatRequest("partial"), undefined, caller.signal)).rejects.toMatchObject({ code: "CLIENT_ABORTED" });
    expect(h.logs.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "partial", status: "error", cancelledBy: "client", inputTokens: 4, outputTokens: 2, totalTokens: 6 }));
    expect(h.fallback.chat).not.toHaveBeenCalled();
    expect(h.recordFailure).not.toHaveBeenCalled();
  });

  it("does not dispatch after cancellation during an awaited admission check", async () => {
    const h = fixture();
    const caller = new AbortController();
    const entered = deferred();
    const release = deferred();
    h.quota.assertAllowed.mockImplementation(async () => { entered.resolve(); await release.promise; });
    const result = h.service.chat(chatRequest("during-admission"), undefined, caller.signal);
    const outcome = expect(result).rejects.toMatchObject({ code: "CLIENT_ABORTED" });
    expect(await within(entered.promise)).toBe(true);
    caller.abort();
    release.resolve();
    await outcome;
    expect(h.provider.chat).not.toHaveBeenCalled();
    expect(h.fallback.chat).not.toHaveBeenCalled();
    expect(h.logs.record).toHaveBeenCalledTimes(1);
  });

  const operationsAuth: S2sAuthContext = {
    callerProductCode: "local-test", mode: "service", scope: "tool:atlas",
    operations: {
      executionToken: "local-fixture-only", executionId: "11111111-1111-4111-8111-111111111111",
      costSubjectId: "22222222-2222-4222-8222-222222222222", environment: "stable", taskId: "local-cancellation-test", callId: "local-call",
    },
  };

  it("finalizes a held operations reservation once if cancelled before provider dispatch", async () => {
    const h = fixture();
    const caller = new AbortController();
    const entered = deferred();
    const release = deferred();
    h.operations.begin.mockImplementation(async () => { entered.resolve(); await release.promise; return h.reservation; });
    const result = h.service.chat(chatRequest("operations-before-dispatch", { tenantId: "" }), operationsAuth, caller.signal);
    const outcome = expect(result).rejects.toMatchObject({ code: "CLIENT_ABORTED" });
    expect(await within(entered.promise)).toBe(true);
    caller.abort();
    release.resolve();
    await outcome;
    expect(h.provider.chat).not.toHaveBeenCalled();
    expect(h.operations.finish).toHaveBeenCalledExactlyOnceWith(h.reservation, expect.any(Date), "cancelled", undefined, undefined);
    expect(h.logs.record).toHaveBeenCalledTimes(1);
    expect(h.entitlements.reportTokens).not.toHaveBeenCalled();
  });

  it("keeps measured cancelled operations usage instead of inventing a zero charge", async () => {
    const h = fixture();
    const caller = new AbortController();
    const partial = { promptTokens: 4, completionTokens: 2, totalTokens: 6 };
    h.provider.chat.mockImplementation(async () => { caller.abort(); throw new UpstreamCallFailure("caller left", partial); });
    await expect(h.service.chat(chatRequest("operations-partial", { tenantId: "" }), operationsAuth, caller.signal)).rejects.toMatchObject({ code: "CLIENT_ABORTED" });
    expect(h.operations.finish).toHaveBeenCalledExactlyOnceWith(h.reservation, expect.any(Date), "cancelled", expect.objectContaining(partial), undefined);
    expect(h.logs.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ inputTokens: 4, outputTokens: 2, totalTokens: 6, cancelledBy: "client" }));
    expect(h.entitlements.reportTokens).not.toHaveBeenCalled();
    expect(h.fallback.chat).not.toHaveBeenCalled();
  });

  it("keeps completed provider usage out of cancellation when success recording rejects after close", async () => {
    const h = fixture();
    const caller = new AbortController();
    const recording = deferred();
    const release = deferred();
    const accountingError = new Error("local accounting fixture rejected");
    h.logs.record.mockImplementation(async () => { recording.resolve(); await release.promise; throw accountingError; });
    const result = h.service.chat(chatRequest("completed-accounting-error"), undefined, caller.signal);
    const outcome = expect(result).rejects.toBe(accountingError);
    expect(await within(recording.promise)).toBe(true);
    caller.abort();
    release.resolve();
    await outcome;
    expect(h.provider.chat).toHaveBeenCalledTimes(1);
    expect(h.fallback.chat).not.toHaveBeenCalled();
    expect(h.logs.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "success", inputTokens: 10, outputTokens: 5, totalTokens: 15 }));
    expect(h.logs.recordError).not.toHaveBeenCalled();
    expect(h.recordFailure).not.toHaveBeenCalled();
  });

  it("does not finalize a completed operations call twice when accounting rejects after close", async () => {
    const h = fixture();
    const caller = new AbortController();
    const recording = deferred();
    const release = deferred();
    const accountingError = new Error("local operations accounting fixture rejected");
    h.operations.finish.mockImplementation(async () => { recording.resolve(); await release.promise; throw accountingError; });
    const result = h.service.chat(chatRequest("completed-operations-error", { tenantId: "" }), operationsAuth, caller.signal);
    const outcome = expect(result).rejects.toBe(accountingError);
    expect(await within(recording.promise)).toBe(true);
    caller.abort();
    release.resolve();
    await outcome;
    expect(h.operations.finish).toHaveBeenCalledExactlyOnceWith(h.reservation, expect.any(Date), "succeeded", expect.objectContaining(usage), undefined);
    expect(h.fallback.chat).not.toHaveBeenCalled();
    expect(h.logs.record).not.toHaveBeenCalled();
    expect(h.logs.recordError).not.toHaveBeenCalled();
  });

  it("starts no fallback if cancellation arrives while the failed attempt is being recorded", async () => {
    const h = fixture();
    const caller = new AbortController();
    const recording = deferred();
    const release = deferred();
    h.provider.chat.mockRejectedValue(new Error("provider fixture failed"));
    h.logs.record.mockImplementation(async () => { recording.resolve(); await release.promise; });
    const result = h.service.chat(chatRequest("between"), undefined, caller.signal).catch((error: unknown) => error);
    expect(await within(recording.promise)).toBe(true);
    caller.abort();
    release.resolve();
    await result;
    expect(h.fallback.chat).not.toHaveBeenCalled();
    expect(h.logs.record).toHaveBeenCalledTimes(1);
  });

  it("preserves deadline classification with an untriggered caller signal", async () => {
    const h = fixture();
    const caller = new AbortController();
    h.provider.chat.mockImplementation((input) => new Promise((_, reject) => {
      input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
    }));
    await expect(h.service.chat(chatRequest("deadline", { timeoutMs: 1000 }), undefined, caller.signal))
      .rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    expect(caller.signal.aborted).toBe(false);
    expect(h.logs.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "deadline", cancelledBy: "deadline" }));
    expect(h.fallback.chat).not.toHaveBeenCalled();
  });
});

it("an observer failure after dispatch records unknown usage once without provider failover or HTTP retry permission",async()=>{
 const lifecycle=new CallLifecycleService();vi.spyOn(lifecycle,"open").mockResolvedValue();vi.spyOn(lifecycle,"event").mockResolvedValue();vi.spyOn(lifecycle,"close").mockResolvedValue();
 const h=fixture(undefined,lifecycle);h.provider.chat.mockRejectedValue(new LifecycleObservationError());
 const failure=await h.service.chat(chatRequest("a".repeat(64)),{callerProductCode:"yucer",mode:"obo",scope:"tool:atlas",tenantId:"2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",workspaceId:"workspace",userId:"alice"},new AbortController().signal,randomUUID()).catch(error=>error);
 expect(failure).toBeInstanceOf(ModelRuntimeException);expect((failure as ModelRuntimeException).getResponse()).toMatchObject({code:"CALL_LIFECYCLE_UNAVAILABLE",retryable:false});
 expect(h.provider.chat).toHaveBeenCalledOnce();expect(h.fallback.chat).not.toHaveBeenCalled();expect(h.logs.record).toHaveBeenCalledOnce();expect(h.logs.record.mock.calls[0]?.[0]).not.toHaveProperty("totalTokens");
});

it("a predispatch metadata failure does not fail over or mark a supplier unhealthy",async()=>{
 const lifecycle=new CallLifecycleService();vi.spyOn(lifecycle,"open").mockResolvedValue();vi.spyOn(lifecycle,"close").mockResolvedValue();vi.spyOn(lifecycle,"event").mockRejectedValue(new ModelRuntimeException(503,"CALL_LIFECYCLE_UNAVAILABLE","Observation unavailable"));
 const h=fixture(undefined,lifecycle);
 const failure=await h.service.chat(chatRequest("a".repeat(64)),{callerProductCode:"yucer",mode:"obo",scope:"tool:atlas",tenantId:"2a4271d4-ac9a-4fa6-b479-4f71d8e996e8",workspaceId:"workspace",userId:"alice"},new AbortController().signal,randomUUID()).catch(error=>error);
 expect(failure).toBeInstanceOf(ModelRuntimeException);expect((failure as ModelRuntimeException).getResponse()).toMatchObject({code:"CALL_LIFECYCLE_UNAVAILABLE",retryable:false});expect(h.provider.chat).not.toHaveBeenCalled();expect(h.fallback.chat).not.toHaveBeenCalled();
});
