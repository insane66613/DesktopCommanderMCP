import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {inspectSourceBatch} from '../dist/utils/coding-inspection.js';

const temp = await fs.mkdtemp(path.join(os.tmpdir(),'dc-context-source-'));
const repo = path.join(temp,'repo');
const git = (...args) => execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
const hash = s => createHash('sha256').update(Buffer.from(s)).digest('hex');
const exact = (expectedCommit,p,startLine=1,endLine=1) => ({
  repoPath:repo,expectedCommit,sourceEncoding:'exact_utf8',
  requests:[{path:p,startLine,endLine}]
});
try {
  await fs.mkdir(path.join(repo,'src'),{recursive:true});
  git('init','-q');
  git('config','user.name','Context Test');
  git('config','user.email','context@example.invalid');
  git('config','core.autocrlf','false');
  const fixtures = new Map([
    ['src/lexical.ts', ['/*','function live() {}','*/',
      'const s = `','function live() {}','`;',
      'const t = "function live() {}";','export function live() {}'].join('\n')],
    ['src/only-comment.ts','/*\nfunction phantom() {}\n*/\n'],
    ['src/ambiguous.ts','function same() {}\nfunction same() {}\n'],
    ['src/crlf.ts','first\r\nsecond\r\n'],
    ['src/lf.ts','first\nsecond\n'],
    ['src/noeol.ts','first\nsecond'],
    ['src/mixed.ts','é漢\r\nsecond\nlast'],
    ['src/one.ts','single'],
    ['src/empty.ts',''],
    ['src/newline.ts','\n'],
  ]);
  for(const [p,content] of fixtures) await fs.writeFile(path.join(repo,p),content);
  await fs.writeFile(path.join(repo,'src/bad.ts'),Buffer.from([0x66,0x80,0x0a]));
  git('add','.');
  git('commit','-qm','fixture A');
  const A=git('rev-parse','HEAD');
  const query = (p,sym) => inspectSourceBatch({
    repoPath:repo,expectedCommit:A,requests:[{kind:'symbol',path:p,symbol:sym,followingLines:0}]
  });
  const live = await query('src/lexical.ts','live');
  assert.equal(live.files[0].startLine,8);
  await assert.rejects(query('src/only-comment.ts','phantom'),/unique declaration/);
  await assert.rejects(query('src/ambiguous.ts','same'),/unique declaration/);
  for(const [p,last,ending] of [
    ['src/crlf.ts','second\r\n',true],
    ['src/lf.ts','second\n',true],
    ['src/noeol.ts','second',false],
  ]) {
    const r=(await inspectSourceBatch(exact(A,p,2,2))).files[0];
    assert.equal(r.content,last,p);
    assert.equal(r.byteStart,Buffer.byteLength(ending ? (p.endsWith('crlf.ts')?'first\r\n':'first\n'):'first\n'));
    assert.equal(r.byteEndExclusive,r.byteStart+Buffer.byteLength(last));
    assert.equal(r.returnedBytes,Buffer.byteLength(last));
    assert.equal(r.selectedSha256,hash(last));
    assert.equal(r.totalLines,2);
  }
  const mixed=(await inspectSourceBatch(exact(A,'src/mixed.ts',1,3))).files[0];
  assert.equal(mixed.content,'é漢\r\nsecond\nlast');
  assert.equal(mixed.byteStart,0);
  assert.equal(mixed.byteEndExclusive,Buffer.byteLength(mixed.content));
  assert.equal(mixed.selectedSha256,hash(mixed.content));
  assert.equal((await inspectSourceBatch(exact(A,'src/one.ts'))).files[0].content,'single');
  assert.equal((await inspectSourceBatch(exact(A,'src/newline.ts'))).files[0].content,'\n');
  await assert.rejects(inspectSourceBatch(exact(A,'src/empty.ts')),/Empty committed file/);
  await assert.rejects(inspectSourceBatch(exact(A,'src/bad.ts')),/UTF-8 or binary/);
  for(const badPath of ['.env','../evil','/tmp/e','src/unknown.ts','src/private.exe']) {
    await assert.rejects(inspectSourceBatch(exact(A,badPath)),/Unsafe source path|Not an exact committed regular file/);
    await assert.rejects(query(badPath,'live'),/Unsafe source path|Not an exact committed regular file/);
  }
  const worst=await inspectSourceBatch({
    ...exact(A,'src/noeol.ts'),requests:Array.from({length:20},()=>({path:'src/noeol.ts',startLine:1,endLine:1})),
  });
  assert.equal(worst.files.length,20);
  assert.ok(worst.returnedBytes<=16384);
  assert.ok(Buffer.byteLength(JSON.stringify(worst))>worst.returnedBytes,
    'metadata is additional to the selected-source byte budget');
  git('commit','--allow-empty','-qm','fixture B');
  const B=git('rev-parse','HEAD');
  git('reset','--hard',A);
  const advance=()=>{git('reset','--hard',B);};
  await assert.rejects(inspectSourceBatch(exact(A,'src/noeol.ts'),advance),/Source commit changed/);
  git('reset','--hard',A);
  await assert.rejects(inspectSourceBatch({
    repoPath:repo,expectedCommit:A,requests:[{kind:'symbol',path:'src/lexical.ts',symbol:'live',followingLines:0}]
  },advance),/Source commit changed/);
  git('reset','--hard',A);
  const legacy=await inspectSourceBatch({
    repoPath:repo,expectedCommit:A,requests:[{path:'src/noeol.ts',startLine:1,endLine:1}]
  },advance);
  assert.equal(legacy.sourceCommit,A);
  assert.equal(legacy.files[0].content,'first');
  console.log('PASS: lexical-masked symbols, CRLF/LF/EOF, multibyte, malformed UTF8, sensitive paths, content budget, HEAD race');
} finally {
  await fs.rm(temp,{force:true,recursive:true,maxRetries:3,retryDelay:200});
}
