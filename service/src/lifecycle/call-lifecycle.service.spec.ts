/** @package @atlas/service @layer Domain @category test */
import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { CallLifecycleService } from "./call-lifecycle.service";
import type { S2sAuthContext } from "../runtime/guards/s2s-auth.guard";
const auth:S2sAuthContext={callerProductCode:"yucer",mode:"obo",scope:"tool:atlas",tenantId:"tenant",workspaceId:"workspace",userId:"alice"};
describe("scoped call lifecycle",()=>{
 it("derives scope solely from OBO claims and refuses service or absent actor",()=>{
  const service=new CallLifecycleService();
  const {userId: _user,...noActor}=auth; const {workspaceId: _workspace,...noWorkspace}=auth;
  for(const bad of [undefined,{...auth,mode:"service" as const},noActor,noWorkspace])expect(()=>service.identity(bad,"task","a".repeat(64),randomUUID())).toThrow();
  const identity=service.identity(auth,"task","a".repeat(64),randomUUID());expect(identity.actorSub).toBe("alice");expect(identity.tenantId).toBe("tenant");
  expect(()=>service.identity(auth,"task","unsafe",randomUUID())).toThrow();
 });
 it("binds all seven scope keys on reads and reports no invented remote stop acknowledgement",async()=>{
  const query=vi.fn().mockResolvedValue([{transportAttemptId:randomUUID(),requestId:"a".repeat(64),taskId:"task",state:"running",sequence:1,events:[],createdAt:new Date(),finishedAt:null}]);
  const service=new CallLifecycleService({$queryRawUnsafe:query});const id=service.identity(auth,"task","a".repeat(64),randomUUID());
  expect((await service.read(id)).remoteStopAcknowledged).toBe("unknown");expect(query.mock.calls[0]!.slice(1)).toEqual([id.transportAttemptId,id.requestId,"task","tenant","workspace","yucer","alice"]);
 });
 it("refuses reuse of an attempt and validates route metadata",async()=>{
  const query=vi.fn().mockResolvedValue([]);const service=new CallLifecycleService({$queryRawUnsafe:query});const id=service.identity(auth,"task","a".repeat(64),randomUUID());
  await expect(service.open(id)).rejects.toThrow(/existing call attempt/);
  await expect(service.event(id,"provider_dispatch",-1)).rejects.toThrow();
  await expect(service.event(id,"provider_dispatch",0,"private prompt with spaces","provider")).rejects.toThrow();
  await service.event(id,"provider_dispatch",0,"model","provider");const value=query.mock.calls.at(-1)!.at(-1);expect(value).toBe(JSON.stringify({phase:"provider_dispatch",providerAttempt:0,modelCode:"model",providerCode:"provider"}));
 });
});
