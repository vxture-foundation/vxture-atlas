/**
 * Real supplier HTTP verifies enforced output bounds and paid parse failures.
 * @package @atlas/service
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import {createServer,type Server} from "node:http";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {OpenAiCompatibleProvider} from "../providers/openai-compatible.provider";
import {upstreamFromError,usageFromError} from "../providers/upstream-failure";

// ============================================================================
// Only the remote vendor is a fixture; the actual provider sends and parses HTTP.
// ============================================================================
describe("operations parse supplier HTTP",()=>{
  let server:Server,endpoint:string;
  const bodies:Record<string,unknown>[]=[];
  let content="";
  beforeAll(async()=>{
    server=createServer(async(req,res)=>{
      let body="";for await(const chunk of req)body+=String(chunk);
      bodies.push(JSON.parse(body) as Record<string,unknown>);
      res.setHeader("content-type","application/json");
      res.end(JSON.stringify({id:"vendor-paid-parse",choices:[{message:{content}}],usage:{prompt_tokens:10,completion_tokens:4,total_tokens:14}}));
    });
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const address=server.address();if(!address||typeof address==="string")throw new Error("Missing supplier listener");
    endpoint=`http://127.0.0.1:${address.port}`;
  });
  afterAll(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));});
  it("sends a finite max_tokens and retains usage and vendor identity after malformed content",async()=>{
    content="not valid JSON";
    const provider=new OpenAiCompatibleProvider();
    let failure:unknown;
    try{await provider.parseDocument({modelCode:"vision",endpointUrl:endpoint,apiKey:"fixture",config:{supportsVision:true},task:"ocr",pages:[{pageIndex:0,imageRef:"https://example.test/page.png"}],maxTokens:32});}
    catch(error){failure=error;}
    expect(failure).toBeInstanceOf(Error);
    expect(bodies.at(-1)?.["max_tokens"]).toBe(32);
    expect(usageFromError(failure)).toMatchObject({promptTokens:10,completionTokens:4,totalTokens:14});
    expect(upstreamFromError(failure)?.upstreamRequestId).toBe("vendor-paid-parse");
  });
  it("retains paid usage when the supplier returns empty content",async()=>{
    content="";
    const provider=new OpenAiCompatibleProvider();let failure:unknown;
    try{await provider.parseDocument({modelCode:"vision",endpointUrl:endpoint,apiKey:"fixture",config:{supportsVision:true},task:"ocr",pages:[{pageIndex:0,imageRef:"https://example.test/page.png"}],maxTokens:16});}catch(error){failure=error;}
    expect(usageFromError(failure)?.totalTokens).toBe(14);
    expect(bodies.at(-1)?.["max_tokens"]).toBe(16);
  });
});
