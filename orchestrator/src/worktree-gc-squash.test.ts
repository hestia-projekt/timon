/**
 * A squash merge leaves no ancestry, so the GC must prove the landing by the
 * same tree check the merge close guard uses. These cases run on real
 * temporary repositories, the way `worktree-gc-detached.test.ts` does.
 *
 *   node --test --import tsx src/worktree-gc-squash.test.ts
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { db, dbApi } from './db.js';
import { agentConfig, agentDir } from './paths.js';
import { createWorktree, releaseWorktreeFolder } from './worktree.js';
import { reconcileStaleWorktrees } from './worktree-gc.js';

const repo = join(process.env.TIMON_HOME!, `repo-${randomUUID()}`);
mkdirSync(repo, { recursive: true });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const gitStatus = (cwd: string, ...args: string[]): number => {
  try {
    execFileSync('git', args, { cwd, encoding: 'utf8' });
    return 0;
  } catch (err) {
    const status = (err as { status?: number }).status;
    return typeof status === 'number' ? status : 1;
  }
};
git(repo, 'init', '-q', '-b', 'main');
git(repo, 'config', 'user.email', 't@example.com');
git(repo, 'config', 'user.name', 'T');
writeFileSync(join(repo, 'a'), '1');
git(repo, 'add', 'a');
git(repo, 'commit', '-q', '-m', 'one');

const agent = `gc-squash-${randomUUID().slice(0, 8)}`;
mkdirSync(agentDir(agent), { recursive: true });
writeFileSync(agentConfig(agent), JSON.stringify({ cwd: repo }));

const LONG_AGO = Date.now() - 24 * 3600_000;

const branchExists = (branch: string): boolean => {
  try { git(repo, 'rev-parse', '--verify', branch); return true; } catch { return false; }
};

type Made = { id: string; branch: string; path: string; tip: string; squash: string };

/** A DONE task whose branch carries `files`, then lands on `main` as asked. */
async function landedTask(opts: {
  files: [string, string][];
  land: 'squash' | 'partial' | 'none';
  after?: [string, string];
  status?: string;
  /** `task` records the squash on this task, `chain` on its merge task, `none` records nothing, `dangling` records a commit that is not in the base. */
  sha?: 'task' | 'chain' | 'none' | 'dangling';
  detach?: boolean;
  /** The squash stays reachable only from `refs/remotes/origin/main`. */
  remoteOnly?: boolean;
}): Promise<Made> {
  const id = randomUUID();
  const token = id.slice(0, 8);
  dbApi.createTask(id, 'feature', agent, { type: 'code', baseBranch: 'main' });
  const info = await createWorktree(id, repo, 'main');
  dbApi.setTaskWorktree(id, info.path, info.branch, info.base);
  for (const [name, content] of opts.files) {
    writeFileSync(join(info.path, `${token}-${name}`), content);
    git(info.path, 'add', '.');
    git(info.path, 'commit', '-q', '-m', name);
  }
  let squash: string | null = null;
  if (opts.land === 'squash') {
    git(repo, 'merge', '-q', '--squash', info.branch);
    git(repo, 'commit', '-q', '-m', `squash ${token}`);
    squash = git(repo, 'rev-parse', 'HEAD');
  } else if (opts.land === 'partial') {
    const [name, content] = opts.files[0]!;
    writeFileSync(join(repo, `${token}-${name}`), content);
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', `partial ${token}`);
    squash = git(repo, 'rev-parse', 'HEAD');
  }
  if (opts.after) {
    writeFileSync(join(info.path, `${token}-${opts.after[0]}`), opts.after[1]);
    git(info.path, 'add', '.');
    git(info.path, 'commit', '-q', '-m', 'after');
  }
  if (opts.remoteOnly && squash) {
    git(repo, 'update-ref', 'refs/remotes/origin/main', squash);
    git(repo, 'update-ref', 'refs/heads/main', `${squash}^`);
  }
  const tip = git(info.path, 'rev-parse', 'HEAD');
  let recorded: string | null = null;
  if (opts.sha === 'dangling') {
    recorded = git(repo, 'commit-tree', 'HEAD^{tree}', '-m', `dangling ${token}`);
  } else if (opts.sha !== 'none') {
    recorded = squash;
  }
  if (opts.detach) {
    await releaseWorktreeFolder(info.path);
    dbApi.detachTaskWorktree(id);
  }
  db.prepare('UPDATE tasks SET status = ?, merged_commit_sha = ?, updated_at = ? WHERE id = ?')
    .run(opts.status ?? 'DONE', opts.sha === 'chain' ? null : recorded, LONG_AGO, id);
  if (opts.sha === 'chain' && squash) {
    const mergeId = randomUUID();
    dbApi.createTask(mergeId, 'merge it', agent, { type: 'merge', deps: [id], baseBranch: 'main' });
    db.prepare('UPDATE tasks SET status = ?, merged_commit_sha = ?, updated_at = ? WHERE id = ?')
      .run('DONE', squash, LONG_AGO, mergeId);
  }
  return { id, branch: info.branch, path: info.path, tip, squash: squash ?? '' };
}

function kept(t: Made, label: string): void {
  assert.equal(branchExists(t.branch), true, `${label}: branch kept`);
  assert.equal(git(repo, 'rev-parse', t.branch), t.tip, `${label}: tip unchanged`);
  assert.equal(dbApi.getTask(t.id)?.branch_name, t.branch, `${label}: the task still names the branch`);
  if (existsSync(t.path)) assert.equal(dbApi.getTask(t.id)?.worktree_path, t.path, `${label}: folder kept`);
  else assert.equal(dbApi.getTask(t.id)?.worktree_path, null, `${label}: a detached task has no folder`);
}

function reclaimed(t: Made, label: string): void {
  assert.equal(existsSync(t.path), false, `${label}: folder removed`);
  assert.equal(branchExists(t.branch), false, `${label}: branch deleted`);
  assert.equal(dbApi.getTask(t.id)?.worktree_path, null, `${label}: folder forgotten`);
  assert.equal(dbApi.getTask(t.id)?.branch_name, null, `${label}: branch forgotten`);
}

test('a clean squash whose sha is in the base is reclaimed', async () => {
  const t = await landedTask({ files: [['f.txt', 'work\n']], land: 'squash', sha: 'task' });
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', t.tip, 'main'), 1);
  await reconcileStaleWorktrees();
  reclaimed(t, 'clean squash');
});

test('a commit added after the squash keeps the worktree and the branch', async () => {
  const t = await landedTask({
    files: [['f.txt', 'work\n']], land: 'squash', sha: 'task', after: ['later.txt', 'later\n'],
  });
  await reconcileStaleWorktrees();
  kept(t, 'commit after squash');
});

test('a squash that carries only part of the branch is kept', async () => {
  const t = await landedTask({
    files: [['one.txt', 'one\n'], ['two.txt', 'two\n']], land: 'partial', sha: 'task',
  });
  await reconcileStaleWorktrees();
  kept(t, 'partial squash');
});

test('a done task with no merged sha is kept', async () => {
  const t = await landedTask({ files: [['f.txt', 'work\n']], land: 'squash', sha: 'none' });
  await reconcileStaleWorktrees();
  kept(t, 'no sha');
});

test('a blocked task is never touched, even when the squash would prove it', async () => {
  const t = await landedTask({ files: [['f.txt', 'work\n']], land: 'squash', sha: 'task', status: 'BLOCKED' });
  await reconcileStaleWorktrees();
  kept(t, 'blocked');
});

test('a detached branch is deleted after a clean squash and kept after a later commit', async () => {
  const clean = await landedTask({ files: [['f.txt', 'work\n']], land: 'squash', sha: 'task', detach: true });
  const later = await landedTask({
    files: [['f.txt', 'work\n']], land: 'squash', sha: 'task', after: ['later.txt', 'later\n'], detach: true,
  });
  await reconcileStaleWorktrees();
  assert.equal(branchExists(clean.branch), false, 'clean detached branch deleted');
  assert.equal(dbApi.getTask(clean.id)?.branch_name, null);
  kept(later, 'detached later commit');
});

test("the chain's merge sha proves the code task's squash", async () => {
  const t = await landedTask({ files: [['f.txt', 'work\n']], land: 'squash', sha: 'chain' });
  assert.equal(dbApi.getTask(t.id)?.merged_commit_sha, null);
  await reconcileStaleWorktrees();
  reclaimed(t, 'chain sha');
});

test('a recorded sha that is not in the base does not prove a landing', async () => {
  const t = await landedTask({ files: [['f.txt', 'work\n']], land: 'none', sha: 'dangling' });
  await reconcileStaleWorktrees();
  kept(t, 'sha outside the base');
});

test("a squash that is only on the fetched base is reclaimed", async () => {
  const t = await landedTask({ files: [['f.txt', 'work\n']], land: 'squash', sha: 'task', remoteOnly: true });
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', t.squash, 'main'), 1);
  assert.equal(gitStatus(repo, 'merge-base', '--is-ancestor', t.squash, 'refs/remotes/origin/main'), 0);
  await reconcileStaleWorktrees();
  reclaimed(t, 'remote base');
});
