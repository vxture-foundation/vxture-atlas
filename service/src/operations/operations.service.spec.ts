/**
 * Verify ordering and durable raw facts independently from supplier transport.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OperationsService,
  OperationsAdmissionError,
} from "./operations.service";
import { UpstreamCallFailure } from "../providers/upstream-failure";
import { metricsRegistry } from "../runtime/metrics.registry";
import { OperationsPlatformClient } from "./operations-platform.client";
import { OperationsOutboxRepository } from "./operations-outbox.repository";
import type { AiModelRecord } from "../types/runtime.types";
import type { OperationsContext } from "./operations.types";
import {
  ProviderCapabilityNotImplementedError,
  ProviderHttpError,
} from "../providers/base.provider";

const context: OperationsContext = {
  executionToken: "execution-secret",
  executionId: "11111111-1111-4111-8111-111111111111",
  costSubjectId: "22222222-2222-4222-8222-222222222222",
  environment: "beta",
  taskId: "task",
  callId: "call",
};
const model = {
  modelCode: "model",
  provider: "vendor",
  contextWindow: 1000,
  maxOutputTokens: 200,
} as AiModelRecord;
const reservation = {
  reservation_id: "33333333-3333-4333-8333-333333333333",
  revision: "1",
  state: "held",
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
describe("operations provider lifecycle", () => {
  it("durably records a typed local capability refusal as not charged before delivery", async () => {
    const service = new OperationsService();
    vi.spyOn(service, "begin").mockResolvedValue(reservation);
    const fact = vi
      .spyOn(OperationsOutboxRepository.prototype, "fact")
      .mockResolvedValue(undefined);
    const delivered = vi
      .spyOn(OperationsOutboxRepository.prototype, "delivered")
      .mockResolvedValue(undefined);
    const request = vi
      .spyOn(OperationsPlatformClient.prototype, "request")
      .mockImplementation(async (_path, body) => {
        return {
          reservation_id: reservation.reservation_id,
          source_event_id: (body as { source_event_id: string })
            .source_event_id,
          fact_recorded: true,
        } as never;
      });
    const failure = new ProviderCapabilityNotImplementedError(
      "vendor",
      "parseDocument",
    );
    await expect(
      service.execute(
        context,
        model,
        "call",
        0,
        10,
        { pages: 1 },
        false,
        async () => {
          throw failure;
        },
      ),
    ).rejects.toBe(failure);
    expect(fact.mock.calls[0]?.[1]).toMatchObject({
      outcome: "failed",
      billing_status: "not_charged",
      provider_request_id: null,
      measurements: [
        "tokens.input",
        "tokens.output",
        "tokens.cache_write",
        "tokens.cache_read",
      ].map((metric) => ({ metric, amount: "0", unit: "token" })),
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledWith(reservation.reservation_id);
    expect(fact.mock.invocationCallOrder[0]).toBeLessThan(
      request.mock.invocationCallOrder[0]!,
    );
  });
  it.each([
    new ProviderHttpError("rate limited", 429, "vendor"),
    new Error("provider timed out"),
    new Error("MODEL_NOT_IMPLEMENTED"),
    new UpstreamCallFailure("no supplier counts", {}),
  ])(
    "does not infer free usage from an external or untyped failure: %s",
    async (failure) => {
      const service = new OperationsService();
      vi.spyOn(service, "begin").mockResolvedValue(reservation);
      const fact = vi
        .spyOn(OperationsOutboxRepository.prototype, "fact")
        .mockResolvedValue(undefined);
      const request = vi.spyOn(OperationsPlatformClient.prototype, "request");
      await expect(
        service.execute(context, model, "call", 0, 5, {}, false, async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(fact).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    "stops failover when a failed attempt cannot be stored (local refusal=%s)",
    async (local) => {
      const service = new OperationsService(),
        disk = new Error("storage unavailable");
      vi.spyOn(service, "begin").mockResolvedValue(reservation);
      vi.spyOn(OperationsOutboxRepository.prototype, "fact").mockRejectedValue(
        disk,
      );
      const request = vi.spyOn(OperationsPlatformClient.prototype, "request");
      const supplier = vi.fn(async () => {
        throw local
          ? new ProviderCapabilityNotImplementedError("vendor", "parseDocument")
          : new UpstreamCallFailure("paid failure", {
              promptTokens: 2,
              completionTokens: 1,
            });
      });
      await expect(
        service.execute(context, model, "call", 0, 5, {}, false, supplier),
      ).rejects.toMatchObject({ failure: disk });
      expect(supplier).toHaveBeenCalledTimes(1);
      expect(request).not.toHaveBeenCalled();
    },
  );
  it("refuses unbounded models and malformed platform reservations before supplier dispatch", async () => {
    const request = vi
      .spyOn(OperationsPlatformClient.prototype, "request")
      .mockImplementation(async (path) =>
        path === "estimate"
          ? ({ estimate_version: "rate", bounds: [] } as never)
          : ({ ...reservation, revision: "2" } as never),
      );
    const intent = vi
      .spyOn(OperationsOutboxRepository.prototype, "intent")
      .mockResolvedValue(undefined);
    await expect(
      new OperationsService().begin(
        context,
        { ...model, contextWindow: 0 },
        "call",
        0,
        1,
      ),
    ).rejects.toThrow("trustworthy model bounds");
    await expect(
      new OperationsService().begin(context, model, "call", 0, -1),
    ).rejects.toThrow("trustworthy model bounds");
    await expect(
      new OperationsService().begin(context, model, "call", 0, 1),
    ).rejects.toThrow("Malformed operations reservation");
    expect(intent).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("records paid failed supplier attempts and stops fallback when durable recording fails", async () => {
    const service = new OperationsService();
    vi.spyOn(service, "begin").mockResolvedValue(reservation);
    const finish = vi.spyOn(service, "finish").mockResolvedValue(undefined);
    const failure = new UpstreamCallFailure("Paid failure", {
      promptTokens: 4,
      completionTokens: 2,
    });
    await expect(
      service.execute(context, model, "call", 0, 5, {}, false, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(finish).toHaveBeenCalledWith(
      reservation,
      expect.any(Date),
      "failed",
      { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
      undefined,
      {},
    );
    finish.mockRejectedValue(new Error("Disk unavailable"));
    await expect(
      service.execute(context, model, "call", 0, 5, {}, false, async () => ({
        usage: { promptTokens: 4, completionTokens: 2 },
      })),
    ).rejects.toBeInstanceOf(OperationsAdmissionError);
    expect(finish.mock.calls.filter((c) => c[2] === "failed")).toHaveLength(1);
  });
  it("supports non-generative usage without manufacturing generative output", async () => {
    const service = new OperationsService();
    vi.spyOn(service, "begin").mockResolvedValue(reservation);
    const finish = vi.spyOn(service, "finish").mockResolvedValue(undefined);
    await service.execute(context, model, "call", 0, 0, {}, true, async () => ({
      usage: { promptTokens: 3 },
    }));
    expect(finish.mock.calls[0]?.[3]).toMatchObject({
      promptTokens: 3,
      completionTokens: 0,
      totalTokens: 3,
    });
    await service.execute(
      context,
      model,
      "call",
      0,
      5,
      {},
      false,
      async () => ({ usage: { promptTokens: 3 } }),
    );
    expect(finish.mock.calls[1]?.[3]).toBeUndefined();
    vi.spyOn(service, "begin").mockRejectedValue(new Error("Quota refusal"));
    const supplier = vi.fn();
    await expect(
      service.execute(context, model, "call", 0, 5, {}, false, supplier),
    ).rejects.toBeInstanceOf(OperationsAdmissionError);
    expect(supplier).not.toHaveBeenCalled();
  });
  it("retries stored facts, reports pending metrics and never replays the supplier", async () => {
    vi.useFakeTimers();
    vi.stubEnv("OPERATIONS_EXECUTION_ENABLED", "true");
    const fact = { source_event_id: "event" } as never;
    vi.spyOn(OperationsOutboxRepository.prototype, "pending").mockResolvedValue(
      [{ reservation_id: reservation.reservation_id, fact }],
    );
    vi.spyOn(OperationsOutboxRepository.prototype, "backlog").mockResolvedValue(
      { pending: 1, unresolved: 2, oldest_seconds: 301 },
    );
    const request = vi
      .spyOn(OperationsPlatformClient.prototype, "request")
      .mockResolvedValue({
        reservation_id: reservation.reservation_id,
        source_event_id: "event",
        fact_recorded: true,
      });
    const delivered = vi
      .spyOn(OperationsOutboxRepository.prototype, "delivered")
      .mockResolvedValue(undefined);
    const gauge = vi.spyOn(metricsRegistry, "setGauge");
    const service = new OperationsService();
    service.onModuleInit();
    await vi.advanceTimersByTimeAsync(5000);
    service.onModuleDestroy();
    expect(delivered).toHaveBeenCalledWith(reservation.reservation_id);
    expect(request.mock.calls.every((c) => c[0].endsWith("/settle"))).toBe(
      true,
    );
    expect(gauge).toHaveBeenCalledWith("operations_outbox_records", 2, {
      state: "unresolved",
    });
  });
  it("retains recovery work after storage failure and stays inert when disabled", async () => {
    vi.useFakeTimers();
    const pending = vi
      .spyOn(OperationsOutboxRepository.prototype, "pending")
      .mockRejectedValue(new Error("Storage down"));
    vi.stubEnv("OPERATIONS_EXECUTION_ENABLED", "false");
    const disabled = new OperationsService();
    disabled.onModuleInit();
    disabled.onModuleDestroy();
    expect(pending).not.toHaveBeenCalled();
    vi.stubEnv("OPERATIONS_EXECUTION_ENABLED", "true");
    const service = new OperationsService();
    service.onModuleInit();
    await vi.advanceTimersByTimeAsync(5000);
    service.onModuleDestroy();
    expect(pending).toHaveBeenCalledTimes(2);
  });
  it("commits local intent between reservation and confirmed platform dispatch", async () => {
    const order: string[] = [];
    const request = vi
      .spyOn(OperationsPlatformClient.prototype, "request")
      .mockImplementation(async (path) => {
        order.push(path);
        if (path === "estimate")
          return {
            estimate_version: "rate",
            bounds: [{ metric: "ai.credit", amount: "10" }],
          } as never;
        if (path === "begin") return reservation as never;
        return { ...reservation, state: "dispatched" } as never;
      });
    vi.spyOn(OperationsOutboxRepository.prototype, "intent").mockImplementation(
      async () => {
        order.push("durable-intent");
      },
    );
    expect(
      await new OperationsService().begin(context, model, "call", 0, 200),
    ).toEqual(reservation);
    expect(order).toEqual([
      "estimate",
      "begin",
      "durable-intent",
      `${reservation.reservation_id}/dispatch`,
    ]);
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      input_tokens_max: "1000",
      output_tokens_max: "200",
      provider_code: "vendor",
    });
  });
  it("does not dispatch when local persistence fails or accept an ambiguous dispatch response", async () => {
    const request = vi
      .spyOn(OperationsPlatformClient.prototype, "request")
      .mockImplementation(async (path) =>
        path === "estimate"
          ? ({ estimate_version: "rate", bounds: [] } as never)
          : (reservation as never),
      );
    const intent = vi
      .spyOn(OperationsOutboxRepository.prototype, "intent")
      .mockRejectedValue(new Error("Database unavailable"));
    await expect(
      new OperationsService().begin(context, model, "call", 0, 200),
    ).rejects.toThrow("Database unavailable");
    expect(
      request.mock.calls.some(([path]) => path.endsWith("/dispatch")),
    ).toBe(false);
    intent.mockResolvedValue(undefined);
    await expect(
      new OperationsService().begin(context, model, "call", 0, 200),
    ).rejects.toThrow("Operations dispatch was not confirmed");
  });
  it("persists one unaltered fact before delivery and retains it on network failure", async () => {
    const order: string[] = [];
    const fact = vi
      .spyOn(OperationsOutboxRepository.prototype, "fact")
      .mockImplementation(async () => {
        order.push("persist-fact");
      });
    vi.spyOn(OperationsPlatformClient.prototype, "request").mockImplementation(
      async () => {
        order.push("delivery");
        throw new Error("Offline");
      },
    );
    const delivered = vi
      .spyOn(OperationsOutboxRepository.prototype, "delivered")
      .mockResolvedValue(undefined);
    await new OperationsService().finish(
      reservation,
      new Date("2026-11-30T00:00:00Z"),
      "failed",
      {
        promptTokens: 20,
        completionTokens: 5,
        totalTokens: 25,
        cachedInputTokens: 3,
        cacheWriteInputTokens: 2,
      },
      { upstreamRequestId: "vendor-request" },
    );
    expect(order).toEqual(["persist-fact", "delivery"]);
    expect(delivered).not.toHaveBeenCalled();
    expect(fact.mock.calls[0]?.[1]).toMatchObject({
      billing_status: "charged",
      outcome: "failed",
      provider_request_id: "vendor-request",
      measurements: [
        { metric: "tokens.input", amount: "15", unit: "token" },
        { metric: "tokens.output", amount: "5", unit: "token" },
        { metric: "tokens.cache_write", amount: "2", unit: "token" },
        { metric: "tokens.cache_read", amount: "3", unit: "token" },
      ],
    });
    expect(JSON.stringify(fact.mock.calls)).not.toContain("execution-secret");
  });
  it("never invents zero usage when supplier measurements are missing", async () => {
    const fact = vi
      .spyOn(OperationsOutboxRepository.prototype, "fact")
      .mockResolvedValue(undefined);
    const request = vi.spyOn(OperationsPlatformClient.prototype, "request");
    await new OperationsService().finish(
      reservation,
      new Date(),
      "cancelled",
      undefined,
    );
    expect(fact).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
  it("retains a persisted fact when the platform acknowledgement names another event", async () => {
    vi.spyOn(OperationsOutboxRepository.prototype, "fact").mockResolvedValue(
      undefined,
    );
    vi.spyOn(OperationsPlatformClient.prototype, "request").mockResolvedValue({
      reservation_id: reservation.reservation_id,
      source_event_id: "another-event",
      fact_recorded: true,
    });
    const delivered = vi
      .spyOn(OperationsOutboxRepository.prototype, "delivered")
      .mockResolvedValue(undefined);
    await new OperationsService().finish(reservation, new Date(), "succeeded", {
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    });
    expect(delivered).not.toHaveBeenCalled();
  });
});
