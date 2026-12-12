/** @package @atlas/service @layer Domain @category test */
import { it, expect, vi } from "vitest";
import { BaseProvider, LifecycleObservationError } from "../providers/base.provider";
class Probe extends BaseProvider {
 readonly providerName="probe";
 async chat():Promise<never>{throw Error("unused");}
 send(signal:AbortSignal,started:()=>Promise<void>){return this.postJson("https://fixture.invalid",{}, {},signal,"whole_response",started);}
}
it("adapter observation follows dispatch and an already stopped call never fetches",async()=>{
 const fetch=vi.fn().mockResolvedValue(new Response("{}"));vi.stubGlobal("fetch",fetch);
 try {
  const controller=new AbortController(),provider=new Probe(),events:string[]=[];
  await expect(provider.send(controller.signal,async()=>{events.push("adapter_fetch_started");controller.abort();})).rejects.toThrow();expect(fetch).toHaveBeenCalledOnce();expect(events).toEqual(["adapter_fetch_started"]);
  const live=new AbortController();await provider.send(live.signal,async()=>{events.push("started");});expect(fetch).toHaveBeenCalledTimes(2);expect(events.at(-1)).toBe("started");
 }finally{vi.unstubAllGlobals();}
});

it("observation failure after dispatch aborts the actual fetch and cannot masquerade as a retryable provider error",async()=>{
 const entered:AbortSignal[]=[];
 vi.stubGlobal("fetch",vi.fn((_url:string,init:RequestInit)=>{const signal=init.signal!;entered.push(signal);return new Promise((_r,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));}));
 try {
  const provider=new Probe();await expect(provider.send(new AbortController().signal,async()=>{throw Error("private database error");})).rejects.toBeInstanceOf(LifecycleObservationError);
  expect(entered).toHaveLength(1);expect(entered[0]!.aborted).toBe(true);
  const stopped=new AbortController();stopped.abort();await expect(provider.send(stopped.signal,async()=>{})).rejects.toThrow();expect(entered).toHaveLength(1);
 }finally{vi.unstubAllGlobals();}
});
it("a concurrent upstream timeout cannot turn a dispatch-observer failure into retryable failover",async()=>{
 vi.useFakeTimers();vi.stubGlobal("fetch",vi.fn((_url:string,init:RequestInit)=>new Promise((_r,reject)=>init.signal!.addEventListener("abort",()=>reject(init.signal!.reason),{once:true}))));
 try {
  await expect(new Probe().send(new AbortController().signal,async()=>{await vi.advanceTimersByTimeAsync(600001);throw Error("observation failed");})).rejects.toBeInstanceOf(LifecycleObservationError);
 }finally{vi.useRealTimers();vi.unstubAllGlobals();}
});
