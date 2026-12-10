/** Bounded local performance-regulator policies; never bypass command authorization. */
export type Mode = 'enforce' | 'monitor' | 'disabled';
export type Decision = { allowed: boolean; wouldSuppress: boolean; reason?: string; retryAfterMs?: number };
export type LaunchPolicy = { mode: Mode; dedupMs: number; windowMs: number; limit: number };
export type PreviewPolicy = { mode: Mode; burstWindowMs: number; burstLimit: number; quietPeriodMs: number };
export const launchDefaults: Readonly<LaunchPolicy> = Object.freeze({mode:'enforce',dedupMs:3000,windowMs:30000,limit:12});
export const previewDefaults: Readonly<PreviewPolicy> = Object.freeze({mode:'enforce',burstWindowMs:1250,burstLimit:4,quietPeriodMs:1500});
const modes = new Set<Mode>(['enforce','monitor','disabled']);
function int(value: number, low: number, high: number): void {
  if (!Number.isSafeInteger(value) || value < low || value > high) throw new RangeError('invalid regulator setting');
}
function mode(value: Mode): void { if (!modes.has(value)) throw new RangeError('invalid regulator mode'); }
function launchPolicy(p: LaunchPolicy): LaunchPolicy { mode(p.mode); int(p.dedupMs,0,60000); int(p.windowMs,1,300000); int(p.limit,1,10000); return {...p}; }
function previewPolicy(p: PreviewPolicy): PreviewPolicy { mode(p.mode); int(p.burstWindowMs,1,60000); int(p.burstLimit,1,10000); int(p.quietPeriodMs,0,60000); return {...p}; }
const allow = (): Decision => ({allowed:true,wouldSuppress:false});
const reject = (m: Mode,reason: string,retryAfterMs: number): Decision => ({allowed:m !== 'enforce',wouldSuppress:true,reason,retryAfterMs});
export type Counts = { evaluated:number; admitted:number; suppressed:number; monitorWouldSuppress:number; disabledBypass:number };
function counters(): Counts { return {evaluated:0,admitted:0,suppressed:0,monitorWouldSuppress:0,disabledBypass:0}; }
function record(c:Counts,d:Decision,m:Mode): Decision { c.evaluated++; if(d.allowed)c.admitted++;else c.suppressed++; if(m==='monitor'&&d.wouldSuppress)c.monitorWouldSuppress++; if(m==='disabled')c.disabledBypass++; return d; }
/** Call only after existing argument/authorization validation. Key is existing normalized command identity. */
export class LaunchRegulator {
  private p: LaunchPolicy; private times:number[]=[]; private keys=new Map<string,number>(); private c=counters();
  constructor(p:LaunchPolicy=launchDefaults,private readonly now:()=>number=()=>performance.now()){this.p=launchPolicy(p);}
  configure(p:LaunchPolicy):void {const next=launchPolicy(p); if(JSON.stringify(next)!==JSON.stringify(this.p)){this.times=[];this.keys.clear();this.p=next;}}
  metrics():Counts{return {...this.c};}
  acquire(key:string):Decision {
    const p=this.p, n=this.now();
    const finish=(d:Decision)=>record(this.c,d,p.mode);
    if(p.mode==='disabled')return finish(allow());
    // Monitor maintains the counterfactual admitted history, not the actual launch history.
    this.times=this.times.filter(t=>n-t<p.windowMs);
    for(const [k,t] of this.keys) if(n-t>=p.dedupMs)this.keys.delete(k);
    const old=this.keys.get(key);
    if(old!==undefined && n-old<p.dedupMs)return finish(reject(p.mode,'identical launch suppressed',p.dedupMs-(n-old)));
    if(this.times.length>=p.limit)return finish(reject(p.mode,'launch rate limit reached',p.windowMs-(n-this.times[0])));
    this.times.push(n); if(p.dedupMs>0)this.keys.set(key,n);
    return finish(allow());
  }
}
/** Adapter must retain existing isUiPreviewReadCall filter. */
export class PreviewRegulator {
  private p:PreviewPolicy; private times:number[]=[]; private blockedUntil=0; private c=counters();
  constructor(p:PreviewPolicy=previewDefaults,private readonly now:()=>number=()=>performance.now()){this.p=previewPolicy(p);}
  configure(p:PreviewPolicy):void{const next=previewPolicy(p);if(JSON.stringify(next)!==JSON.stringify(this.p)){this.times=[];this.blockedUntil=0;this.p=next;}}
  metrics():Counts{return {...this.c};}
  acquire():Decision {
    const p=this.p,n=this.now(); const finish=(d:Decision)=>record(this.c,d,p.mode);
    if(p.mode==='disabled')return finish(allow());
    if(n<this.blockedUntil){this.blockedUntil=n+p.quietPeriodMs;return finish(reject(p.mode,'preview replay burst',p.quietPeriodMs));}
    this.times=this.times.filter(t=>n-t<p.burstWindowMs);
    if(this.times.length>=p.burstLimit){this.times=[];this.blockedUntil=n+p.quietPeriodMs;return finish(reject(p.mode,'preview replay burst',p.quietPeriodMs));}
    this.times.push(n);return finish(allow());
  }
}
export type Phase='admission'|'queue'|'spawn'|'firstOutput'|'execution'|'outputWait'|'serialization'|'transport';
/** Bounded per-phase local samples; do not call a server-only measurement transport latency. */
export class PhaseMetrics {
  private samples=new Map<Phase,number[]>();
  constructor(private readonly capacity=1024){int(capacity,1,100000);}
  observe(phase:Phase,ms:number):void {if(!Number.isFinite(ms)||ms<0)throw new RangeError('invalid duration'); const s=this.samples.get(phase)??[];if(s.length===this.capacity)s.shift();s.push(ms);this.samples.set(phase,s);}
  snapshot(){return Object.fromEntries([...this.samples].map(([phase,raw])=>{const s=[...raw].sort((a,b)=>a-b);const p=(q:number)=>s[Math.ceil(s.length*q)-1];return [phase,{count:s.length,medianMs:p(.5),p95Ms:p(.95),maxMs:s.at(-1)}];}));}
}
