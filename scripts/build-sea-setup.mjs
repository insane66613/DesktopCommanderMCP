#!/usr/bin/env node
// Reproducible Windows Node 24 SEA companion setup executable.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
const root=fileURLToPath(new URL('../',import.meta.url));
if (process.platform!=='win32' || Number(process.versions.node.split('.')[0])!==24)
  throw new Error('Standalone setup build requires Windows Node.js 24');
const opts={};
for(let i=2;i<process.argv.length;i++){
  const option=process.argv[i];
  if(!['--postject','--out','--allow-dirty-prototype'].includes(option)||Object.hasOwn(opts,option))
    throw new Error('Unexpected or duplicate option '+option);
  if(option==='--allow-dirty-prototype'){opts[option]=true;continue;}
  const value=process.argv[++i];
  if(!value || value.startsWith('--'))throw new Error('Missing value for '+option);
  opts[option]=value;
}
const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8',windowsHide:true}).trim();
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
const source=git('rev-parse','HEAD');
const tree=git('rev-parse','HEAD^{tree}');
const initialDirty=git('status','--porcelain','--untracked-files=normal').length>0;
if(initialDirty&&!opts['--allow-dirty-prototype'])
  throw new Error('SEA setup build refuses dirty source without --allow-dirty-prototype');
const out=path.resolve(opts['--out']||path.join(root,'dist','sea'));
const postject=path.resolve(opts['--postject']||path.join(root,'node_modules','postject','dist','cli.js'));
if(!fs.existsSync(postject))throw new Error('Pinned postject CLI missing: '+postject);
fs.mkdirSync(out,{recursive:true});
const bundle=path.join(out,'setup-bundle.cjs');
const blob=path.join(out,'setup-sea.blob');
const exe=path.join(out,'setup.exe');
const cfg=path.join(out,'setup-sea-config.json');
await build({entryPoints:[path.join(root,'scripts','sea-setup-entry.cjs')],
  bundle:true,packages:'bundle',platform:'node',format:'cjs',
  target:'node22',outfile:bundle,logLevel:'warning'});
fs.writeFileSync(cfg,JSON.stringify({main:bundle,output:blob,
  disableExperimentalSEAWarning:true,useSnapshot:false,useCodeCache:false},null,2)+'\n');
execFileSync(process.execPath,['--experimental-sea-config',cfg],{stdio:'inherit'});
fs.copyFileSync(process.execPath,exe);
const injected=spawnSync(process.execPath,[postject,exe,'NODE_SEA_BLOB',blob,
  '--sentinel-fuse','NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'],
  {stdio:'inherit',windowsHide:true});
if(injected.error||injected.status!==0) {
  fs.rmSync(exe,{force:true});
  throw new Error('Setup SEA injection failed '+(injected.error?.message||injected.status));
}
const after=git('rev-parse','HEAD');
const finalTree=git('rev-parse','HEAD^{tree}');
const finalDirty=git('status','--porcelain','--untracked-files=normal').length>0;
if(after!==source||finalTree!==tree||(!initialDirty&&finalDirty)){
  fs.rmSync(exe,{force:true});
  throw new Error('Source changed during setup build; discarded executable');
}
const receipt={schema:1,source,tree,sourceDirty:initialDirty||finalDirty,
  nodeVersion:process.version,nodeExecutableSHA256:hash(process.execPath),
  bundleSHA256:hash(bundle),blobSHA256:hash(blob),
  executableSHA256:hash(exe),executableBytes:fs.statSync(exe).size,
  executable:exe,testStatus:initialDirty?'DIRTY_PROTOTYPE_UNVERIFIED':'NOT_YET_ACCEPTED'};
fs.writeFileSync(path.join(out,'setup-build-receipt.json'),
  JSON.stringify(receipt,null,2)+'\n');
console.log('SEA_SETUP_BUILD_RECEIPT='+JSON.stringify(receipt));
