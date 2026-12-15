/**
 * Generic product operations attempt lifecycle, shared by all model surfaces.
 * @package @atlas/service
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-11-30
 */
import {Injectable,Logger,type OnModuleInit,type OnModuleDestroy} from "@nestjs/common";
import {randomUUID} from "node:crypto";
import type {AiModelRecord,TokenUsage,UpstreamCallRecord} from "../types/runtime.types";
import {ModelRuntimeException} from "../runtime/runtime.errors";
import {splitUsage} from "../platform/platform-entitlement.client";
import {OperationsPlatformClient} from "./operations-platform.client";
import {OperationsOutboxRepository} from "./operations-outbox.repository";
import type {OperationsContext,OperationsFact,OperationsReservation} from "./operations.types";
import {usageFromError,upstreamFromError} from "../providers/upstream-failure";
import {metricsRegistry} from "../runtime/metrics.registry";
import { ProviderCapabilityNotImplementedError } from "../providers/base.provider";
import { localRejectionFact } from "./operations-recovery";

export class OperationsAdmissionError extends Error {
  constructor(readonly failure:unknown){super("Operations admission failed");}
}

// ============================================================================
// Unknown billing keeps its reservation; recovery never invokes the supplier.
// ============================================================================
@Injectable()
export class OperationsService implements OnModuleInit,OnModuleDestroy {
  private readonly client=new OperationsPlatformClient();
  private readonly outbox=new OperationsOutboxRepository();
  private readonly logger=new Logger(OperationsService.name);
  private timer:ReturnType<typeof setInterval>|undefined;
  private flushing=false;
  onModuleInit():void {
    if(process.env["OPERATIONS_EXECUTION_ENABLED"]!=="true")return;
    this.timer=setInterval(()=>void this.flush(),5000);this.timer.unref();
    void this.flush();
  }
  onModuleDestroy():void {if(this.timer)clearInterval(this.timer);}
  /** @param context Authenticated operations execution. @param model Actual routed candidate. @param callId Bound call. @param attemptIndex Unique actual attempt. @param outputCap Enforced upstream cap. @param extras Trusted non-token bounds. @returns Dispatched reservation. @throws ModelRuntimeException */
  async begin(context:OperationsContext,model:AiModelRecord,callId:string,attemptIndex:number,outputCap:number,extras:{rerank?:number;pages?:number;inputMultiplier?:number}={}):Promise<OperationsReservation> {
    if(!Number.isSafeInteger(model.contextWindow)||!model.contextWindow||model.contextWindow<=0||!Number.isSafeInteger(outputCap)||outputCap<0)
      throw new ModelRuntimeException(409,"NOT_ENTITLED","Operations call has no trustworthy model bounds");
    const estimate=await this.client.request<{estimate_version:string;bounds:{metric:string;amount:string}[]}>("estimate",{
      execution_token:context.executionToken,capability_ref:model.modelCode,provider_code:model.provider,
      input_tokens_max:String(model.contextWindow*(extras.inputMultiplier??1)),output_tokens_max:String(outputCap),rerank_candidates_max:String(extras.rerank??0),parse_pages_max:String(extras.pages??0),
    });
    const held=await this.client.request<OperationsReservation>("begin",{
      execution_token:context.executionToken,call_id:callId,attempt_index:attemptIndex,capability_ref:model.modelCode,
      provider_code:model.provider,bounds:estimate.bounds,estimate_version:estimate.estimate_version,
    },{"idempotency-key":`${context.executionId}/${attemptIndex}/begin`});
    if(!/^[0-9a-f-]{36}$/i.test(held.reservation_id)||held.state!=="held"||held.revision!=="1")
      throw new ModelRuntimeException(503,"PROVIDER_UNAVAILABLE","Malformed operations reservation");
    await this.outbox.intent(held.reservation_id,context);
    // The local intent commits first; a lost dispatch response never permits a vendor call.
    const dispatched=await this.client.request<{reservation_id:string;state:string}>(`${held.reservation_id}/dispatch`,{execution_token:context.executionToken},{"if-match":`"${held.revision}"`,"idempotency-key":`${held.reservation_id}/dispatch`});
    if(dispatched.reservation_id!==held.reservation_id||dispatched.state!=="dispatched")
      throw new ModelRuntimeException(503,"PROVIDER_UNAVAILABLE","Operations dispatch was not confirmed");
    return held;
  }
  /** @param context Verified cost scope. @param model Actual candidate. @param callId Execution-bound call. @param attemptIndex Actual HTTP attempt. @param outputCap Enforced output cap. @param extras Known non-token bounds. @param nonGenerative Whether output tokens are structurally absent. @param call One supplier HTTP call. @returns Supplier response after durable accounting. @throws OperationsAdmissionError */
  async execute<T extends {usage?:Partial<TokenUsage>;upstream?:UpstreamCallRecord}>(context:OperationsContext,model:AiModelRecord,callId:string,attemptIndex:number,outputCap:number,
    extras:{rerank?:number;pages?:number;inputMultiplier?:number},nonGenerative:boolean,call:()=>Promise<T>):Promise<T> {
    let reservation:OperationsReservation;
    try {reservation=await this.begin(context,model,callId,attemptIndex,outputCap,extras);} catch(error){throw new OperationsAdmissionError(error);}
    const startedAt=new Date();
    let completed=false;
    const complete=(usage:Partial<TokenUsage>|undefined):TokenUsage|undefined=>{
      if(!usage||usage.promptTokens===undefined||(!nonGenerative&&usage.completionTokens===undefined))return undefined;
      const output=usage.completionTokens??0;
      return {...usage,promptTokens:usage.promptTokens,completionTokens:output,totalTokens:usage.totalTokens??usage.promptTokens+output};
    };
    try {
      const result=await call();completed=true;
      await this.finish(reservation,startedAt,"succeeded",complete(result.usage),result.upstream,extras);
      return result;
    } catch(error) {
      if(completed)throw new OperationsAdmissionError(error);
      try {
        if (error instanceof ProviderCapabilityNotImplementedError) {
          // This typed refusal is raised before supplier HTTP, unlike 429 or timeout.
          await this.record(reservation.reservation_id, localRejectionFact(startedAt));
        } else {
          await this.finish(reservation,startedAt,"failed",complete(usageFromError(error)),upstreamFromError(error),extras);
        }
      } catch (accountingError) {
        // A lost paid-failure fact must not become another supplier attempt.
        throw new OperationsAdmissionError(accountingError);
      }
      throw error;
    }
  }
  /** @param reservation Dispatched attempt. @param occurredAt Vendor call start. @param outcome Actual result. @param usage Supplier-reported complete counts. @param upstream Supplier receipt. @param extras Additional measured units. @returns Durable fact before best-effort delivery. */
  async finish(reservation:OperationsReservation,occurredAt:Date,outcome:OperationsFact["outcome"],usage:TokenUsage|undefined,upstream?:UpstreamCallRecord,extras:{rerank?:number;pages?:number}={}):Promise<void> {
    if(!usage||![usage.promptTokens,usage.completionTokens,usage.totalTokens,usage.cachedInputTokens??0,usage.cacheWriteInputTokens??0].every(v=>Number.isSafeInteger(v)&&v>=0)||
      (usage.cachedInputTokens??0)+(usage.cacheWriteInputTokens??0)>usage.promptTokens||usage.promptTokens+usage.completionTokens!==usage.totalTokens) {
      // No zero measurements are invented. The durable intent remains for reconciliation.
      this.logger.error(`Operations usage missing; reservation ${reservation.reservation_id} remains unresolved`);return;
    }
    const tokens=splitUsage(usage);
    const fact:OperationsFact={source_event_id:randomUUID(),occurred_at:occurredAt.toISOString(),outcome,
      measurements:[{metric:"tokens.input",amount:String(tokens.input),unit:"token"},{metric:"tokens.output",amount:String(tokens.output),unit:"token"},
        {metric:"tokens.cache_write",amount:String(tokens.cacheWrite),unit:"token"},{metric:"tokens.cache_read",amount:String(tokens.cacheRead),unit:"token"},
        ...(extras.rerank===undefined?[]:[{metric:"rerank_candidates",amount:String(extras.rerank),unit:"candidate"}]),
        ...(extras.pages===undefined?[]:[{metric:"parse_pages",amount:String(extras.pages),unit:"page"}])],
      provider_request_id:upstream?.upstreamRequestId??null,billing_status:"charged",price_evidence_ref:null};
    await this.record(reservation.reservation_id, fact);
  }
  private async record(reservationId: string, fact: OperationsFact): Promise<void> {
    await this.outbox.fact(reservationId,fact);
    await this.deliver(reservationId,fact).catch(()=>undefined);
  }
  private async deliver(reservationId:string,fact:OperationsFact):Promise<void> {
    const receipt=await this.client.request<{reservation_id:string;source_event_id:string;fact_recorded:boolean}>(`${reservationId}/settle`,fact,{"idempotency-key":fact.source_event_id});
    if(receipt.reservation_id!==reservationId||receipt.source_event_id!==fact.source_event_id||receipt.fact_recorded!==true)
      throw new Error("Invalid operations receipt");
    await this.outbox.delivered(reservationId);
  }
  private async flush():Promise<void> {
    if(this.flushing)return;this.flushing=true;
    try {
      for(const row of await this.outbox.pending())await this.deliver(row.reservation_id,row.fact).catch(()=>undefined);
      const backlog=await this.outbox.backlog();
      metricsRegistry.setGauge("operations_outbox_records",backlog.pending,{state:"pending"});
      metricsRegistry.setGauge("operations_outbox_records",backlog.unresolved,{state:"unresolved"});
      metricsRegistry.setGauge("operations_outbox_oldest_seconds",backlog.oldest_seconds);
      if(backlog.oldest_seconds>300)this.logger.error("Operations ledger requires reconciliation: records remain unacknowledged for over five minutes");
    }
    catch {this.logger.error("Operations fact delivery is unavailable; durable facts retained");}
    finally {this.flushing=false;}
  }
}
