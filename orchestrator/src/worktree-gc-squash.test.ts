/**
 * A squash merge has no ancestry, so the garbage collector used to keep the
 * worktree forever. It now reuses the close guard's tree proof, and only at a
 * source head that proof recorded: a merge commit on the task or its chain,
 * already in the base or the remote target, whose tree is exactly that commit.
 * A later commit, or a close that recorded no head, stays.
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
import { createWorktree } from './worktree.js';
import { reconcileStaleWorktrees } from './worktree-gc.js';

const repo = join(process.env.TIMON_HOME!, `repo-${randomUUID()}`);
mkdirSync(repo, { recursive: true });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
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
  try { git(repo, 'rev-parse', '--verify', '--quiet', branch); return true; } catch { return false; }
};

/** True when `sha` is an ancestor of `holder`, or is that commit. */
const containsSha = (sha: string, holder: string): boolean => {
  try { git(repo, 'merge-base', '--is-ancestor', sha, holder); return true; } catch { return false; }
};

/** Shortest unique prefix of at least 7 hex, the shortest close APIs store. */
function abbreviate(sha: string): string {
  for (let n = 7; n < sha.length; n++) {
    const short = sha.slice(0, n);
    try {
      if (git(repo, 'rev-parse', '--verify', '--quiet', `${short}^{commit}`) === sha) return short;
    } catch { /* ambiguous at this length */ }
  }
  throw new Error(`no unique abbreviation of ${sha}`);
}

type SquashOpts = {
  /** Files the task commits. Two, with `partial`, so the squash drops one. */
  files?: number;
  /** Stage the squash, then drop the second file before committing it. */
  partial?: boolean;
  /** Record the squash sha on the task. False leaves it empty. */
  sha?: boolean;
  /** Record the proven source head. Defaults to the same choice as `sha`. */
  heads?: boolean;
  status?: string;
  base?: string;
  integrationMode?: string | null;
};

/** A task whose commit was brought in with `git merge --squash`. */
async function squashed(opts: SquashOpts = {}): Promise<{ id: string; branch: string; path: string; squash: string }> {
  const id = randomUUID();
  const base = opts.base ?? 'main';
  dbApi.createTask(id, 'feature', agent, {
    type: 'code',
    baseBranch: base,
    integrationMode: opts.integrationMode ?? null,
    baseRef: opts.integrationMode ? 'origin/main' : null,
  });
  const info = await createWorktree(id, repo, base);
  dbApi.setTaskWorktree(id, info.path, info.branch, info.base);
  const n = opts.files ?? 1;
  for (let i = 0; i < n; i++) writeFileSync(join(info.path, `f-${id}-${i}`), '2');
  git(info.path, 'add', '.');
  git(info.path, 'commit', '-q', '-m', 'work');
  git(repo, 'merge', '-q', '--squash', info.branch);
  if (opts.partial) git(repo, 'rm', '-q', '-f', '--', `f-${id}-1`);
  git(repo, 'commit', '-q', '-m', 'squash');
  const squash = git(repo, 'rev-parse', 'HEAD');
  const head = git(repo, 'rev-parse', info.branch);
  const recordSha = opts.sha !== false;
  db.prepare(`UPDATE tasks SET status = ?, merged_commit_sha = ?, updated_at = ? WHERE id = ?`)
    .run(opts.status ?? 'DONE', recordSha ? squash : null, LONG_AGO, id);
  if (opts.heads ?? recordSha) {
    db.prepare('UPDATE tasks SET merged_source_heads = ? WHERE id = ?').run(JSON.stringify([head]), id);
  }
  return { id, branch: info.branch, path: info.path, squash };
}

function assertKept(t: { id: string; branch: string; path: string }): void {
  assert.ok(existsSync(join(t.path, '.git')), 'worktree kept');
  assert.ok(branchExists(t.branch), 'branch kept');
  assert.equal(dbApi.getTask(t.id)?.worktree_path, t.path);
  assert.equal(dbApi.getTask(t.id)?.branch_name, t.branch);
}

function assertReclaimed(t: { id: string; branch: string; path: string }): void {
  assert.equal(existsSync(t.path), false, 'folder removed');
  assert.equal(branchExists(t.branch), false, 'branch deleted');
  assert.equal(dbApi.getTask(t.id)?.worktree_path, null);
  assert.equal(dbApi.getTask(t.id)?.branch_name, null);
}

/** A DONE merge of `task` that records `sha` and, when given, the proven source head. */
function chainSha(taskId: string, sha: string, head?: string): void {
  const merge = randomUUID();
  dbApi.createTask(merge, 'merge', agent, { type: 'merge', deps: [taskId], baseBranch: 'main' });
  db.prepare(`UPDATE tasks SET status = 'DONE', merged_commit_sha = ?, merged_source_heads = ?, updated_at = ? WHERE id = ?`)
    .run(sha, head ? JSON.stringify([head]) : null, LONG_AGO, merge);
}

test('a clean squash recorded on the task is reclaimed', async () => {
  const t = await squashed();
  await reconcileStaleWorktrees();
  assertReclaimed(t);
});

test('a commit added after the squash keeps the worktree and the branch', async () => {
  const t = await squashed();
  writeFileSync(join(t.path, `late-${t.id}`), '3');
  git(t.path, 'add', '.');
  git(t.path, 'commit', '-q', '-m', 'after the squash');
  await reconcileStaleWorktrees();
  assertKept(t);
});

test('an empty commit on the feature history after the squash keeps the worktree and the branch', async () => {
  const t = await squashed();
  git(t.path, 'commit', '-q', '--allow-empty', '-m', 'empty after the squash');
  const tip = git(repo, 'rev-parse', t.branch);
  assert.notEqual(tip, t.squash);
  assert.equal(git(repo, 'rev-parse', `${tip}^{tree}`), git(repo, 'rev-parse', `${tip}^^{tree}`));
  // The squash lives on the base. It is not an ancestor of this tip.
  assert.equal(containsSha(t.squash, tip), false);
  await reconcileStaleWorktrees();
  assertKept(t);
  assert.equal(git(repo, 'rev-parse', t.branch), tip, 'the empty commit stays on the branch');
});

test('an empty commit on the branch keeps it when HEAD is still the squashed work', async () => {
  const t = await squashed();
  git(t.path, 'commit', '-q', '--allow-empty', '-m', 'empty after the squash');
  const tip = git(repo, 'rev-parse', t.branch);
  git(t.path, 'checkout', '-q', '--detach', 'HEAD^');
  const head = git(t.path, 'rev-parse', 'HEAD');
  assert.notEqual(head, tip);
  assert.equal(git(repo, 'rev-parse', `${tip}^{tree}`), git(repo, 'rev-parse', `${head}^{tree}`));
  assert.equal(containsSha(t.squash, tip), false);
  await reconcileStaleWorktrees();
  assertKept(t);
  assert.equal(git(repo, 'rev-parse', t.branch), tip, 'the empty commit stays on the branch');
});

test('a squash that dropped part of the change is kept', async () => {
  const t = await squashed({ files: 2, partial: true });
  await reconcileStaleWorktrees();
  assertKept(t);
});

test('a task with no merged commit sha is kept', async () => {
  const t = await squashed({ sha: false });
  await reconcileStaleWorktrees();
  assertKept(t);
});

test('a blocked task is never touched, even when its squash is clean', async () => {
  const t = await squashed({ status: 'BLOCKED' });
  await reconcileStaleWorktrees();
  assertKept(t);
  assert.equal(dbApi.getTask(t.id)?.status, 'BLOCKED');
});

test('a detached HEAD whose branch still holds a commit keeps the worktree and the branch', async () => {
  const t = await squashed();
  writeFileSync(join(t.path, `later-${t.id}`), 'later');
  git(t.path, 'add', '.');
  git(t.path, 'commit', '-q', '-m', 'after the squash');
  git(t.path, 'checkout', '-q', '--detach', t.squash);
  await reconcileStaleWorktrees();
  assertKept(t);
});

test('a squash recorded on the chain, not on the task, is reclaimed', async () => {
  const t = await squashed({ sha: false });
  chainSha(t.id, t.squash, git(repo, 'rev-parse', t.branch));
  await reconcileStaleWorktrees();
  assertReclaimed(t);
});

test('a detached branch is deleted when only the chain recorded the squash', async () => {
  const t = await squashed({ sha: false });
  chainSha(t.id, t.squash, git(repo, 'rev-parse', t.branch));
  git(repo, 'worktree', 'remove', '--force', t.path);
  dbApi.detachTaskWorktree(t.id);
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(LONG_AGO, t.id);
  await reconcileStaleWorktrees();
  assert.equal(branchExists(t.branch), false);
  assert.equal(dbApi.getTask(t.id)?.branch_name, null);
});

test("a squash that sits only on the remote target is reclaimed", async () => {
  git(repo, 'branch', 'feat/squash-remote', 'main');
  dbApi.recordIntegration({ repo, branch: 'feat/squash-remote', remote: 'origin', target: 'main', mode: 'pr' });
  const t = await squashed({ base: 'feat/squash-remote', integrationMode: 'pr' });
  const parent = git(repo, 'rev-parse', `${t.squash}^`);
  git(repo, 'update-ref', 'refs/remotes/origin/main', t.squash);
  git(repo, 'reset', '-q', '--hard', parent);
  await reconcileStaleWorktrees();
  assertReclaimed(t);
  assert.ok(branchExists('feat/squash-remote'), 'the integration branch itself stays');
});

/** Columns of `tasks`, so a build from before the source-head column still runs. */
function taskColumns(): string[] {
  return (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name);
}

test('a non-empty round trip after the squash keeps the worktree and the branch', async () => {
  const t = await squashed();
  const integrated = git(repo, 'rev-parse', t.branch);
  if (taskColumns().includes('merged_source_heads')) {
    db.prepare('UPDATE tasks SET merged_source_heads = ? WHERE id = ?').run(JSON.stringify([integrated]), t.id);
  }
  writeFileSync(join(t.path, `round-${t.id}`), 'added');
  git(t.path, 'add', '.');
  git(t.path, 'commit', '-q', '-m', 'add after the squash');
  git(t.path, 'rm', '-q', `round-${t.id}`);
  git(t.path, 'commit', '-q', '-m', 'remove after the squash');
  const tip = git(repo, 'rev-parse', t.branch);
  assert.notEqual(tip, integrated);
  assert.equal(git(repo, 'rev-parse', `${tip}^{tree}`), git(repo, 'rev-parse', `${integrated}^{tree}`));
  // Two real commits: the tip's tree is not its parent's, so the empty-commit rule does not apply.
  assert.notEqual(git(repo, 'rev-parse', `${tip}^{tree}`), git(repo, 'rev-parse', `${tip}^^{tree}`));
  await reconcileStaleWorktrees();
  assertKept(t);
});

test('a squash whose tip is the recorded source head is reclaimed', async () => {
  const t = await squashed();
  assert.ok(taskColumns().includes('merged_source_heads'), 'the task stores the proven source head');
  const head = git(repo, 'rev-parse', t.branch);
  assert.equal(git(t.path, 'rev-parse', 'HEAD'), head);
  db.prepare('UPDATE tasks SET merged_source_heads = ? WHERE id = ?').run(JSON.stringify([head]), t.id);
  await reconcileStaleWorktrees();
  assertReclaimed(t);
});

test('a squash with no recorded source head keeps the worktree and the branch', async () => {
  const t = await squashed();
  if (taskColumns().includes('merged_source_heads')) {
    db.prepare('UPDATE tasks SET merged_source_heads = NULL WHERE id = ?').run(t.id);
  }
  await reconcileStaleWorktrees();
  assertKept(t);
});

test('git without merge-tree --write-tree keeps the worktree and logs the requirement once', async () => {
  const gate = await import('./code-gate.js') as {
    injectMergeTreeWriteTreeSupport?: (supported: boolean | null) => void;
  };
  assert.equal(typeof gate.injectMergeTreeWriteTreeSupport, 'function');
  const a = await squashed();
  const b = await squashed();
  assert.ok(taskColumns().includes('merged_source_heads'));
  for (const t of [a, b]) {
    db.prepare('UPDATE tasks SET merged_source_heads = ? WHERE id = ?')
      .run(JSON.stringify([git(repo, 'rev-parse', t.branch)]), t.id);
  }
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
    orig(...args);
  };
  gate.injectMergeTreeWriteTreeSupport!(false);
  try {
    await reconcileStaleWorktrees();
    await reconcileStaleWorktrees();
    assertKept(a);
    assertKept(b);
    const hits = warnings.filter((line) => line.includes('squash proof needs git ≥ 2.38'));
    assert.equal(hits.length, 1);
  } finally {
    console.warn = orig;
    gate.injectMergeTreeWriteTreeSupport!(null);
  }
});

test('an abbreviated sha in neither the base nor the remote target keeps the worktree and the branch', async () => {
  git(repo, 'branch', 'feat/abbrev-unheld', 'main');
  dbApi.recordIntegration({ repo, branch: 'feat/abbrev-unheld', remote: 'origin', target: 'main', mode: 'pr' });
  const t = await squashed({ base: 'feat/abbrev-unheld', integrationMode: 'pr' });
  const parent = git(repo, 'rev-parse', `${t.squash}^`);
  const abbrev = abbreviate(t.squash);
  assert.ok(abbrev.length < t.squash.length);
  db.prepare('UPDATE tasks SET merged_commit_sha = ? WHERE id = ?').run(abbrev, t.id);
  // The squash object stays reachable by its short id, and nowhere else.
  git(repo, 'update-ref', 'refs/remotes/origin/main', parent);
  git(repo, 'reset', '-q', '--hard', parent);
  assert.equal(containsSha(t.squash, 'feat/abbrev-unheld'), false, 'base does not contain the sha');
  assert.equal(containsSha(t.squash, 'HEAD'), false, 'HEAD does not contain the sha');
  assert.equal(containsSha(t.squash, 'refs/remotes/origin/main'), false, 'remote target does not contain the sha');
  await reconcileStaleWorktrees();
  assertKept(t);
});
