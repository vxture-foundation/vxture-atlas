/**
 * Durable fact conflicts and bounded recovery selection under storage failures.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import { describe, expect, it, vi } from "vitest";
import type { AtlasPrismaClient } from "../prisma";
import { OperationsOutboxRepository } from "./operations-outbox.repository";
import type { OperationsContext, OperationsFact } from "./operations.types";
import { recoveryItem, type RecoveryReference } from "./operations-recovery";

// ============================================================================
// Real PostgreSQL tests separately enforce immutable history and role privileges.
// ============================================================================
describe("operations storage boundary", () => {
  const reference: RecoveryReference = {
    reservation_id: "reservation",
    execution_id: "execution",
    cost_subject_id: "subject",
    environment: "stable",
    request_log_id: "request",
    error_log_id: "error",
    call_id: "call",
    attempt_index: 0,
    product_code: "product",
    provider_code: "vendor",
    model_code: "model",
  };
  const evidence = () => ({
    identity: {
      reservation_id: "reservation",
      execution_id: "execution",
      cost_subject_id: "subject",
      environment: "stable" as const,
    },
    request: {
      id: "request",
      request_id: "call",
      attempt_index: null,
      product_code: "product",
      provider_code: "vendor",
      model_code: "model",
      status: "error",
      occurred_at: "2026-12-01T00:00:00.000Z",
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
      id: "error",
      request_id: "call",
      provider_code: "vendor",
      model_code: "model",
      error_code: "MODEL_NOT_IMPLEMENTED",
    },
    matching_requests: 1,
    execution_intents: 1,
    fact: null,
    delivered: false,
  });
  it("loads bounded exact witnesses with bind parameters and rejects missing or ambiguous evidence", async () => {
    const query = vi.fn().mockResolvedValue([evidence()]);
    const repository = new OperationsOutboxRepository({
      $queryRawUnsafe: query,
    } as unknown as AtlasPrismaClient);
    await repository.recoveryEvidence(reference);
    expect(query.mock.calls[0]?.slice(1)).toEqual([
      "reservation",
      "execution",
      "subject",
      "stable",
      "request",
      "error",
      "call",
      "product",
      "vendor",
      "model",
    ]);
    expect(query.mock.calls[0]?.[0]).toContain("LIMIT 2");
    expect(query.mock.calls[0]?.[0]).not.toContain("error_message");
    query.mockResolvedValue([]);
    await expect(repository.recoveryEvidence(reference)).rejects.toThrow(
      "missing or ambiguous",
    );
    query.mockResolvedValue([evidence(), evidence()]);
    await expect(repository.recoveryEvidence(reference)).rejects.toThrow(
      "missing or ambiguous",
    );
    query.mockResolvedValue([{ ...evidence(), error: null }]);
    await expect(repository.recoveryEvidence(reference)).rejects.toThrow(
      "missing or ambiguous",
    );
  });
  it("locks the original intent and rechecks evidence before filling its fact", async () => {
    const value = evidence(),
      item = recoveryItem(reference, value);
    const query = vi
      .fn()
      .mockResolvedValueOnce([{ reservation_id: "reservation" }])
      .mockResolvedValueOnce([value])
      .mockResolvedValueOnce([{ reservation_id: "reservation" }]);
    const database = { $queryRawUnsafe: query } as unknown as AtlasPrismaClient;
    database.$transaction = async (action) => action(database);
    const repository = new OperationsOutboxRepository(database);
    expect(
      await repository.recoverFact(reference, item.evidence_sha256, item.fact!),
    ).toEqual({ delivered: false });
    expect(query.mock.calls[0]?.[0]).toContain("FOR UPDATE");
    expect(query.mock.calls[2]?.[0]).toContain(
      "UPDATE reqlog.operations_outbox SET fact",
    );
  });
  it("rejects stale locked evidence without writing a fact", async () => {
    const item = recoveryItem(reference, evidence());
    const changed = evidence();
    changed.request.model_code = "different-model";
    const query = vi
      .fn()
      .mockResolvedValueOnce([{ reservation_id: "reservation" }])
      .mockResolvedValueOnce([changed]);
    const database = { $queryRawUnsafe: query } as unknown as AtlasPrismaClient;
    database.$transaction = async (action) => action(database);
    await expect(
      new OperationsOutboxRepository(database).recoverFact(
        reference,
        item.evidence_sha256,
        item.fact!,
      ),
    ).rejects.toThrow();
    expect(query).toHaveBeenCalledTimes(2);
  });
  it("rejects missing/changed durable intents instead of accepting a fact", async () => {
    const query = vi.fn().mockResolvedValue([]);
    const repository = new OperationsOutboxRepository({
      $queryRawUnsafe: query,
    } as unknown as AtlasPrismaClient);
    const fact = { source_event_id: "event" } as OperationsFact;
    await expect(repository.fact("reservation", fact)).rejects.toThrow(
      "conflicts",
    );
    query.mockResolvedValue([{ reservation_id: "reservation" }]);
    await repository.fact("reservation", fact);
    expect(query.mock.calls.at(-1)?.slice(1)).toEqual([
      "reservation",
      JSON.stringify(fact),
    ]);
  });
  it("persists only identity references and reports pending/unresolved backlog", async () => {
    const query = vi
      .fn()
      .mockResolvedValue([{ pending: 2, unresolved: 1, oldest_seconds: 400 }]);
    const repository = new OperationsOutboxRepository({
      $queryRawUnsafe: query,
    } as unknown as AtlasPrismaClient);
    await repository.intent("reservation", {
      executionId: "execution",
      costSubjectId: "subject",
      environment: "beta",
      executionToken: "must-not-store",
    } as OperationsContext);
    expect(query.mock.calls[0]?.slice(1)).toEqual([
      "reservation",
      "execution",
      "subject",
      "beta",
    ]);
    expect(await repository.backlog()).toEqual({
      pending: 2,
      unresolved: 1,
      oldest_seconds: 400,
    });
    await repository.pending();
    expect(String(query.mock.calls.at(-1)?.[0])).toContain("SKIP LOCKED");
    await repository.delivered("reservation");
    expect(String(query.mock.calls.at(-1)?.[0])).toContain("fact IS NOT NULL");
  });
});
