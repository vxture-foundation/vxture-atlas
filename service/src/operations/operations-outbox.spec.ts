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

// ============================================================================
// Real PostgreSQL tests separately enforce immutable history and role privileges.
// ============================================================================
describe("operations storage boundary", () => {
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
