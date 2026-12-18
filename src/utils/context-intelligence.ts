// Optional read-only discovery over curated local Graphify and Context Mode indexes.
// Index results are locators, never a substitute for inspect_source_batch evidence.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync,existsSync,statSync,readdirSync} from 'node:fs';
import path from 'node:path';

const ALIASES: Record<string,string> = {
  deskcommand:'graph-deskcommand-',aigentai:'graph-aigentai-',
  notion2api:'graph-notion2api-',portal:'graph-portal-',
};
type Mode='graph'|'context';
export type ContextIndexRequest={repository:string;query:string;mode:Mode;maxResults?:number};
export type ContextIndexResult={
  success:boolean;mode:Mode;repository:string;commit:string;graphSha256:string;
  indexTime:string|null;discoveryOnly:true;exactSourceNotReturned:true;
  matches?:Array<{id:string;label:string;sourceFile:string|null}>;
  context?:string;contextBytes?:number;contextSha256?:string;truncated?:boolean;
  contextStoreManifestSha256?:string;
};
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function inside(base:string,candidate:string) {
  const root=realpathSync(base),actual=realpathSync(candidate);
  if(actual===root||!actual.startsWith(root+path.sep)) throw new Error('Index path outside owner data directory');
  return actual;
}
function git(repo:string,args:string[]) {
  return execFileSync('git',['-C',repo,...args],{
    encoding:'utf8',windowsHide:true,timeout:12000,maxBuffer:8192,
    stdio:['ignore','pipe','pipe'],
  }).trim().toLowerCase();
}
export function verifiedContextStore(base:string,alias:string,repository:string,
  commit:string,graphSha256:string):{dir:string,manifestSha256:string} {
  const store=path.join(base,'stores','scctx-'+alias+'-'+commit.slice(0,12));
  if(!existsSync(store)||!statSync(store).isDirectory())
    throw new Error('Commit-bound Context Mode index not prepared');
  const dir=inside(base,store);
  const manifestFile=inside(base,path.join(dir,'manifest.json'));
  const bytes=readFileSync(manifestFile);
  const m=JSON.parse(bytes.toString('utf8'));
  if(m.repository!==repository||m.commit!==commit||
     String(m.graphSha256).toLowerCase()!==graphSha256.toLowerCase()||
     m.contextModeVersion!=='1.0.162'||!Array.isArray(m.files)||
     m.files.length<1||m.files.length>10)
    throw new Error('Context Mode store provenance does not match canonical graph');
  for(const file of m.files){
    if(typeof file.path!=='string'||!/^content\/[a-f0-9]{16}\.db$/.test(file.path)||
       !/^[a-f0-9]{64}$/i.test(file.sha256??''))
      throw new Error('Invalid Context Mode store file receipt');
    const local=inside(base,path.join(dir,...file.path.split('/')));
    const blob=readFileSync(local);
    if(blob.length!==file.bytes||sha(blob)!==file.sha256.toLowerCase())
      throw new Error('Context Mode store digest mismatch');
  }
  return {dir,manifestSha256:sha(bytes)};
}
function limitText(value:string,maxBytes:number) {
  if(Buffer.byteLength(value,'utf8')<=maxBytes) return {text:value,truncated:false};
  let result='';
  for(const cp of value) {if(Buffer.byteLength(result+cp,'utf8')>maxBytes)break;result+=cp;}
  return {text:result,truncated:true};
}
export function queryContextIndex(
  req:ContextIndexRequest,configuredRoot?:string
):ContextIndexResult {
  if (!Object.prototype.hasOwnProperty.call(ALIASES,req.repository))
    throw new Error('Unknown canonical repository alias');
  if(!['graph','context'].includes(req.mode))throw new Error('Unsupported context index mode');
  if(typeof req.query!=='string'||req.query.trim().length<2||req.query.length>180||
     /[\0\r\n]/.test(req.query))throw new Error('Query outside bounded text policy');
  const maxResults=req.maxResults??5;
  if(!Number.isInteger(maxResults)||maxResults<1||maxResults>10)
    throw new Error('maxResults must be 1-10');
  const base=configuredRoot??(
    process.env.DESKCOMMAND_CONTEXT_INTELLIGENCE_ROOT||
    (process.env.LOCALAPPDATA?path.join(process.env.LOCALAPPDATA,'SanityCloud','ContextIntelligence'):'')
  );
  if(!base||!existsSync(base))throw new Error('Context intelligence directory not configured');
  const root=realpathSync(base);
  // The alias mapping is finite; the 12-character commit prefix prevents
  // wandering through unrelated historical or dirty worktrees.
  const prefix=ALIASES[req.repository];
  const candidates=readdirSync(root).filter((s:string)=>s.startsWith(prefix)&&
    /^[a-z0-9-]+$/.test(s)).slice(0,50);
  const accepted:Array<{manifest:any,manifestFile:string}>= [];
  for(const dir of candidates) {
    const file=path.join(root,dir,'manifest.json');
    if(!existsSync(file))continue;
    const manifest=JSON.parse(readFileSync(inside(root,file),'utf8'));
    if(!/^[a-f0-9]{40,64}$/i.test(manifest.commit??''))continue;
    if(dir!==prefix+manifest.commit.slice(0,12))continue;
    const repo=realpathSync(path.resolve(manifest.repository));
    const actual=git(repo,['rev-parse','--verify','refs/heads/main']);
    if(actual!==manifest.commit.toLowerCase())continue;
    accepted.push({manifest,manifestFile:file});
  }
  if(accepted.length!==1)throw new Error('Canonical index absent, stale or ambiguous');
  const m=accepted[0].manifest;
  const file=inside(root,m.graphPath??path.join(path.dirname(accepted[0].manifestFile),
    'snapshot','graphify-out','graph.json'));
  const raw=readFileSync(file);
  if(!/^[a-f0-9]{64}$/i.test(m.graphSha256??'')||
     sha(raw)!==m.graphSha256.toLowerCase())throw new Error('Graph index checksum mismatch');
  const common={
    success:true,mode:req.mode,repository:req.repository,commit:m.commit,
    graphSha256:m.graphSha256,indexTime:m.indexTime??null,
    discoveryOnly:true as const,exactSourceNotReturned:true as const,
  };
  if(req.mode==='graph'){
    const graph=JSON.parse(raw.toString('utf8'));
    if(!Array.isArray(graph.nodes))throw new Error('Invalid graph index');
    const q=req.query.toLowerCase();
    const matches=graph.nodes.filter((node:any)=>
      [node.id,node.label,node.source_file].some(x=>typeof x==='string'&&x.toLowerCase().includes(q))
    ).slice(0,maxResults).map((node:any)=>({
      id:String(node.id).slice(0,180),label:String(node.label).slice(0,280),
      sourceFile:typeof node.source_file==='string'?node.source_file.slice(0,260):null,
    }));
    return {...common,matches};
  }
  const store=verifiedContextStore(root,req.repository,m.repository,m.commit,m.graphSha256);
  const cli=path.join(process.env.APPDATA??'','npm','node_modules','context-mode','cli.bundle.mjs');
  if(!existsSync(cli))throw new Error('Context Mode 1.0.162 CLI not installed');
  const packageFile=path.join(path.dirname(cli),'package.json');
  if(JSON.parse(readFileSync(packageFile,'utf8')).version!=='1.0.162')
    throw new Error('Context Mode runtime version changed since store attestation');
  const output=execFileSync(process.execPath,[cli,'search',req.query,'--project',
    m.repository,'--limit',String(maxResults)],{
    encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:256*1024,
    env:{...process.env,CONTEXT_MODE_DIR:store.dir},stdio:['ignore','pipe','pipe'],
  });
  const verifiedAfter=verifiedContextStore(root,req.repository,m.repository,m.commit,m.graphSha256);
  if(verifiedAfter.manifestSha256!==store.manifestSha256||
     git(m.repository,['rev-parse','--verify','refs/heads/main'])!==m.commit.toLowerCase())
    throw new Error('Context Mode provenance drifted during query');
  const limited=limitText(output,8000);
  return {...common,context:limited.text,contextBytes:Buffer.byteLength(limited.text),
    contextStoreManifestSha256:store.manifestSha256,
    contextSha256:sha(Buffer.from(output,'utf8')),truncated:limited.truncated};
}
