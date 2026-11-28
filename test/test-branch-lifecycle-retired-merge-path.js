import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadSemanticReview,semanticReviewApproved} from '../scripts/reconcile-branches.mjs';

const root=mkdtempSync(join(tmpdir(),'dc-retired-merge-path-'));
const repo=join(root,'repo');
function git(args, expected=0, raw=false) {
  const r=spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true});
  assert.equal(r.status,expected,args.join(' ')+' '+r.stderr);
  return raw ? (r.stdout||'') : (r.stdout||'').trim();
}
const sha=text=>createHash('sha256').update(text).digest('hex').toUpperCase();
function reviewEvidence() {
  return [0,1].map(i=>{
    const path=join(root,'evidence-'+i+'.txt');
    const text='Independent synthetic review evidence '+i;
    writeFileSync(path,text);
    return {kind:'synthetic-review',sourceId:'fixture-'+i,path,sha256:sha(text)};
  });
}
try {
  mkdirSync(repo);
  git(['init','-b','main']);
  git(['config','user.email','fixture@example.invalid']);
  git(['config','user.name','Fixture']);
  git(['config','core.autocrlf','false']);
  mkdirSync(join(repo,'test'));mkdirSync(join(repo,'src'));
  const obsolete=join(repo,'test','old.log');
  writeFileSync(obsolete,'baseline\n');
  writeFileSync(join(repo,'src','successor.txt'),'maintained successor\n');
  git(['add','.']);git(['commit','-m','base']);
  git(['switch','-c','old']);
  writeFileSync(obsolete,'historical test output\n');
  git(['commit','-am','historical test output']);
  const oldCommit=git(['rev-parse','HEAD']);
  git(['switch','main']);
  writeFileSync(obsolete,'different upstream test output\n');
  git(['commit','-am','different upstream test output']);
  const mainParent=git(['rev-parse','HEAD']);
  git(['switch','old']);
  git(['merge','main'],1);
  writeFileSync(obsolete,'conflict resolved historical output\n');
  git(['add','test/old.log']);git(['commit','-m','merge historical test output']);
  const merge=git(['rev-parse','HEAD']);
  const parents=git(['rev-list','--parents','-n','1',merge]).split(/\s+/).slice(1);
  assert.deepEqual(parents,[oldCommit,mainParent]);
  const historicalBlobOid=git(['rev-parse',merge+':test/old.log']);
  const remerge=git(['show','--remerge-diff','--format=','--no-ext-diff',merge],0,true);
  const resolutionPaths=git(['show','--remerge-diff','--format=','--name-only',merge]).split(/\r?\n/);
  assert.deepEqual(resolutionPaths,['test/old.log']);
  const parentDiffPathSha256=parents.map(parent=>
    sha(git(['diff','--name-only','-z','--no-renames',parent,merge],0,true)));
  git(['switch','main']);
  git(['rm','test/old.log']);
  git(['commit','-m','retire old test output']);
  const main=git(['rev-parse','HEAD']);
  const item={name:'old',sha:merge,mainSha:main,
    classification:'UNIQUE_REVIEW',uniqueMerges:1,uniquePatches:1};
  const approval={schemaVersion:1,decision:'APPROVED_SEMANTICALLY_SUPERSEDED',
    branch:'old',branchSha:merge,mainSha:main,unresolvedFeatureGaps:0,
    ownerApproval:{authorization:'OWNER_DIRECTIVE_BRANCH_RETIREMENT',
      sourceInstruction:'Synthetic fixture owner approval'},
    consumerAudit:{status:'NO_ACTIVE_CONSUMERS',
      scopes:['repository','automation','deployment']},
    commitMap:[{sha:oldCommit,sourcePath:'src/successor.txt',
      classification:'INTENTIONALLY_RETIRED',
      current:'Historical test output is replaced by maintained fixture',
      testEvidence:'Synthetic merge path deletion regression'}],
    mergeMap:[{sha:merge,parents,mainParentIndex:1,
      remergeDiffSha256:sha(remerge),resolutionPaths,
      parentDiffPathSha256,gitVersion:git(['--version']),
      classification:'INTENTIONALLY_RETIRED',ownerApproved:true,
      current:'Historical conflict resolved log deliberately removed',
      testEvidence:'Synthetic merge deletion regression accepted',
      fileDispositions:[{path:'test/old.log',mainBlobOid:null,
        historicalBlobOid,removalEvidence:'Named fixture removed in current main',
        classification:'INTENTIONALLY_RETIRED',ownerApproved:true,
        current:'Archived historical test log no longer tracked in main',
        testEvidence:'Synthetic exact Git blob and absence verified'}]}],
    reviewEvidence:reviewEvidence(),
    knownDifferences:[{behavior:'Old test output log is absent',
      affectedInterface:'Nonproduct test artifacts',
      currentDisposition:'INTENTIONALLY_RETIRED',ownerApproved:true,
      rationale:'Historical debug log replaced by maintained tests',
      testEvidence:'Synthetic merge archive and absence test',
      rollbackConsequence:'Obsolete test output requires archive restore'}]};
  const receipt=join(root,'approval.json');
  const verify=a=>{const bytes=JSON.stringify(a);writeFileSync(receipt,bytes);
    return loadSemanticReview(repo,item,{reviewReceipt:receipt,reviewSha256:sha(bytes)});};
  assert.equal(semanticReviewApproved(item,approval),true);
  assert.equal(verify(approval).review.mergeMap[0].sha,merge);
  for (const [label,mutation,pattern] of [
    ['wrong historical blob',a=>a.mergeMap[0].fileDispositions[0].historicalBlobOid='f'.repeat(40),/historical.*blob/i],
    ['missing deletion evidence',a=>delete a.mergeMap[0].fileDispositions[0].removalEvidence,/incomplete or stale/],
    ['wrong classification',a=>a.mergeMap[0].fileDispositions[0].classification='ADOPTED_AND_EXTENDED',/incomplete or stale/],
    ['unapproved deletion',a=>a.mergeMap[0].fileDispositions[0].ownerApproved=false,/incomplete or stale/],
  ]) {
    const altered=structuredClone(approval);mutation(altered);
    assert.throws(()=>verify(altered),pattern,label);
  }
  const stillPresent=structuredClone(approval);
  stillPresent.mainSha=mainParent;
  const parentItem={...item,mainSha:mainParent};
  assert.throws(()=>{const bytes=JSON.stringify(stillPresent);
    writeFileSync(receipt,bytes);
    loadSemanticReview(repo,parentItem,{reviewReceipt:receipt,reviewSha256:sha(bytes)});
  },/historical.*present|retired.*present/i);
  console.log('PASS: intentionally retired merge-resolution paths require exact archived historical blob and main absence');
} finally {rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});}
