/**
 * Every operations supply surface uses explicit bounds and durable lifecycle.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import {describe,expect,it,vi} from "vitest";
import {ModelRuntimeService} from "../runtime/runtime.service";
import {EmbeddingService} from "../embedding/embedding.service";
import {RerankService} from "../rerank/rerank.service";
import {ParseService} from "../parse/parse.service";
import {ModelCircuitBreakerService} from "../runtime/model-circuit-breaker.service";
import {ModelRateLimiterService} from "../quota/model-rate-limiter.service";
import type {AiModelRecord,ProviderParseRequest,ProviderChatRequest,StreamEvent} from "../types/runtime.types";
import type {S2sAuthContext} from "../runtime/guards/s2s-auth.guard";
import type {ChatRequest} from "../types/runtime.types";
import {OperationsAdmissionError} from "./operations.service";

const usage={promptTokens:10,completionTokens:5,totalTokens:15};
const auth:S2sAuthContext={callerProductCode:"any-product",mode:"service",scope:"tool:atlas",operations:{executionToken:"test",executionId:"11111111-1111-4111-8111-111111111111",costSubjectId:"22222222-2222-4222-8222-222222222222",environment:"stable",taskId:"task",callId:"call"}};
function fixture() {
  const model:AiModelRecord={id:"model-id",modelCode:"test-model",provider:"test",protocol:"openai",endpointUrl:"https://supplier.test/v1",contextWindow:1000,maxOutputTokens:100,supportsStreaming:true,capabilities:["chat"],config:{managedKeyAlias:"test-key"},providerActive:true,isActive:true,
    providerId:null,modelName:"Test",modelType:"chat",description:null,sort:1,providerConfig:null,createdBy:null,updatedBy:null,createdAt:new Date(),updatedAt:new Date(),deprecatedAt:null,deletedAt:null};
  const registry={getActiveModel:vi.fn(async()=>model)};
  const provider={chat:vi.fn(async(_request:ProviderChatRequest)=>({content:"answer",...usage})),chatStream:vi.fn(async function*():AsyncGenerator<StreamEvent>{yield {type:"done",usage};}),
    embed:vi.fn(async()=>({modelVersion:"1",dimension:1,vectors:[[1]],usage})),rerank:vi.fn(async()=>({scores:[{id:"a",score:1}],usage})),
    parseDocument:vi.fn(async(request:ProviderParseRequest)=>({task:"ocr" as const,pages:request.pages.map(p=>({pageIndex:p.pageIndex,spans:[]})),usage}))};
  const router={resolve:()=>provider};
  const quota={assertAllowed:vi.fn(async()=>undefined)};
  const keys={resolveKey:vi.fn(async()=>"key")};
  const logs={record:vi.fn(async()=>undefined),recordError:vi.fn(async()=>undefined)};
  const entitlements={reportTokens:vi.fn(async()=>({billed:false})),resolve:vi.fn()};
  const limiter=new ModelRateLimiterService();
  const operations={begin:vi.fn(async()=>({reservation_id:"reservation",state:"held",revision:"1"})),finish:vi.fn(async()=>undefined),execute:vi.fn(async(...args:unknown[])=>await (args[7] as ()=>Promise<unknown>)())};
  const chat=new ModelRuntimeService(registry as never,router as never,quota as never,keys as never,logs as never,entitlements as never,new ModelCircuitBreakerService(),limiter,operations as never);
  const deps=[registry,router,quota,keys,logs,entitlements,limiter,operations] as const;
  return {model,provider,quota,operations,entitlements,chat,
    embed:new EmbeddingService(...deps as never as ConstructorParameters<typeof EmbeddingService>),
    rerank:new RerankService(...deps as never as ConstructorParameters<typeof RerankService>),
    parse:new ParseService(...deps as never as ConstructorParameters<typeof ParseService>)};
}
const chatRequest={modelCode:"test-model",taskId:"task",requestId:"call",messages:[{role:"user",content:"hello"}]} as ChatRequest;

// ============================================================================
// These tests exercise routing seams; authority and persistence have separate PG tests.
// ============================================================================
describe("operations runtime surfaces",()=>{
  it("does not require a tenant and pins the upstream output cap for chat and streams",async()=>{
    const f=fixture();
    await f.chat.chat({...chatRequest,maxTokens:1000},auth);
    expect(f.operations.begin).toHaveBeenCalledWith(auth.operations,f.model,"call",0,100);
    expect(f.provider.chat.mock.calls[0]?.[0]).toMatchObject({maxTokens:100});
    expect(f.operations.finish).toHaveBeenCalledWith(expect.anything(),expect.any(Date),"succeeded",expect.objectContaining(usage),undefined);
    expect(f.entitlements.reportTokens).not.toHaveBeenCalled();
    for await(const _event of f.chat.chatStream(chatRequest,auth)){ /* Drain the supplier stream. */ }
    expect(f.operations.begin).toHaveBeenCalledTimes(2);
    expect(f.operations.finish).toHaveBeenCalledTimes(2);
  });
  it("does not reach a supplier after platform admission fails or tenancy is injected",async()=>{
    const f=fixture();f.operations.begin.mockRejectedValue(new Error("Accounting unavailable"));
    await expect(f.chat.chat(chatRequest,auth)).rejects.toThrow();
    expect(f.provider.chat).not.toHaveBeenCalled();
    await expect(f.chat.chat({...chatRequest,tenantId:"11111111-1111-4111-8111-111111111111"},auth)).rejects.toThrow();
    expect(f.provider.chat).not.toHaveBeenCalled();
  });
  it("uses the same lifecycle for embedding and rerank with deterministic bounds",async()=>{
    const f=fixture();
    await f.embed.embed({modelCode:"test-model",requestId:"embed-call",taskId:"task",texts:["a","b"]} as never,auth);
    expect(f.operations.execute.mock.calls[0]?.slice(0,7)).toEqual([auth.operations,f.model,"embed-call",0,0,{inputMultiplier:2},true]);
    await f.rerank.rerank({modelCode:"test-model",requestId:"rerank-call",taskId:"task",query:"q",candidates:[{id:"a",text:"a"}]} as never,auth);
    expect(f.operations.execute.mock.calls[1]?.slice(0,7)).toEqual([auth.operations,f.model,"rerank-call",0,0,{rerank:1,inputMultiplier:1},true]);
    expect(f.entitlements.reportTokens).not.toHaveBeenCalled();
  });
  it("accounts each parse page separately and passes a finite cap to the supplier",async()=>{
    const f=fixture();
    const result=await f.parse.parse({modelCode:"test-model",requestId:"parse-call",taskId:"task",task:"ocr",pages:[{pageIndex:7,imageRef:"image-a"},{pageIndex:9,imageRef:"image-b"}]} as never,auth);
    expect(result.pages.map(p=>p.pageIndex)).toEqual([7,9]);
    expect(f.operations.execute.mock.calls.map(c=>c[3])).toEqual([0,1]);
    expect(f.provider.parseDocument.mock.calls.map(c=>c[0].pages.length)).toEqual([1,1]);
    expect(f.provider.parseDocument.mock.calls.every(c=>c[0].maxTokens===100)).toBe(true);
  });
  it("does not treat an operations quota refusal as a fallback provider failure",async()=>{
    const f=fixture();f.operations.execute.mockRejectedValue(new OperationsAdmissionError(new Error("Quota blocked")));
    await expect(f.embed.embed({modelCode:"test-model",requestId:"embed",taskId:"task",texts:["a"]} as never,auth)).rejects.toThrow("Quota blocked");
    expect(f.provider.embed).not.toHaveBeenCalled();
  });
});
