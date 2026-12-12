/** @package @atlas/service @layer Domain @category test */
import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma";
import type { AtlasPrismaClient } from "../prisma";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { CallLifecycleService } from "./call-lifecycle.service";
const connection=process.env["ATLAS_LIFECYCLE_TEST_DATABASE_URL"];
describe.skipIf(!connection)("actual PG18 lifecycle under atlas_svc",()=>{
 let db:AtlasPrismaClient,first:CallLifecycleService,second:CallLifecycleService;
 beforeAll(()=>{
  const url=new URL(connection!);if(!["localhost","127.0.0.1"].includes(url.hostname)||!url.pathname.startsWith("/atlas_lifecycle_"))throw Error("Isolated lifecycle database required");
  db=new PrismaClient({adapter:new PrismaPg({connectionString:connection,options:"-c role=atlas_svc"})})as unknown as AtlasPrismaClient;
  first=new CallLifecycleService(db);second=new CallLifecycleService(db);
 });
 afterAll(async()=>{await db?.$disconnect();});
 it("shares real in-flight facts across adapters, denies every foreign scope and freezes the terminal row",async()=>{
  const identity=first.identity({callerProductCode:"yucer",mode:"obo",scope:"tool:atlas",tenantId:randomUUID(),workspaceId:randomUUID(),userId:"alice"},"task","a".repeat(64),randomUUID());
  const role=await db.$queryRawUnsafe<{role:string;super:boolean;bypass:boolean}[]>("SELECT current_user::text AS role,rolsuper AS super,rolbypassrls AS bypass FROM pg_roles WHERE rolname=current_user");expect(role[0]).toEqual({role:"atlas_svc",super:false,bypass:false});
  await first.open(identity);await first.event(identity,"provider_dispatch",0,"model","provider");await first.event(identity,"adapter_fetch_started",0,"model","provider");
  const live=await second.read(identity);expect(live.state).toBe("running");expect(live.events.map(e=>e.phase)).toEqual(["received","provider_dispatch","adapter_fetch_started"]);expect(live.sequence).toBe(3);
  for(const key of ["requestId","taskId","tenantId","workspaceId","productCode","actorSub"]as const)await expect(second.read({...identity,[key]:"other"})).rejects.toThrow(/Call lifecycle unavailable/);
  await expect(second.open(identity)).rejects.toThrow(/existing call attempt/);
  await first.event(identity,"aborted");await first.close(identity,"aborted");expect((await second.read(identity)).state).toBe("aborted");
  await first.close(identity,"succeeded");expect((await second.read(identity)).state).toBe("aborted");
  await expect(db.$queryRawUnsafe("UPDATE reqlog.call_lifecycle SET state='running',finished_at=NULL WHERE transport_attempt_id=$1::uuid RETURNING state",identity.transportAttemptId)).rejects.toThrow();
  await expect(db.$queryRawUnsafe("UPDATE reqlog.call_lifecycle SET actor_sub='other' WHERE transport_attempt_id=$1::uuid RETURNING state",identity.transportAttemptId)).rejects.toThrow();
  await expect(db.$queryRawUnsafe("DELETE FROM reqlog.call_lifecycle WHERE transport_attempt_id=$1::uuid RETURNING state",identity.transportAttemptId)).rejects.toThrow();
  const admin=new PrismaClient({adapter:new PrismaPg({connectionString:connection})});
  try {
   const oldId=randomUUID();
   await admin.$executeRawUnsafe("INSERT INTO reqlog.call_lifecycle(transport_attempt_id,request_id,task_id,tenant_id,workspace_id,product_code,actor_sub,state,events,sequence,finished_at) VALUES($1::uuid,$2,'task',$3,$4,'yucer','alice','failed','[{\"phase\":\"received\",\"sequence\":1}]'::jsonb,1,now()-interval '31 days')",oldId,identity.requestId,identity.tenantId,identity.workspaceId);
   await db.$queryRawUnsafe("SELECT reqlog.expire_call_lifecycle_events()::text");
   const old=await second.read({...identity,transportAttemptId:oldId});expect(old.events).toEqual([]);expect(old.state).toBe("failed");expect(old.sequence).toBe(1);
   await expect(first.open({...identity,transportAttemptId:oldId})).rejects.toThrow(/existing call attempt/);
  }finally{await admin.$disconnect();}

 });
});
