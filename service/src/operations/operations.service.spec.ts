/**
 * Verify ordering and durable raw facts independently from supplier transport.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import {afterEach,describe,expect,it,vi} from "vitest";
import {OperationsService} from "./operations.service";
import {OperationsPlatformClient} from "./operations-platform.client";
import {OperationsOutboxRepository} from "./operations-outbox.repository";
import type {AiModelRecord} from "../types/runtime.types";
import type {OperationsContext} from "./operations.types";

const context:OperationsContext={executionToken:"execution-secret",executionId:"11111111-1111-4111-8111-111111111111",costSubjectId:"22222222-2222-4222-8222-222222222222",environment:"beta",taskId:"task",callId:"call"};
const model={modelCode:"model",provider:"vendor",contextWindow:1000,maxOutputTokens:200} as AiModelRecord;
const reservation={reservation_id:"33333333-3333-4333-8333-333333333333",revision:"1",state:"held"};
afterEach(()=>vi.restoreAllMocks());
describe("operations provider lifecycle",()=>{
  it("commits local intent between reservation and confirmed platform dispatch",async()=>{
    const order:string[]=[];
    const request=vi.spyOn(OperationsPlatformClient.prototype,"request").mockImplementation(async path=>{
      order.push(path);
      if(path==="estimate")return {estimate_version:"rate",bounds:[{metric:"ai.credit",amount:"10"}]} as never;
      if(path==="begin")return reservation as never;
      return {...reservation,state:"dispatched"} as never;
    });
    vi.spyOn(OperationsOutboxRepository.prototype,"intent").mockImplementation(async()=>{order.push("durable-intent");});
    expect(await new OperationsService().begin(context,model,"call",0,200)).toEqual(reservation);
    expect(order).toEqual(["estimate","begin","durable-intent",`${reservation.reservation_id}/dispatch`]);
    expect(request.mock.calls[0]?.[1]).toMatchObject({input_tokens_max:"1000",output_tokens_max:"200",provider_code:"vendor"});
  });
  it("does not dispatch when local persistence fails or accept an ambiguous dispatch response",async()=>{
    const request=vi.spyOn(OperationsPlatformClient.prototype,"request").mockImplementation(async path=>path==="estimate" ? {estimate_version:"rate",bounds:[]} as never : reservation as never);
    const intent=vi.spyOn(OperationsOutboxRepository.prototype,"intent").mockRejectedValue(new Error("Database unavailable"));
    await expect(new OperationsService().begin(context,model,"call",0,200)).rejects.toThrow("Database unavailable");
    expect(request.mock.calls.some(([path])=>path.endsWith("/dispatch"))).toBe(false);
    intent.mockResolvedValue(undefined);
    await expect(new OperationsService().begin(context,model,"call",0,200)).rejects.toThrow("Operations dispatch was not confirmed");
  });
  it("persists one unaltered fact before delivery and retains it on network failure",async()=>{
    const order:string[]=[];
    const fact=vi.spyOn(OperationsOutboxRepository.prototype,"fact").mockImplementation(async()=>{order.push("persist-fact");});
    vi.spyOn(OperationsPlatformClient.prototype,"request").mockImplementation(async()=>{order.push("delivery");throw new Error("Offline");});
    const delivered=vi.spyOn(OperationsOutboxRepository.prototype,"delivered").mockResolvedValue(undefined);
    await new OperationsService().finish(reservation,new Date("2026-11-30T00:00:00Z"),"failed",{promptTokens:20,completionTokens:5,totalTokens:25,cachedInputTokens:3,cacheWriteInputTokens:2},{upstreamRequestId:"vendor-request"});
    expect(order).toEqual(["persist-fact","delivery"]);
    expect(delivered).not.toHaveBeenCalled();
    expect(fact.mock.calls[0]?.[1]).toMatchObject({billing_status:"charged",outcome:"failed",provider_request_id:"vendor-request",measurements:[
      {metric:"tokens.input",amount:"15",unit:"token"},{metric:"tokens.output",amount:"5",unit:"token"},{metric:"tokens.cache_write",amount:"2",unit:"token"},{metric:"tokens.cache_read",amount:"3",unit:"token"},
    ]});
    expect(JSON.stringify(fact.mock.calls)).not.toContain("execution-secret");
  });
  it("never invents zero usage when supplier measurements are missing",async()=>{
    const fact=vi.spyOn(OperationsOutboxRepository.prototype,"fact").mockResolvedValue(undefined);
    const request=vi.spyOn(OperationsPlatformClient.prototype,"request");
    await new OperationsService().finish(reservation,new Date(),"cancelled",undefined);
    expect(fact).not.toHaveBeenCalled();expect(request).not.toHaveBeenCalled();
  });
  it("retains a persisted fact when the platform acknowledgement names another event",async()=>{
    vi.spyOn(OperationsOutboxRepository.prototype,"fact").mockResolvedValue(undefined);
    vi.spyOn(OperationsPlatformClient.prototype,"request").mockResolvedValue({reservation_id:reservation.reservation_id,source_event_id:"another-event",fact_recorded:true});
    const delivered=vi.spyOn(OperationsOutboxRepository.prototype,"delivered").mockResolvedValue(undefined);
    await new OperationsService().finish(reservation,new Date(),"succeeded",{promptTokens:1,completionTokens:1,totalTokens:2});
    expect(delivered).not.toHaveBeenCalled();
  });
});
