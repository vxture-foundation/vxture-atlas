/**
 * Provider-only operations accounting client, with no shared-secret fallback.
 * @package @atlas/service
 * @layer Domain
 * @category client
 * @author AI-Generated
 * @date 2026-11-30
 */
import {PlatformS2sTokenProvider} from "../platform/platform-s2s-token";
import {ModelRuntimeException} from "../runtime/runtime.errors";

export class OperationsPlatformClient {
  private readonly tokens=new PlatformS2sTokenProvider();
  async request<T>(path:string,body?:unknown,headers:Record<string,string>={}):Promise<T> {
    const base=process.env["PLATFORM_API_URL"]?.trim().replace(/\/$/,"");
    if(!base||this.tokens.mode()!=="bearer") throw new ModelRuntimeException(503,"PROVIDER_UNAVAILABLE","Operations accounting requires configured delegated-reporter authentication");
    let response:Response;
    try {
      response=await fetch(`${base}/usage/operations/${path}`,{
        method:body===undefined?"GET":"POST",headers:{authorization:`Bearer ${await this.tokens.bearerToken()}`,"content-type":"application/json",...headers},
        ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(5000),redirect:"error",
      });
    } catch {throw new ModelRuntimeException(503,"PROVIDER_UNAVAILABLE","Operations accounting is unreachable");}
    if(!response.ok) {
      const error=await response.json().catch(()=>null) as {code?:unknown}|null;
      if(error?.code==="OPS_QUOTA_EXHAUSTED")throw new ModelRuntimeException(403,"QUOTA_EXCEEDED","Product operations quota is exhausted");
      if(response.status<500)throw new ModelRuntimeException(403,"NOT_ENTITLED",`Operations accounting refused the call (${String(error?.code ?? response.status)})`);
      throw new ModelRuntimeException(503,"PROVIDER_UNAVAILABLE","Operations accounting is unavailable");
    }
    return await response.json() as T;
  }
}
