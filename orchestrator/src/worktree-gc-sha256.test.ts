/**
 * A repository created with `git init --object-format=sha256` names every
 * commit and tree with 64 hex characters. A clean squash of that repository
 * is a landing the close guard accepts, and the worktree collector reclaims.
 * Any other length is not an object id: the comment fallback still requires
 * 40 or 64, and a tree that is not the clean integration stays refused.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluateMergeClose, effectiveMergeSha, mergeCloseRefusal } from './code-gate.js';
import { db, dbApi, type TaskRow } from './db.js';
import { agentConfig, agentDir } from './paths.js';
import { createWorktree } from './worktree.js';
import { reconcileStaleWorktrees } from './worktree-gc.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** Git 2.29 and later. Absent: the length checks below still run, and the
 *  repository cases say why they were not run. */
function sha256Available(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'timon-sha256-probe-'));
  try {
    execFileSync('git', ['init', '-q', '--object-format=sha256', probe], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const sha256 = sha256Available();

function initRepo(): string {
  const repo = join(process.env.TIMON_HOME!, `sha256-${randomUUID()}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main', '--object-format=sha256');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'config', 'commit.gpgsign', 'false');
  assert.equal(git(repo, 'rev-parse', '--show-object-format'), 'sha256');
  return repo;
}

function commitFile(repo: string, name: string, body: string): string {
  writeFileSync(join(repo, name), body);
  git(repo, 'add', name);
  git(repo, 'commit', '-q', '-m', name);
  const sha = git(repo, 'rev-parse', 'HEAD');
  assert.match(sha, /^[0-9a-f]{64}$/);
  return sha;
}

const LONG_AGO = Date.now() - 24 * 3600_000;

function agentFor(repo: string): string {
  const agent = `gc-sha256-${randomUUID().slice(0, 8)}`;
  mkdirSync(agentDir(agent), { recursive: true });
  writeFileSync(agentConfig(agent), JSON.stringify({ cwd: repo }));
  return agent;
}

test('a clean squash in a SHA-256 repository closes and its worktree is reclaimed', { skip: sha256 ? false : 'this git cannot init a SHA-256 repository' }, async () => {
  const repo = initRepo();
  const agent = agentFor(repo);
  commitFile(repo, 'a.txt', 'base\n');
  const id = randomUUID();
  dbApi.createTask(id, 'feature', agent, { type: 'code', baseBranch: 'main' });
  const info = await createWorktree(id, repo, 'main');
  dbApi.setTaskWorktree(id, info.path, info.branch, info.base);
  writeFileSync(join(info.path, 'feature.txt'), 'work\n');
  git(info.path, 'add', 'feature.txt');
  git(info.path, 'commit', '-q', '-m', 'work');
  const featureHead = git(repo, 'rev-parse', info.branch);
  git(repo, 'merge', '-q', '--squash', info.branch);
  git(repo, 'commit', '-q', '-m', 'squash');
  const squash = git(repo, 'rev-parse', 'HEAD');
  assert.match(squash, /^[0-9a-f]{64}$/);
  assert.match(featureHead, /^[0-9a-f]{64}$/);
  // A squash does not make the branch an ancestor. Ancestry alone cannot see it.
  assert.throws(() => git(repo, 'merge-base', '--is-ancestor', info.branch, 'main'));

  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge feature', agent, { type: 'merge', deps: [id], baseBranch: 'main' });
  const refusal = mergeCloseRefusal(dbApi.getTask(mergeId)!, squash);
  assert.equal(refusal, null, refusal ?? undefined);
  // Recorded only after the guard has answered: a sha already stored on the
  // code task would be another landing, and the guard would refuse this one.
  db.prepare(`UPDATE tasks SET status = 'DONE', merged_commit_sha = ?, merged_source_heads = ?, updated_at = ? WHERE id = ?`)
    .run(squash, JSON.stringify([featureHead]), LONG_AGO, id);
  db.prepare(`UPDATE tasks SET status = 'DONE', updated_at = ? WHERE id = ?`).run(LONG_AGO, mergeId);

  await reconcileStaleWorktrees();
  assert.equal(existsSync(info.path), false, 'folder removed');
  assert.equal(dbApi.getTask(id)?.worktree_path, null);
  assert.equal(dbApi.getTask(id)?.branch_name, null);
});

test('a squash that dropped part of the change is refused, and the worktree stays', { skip: sha256 ? false : 'this git cannot init a SHA-256 repository' }, async () => {
  const repo = initRepo();
  const agent = agentFor(repo);
  commitFile(repo, 'a.txt', 'base\n');
  const id = randomUUID();
  dbApi.createTask(id, 'feature', agent, { type: 'code', baseBranch: 'main' });
  const info = await createWorktree(id, repo, 'main');
  dbApi.setTaskWorktree(id, info.path, info.branch, info.base);
  writeFileSync(join(info.path, 'keep.txt'), 'keep\n');
  writeFileSync(join(info.path, 'drop.txt'), 'drop\n');
  git(info.path, 'add', '.');
  git(info.path, 'commit', '-q', '-m', 'work');
  const featureHead = git(repo, 'rev-parse', info.branch);
  git(repo, 'merge', '-q', '--squash', info.branch);
  git(repo, 'rm', '-q', '-f', '--', 'drop.txt');
  git(repo, 'commit', '-q', '-m', 'partial squash');
  const squash = git(repo, 'rev-parse', 'HEAD');
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge feature', agent, { type: 'merge', deps: [id], baseBranch: 'main' });
  const refusal = mergeCloseRefusal(dbApi.getTask(mergeId)!, squash);
  assert.match(refusal ?? '', /does not prove a squash/);
  db.prepare(`UPDATE tasks SET status = 'DONE', merged_commit_sha = ?, merged_source_heads = ?, updated_at = ? WHERE id = ?`)
    .run(squash, JSON.stringify([featureHead]), LONG_AGO, id);
  db.prepare(`UPDATE tasks SET status = 'DONE', updated_at = ? WHERE id = ?`).run(LONG_AGO, mergeId);

  await reconcileStaleWorktrees();
  assert.equal(existsSync(join(info.path, '.git')), true, 'worktree kept');
  assert.equal(dbApi.getTask(id)?.worktree_path, info.path);
});

test('one squash of two branches is accepted only when every branch is in the tree', { skip: sha256 ? false : 'this git cannot init a SHA-256 repository' }, () => {
  const repo = initRepo();
  const token = randomUUID();
  commitFile(repo, 'base.txt', `base ${token}\n`);
  for (const branch of ['group-a', 'group-b']) {
    git(repo, 'checkout', '-q', '-b', branch);
    commitFile(repo, `${branch}.txt`, `${branch} ${token}\n`);
    git(repo, 'checkout', '-q', 'main');
  }
  commitFile(repo, 'moved.txt', `moved ${token}\n`);
  git(repo, 'checkout', '-q', '-b', 'integrate');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge group-a', 'group-a');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge group-b', 'group-b');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--squash', 'integrate');
  git(repo, 'commit', '-q', '-m', 'squashed both');
  const squash = git(repo, 'rev-parse', 'HEAD');
  const proven = evaluateMergeClose({
    repoPath: repo, baseBranch: 'main', sourceBranches: ['group-a', 'group-b'], sha: squash,
  });
  assert.equal(proven.refusal, null, proven.refusal ?? undefined);
  assert.deepEqual(proven.squashed.sort(), ['group-a', 'group-b']);

  git(repo, 'reset', '-q', '--hard', 'HEAD^');
  git(repo, 'merge', '-q', '--squash', 'integrate');
  git(repo, 'rm', '-q', '-f', '--', 'group-b.txt');
  git(repo, 'commit', '-q', '-m', 'squashed one');
  const partial = git(repo, 'rev-parse', 'HEAD');
  const refused = evaluateMergeClose({
    repoPath: repo, baseBranch: 'main', sourceBranches: ['group-a', 'group-b'], sha: partial,
  });
  assert.match(refused.refusal ?? '', /does not prove a squash of those branches/);
});

test('a complete sha in a comment is 40 or 64 hex, and nothing in between', () => {
  const bare = { merged_commit_sha: null, done_comment: null } as TaskRow;
  const hex = (n: number, ch: string) => ch.repeat(n);
  assert.equal(effectiveMergeSha(bare, null, `landed ${hex(40, 'a')}`), hex(40, 'a'));
  assert.equal(effectiveMergeSha(bare, null, `landed ${hex(64, 'b')}`), hex(64, 'b'));
  for (const n of [7, 39, 41, 63, 65]) {
    assert.equal(effectiveMergeSha(bare, null, `landed ${hex(n, 'c')}`), null, `${n} hex is not a complete sha`);
  }
  // The first 40 of a 64-character id are not a separate sha.
  assert.equal(effectiveMergeSha(bare, null, hex(64, 'd')), hex(64, 'd'));

  const repo = join(process.env.TIMON_HOME!, `sha-len-${randomUUID()}`);
  mkdirSync(repo, { recursive: true });
  const agent = agentFor(repo);
  const close = (comment: string) => {
    const id = randomUUID();
    dbApi.createTask(id, 'merge', agent, { type: 'merge', baseBranch: 'main' });
    dbApi.updateTaskStatus(id, 'DONE', { doneComment: comment });
    return dbApi.getTask(id)!;
  };
  const full = close(`merged on main (${hex(64, 'e')})`);
  assert.equal(full.status, 'DONE');
  assert.equal(full.merged_commit_sha, hex(64, 'e'));
  const classic = close(`merged on main (${hex(40, 'a')})`);
  assert.equal(classic.status, 'DONE');
  assert.equal(classic.merged_commit_sha, hex(40, 'a'));
  const truncated = close(`merged on main (${hex(63, 'f')})`);
  assert.equal(truncated.status, 'BLOCKED');
  assert.equal(truncated.merged_commit_sha, null);
  assert.match(truncated.blocked_reason ?? '', /ABBREVIATED SHA/);
  assert.match(truncated.blocked_reason ?? '', /40 or 64 hex/);
});
