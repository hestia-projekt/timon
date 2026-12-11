/**
 * Recording the source heads of an accepted squash, on every close that can
 * do it. Each assertion reads `merged_source_heads` and fails when the call
 * that writes it is removed. The column is never set by SQL except in the
 * catch-up fixture, which starts from a row closed before any head was stored.
 * The garbage collector is then run on what the route recorded.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import express from 'express';
import { db, dbApi } from './db.js';
import { bus } from './bus.js';
import { watchMissionComplete } from './dispatcher.js';
import { agentDir } from './paths.js';
import { createWorktree, type WorktreeInfo } from './worktree.js';
import { forceRemoveTestWorktree } from './worktree-fixture.js';
import { reconcileStaleWorktrees } from './worktree-gc.js';
import { registerRoutes } from './plugins-bundled/kanban/routes.js';
import { registerRoutes as registerCodeRoutes } from './plugins-bundled/kanban-code/routes.js';
import { createDaemonAuthMiddleware } from './plugins-bundled/http/auth.js';
await import('../tests/helpers/claude-provider.js');

const app = express();
app.use((_req, res, next) => { res.setHeader('connection', 'close'); next(); });
app.use(express.json());
app.use(createDaemonAuthMiddleware({ token: 'heads-test', required: true }));
registerRoutes(app);
registerCodeRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const LONG_AGO = Date.now() - 24 * 3600_000;

async function call(method: string, path: string, body: unknown): Promise<{ status: number; json: { error?: string; code?: string } }> {
  const r = await fetch(`${api}${path}`, {
    method,
    headers: { 'content-type': 'application/json', Authorization: 'Bearer heads-test' },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() as { error?: string; code?: string } };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function mkAgent(name: string, cwd: string): void {
  mkdirSync(agentDir(name), { recursive: true });
  writeFileSync(join(agentDir(name), 'config.json'), JSON.stringify({ cwd, role: 'coder' }));
  writeFileSync(join(agentDir(name), 'system-prompt.md'), 'Test');
}

function storedHeads(id: string): string[] | null {
  const raw = dbApi.getTask(id)?.merged_source_heads;
  if (raw == null || raw === '') return null;
  return JSON.parse(raw) as string[];
}

type Landed = {
  repo: string;
  codeId: string;
  mergeId: string;
  squash: string;
  featureHead: string;
  branch: string;
  path: string | null;
  info: WorktreeInfo | null;
};

/** A code task whose branch was squash-merged onto `main`, and the merge task that proves it. */
async function landedSquash(opts: { partial?: boolean; worktree?: boolean } = {}): Promise<Landed> {
  const repo = join(process.env.TIMON_HOME!, `repo-${randomUUID()}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'config', 'user.name', 'T');
  const token = randomUUID();
  writeFileSync(join(repo, 'a.txt'), `base ${token}\n`);
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', `base ${token}`);

  const agent = `squash-${randomUUID().slice(0, 8)}`;
  mkAgent(agent, repo);
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'feature', agent, { type: 'code', baseBranch: 'main' });

  let branch: string;
  let path: string | null = null;
  let info: WorktreeInfo | null = null;
  const files = opts.partial ? 2 : 1;
  if (opts.worktree) {
    info = await createWorktree(codeId, repo, 'main');
    path = info.path;
    branch = info.branch;
    dbApi.setTaskWorktree(codeId, info.path, info.branch, info.base);
    for (let i = 0; i < files; i++) writeFileSync(join(info.path, `f-${token}-${i}`), `work ${token} ${i}\n`);
    git(info.path, 'add', '.');
    git(info.path, 'commit', '-q', '-m', `work ${token}`);
  } else {
    branch = `feature-${token.slice(0, 8)}`;
    git(repo, 'checkout', '-q', '-b', branch);
    for (let i = 0; i < files; i++) writeFileSync(join(repo, `f-${token}-${i}`), `work ${token} ${i}\n`);
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', `work ${token}`);
    git(repo, 'checkout', '-q', 'main');
    db.prepare(`UPDATE tasks SET branch_name = ? WHERE id = ?`).run(branch, codeId);
  }
  const featureHead = git(repo, 'rev-parse', branch);
  git(repo, 'merge', '-q', '--squash', branch);
  if (opts.partial) git(repo, 'rm', '-q', '-f', '--', `f-${token}-1`);
  git(repo, 'commit', '-q', '-m', `squash ${token}`);
  const squash = git(repo, 'rev-parse', 'HEAD');
  // SQL, not updateTaskStatus: a DONE code task must not spawn a review that still claims the worktree.
  db.prepare(`UPDATE tasks SET status = 'DONE', updated_at = ? WHERE id = ?`).run(LONG_AGO, codeId);

  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge feature', agent, { type: 'merge', deps: [codeId], baseBranch: 'main' });
  return { repo, codeId, mergeId, squash, featureHead, branch, path, info };
}

function branchExists(repo: string, branch: string): boolean {
  try { git(repo, 'rev-parse', '--verify', '--quiet', branch); return true; } catch { return false; }
}

async function cleanup(landed: Landed): Promise<void> {
  if (landed.info && existsSync(landed.info.path)) await forceRemoveTestWorktree(landed.info);
}

test('mark-merged of a clean squash records the heads and the collector reclaims the worktree', async () => {
  const landed = await landedSquash({ worktree: true });
  try {
    db.prepare(`UPDATE tasks SET status = 'BLOCKED' WHERE id = ?`).run(landed.mergeId);
    const r = await call('POST', `/api/tasks/${landed.mergeId}/mark-merged`, { sha: landed.squash });
    assert.equal(r.status, 200, r.json.error);
    const merge = dbApi.getTask(landed.mergeId)!;
    assert.equal(merge.status, 'DONE');
    assert.deepEqual(storedHeads(landed.mergeId), [landed.featureHead]);
    await reconcileStaleWorktrees();
    assert.equal(existsSync(landed.path!), false, 'worktree removed');
    assert.equal(branchExists(landed.repo, landed.branch), false, 'branch deleted');
    assert.equal(dbApi.getTask(landed.codeId)?.worktree_path, null);
  } finally {
    await cleanup(landed);
  }
});

test('mark-merged of an improper squash closes and records nothing, so the worktree stays', async () => {
  const landed = await landedSquash({ worktree: true, partial: true });
  try {
    db.prepare(`UPDATE tasks SET status = 'BLOCKED' WHERE id = ?`).run(landed.mergeId);
    const r = await call('POST', `/api/tasks/${landed.mergeId}/mark-merged`, { sha: landed.squash });
    assert.equal(r.status, 200, r.json.error);
    assert.equal(dbApi.getTask(landed.mergeId)?.status, 'DONE');
    assert.equal(storedHeads(landed.mergeId), null);
    await reconcileStaleWorktrees();
    assert.equal(existsSync(join(landed.path!, '.git')), true, 'worktree kept');
    assert.equal(branchExists(landed.repo, landed.branch), true, 'branch kept');
    assert.equal(dbApi.getTask(landed.codeId)?.worktree_path, landed.path);
  } finally {
    await cleanup(landed);
  }
});

test('posting the same sha again records the heads of a task already closed without them', async () => {
  const landed = await landedSquash();
  db.prepare(`UPDATE tasks SET status = 'DONE', merged_commit_sha = ?, merged_source_heads = NULL, done_comment = ? WHERE id = ?`)
    .run(landed.squash, 'kept report', landed.mergeId);
  const r = await call('POST', `/api/tasks/${landed.mergeId}/merged-sha`, { sha: landed.squash });
  assert.equal(r.status, 200, r.json.error);
  const merge = dbApi.getTask(landed.mergeId)!;
  assert.equal(merge.status, 'DONE');
  assert.equal(merge.done_comment, 'kept report');
  assert.deepEqual(storedHeads(landed.mergeId), [landed.featureHead]);
});

test('PUT DONE records the proven squash head', async () => {
  const landed = await landedSquash();
  const r = await call('PUT', `/api/tasks/${landed.mergeId}`, {
    status: 'DONE', merged_commit_sha: landed.squash, done_comment: 'merged',
  });
  assert.equal(r.status, 200, r.json.error);
  assert.equal(dbApi.getTask(landed.mergeId)?.status, 'DONE');
  // Removing recordAcceptedSquashHeads from the PUT leaves this null.
  assert.deepEqual(storedHeads(landed.mergeId), [landed.featureHead]);
});

test('the dispatcher close records the proven squash head', async () => {
  const row = await landedSquash();
  dbApi.updateTaskStatus(row.mergeId, 'IN_PROGRESS', { doneComment: `merged at ${row.squash}` });
  const stop = watchMissionComplete();
  try {
    const missionId = randomUUID();
    dbApi.createMission(missionId, dbApi.getTask(row.mergeId)!.agent_name, 'merge feature');
    dbApi.assignTaskMission(row.mergeId, missionId);
    bus.publish({ kind: 'mission_complete', missionId, status: 'completed', exitCode: 0 });
    const after = dbApi.getTask(row.mergeId)!;
    assert.equal(after.status, 'DONE', after.blocked_reason ?? '');
    // Removing recordAcceptedSquashHeads from autoCloseTask leaves this null.
    assert.deepEqual(storedHeads(row.mergeId), [row.featureHead]);
  } finally {
    stop();
  }
});

test('closing a proven squash records the heads and the collector reclaims the worktree', async () => {
  const landed = await landedSquash({ worktree: true });
  try {
    const r = await call('POST', '/api/tasks/close', {
      id: landed.mergeId, outcome: 'done', comment: 'merged', merged_sha: landed.squash,
    });
    assert.equal(r.status, 200, r.json.error);
    assert.equal(dbApi.getTask(landed.mergeId)?.status, 'DONE');
    // The route wrote the column. This test never updates merged_source_heads.
    assert.deepEqual(storedHeads(landed.mergeId), [landed.featureHead]);
    await reconcileStaleWorktrees();
    assert.equal(existsSync(landed.path!), false, 'worktree removed');
    assert.equal(branchExists(landed.repo, landed.branch), false, 'branch deleted');
  } finally {
    await cleanup(landed);
  }
});
