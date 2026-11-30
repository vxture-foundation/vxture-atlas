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

const connection=process.env["ATLAS_OPERATIONS_TEST_DATABASE_URL"];
describe.skipIf(!connection)("operations outbox PostgreSQL",()=>{
  let database:AtlasPrismaClient,repository:OperationsOutboxRepository;
  beforeAll(()=>{
    const url=new URL(connection!);
    if(!["127.0.0.1","localhost"].includes(url.hostname)||!url.pathname.startsWith("/atlas_operations_"))throw new Error("Explicit isolated local Atlas operations database required");
    database=new PrismaClient({adapter:new PrismaPg({connectionString:connection,options:"-c role=atlas_svc"})}) as unknown as AtlasPrismaClient;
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
});
