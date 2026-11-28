/** A clean historical merge has no conflict-resolution files but still needs exact evidence. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSemanticReview, semanticReviewApproved } from '../scripts/reconcile-branches.mjs';

function run(cwd, args, expected = 0) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, expected, args.join(' ') + ': ' + result.stderr);
  return result.stdout;
}
const hash = value => createHash('sha256').update(value).digest('hex').toUpperCase();
const temp = mkdtempSync(join(tmpdir(), 'dc-clean-merge-review-'));
try {
  const repo = join(temp, 'repo');
  mkdirSync(repo);
  run(repo, ['init', '-b', 'main']);
  run(repo, ['config', 'user.email', 'test@example.invalid']);
  run(repo, ['config', 'user.name', 'Clean Merge Test']);
  run(repo, ['config', 'core.autocrlf', 'false']);
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/search.js'), 'export const search = "base";\n');
  writeFileSync(join(repo, 'src/main.js'), 'export const main = "base";\n');
  run(repo, ['add', '.']);
  run(repo, ['commit', '-m', 'base']);
  run(repo, ['switch', '-c', 'old']);
  writeFileSync(join(repo, 'src/search.js'), 'export const search = "historical";\n');
  run(repo, ['commit', '-am', 'old unique feature']);
  const oldCommit = run(repo, ['rev-parse', 'HEAD']).trim();
  run(repo, ['switch', 'main']);
  writeFileSync(join(repo, 'src/main.js'), 'export const main = "upstream";\n');
  run(repo, ['commit', '-am', 'new upstream']);
  const main = run(repo, ['rev-parse', 'HEAD']).trim();
  run(repo, ['switch', 'old']);
  run(repo, ['merge', '--no-ff', '-m', 'clean merge', 'main']);
  const merge = run(repo, ['rev-parse', 'HEAD']).trim();
  const parents = run(repo, ['rev-list', '--parents', '-n', '1', merge])
    .trim().split(/\s+/).slice(1);
  assert.deepEqual(parents, [oldCommit, main]);
  const diff = run(repo, ['show', '--remerge-diff', '--format=', '--no-ext-diff', merge]);
  const paths = run(repo, ['show', '--remerge-diff', '--format=', '--name-only', merge])
    .trim().split(/\r?\n/).filter(Boolean);
  assert.deepEqual(paths, []);
  assert.equal(diff, '', 'Clean merge should contain no conflict-resolution patch');
  const version = run(repo, ['--version']).trim();
  const parentDiffPathSha256 = parents.map(parent =>
    hash(run(repo, ['diff', '--name-only', '-z', '--no-renames', parent, merge])));
  const evidence = [0, 1].map(i => {
    const path = join(temp, 'evidence-' + i + '.json');
    const bytes = JSON.stringify({main, merge, review: i});
    writeFileSync(path, bytes);
    return { kind: 'independent-review', sourceId: 'clean-' + i, path,
      sha256: hash(bytes) };
  });
  const item = {name: 'old', sha: merge, mainSha: main,
    classification: 'UNIQUE_REVIEW', uniqueMerges: 1, uniquePatches: 1};
  const approval = {
    schemaVersion: 1, decision: 'APPROVED_SEMANTICALLY_SUPERSEDED',
    branch: 'old', branchSha: merge, mainSha: main, unresolvedFeatureGaps: 0,
    ownerApproval: { authorization: 'OWNER_DIRECTIVE_BRANCH_RETIREMENT',
      sourceInstruction: 'Synthetic owner approval for clean historical merge' },
    consumerAudit: {status: 'NO_ACTIVE_CONSUMERS',
      scopes: ['repository', 'automation', 'deployment']},
    commitMap: [{sha: oldCommit, classification: 'ADOPTED_AND_EXTENDED',
      current: 'Reviewed newer source retains intentionally applicable behavior',
      sourcePath: 'src/search.js', testEvidence: 'Test fixture for clean merge'}],
    mergeMap: [{sha: merge, parents, mainParentIndex: 1, gitVersion: version,
      parentDiffPathSha256, remergeDiffSha256: hash(diff),
      resolutionPaths: [], fileDispositions: [],
      classification: 'ADOPTED_AND_EXTENDED', ownerApproved: true,
      current: 'Both parents verified; no conflict resolution files exist',
      testEvidence: 'Full Git remerge diff was exactly empty'}],
    reviewEvidence: evidence, knownDifferences: []
  };
  const receiptPath = join(temp, 'review.json');
  const load = object => {
    const bytes = JSON.stringify(object);
    writeFileSync(receiptPath, bytes);
    return loadSemanticReview(repo, item,
      {reviewReceipt: receiptPath, reviewSha256: hash(bytes)});
  };
  assert.equal(semanticReviewApproved(item, approval), true,
    'A genuinely clean merge with no resolution paths should be allowed');
  assert.equal(load(approval).review.mergeMap.length, 1);
  const mutations = [
    [x => x.mergeMap[0].remergeDiffSha256 = 'f'.repeat(64), /diff SHA256 mismatch/],
    [x => x.mergeMap[0].parents[1] = oldCommit, /merge parent identity/],
    [x => x.mergeMap[0].mainParentIndex = 0, /main-parent lineage/],
    [x => x.mergeMap[0].resolutionPaths = ['src/search.js'], /incomplete or stale/],
    [x => x.mergeMap[0].fileDispositions = [{path:'src/search.js'}], /incomplete or stale/],
    [x => x.mergeMap = [], /incomplete or stale/]
  ];
  for (const [mutate, pattern] of mutations) {
    const candidate = structuredClone(approval);
    mutate(candidate);
    assert.throws(() => load(candidate), pattern);
  }
  console.log('PASS: clean historical merge with zero resolutions, pinned parents/diff and hostile-receipt failures');
} finally {
  rmSync(temp, {recursive:true,force:true,maxRetries:10,retryDelay:100});
}
