/**
 * Durable retry and immutable history under the real Atlas service role.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import {randomUUID} from "node:crypto";
import {PrismaPg} from "@prisma/adapter-pg";
import {PrismaClient} from "../generated/prisma";
import type {AtlasPrismaClient} from "../prisma";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {OperationsOutboxRepository} from "./operations-outbox.repository";
import type {OperationsFact} from "./operations.types";
import { OperationsRecovery, type RecoveryReference } from "./operations-recovery";

const connection=process.env["ATLAS_OPERATIONS_TEST_DATABASE_URL"];
describe.skipIf(!connection)("operations outbox PostgreSQL",()=>{
  let database:AtlasPrismaClient,repository:OperationsOutboxRepository;
  beforeAll(()=>{
    const url=new URL(connection!);
    if(!["127.0.0.1","localhost"].includes(url.hostname)||!url.pathname.startsWith("/atlas_operations_"))throw new Error("Explicit isolated local Atlas operations database required");
    database=new PrismaClient({adapter:new PrismaPg({connectionString:connection,options:"-c role=atlas_svc -c statement_timeout=5000 -c lock_timeout=1000",max:2})}) as unknown as AtlasPrismaClient;
    repository=new OperationsOutboxRepository(database);
  });
  afterAll(async()=>{await database?.$disconnect();});
  it("retains undelivered facts across repository recreation and refuses raw-history edits",async()=>{
    const id=randomUUID();
    await repository.intent(id,{executionToken:"not-persisted",executionId:randomUUID(),costSubjectId:randomUUID(),environment:"stable",taskId:"task",callId:"call"});
    const fact:OperationsFact={source_event_id:randomUUID(),occurred_at:new Date().toISOString(),outcome:"succeeded",measurements:[{metric:"tokens.input",amount:"7",unit:"token"}],provider_request_id:"upstream",billing_status:"charged",price_evidence_ref:null};
    await repository.fact(id,fact);
    const restarted=new OperationsOutboxRepository(database);
    const rows=await restarted.pending();
    expect(rows.find(r=>r.reservation_id===id)?.fact).toEqual(fact);
    expect(JSON.stringify(rows)).not.toContain("not-persisted");
    await expect(restarted.fact(id,{...fact,billing_status:"not_charged"})).rejects.toThrow();
    await expect(database.$queryRawUnsafe("DELETE FROM reqlog.operations_outbox WHERE reservation_id=$1::uuid RETURNING reservation_id",id)).rejects.toThrow();
    await restarted.delivered(id);
    expect((await restarted.pending()).some(r=>r.reservation_id===id)).toBe(false);
    const stored=await database.$queryRawUnsafe<{fact:OperationsFact}[]>("SELECT fact FROM reqlog.operations_outbox WHERE reservation_id=$1::uuid",id);
    expect(stored[0]?.fact).toEqual(fact);
  });

  // ==========================================================================
  // Recovery uses the real service role, SQL locks and immutable-fact trigger.
  // ==========================================================================
  async function original(): Promise<RecoveryReference> {
    const reference: RecoveryReference = {
      reservation_id: randomUUID(),
      execution_id: randomUUID(),
      cost_subject_id: randomUUID(),
      request_log_id: randomUUID(),
      error_log_id: randomUUID(),
      call_id: randomUUID(),
      attempt_index: 0,
      environment: "stable",
      product_code: "recovery-fixture",
      provider_code: "fixture-vendor",
      model_code: "fixture-model",
    };
    await repository.intent(reference.reservation_id, {
      executionId: reference.execution_id,
      costSubjectId: reference.cost_subject_id,
      environment: "stable",
      callId: reference.call_id,
      taskId: "fixture",
      executionToken: "not-stored",
    });
    const reasons = Object.fromEntries(
      [
        "usage_source",
        "input_tokens",
        "output_tokens",
        "total_tokens",
        "upstream_request_id",
      ].map((k) => [k, "not_reached"]),
    );
    await database.$queryRawUnsafe(
      `INSERT INTO reqlog.request_records(id,request_id,product_code,provider_code,model_code,status,dimension_status)
      VALUES($1::uuid,$2,$3,$4,$5,'error',$6::jsonb) RETURNING id`,
      reference.request_log_id,
      reference.call_id,
      reference.product_code,
      reference.provider_code,
      reference.model_code,
      JSON.stringify(reasons),
    );
    await database.$queryRawUnsafe(
      `INSERT INTO reqlog.error_records(id,request_id,provider_code,model_code,error_code)
      VALUES($1::uuid,$2,$3,$4,'MODEL_NOT_IMPLEMENTED') RETURNING id`,
      reference.error_log_id,
      reference.call_id,
      reference.provider_code,
      reference.model_code,
    );
    return reference;
  }
  it("recovers the exact original refusal, survives restart and never overwrites the resulting fact", async () => {
    const reference = await original();
    const sent: {
      path: string;
      fact: OperationsFact;
      key: string | undefined;
    }[] = [];
    let offline = true;
    const client = {
      async request<T>(
        path: string,
        body?: unknown,
        headers?: Record<string, string>,
      ): Promise<T> {
        const fact = body as OperationsFact;
        sent.push({ path, fact, key: headers?.["idempotency-key"] });
        if (offline) throw new Error("fixture offline");
        return {
          reservation_id: reference.reservation_id,
          source_event_id: fact.source_event_id,
          fact_recorded: true,
        } as T;
      },
    };
    const recovery = new OperationsRecovery(repository, client),
      plan = await recovery.plan([reference]);
    expect(plan.items[0]?.reason).toBe("local_not_dispatched");
    expect((await repository.recoveryEvidence(reference)).fact).toBeNull();
    expect(
      (await recovery.apply([reference], plan.plan_sha256)).results[0]?.status,
    ).toBe("pending_delivery");
    const fact = (await repository.recoveryEvidence(reference)).fact;
    expect(fact?.billing_status).toBe("not_charged");
    offline = false;
    const restarted = new OperationsRecovery(
      new OperationsOutboxRepository(database),
      client,
    );
    expect(
      (await restarted.apply([reference], plan.plan_sha256)).results[0]?.status,
    ).toBe("delivered");
    expect(
      (await restarted.apply([reference], plan.plan_sha256)).results[0]?.status,
    ).toBe("already_delivered");
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(sent[1]);
    await expect(
      repository.fact(reference.reservation_id, {
        ...fact!,
        billing_status: "charged",
      }),
    ).rejects.toThrow();
    await expect(
      repository.recoveryEvidence({ ...reference, environment: "beta" }),
    ).rejects.toThrow();
    await expect(
      repository.recoveryEvidence({ ...reference, execution_id: randomUUID() }),
    ).rejects.toThrow();
    expect((await repository.recoveryEvidence(reference)).fact).toEqual(fact);
  });
  it("rejects a stale plan and preserves an existing unrelated source event", async () => {
    const reference = await original();
    const client = {
      async request<T>(): Promise<T> {
        throw new Error("must not deliver");
      },
    };
    const recovery = new OperationsRecovery(repository, client),
      plan = await recovery.plan([reference]);
    const recorded = { ...plan.items[0]!.fact!, source_event_id: randomUUID() };
    await repository.fact(reference.reservation_id, recorded);
    await expect(recovery.apply([reference], plan.plan_sha256)).rejects.toThrow(
      "plan changed",
    );
    const current = await recovery.plan([reference]);
    expect(current.items[0]?.status).toBe("recorded");
    expect(
      (await recovery.apply([reference], current.plan_sha256)).results[0]
        ?.status,
    ).toBe("recorded");
    expect((await repository.recoveryEvidence(reference)).fact).toEqual(
      recorded,
    );
  });
});
