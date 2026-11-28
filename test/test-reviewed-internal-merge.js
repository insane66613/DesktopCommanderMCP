#!/usr/bin/env node
// Real Git topology regression: a historical merge with two fully reviewed
// internal parents may be reconciled without allowing arbitrary parent grafts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { semanticReviewApproved, loadSemanticReview } from '../scripts/reconcile-branches.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex').toUpperCase();
const dir=mkdtempSync(join(tmpdir(),'deskcommand-internal-merge-'));
const repo=join(dir,'repo');
function git(...args) {
  const output=spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true,maxBuffer:4*1024*1024});
  assert.equal(output.status,0, 'git '+args.join(' ')+': '+output.stderr);
  return output.stdout.trim();
}
function rawGit(...args) {
  const output=spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true,maxBuffer:4*1024*1024});
  assert.equal(output.status,0,'git '+args.join(' ')+': '+output.stderr);
  return output.stdout;
}
try {
  mkdirSync(repo);
  git('init','-b','main',repo);
  git('config','user.name','Wave29 Test');
  git('config','user.email','wave29@example.test');
  writeFileSync(join(repo,'base.txt'),'maintained successor\n');
  git('add','base.txt');git('commit','-m','base');
  const mainSha=git('rev-parse','HEAD');
  git('switch','-c','internal-first');
  writeFileSync(join(repo,'part-one.txt'),'one\n');
  git('add','part-one.txt');git('commit','-m','historical feature one');
  git('switch','main');git('switch','-c','internal-second');
  writeFileSync(join(repo,'part-two.txt'),'two\n');
  git('add','part-two.txt');git('commit','-m','historical feature two');
  git('switch','internal-first');
  git('merge','--no-ff','internal-second','-m','historical internal merge');
  const branchSha=git('rev-parse','HEAD');
  const commits=git('rev-list','--no-merges',mainSha+'..'+branchSha).split(/\r?\n/).filter(Boolean);
  const merges=git('rev-list','--merges',mainSha+'..'+branchSha).split(/\r?\n/).filter(Boolean);
  assert.equal(commits.length,2);
  assert.equal(merges.length,1);
  const parents=git('rev-list','--parents','-n','1',merges[0]).split(/\s+/).slice(1);
  assert.equal(parents.length,2);
  const item={name:'historical-internal',sha:branchSha,mainSha,classification:'UNIQUE_REVIEW',uniquePatches:2,uniqueMerges:1};
  const evidence=[0,1].map(index=>{
    const path=join(dir,'evidence-'+index+'.json');
    const bytes=JSON.stringify({review:'independent synthetic source',index});
    writeFileSync(path,bytes);
    return {kind:'review',sourceId:'synthetic-review-'+index,path,sha256:sha(bytes)};
  });
  const mergeMap=[{
    sha:merges[0],parents,mainParentIndex:null,lineageMode:'BOTH_REVIEWED',
    gitVersion:git('--version'),
    parentDiffPathSha256:parents.map(p=>sha(rawGit('diff','--name-only','-z','--no-renames',p,merges[0]))),
    remergeDiffSha256:sha(rawGit('show','--remerge-diff','--format=','--no-ext-diff',merges[0])),
    resolutionPaths:[],fileDispositions:[],current:'Both internal histories independently reviewed',
    testEvidence:'synthetic-complete-internal-merge',classification:'ADOPTED_AND_EXTENDED',
    ownerApproved:true,
  }];
  const review={
    schemaVersion:1,decision:'APPROVED_SEMANTICALLY_SUPERSEDED',
    branch:item.name,branchSha,mainSha,
    ownerApproval:{authorization:'OWNER_DIRECTIVE_BRANCH_RETIREMENT',sourceInstruction:'synthetic internal merge test'},
    unresolvedFeatureGaps:0,
    consumerAudit:{status:'NO_ACTIVE_CONSUMERS',scopes:['repository','automation','deployment']},
    commitMap:commits.map(commit=>({sha:commit,classification:'ADOPTED_AND_EXTENDED',
      sourcePath:'base.txt',current:'Synthetic successor source retained',
      testEvidence:'synthetic-coverage-for-this-commit'})),
    mergeMap,knownDifferences:[],reviewEvidence:evidence,
  };
  const path=join(dir,'review.json');
  const save=record=>{
    const bytes=JSON.stringify(record);
    writeFileSync(path,bytes);
    return {reviewReceipt:path,reviewSha256:sha(bytes)};
  };
  assert.equal(semanticReviewApproved(item,review),true);
  assert.equal(loadSemanticReview(repo,item,save(review)).review.branch,item.name);
  const missing={...review,mergeMap:[{...mergeMap[0],lineageMode:undefined}]};
  assert.equal(semanticReviewApproved(item,missing),false,'old unsupported lineage must fail closed');
  const fabricated={...review,mergeMap:[{...mergeMap[0],parents:[parents[0],'f'.repeat(40)]}]};
  assert.throws(()=>loadSemanticReview(repo,item,save(fabricated)),/parent identity changed/);
  const omitted={...review,commitMap:[review.commitMap[0]]};
  assert.throws(()=>loadSemanticReview(repo,item,save(omitted)),/map every unique commit/);
  const invalid={...review,mergeMap:[{...mergeMap[0],mainParentIndex:0}]};
  assert.equal(semanticReviewApproved(item,invalid),false);
  console.log('PASS: exact internal merge lineage, both-parent history coverage, stale/fabricated parent rejection; no branch deletes');
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:6,retryDelay:200});
}
