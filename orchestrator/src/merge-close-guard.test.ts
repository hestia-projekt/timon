/**
 * TODO #1012 — the daemon proves a merge before a `merge` task goes DONE (a
 * merger closed on the sha of the base's previous merge while the branch
 * stayed outside it), and a `full` code task whose coder merged the branch
 * already still gets a review of its commits, never an empty diff.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import express from 'express';
import { dbApi, type TaskRow } from './db.js';
import { agentDir } from './paths.js';
import { writeRoles } from './projects.js';
import { bus } from './bus.js';
import { reconcileOrphanedTasks, resolveWorktree, watchMissionComplete } from './dispatcher.js';
import { runVerificationChain } from './verification-loop.js';
import { type WorktreeInfo } from './worktree.js';
import { forceRemoveTestWorktree } from './worktree-fixture.js';
import { registerRoutes } from './plugins-bundled/kanban/routes.js';
import { registerRoutes as registerCodeRoutes } from './plugins-bundled/kanban-code/routes.js';
import { createDaemonAuthMiddleware } from './plugins-bundled/http/auth.js';
await import('../tests/helpers/claude-provider.js');

const app = express();
// One connection per request. The repositories are built with synchronous git
// calls, which hold this process, server included, for seconds on a loaded
// Windows machine: the server then drops an idle keep-alive socket at the very
// moment fetch reuses it, and the request dies with ECONNRESET.
app.use((_req, res, next) => { res.setHeader('connection', 'close'); next(); });
app.use(express.json());
app.use(createDaemonAuthMiddleware({ token: 'guard-test', required: true }));
registerRoutes(app);
registerCodeRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type ErrorJson = { error?: string; code?: string; params?: Record<string, unknown> };

async function call(method: string, path: string, body: unknown): Promise<{ status: number; json: ErrorJson }> {
  const r = await fetch(`${api}${path}`, {
    method,
    headers: { 'content-type': 'application/json', Authorization: 'Bearer guard-test' },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() as ErrorJson };
}

const closeDone = (id: string, extra: Record<string, unknown> = {}) =>
  call('POST', '/api/tasks/close', { id, outcome: 'done', comment: 'merged', ...extra });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function commitFile(cwd: string, file: string, message: string): string {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** `main` with one commit, and a `feature` branch one commit ahead of it. */
function makeRepo(): { repo: string; mainHead: string; featureHead: string } {
  const repo = join(process.env.TIMON_HOME!, `repo-${randomUUID()}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'config', 'user.name', 'T');
  // Unique content: two repositories built in the same second would otherwise
  // share their shas, which the guard rightly takes for one merge proving two tasks.
  const mainHead = commitFile(repo, 'a.txt', `one ${randomUUID()}`);
  git(repo, 'checkout', '-q', '-b', 'feature');
  const featureHead = commitFile(repo, 'feature.txt', 'feature work');
  git(repo, 'checkout', '-q', 'main');
  return { repo, mainHead, featureHead };
}

/** A chained merge: code → review → merge, the review carrying the coder's branch. */
function mergeChain(repo: string): { merge: TaskRow; code: TaskRow } {
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'feature', 'witness', { type: 'code', baseBranch: 'main' });
  dbApi.setTaskWorktree(codeId, repo, 'feature', 'main');
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review feature', 'witness', { type: 'review', deps: [codeId], baseBranch: 'main' });
  dbApi.setTaskWorktree(reviewId, repo, 'feature', 'main');
  dbApi.setTaskVerificationMeta(reviewId, 1, codeId);
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge feature', 'witness', { type: 'merge', deps: [reviewId], baseBranch: 'main' });
  dbApi.setTaskWorktree(mergeId, repo, `timon/merge/${mergeId}`, 'main');
  return { merge: dbApi.getTask(mergeId)!, code: dbApi.getTask(codeId)! };
}

function mergeFeature(repo: string): string {
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge: integrate the task branch into main', 'feature');
  return git(repo, 'rev-parse', 'HEAD');
}

test('a merge closed while its branch is outside the base is refused, and nothing is written', async () => {
  const { repo, mainHead } = makeRepo();
  const { merge } = mergeChain(repo);
  const r = await closeDone(merge.id, { merged_sha: mainHead });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.match(r.json.error ?? '', /branch feature .* is not contained in main/);
  const after = dbApi.getTask(merge.id)!;
  assert.notEqual(after.status, 'DONE');
  assert.equal(after.merged_commit_sha, null);
});

test('the CLI path (sha recorded first) is refused the same way', async () => {
  const { repo, mainHead } = makeRepo();
  const { merge } = mergeChain(repo);
  const r = await call('POST', `/api/tasks/${merge.id}/merged-sha`, { sha: mainHead });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'merge_not_proven');
  // The board translates the code with `{detail}`: without it, the template shows its braces.
  assert.deepEqual(r.json.params, { detail: r.json.error });
  assert.equal(dbApi.getTask(merge.id)!.merged_commit_sha, null);
});

test('a full sha written only in the comment does not bypass the guard', async () => {
  const { repo, mainHead } = makeRepo();
  const { merge } = mergeChain(repo);
  const r = await call('PUT', `/api/tasks/${merge.id}`, { status: 'DONE', done_comment: `fast-forward already applied (${mainHead})` });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
});

test('a sha already carried by another task is refused, abbreviated or not', async () => {
  const { repo } = makeRepo();
  const { merge } = mergeChain(repo);
  const merged = mergeFeature(repo);
  const other = randomUUID();
  dbApi.createTask(other, 'an earlier merge', 'witness', { type: 'merge' });
  dbApi.setTaskMergedSha(other, merged.slice(0, 10));
  const r = await closeDone(merge.id, { merged_sha: merged });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.match(r.json.error ?? '', new RegExp(`already the merge of task ${other}`));
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
});

test('the task of another user that carries the sha is not named', async () => {
  const { repo } = makeRepo();
  const { merge } = mergeChain(repo);
  const merged = mergeFeature(repo);
  const other = randomUUID();
  dbApi.createTask(other, 'a secret title', 'witness', { type: 'merge', ownerUserId: randomUUID() });
  dbApi.setTaskMergedSha(other, merged);
  const r = await closeDone(merge.id, { merged_sha: merged });
  assert.equal(r.status, 409);
  assert.match(r.json.error ?? '', /already the merge of another task/);
  assert.doesNotMatch(r.json.error ?? '', new RegExp(`${other}|a secret title`));
});

test('a sha in the base that does not contain the branch is refused', async () => {
  const { repo, mainHead } = makeRepo();
  const { merge } = mergeChain(repo);
  mergeFeature(repo);
  const r = await closeDone(merge.id, { merged_sha: mainHead });
  assert.equal(r.status, 409);
  assert.match(r.json.error ?? '', /does not contain branch feature/);
});

test('a real merge is accepted with its sha', async () => {
  const { repo } = makeRepo();
  const { merge } = mergeChain(repo);
  const merged = mergeFeature(repo);
  const r = await closeDone(merge.id, { merged_sha: merged });
  assert.equal(r.status, 200, r.json.error);
  const after = dbApi.getTask(merge.id)!;
  assert.equal(after.status, 'DONE');
  assert.equal(after.merged_commit_sha, merged);
});

function gitStatus(cwd: string, ...args: string[]): number {
  try {
    execFileSync('git', args, { cwd, stdio: 'pipe' });
    return 0;
  } catch (err) {
    const status = (err as { status?: number }).status;
    return typeof status === 'number' ? status : 1;
  }
}

/**
 * The feature is squashed on another clone and pushed back, the way a forge
 * squash-merges a pull request. `main` has moved since the branch point, on a
 * different file, so the squash commit's tree is not the feature head's tree.
 * `land` fast-forwards local `main` onto that squash; without it the commit is
 * only on `origin/main`.
 */
function remoteSquash(land: boolean): { repo: string; squash: string; beforeSquash: string; featureHead: string } {
  const { repo } = makeRepo();
  git(repo, 'checkout', '-q', 'feature');
  commitFile(repo, 'feature-2.txt', `more ${randomUUID()}`);
  const featureHead = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  const beforeSquash = commitFile(repo, 'main-moved.txt', `moved ${randomUUID()}`);
  const bare = join(process.env.TIMON_HOME!, `bare-${randomUUID()}`);
  const forge = join(process.env.TIMON_HOME!, `forge-${randomUUID()}`);
  git(process.env.TIMON_HOME!, 'init', '-q', '--bare', '-b', 'main', bare);
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-q', 'origin', 'main', 'feature');
  git(process.env.TIMON_HOME!, 'clone', '-q', bare, forge);
  git(forge, 'config', 'user.email', 't@example.invalid');
  git(forge, 'config', 'user.name', 'T');
  git(forge, 'fetch', '-q', 'origin', 'feature:feature');
  git(forge, 'merge', '-q', '--squash', 'feature');
  git(forge, 'commit', '-q', '-m', 'Squashed feature (#1)');
  const squash = git(forge, 'rev-parse', 'HEAD');
  git(forge, 'push', '-q', 'origin', 'main');
  git(repo, 'fetch', '-q', 'origin');
  if (land) git(repo, 'merge', '-q', '--ff-only', 'origin/main');
  return { repo, squash, beforeSquash, featureHead };
}

test('a remote squash merge closes on the squash sha once that sha is in the base', async () => {
  const { repo, squash, featureHead } = remoteSquash(true);
  // The topology a squash leaves behind: the source head is not an ancestor,
  // and matching trees would miss it too, because the base moved.
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', featureHead, 'main'), 1);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', squash, 'main'), 0);
  assert.notEqual(git(repo, 'rev-parse', `${featureHead}^{tree}`), git(repo, 'rev-parse', `${squash}^{tree}`));
  const { merge } = mergeChain(repo);
  const r = await closeDone(merge.id, { merged_sha: squash });
  assert.equal(r.status, 200, r.json.error);
  const after = dbApi.getTask(merge.id)!;
  assert.equal(after.status, 'DONE');
  assert.equal(after.merged_commit_sha, squash);
  // One landing still proves one task: the same squash sha cannot close the next one.
  const again = mergeChain(repo);
  const reused = await closeDone(again.merge.id, { merged_sha: squash });
  assert.equal(reused.status, 409);
  assert.equal(reused.json.code, 'merge_not_proven');
  assert.match(reused.json.error ?? '', new RegExp(`already the merge of task ${merge.id}`));
  assert.notEqual(dbApi.getTask(again.merge.id)!.status, 'DONE');
});

function storedSourceHeads(id: string): string[] | null {
  const raw = (dbApi.getTask(id) as { merged_source_heads?: string | null } | undefined)?.merged_source_heads;
  if (raw == null || raw === '') return null;
  return JSON.parse(raw) as string[];
}

test('a squash close records the proven source head', async () => {
  const { repo, squash, featureHead } = remoteSquash(true);
  const { merge } = mergeChain(repo);
  const r = await closeDone(merge.id, { merged_sha: squash });
  assert.equal(r.status, 200, r.json.error);
  assert.deepEqual(storedSourceHeads(merge.id), [featureHead]);
});

test('recording the sha records the proven source head before the task is done', async () => {
  const { repo, squash, featureHead } = remoteSquash(true);
  const { merge } = mergeChain(repo);
  const r = await call('POST', `/api/tasks/${merge.id}/merged-sha`, { sha: squash });
  assert.equal(r.status, 200, r.json.error);
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
  assert.deepEqual(storedSourceHeads(merge.id), [featureHead]);
});

test('git without merge-tree --write-tree refuses the squash close', async () => {
  const gate = await import('./code-gate.js') as {
    injectMergeTreeWriteTreeSupport?: (supported: boolean | null) => void;
  };
  assert.equal(typeof gate.injectMergeTreeWriteTreeSupport, 'function');
  gate.injectMergeTreeWriteTreeSupport!(false);
  try {
    const { repo, squash } = remoteSquash(true);
    const { merge } = mergeChain(repo);
    const r = await closeDone(merge.id, { merged_sha: squash });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'merge_not_proven');
    assert.match(r.json.error ?? '', /squash proof needs git ≥ 2\.38/);
    assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
  } finally {
    gate.injectMergeTreeWriteTreeSupport!(null);
  }
});

test('a sha already in the base that is not the squash of the outside branch is still refused', async () => {
  const { repo, beforeSquash, featureHead } = remoteSquash(true);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', featureHead, 'main'), 1);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', beforeSquash, 'main'), 0);
  const { merge } = mergeChain(repo);
  const r = await closeDone(merge.id, { merged_sha: beforeSquash });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.match(r.json.error ?? '', /branch feature .* is not contained in main/);
  assert.match(r.json.error ?? '', /does not prove a squash/);
  assert.doesNotMatch(r.json.error ?? '', /was not merged/);
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
});

function commitContent(cwd: string, file: string, content: string, message: string): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** A repository with git identity set, and no commits yet. Content that must
 *  not be shared across tests carries its own token: identical bytes committed
 *  in the same second would be one sha, and one sha proves one task only. */
function initRepo(): string {
  const repo = join(process.env.TIMON_HOME!, `repo-${randomUUID()}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'config', 'user.name', 'T');
  return repo;
}

function patchIdOf(cwd: string, from: string, to: string): string {
  const diff = execFileSync('git', ['diff', '--no-renames', '--end-of-options', from, to], { cwd, encoding: 'utf8' });
  const id = execFileSync('git', ['patch-id', '--stable'], { cwd, encoding: 'utf8', input: diff });
  return id.slice(0, 40);
}

test('a commit in the base that differs only by whitespace is not a squash of the branch', async () => {
  const repo = initRepo();
  const token = randomUUID();
  const base = commitContent(repo, 'app.py', `def f():\n    return 1  # ${token}\n`, `base ${token}`);
  git(repo, 'checkout', '-q', '-b', 'feature');
  const featureHead = commitContent(repo, 'app.py', `def f():\n    return 2  # ${token}\n`, 'feature indent');
  git(repo, 'checkout', '-q', 'main');
  const bad = commitContent(repo, 'app.py', `def f():\n        return 2  # ${token}\n`, 'other indent');
  // patch-id --stable drops the indentation, which is the change in Python.
  assert.equal(patchIdOf(repo, base, featureHead), patchIdOf(repo, base, bad));
  assert.notEqual(git(repo, 'rev-parse', `${featureHead}^{tree}`), git(repo, 'rev-parse', `${bad}^{tree}`));
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', featureHead, 'main'), 1);
  const { merge } = mergeChain(repo);
  const r = await closeDone(merge.id, { merged_sha: bad });
  assert.equal(r.status, 409, r.json.error);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.match(r.json.error ?? '', /does not prove a squash/);
  assert.doesNotMatch(r.json.error ?? '', /was not merged/);
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
});

test('a clean squash closes when the base edited a nearby non-overlapping line', async () => {
  const repo = initRepo();
  const token = randomUUID();
  const lines = Array.from({ length: 12 }, (_, i) => `line${i + 1}-${token}`).join('\n') + '\n';
  commitContent(repo, 'file.txt', lines, `base ${token}`);
  git(repo, 'checkout', '-q', '-b', 'feature');
  const featureHead = commitContent(repo, 'file.txt', lines.replace(`line5-${token}\n`, `line5-feature-${token}\n`), 'edit line 5');
  git(repo, 'checkout', '-q', 'main');
  commitContent(repo, 'file.txt', lines.replace(`line8-${token}\n`, `line8-main-${token}\n`), 'edit line 8');
  git(repo, 'merge', '-q', '--squash', 'feature');
  git(repo, 'commit', '-q', '-m', 'Squashed feature');
  const squash = git(repo, 'rev-parse', 'HEAD');
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', featureHead, 'main'), 1);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', squash, 'main'), 0);
  assert.notEqual(git(repo, 'rev-parse', `${featureHead}^{tree}`), git(repo, 'rev-parse', `${squash}^{tree}`));
  // The hunk context changed, so the two patch-ids are not the proof.
  assert.notEqual(patchIdOf(repo, featureHead + '^', featureHead), patchIdOf(repo, squash + '^', squash));
  const { merge } = mergeChain(repo);
  const r = await closeDone(merge.id, { merged_sha: squash });
  assert.equal(r.status, 200, r.json.error);
  assert.equal(dbApi.getTask(merge.id)!.status, 'DONE');
  assert.equal(dbApi.getTask(merge.id)!.merged_commit_sha, squash);
});

test('a hand-resolved squash is refused without claiming the branch was not merged', async () => {
  const repo = initRepo();
  const token = randomUUID();
  commitContent(repo, 'file.txt', `value = 1 ${token}\n`, `base ${token}`);
  git(repo, 'checkout', '-q', '-b', 'feature');
  const featureHead = commitContent(repo, 'file.txt', `value = 2 ${token}\n`, 'feature value');
  git(repo, 'checkout', '-q', 'main');
  commitContent(repo, 'file.txt', `value = 3 ${token}\n`, 'main value');
  const resolved = commitContent(repo, 'file.txt', `value = 2 ${token}\nvalue = 3 ${token}\n`, 'resolved by hand');
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', featureHead, 'main'), 1);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', resolved, 'main'), 0);
  const { merge } = mergeChain(repo);
  const r = await closeDone(merge.id, { merged_sha: resolved });
  assert.equal(r.status, 409, r.json.error);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.match(r.json.error ?? '', /does not prove a squash/);
  assert.doesNotMatch(r.json.error ?? '', /was not merged/);
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
});

test('an empty commit on the base does not prove a branch that changed nothing', async () => {
  const repo = initRepo();
  commitContent(repo, 'a.txt', `one ${randomUUID()}\n`, 'base');
  git(repo, 'checkout', '-q', '-b', 'feature');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'empty feature');
  const featureHead = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  commitContent(repo, 'b.txt', `moved ${randomUUID()}\n`, 'main moved');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'empty squash');
  const empty = git(repo, 'rev-parse', 'HEAD');
  assert.equal(git(repo, 'rev-parse', `${featureHead}^{tree}`), git(repo, 'rev-parse', `${featureHead}^^{tree}`));
  assert.equal(git(repo, 'rev-parse', `${empty}^{tree}`), git(repo, 'rev-parse', `${empty}^^{tree}`));
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', featureHead, 'main'), 1);
  const { merge } = mergeChain(repo);
  const r = await closeDone(merge.id, { merged_sha: empty });
  assert.equal(r.status, 409, r.json.error);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
});

/**
 * Two source branches outside `main`, and one squash of both onto a `main`
 * that has moved on another file. `alter` runs while that squash is staged,
 * before the commit, so a test can drop a source or add a foreign file.
 */
function multiSourceSquash(alter?: (repo: string) => void): {
  repo: string;
  squash: string;
  heads: Record<'group-a' | 'group-b', string>;
} {
  const repo = initRepo();
  const token = randomUUID();
  commitContent(repo, 'base.txt', `base ${token}\n`, `base ${token}`);
  const heads = {} as Record<'group-a' | 'group-b', string>;
  for (const branch of ['group-a', 'group-b'] as const) {
    git(repo, 'checkout', '-q', '-b', branch);
    heads[branch] = commitContent(repo, `${branch}.txt`, `${branch} ${token}\n`, branch);
    git(repo, 'checkout', '-q', 'main');
  }
  commitContent(repo, 'main-moved.txt', `moved ${token}\n`, `moved ${token}`);
  git(repo, 'checkout', '-q', '-b', 'integrate');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge group-a', 'group-a');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge group-b', 'group-b');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--squash', 'integrate');
  alter?.(repo);
  git(repo, 'commit', '-q', '-m', 'Squashed group-a and group-b');
  return { repo, squash: git(repo, 'rev-parse', 'HEAD'), heads };
}

/** A merge task whose sources are `group-a` and `group-b` in `repo`. */
function multiSourceMerge(repo: string): TaskRow {
  const codeIds: string[] = [];
  for (const branch of ['group-a', 'group-b'] as const) {
    const id = randomUUID();
    dbApi.createTask(id, `${branch} work`, 'witness', { type: 'code', baseBranch: 'main', pipeline: 'code-group' });
    dbApi.setTaskWorktree(id, repo, branch, 'main');
    codeIds.push(id);
  }
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge the group', 'witness', { type: 'merge', deps: codeIds, baseBranch: 'main' });
  dbApi.setTaskWorktree(mergeId, repo, `timon/merge/${mergeId}`, 'main');
  return dbApi.getTask(mergeId)!;
}

test('one clean squash of every source branch closes on that commit', async () => {
  const { repo, squash, heads } = multiSourceSquash();
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', heads['group-a'], 'main'), 1);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', heads['group-b'], 'main'), 1);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', squash, 'main'), 0);
  const squashTree = git(repo, 'rev-parse', `${squash}^{tree}`);
  const parent = git(repo, 'rev-parse', `${squash}^`);
  // Each branch merged alone is a different tree from the combined squash.
  assert.notEqual(git(repo, 'merge-tree', '--write-tree', '--end-of-options', parent, heads['group-a']), squashTree);
  assert.notEqual(git(repo, 'merge-tree', '--write-tree', '--end-of-options', parent, heads['group-b']), squashTree);
  const merge = multiSourceMerge(repo);
  const r = await closeDone(merge.id, { merged_sha: squash });
  assert.equal(r.status, 200, r.json.error);
  assert.equal(dbApi.getTask(merge.id)!.status, 'DONE');
  assert.equal(dbApi.getTask(merge.id)!.merged_commit_sha, squash);
  assert.deepEqual(
    (storedSourceHeads(merge.id) ?? []).slice().sort(),
    [heads['group-a'], heads['group-b']].sort(),
  );
  // One landing still proves one task, including when the squash carries several branches.
  const again = multiSourceMerge(repo);
  const reused = await closeDone(again.id, { merged_sha: squash });
  assert.equal(reused.status, 409);
  assert.equal(reused.json.code, 'merge_not_proven');
  assert.match(reused.json.error ?? '', new RegExp(`already the merge of task ${merge.id}`));
  assert.notEqual(dbApi.getTask(again.id)!.status, 'DONE');
});

test('a squash tree that misses a source or adds a foreign change is refused', async () => {
  const missing = multiSourceSquash((repo) => {
    // The squash just staged this new file, so removal has to be forced.
    git(repo, 'rm', '-q', '-f', '--', 'group-b.txt');
  });
  const missingMerge = multiSourceMerge(missing.repo);
  const missingClose = await closeDone(missingMerge.id, { merged_sha: missing.squash });
  assert.equal(missingClose.status, 409, missingClose.json.error);
  assert.equal(missingClose.json.code, 'merge_not_proven');
  assert.match(missingClose.json.error ?? '', /does not prove a squash of those branches/);
  assert.match(missingClose.json.error ?? '', /clean integration of all of them onto the commit's parent/);
  assert.match(missingClose.json.error ?? '', /group-a/);
  assert.match(missingClose.json.error ?? '', /group-b/);
  assert.doesNotMatch(missingClose.json.error ?? '', /was not merged/);
  assert.doesNotMatch(missingClose.json.error ?? '', /were not merged/);
  assert.notEqual(dbApi.getTask(missingMerge.id)!.status, 'DONE');

  const foreign = multiSourceSquash((repo) => {
    writeFileSync(join(repo, 'foreign.txt'), `foreign ${randomUUID()}\n`);
    git(repo, 'add', '--', 'foreign.txt');
  });
  const foreignMerge = multiSourceMerge(foreign.repo);
  const foreignClose = await closeDone(foreignMerge.id, { merged_sha: foreign.squash });
  assert.equal(foreignClose.status, 409, foreignClose.json.error);
  assert.equal(foreignClose.json.code, 'merge_not_proven');
  assert.match(foreignClose.json.error ?? '', /does not prove a squash of those branches/);
  assert.match(foreignClose.json.error ?? '', /clean integration of all of them onto the commit's parent/);
  assert.doesNotMatch(foreignClose.json.error ?? '', /was not merged/);
  assert.doesNotMatch(foreignClose.json.error ?? '', /were not merged/);
  assert.notEqual(dbApi.getTask(foreignMerge.id)!.status, 'DONE');
});

test('a squash sha that is not in the base is refused, even when the commit is already fetched', async () => {
  const { repo, squash, featureHead } = remoteSquash(false);
  assert.equal(git(repo, 'rev-parse', '--verify', `${squash}^{commit}`), squash);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', featureHead, 'main'), 1);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', squash, 'main'), 1);
  const { merge } = mergeChain(repo);
  const r = await closeDone(merge.id, { merged_sha: squash });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.match(r.json.error ?? '', /is not in main/);
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
});

test('a branch already in the base closes on the sha of its head', async () => {
  const { repo, featureHead } = makeRepo();
  const { merge } = mergeChain(repo);
  git(repo, 'merge', '-q', '--ff-only', 'feature');
  const r = await closeDone(merge.id, { merged_sha: featureHead });
  assert.equal(r.status, 200, r.json.error);
  assert.equal(dbApi.getTask(merge.id)!.status, 'DONE');
});

test('what git cannot decide keeps the former behaviour: a deleted source branch is let through', async () => {
  const { repo, mainHead } = makeRepo();
  const { merge } = mergeChain(repo);
  git(repo, 'branch', '-D', 'feature');
  const r = await closeDone(merge.id, { merged_sha: mainHead });
  assert.equal(r.status, 200, r.json.error);
  assert.equal(dbApi.getTask(merge.id)!.status, 'DONE');
});

// ── code-group: several source branches already in the base (TODO #1053) ──

/**
 * A `code-group` merge hanging off two code tasks, whose branches `group-a` and
 * `group-b` both start from `main`. `merged` lists the ones merged into `main`
 * before the merge task closes; the base's head is then the merge of another task.
 */
function groupMerge(merged: readonly ('group-a' | 'group-b')[]): { merge: TaskRow; baseHead: string; other: string } {
  const { repo } = makeRepo();
  const codeIds: string[] = [];
  for (const branch of ['group-a', 'group-b'] as const) {
    git(repo, 'checkout', '-q', '-b', branch, 'main');
    commitFile(repo, `${branch}.txt`, `${branch} work`);
    git(repo, 'checkout', '-q', 'main');
    const id = randomUUID();
    dbApi.createTask(id, `${branch} work`, 'witness', { type: 'code', baseBranch: 'main', pipeline: 'code-group' });
    dbApi.setTaskWorktree(id, repo, branch, 'main');
    codeIds.push(id);
  }
  for (const branch of merged) git(repo, 'merge', '-q', '--no-ff', '-m', `merge: ${branch}`, branch);
  const baseHead = git(repo, 'rev-parse', 'main');
  const other = randomUUID();
  dbApi.createTask(other, 'the merge that moved main', 'witness', { type: 'merge' });
  dbApi.setTaskMergedSha(other, baseHead);
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge the group', 'witness', { type: 'merge', deps: codeIds, baseBranch: 'main' });
  dbApi.setTaskWorktree(mergeId, repo, `timon/merge/${mergeId}`, 'main');
  return { merge: dbApi.getTask(mergeId)!, baseHead, other };
}

test('a code-group merge whose branches were all in the base closes on the sha of the base', async () => {
  const { merge, baseHead } = groupMerge(['group-a', 'group-b']);
  const r = await closeDone(merge.id, { merged_sha: baseHead });
  assert.equal(r.status, 200, r.json.error);
  const after = dbApi.getTask(merge.id)!;
  assert.equal(after.status, 'DONE');
  assert.equal(after.merged_commit_sha, baseHead);
});

test('a code-group merge with one branch outside the base still cannot borrow another task\'s sha', async () => {
  const { merge, baseHead, other } = groupMerge(['group-a']);
  const r = await closeDone(merge.id, { merged_sha: baseHead });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.match(r.json.error ?? '', new RegExp(`already the merge of task ${other}`));
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
});

test('a code-group merge cannot borrow a sha that misses one of its branches', async () => {
  const { merge } = groupMerge(['group-a', 'group-b']);
  // The head of `group-a` is in the base, carried by another task, and lacks `group-b`.
  const groupAHead = git(dbApi.getTask(merge.id)!.worktree_path!, 'rev-parse', 'group-a');
  const holder = randomUUID();
  dbApi.createTask(holder, 'an earlier merge', 'witness', { type: 'merge' });
  dbApi.setTaskMergedSha(holder, groupAHead);
  const r = await closeDone(merge.id, { merged_sha: groupAHead });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'merge_not_proven');
  assert.notEqual(dbApi.getTask(merge.id)!.status, 'DONE');
});

// ── Full pipeline: the coder merged the branch already ─────────────────────

const PROJECT = 'guard';

function mkAgent(name: string, cwd: string, role: string): void {
  mkdirSync(agentDir(name), { recursive: true });
  writeFileSync(join(agentDir(name), 'config.json'), JSON.stringify({ cwd, role, project: PROJECT }));
  writeFileSync(join(agentDir(name), 'system-prompt.md'), 'Test');
}

/**
 * A `full` code task on a real worktree: another task lands on `main`, the
 * branch is refreshed with it, the coder commits, then fast-forwards `main`
 * onto the branch itself.
 */
async function selfMergedCode(): Promise<{ task: TaskRow; wt: WorktreeInfo; repo: string }> {
  const { repo } = makeRepo();
  const coder = `guard.coder-${randomUUID().slice(0, 8)}`;
  mkAgent(coder, repo, 'coder');
  const id = randomUUID();
  dbApi.createTask(id, 'self merged feature', coder, { type: 'code', project: PROJECT, baseBranch: 'main' });
  const wt = await resolveWorktree(dbApi.getTask(id)!);
  assert.ok(wt);
  commitFile(repo, 'other-task.txt', 'another task');
  git(wt.path, 'merge', '-q', '--no-edit', '-m', 'merge: bring main into the task branch', 'main');
  commitFile(wt.path, 'coder-one.txt', 'coder one');
  commitFile(wt.path, 'coder-two.txt', 'coder two');
  git(repo, 'merge', '-q', '--ff-only', wt.branch);
  return { task: dbApi.getTask(id)!, wt, repo };
}

test('a full code task already merged by its coder gets a review of its own commits', async () => {
  writeRoles(PROJECT, { review: { agent: 'guard.reviewer', backend: 'claude', model: 'sonnet' } });
  const { task, wt, repo } = await selfMergedCode();
  mkAgent('guard.reviewer', repo, 'reviewer');
  try {
    const r = await closeDone(task.id);
    assert.equal(r.status, 200, r.json.error);
    const closed = dbApi.getTask(task.id)!;
    assert.match(closed.done_comment ?? '', /already contained in main: its 2 own commit/);
    await runVerificationChain(closed);
    const review = dbApi.listTasks().find((t) => t.type === 'review' && t.deps.includes(task.id));
    assert.ok(review, 'review created despite an empty base...HEAD');
    const brief = review.description ?? '';
    assert.match(brief, /Branch already merged into `main`/);
    assert.match(brief, /git log -p --first-parent --no-merges [0-9a-f]{40}\.\.[0-9a-f]{40}/);
    assert.match(brief, /coder-one\.txt/);
    assert.match(brief, /coder-two\.txt/);
    // The base's work came in through the refresh merge: not this coder's.
    assert.doesNotMatch(brief, /other-task\.txt/);
  } finally {
    await forceRemoveTestWorktree(wt);
  }
});

test('a full code task already merged whose start cannot be found is refused DONE', async () => {
  const { task, wt, repo } = await selfMergedCode();
  try {
    git(repo, 'reflog', 'expire', '--expire=all', '--all');
    const r = await closeDone(task.id);
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'branch_unreviewable');
    assert.notEqual(dbApi.getTask(task.id)!.status, 'DONE');
  } finally {
    await forceRemoveTestWorktree(wt);
  }
});

// ── Automatic close: the mission ended without the agent closing (TODO #1053) ──

/** Gives the task a dispatched mission (IN_PROGRESS), as the dispatcher would. */
function dispatch(task: TaskRow): string {
  const missionId = randomUUID();
  dbApi.createMission(missionId, task.agent_name, task.title);
  dbApi.assignTaskMission(task.id, missionId);
  return missionId;
}

function missionCompletes(missionId: string): void {
  bus.publish({ kind: 'mission_complete', missionId, status: 'completed', exitCode: 0 });
}

test('an automatic close of a merge whose branch is outside the base goes BLOCKED, not DONE', () => {
  const { repo } = makeRepo();
  const { merge } = mergeChain(repo);
  const stop = watchMissionComplete();
  try {
    missionCompletes(dispatch(merge));
    const after = dbApi.getTask(merge.id)!;
    assert.equal(after.status, 'BLOCKED');
    assert.match(after.blocked_reason ?? '', /automatic close was refused/);
    assert.match(after.blocked_reason ?? '', /branch feature .* is not contained in main/);
    const code = JSON.parse(after.blocked_reason_code ?? 'null') as { code: string; params: { refusal: string } };
    assert.equal(code.code, 'task_auto_close_refused');
    assert.match(code.params.refusal, /branch feature .* is not contained in main/);
  } finally { stop(); }
});

test('an automatic close of a merge on a borrowed sha goes BLOCKED', () => {
  const { repo, mainHead } = makeRepo();
  const { merge } = mergeChain(repo);
  mergeFeature(repo);
  // The agent wrote a sha in its comment but never closed: the guard reads it there.
  dbApi.updateTaskStatus(merge.id, 'IN_PROGRESS', { doneComment: `merged at ${mainHead}` });
  const stop = watchMissionComplete();
  try {
    missionCompletes(dispatch(dbApi.getTask(merge.id)!));
    const after = dbApi.getTask(merge.id)!;
    assert.equal(after.status, 'BLOCKED');
    assert.match(after.blocked_reason ?? '', /does not contain branch feature/);
    assert.equal(after.done_comment, `merged at ${mainHead}`, 'the agent\'s comment is kept');
  } finally { stop(); }
});

test('an automatic close of a proven merge still goes DONE', () => {
  const { repo } = makeRepo();
  const { merge } = mergeChain(repo);
  const merged = mergeFeature(repo);
  dbApi.updateTaskStatus(merge.id, 'IN_PROGRESS', { doneComment: `merged at ${merged}` });
  const stop = watchMissionComplete();
  try {
    missionCompletes(dispatch(dbApi.getTask(merge.id)!));
    const after = dbApi.getTask(merge.id)!;
    assert.equal(after.status, 'DONE', after.blocked_reason ?? '');
    assert.equal(after.merged_commit_sha, merged);
  } finally { stop(); }
});

test('an automatic close of a full code task already merged with no known start goes BLOCKED', async () => {
  const { task, wt, repo } = await selfMergedCode();
  const stop = watchMissionComplete();
  try {
    git(repo, 'reflog', 'expire', '--expire=all', '--all');
    missionCompletes(dispatch(task));
    const after = dbApi.getTask(task.id)!;
    assert.equal(after.status, 'BLOCKED');
    assert.match(after.blocked_reason ?? '', /Code guard: branch .* is already contained in main/);
  } finally {
    stop();
    await forceRemoveTestWorktree(wt);
  }
});

test('an automatic close of a full code task already merged whose start is known goes DONE', async () => {
  const { task, wt } = await selfMergedCode();
  const stop = watchMissionComplete();
  try {
    missionCompletes(dispatch(task));
    assert.equal(dbApi.getTask(task.id)!.status, 'DONE');
  } finally {
    stop();
    await forceRemoveTestWorktree(wt);
  }
});

test('an orphan merge reconciled at boot is checked like a live automatic close', async () => {
  const { repo } = makeRepo();
  const { merge } = mergeChain(repo);
  const missionId = dispatch(merge);
  dbApi.finishMission(missionId, 'completed', 0);
  await reconcileOrphanedTasks();
  const after = dbApi.getTask(merge.id)!;
  assert.equal(after.status, 'BLOCKED');
  assert.match(after.blocked_reason ?? '', /branch feature .* is not contained in main/);
});
