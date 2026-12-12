/** @package @atlas/service @layer Domain @category test */
import "reflect-metadata";
import { Module, type ExecutionContext, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { generateKeyPair, SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ModelRuntimeController } from "../runtime/runtime.controller";
import { ModelRuntimeService } from "../runtime/runtime.service";
import { ModelRegistryService } from "../registry/model-registry.service";
import { verifyS2sToken, type S2sAuthenticatedRequest } from "../runtime/guards/s2s-auth.guard";
import { CallLifecycleService } from "./call-lifecycle.service";
const issuer="https://fixture.invalid",keys=await generateKeyPair("RS256");
const owner={act:{sub:"yucer"},mode:"obo",scope:"tool:atlas",tenant_id:randomUUID(),workspace_id:randomUUID(),sub:"alice"};
const taskId=randomUUID(),requestId="a".repeat(64),transportAttemptId=randomUUID();
const lifecycle=new CallLifecycleService({$queryRawUnsafe:vi.fn(async(_sql:string,...args:unknown[])=>
 JSON.stringify(args)===JSON.stringify([transportAttemptId,requestId,taskId,owner.tenant_id,owner.workspace_id,"yucer","alice"])?[{transportAttemptId,requestId,taskId,state:"running",sequence:1,events:[],createdAt:new Date(),finishedAt:null}]:[])} as never);
const runtime={callLifecycle:(auth:Parameters<CallLifecycleService["identity"]>[0],task:unknown,request:unknown,attempt:unknown)=>lifecycle.read(lifecycle.identity(auth,task,request,attempt)),chat:vi.fn()};
const original=Reflect.getMetadata("__guards__",ModelRuntimeController);
class FixtureGuard {async canActivate(c:ExecutionContext){const req=c.switchToHttp().getRequest<S2sAuthenticatedRequest>();req.s2sAuth=await verifyS2sToken(String(req.headers["authorization"]??"").replace(/^Bearer /,""),{jwks:async()=>keys.publicKey,issuer,audience:"atlas"});return true;}}
Reflect.defineMetadata("__guards__",[FixtureGuard],ModelRuntimeController);
@Module({controllers:[ModelRuntimeController],providers:[{provide:ModelRuntimeService,useValue:runtime},{provide:ModelRegistryService,useValue:{}}]})class FixtureModule{}
let app:INestApplication,base:string;
async function token(change:Record<string,unknown>={}){return new SignJWT({...owner,...change}).setProtectedHeader({alg:"RS256"}).setIssuer(issuer).setAudience("atlas").setIssuedAt().setExpirationTime("2m").sign(keys.privateKey);}
async function read(change:Record<string,unknown>={},extra=""){return fetch(`${base}/v1/calls/lifecycle?${new URLSearchParams({taskId,requestId,transportAttemptId})}${extra}`,{headers:{authorization:`Bearer ${await token(change)}`,"x-tenant-id":owner.tenant_id,"x-workspace-id":owner.workspace_id}});}
beforeAll(async()=>{app=await NestFactory.create(FixtureModule,{logger:false});await app.listen(0,"127.0.0.1");base=await app.getUrl();});
afterAll(async()=>{await app?.close();Reflect.defineMetadata("__guards__",original,ModelRuntimeController);});
it("serves a private no-store observation only for the signed OBO owner",async()=>{const response=await read();expect(response.status).toBe(200);expect(response.headers.get("cache-control")).toBe("private, no-store");expect(await response.json()).toMatchObject({transportAttemptId,state:"running",remoteStopAcknowledged:"unknown"});});
it("refuses foreign signed tenant, workspace, product and actor despite forged matching headers",async()=>{for(const changed of [{tenant_id:randomUUID()},{workspace_id:randomUUID()},{act:{sub:"other"}},{sub:"bob"}]){const response=await read(changed);expect(response.status).toBe(404);expect(await response.json()).toMatchObject({code:"CALL_LIFECYCLE_NOT_FOUND",retryable:false});}});
it("refuses service and operator credentials and does not silently drop filters",async()=>{expect((await read({mode:"service"})).status).toBe(403);expect((await read({mode:"operator",scope:"mgmt:atlas"})).status).toBe(401);const invalid=await read({},"&tenantId=forged");expect(invalid.status).toBe(400);expect(await invalid.json()).toMatchObject({code:"UNKNOWN_FILTER",retryable:false});});
it("rejects tracking on streaming calls before any model request",async()=>{const response=await fetch(`${base}/v1/chat`,{method:"POST",headers:{authorization:`Bearer ${await token()}`,"content-type":"application/json","x-vxture-transport-attempt":transportAttemptId},body:JSON.stringify({stream:true})});expect(response.status).toBe(400);expect(await response.json()).toMatchObject({code:"CALL_LIFECYCLE_INVALID",retryable:false});expect(runtime.chat).not.toHaveBeenCalled();});

it("returns the published nonretryable envelope for a malformed tracking header before dispatch",async()=>{for(const bad of ["not-a-uuid",transportAttemptId+", "+transportAttemptId]){const response=await fetch(`${base}/v1/chat`,{method:"POST",headers:{authorization:`Bearer ${await token()}`,"content-type":"application/json","x-vxture-transport-attempt":bad},body:"{}"});expect(response.status).toBe(400);expect(await response.json()).toMatchObject({code:"CALL_LIFECYCLE_INVALID",retryable:false});}expect(runtime.chat).not.toHaveBeenCalled();});
