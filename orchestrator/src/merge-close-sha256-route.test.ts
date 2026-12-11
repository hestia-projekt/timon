/**
 * Contract for a repository created with `git init --object-format=sha256`.
 * The normal close (`timon task done --merged-sha`, then the closing write,
 * and `POST /api/tasks/close`) accepts that repository's 64-character commit
 * id and runs the squash proof. A length that is neither an abbreviation
 * (7 to 40) nor a full id (64) is refused before the proof, and the task
 * stays as it was. 41 is the first length a `{7,64}` check would let through;
 * 65 is one past a SHA-256 id.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import express from 'express';
import { db, dbApi, type TaskRow } from './db.js';
import { registerRoutes } from './plugins-bundled/kanban/routes.js';
import { registerRoutes as registerCodeRoutes } from './plugins-bundled/kanban-code/routes.js';
import { createDaemonAuthMiddleware } from './plugins-bundled/http/auth.js';
await import('../tests/helpers/claude-provider.js');

const app = express();
app.use((_req, res, next) => { res.setHeader('connection', 'close'); next(); });
app.use(express.json());
app.use(createDaemonAuthMiddleware({ token: 'sha256-route', required: true }));
registerRoutes(app);
registerCodeRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type ErrorJson = { error?: string; code?: string; task?: { status?: string; merged_commit_sha?: string | null } };

async function call(method: string, path: string, body: unknown): Promise<{ status: number; json: ErrorJson }> {
  const r = await fetch(`${api}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer sha256-route' },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() as ErrorJson };
}

function sha256Available(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'timon-sha256-route-'));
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
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function commitFile(repo: string, name: string, body: string): string {
  writeFileSync(join(repo, name), body);
  git(repo, 'add', name);
  git(repo, 'commit', '-q', '-m', name);
  return git(repo, 'rev-parse', 'HEAD');
}

/** `main` plus two squashed branches. Each squash id is 64 hex characters,
 *  and neither branch head is an ancestor of `main`. */
function sha256Repo(): { repo: string; squashA: string; branchA: string; squashB: string; branchB: string } {
  const repo = join(process.env.TIMON_HOME!, `sha256-route-${randomUUID()}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main', '--object-format=sha256');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'config', 'commit.gpgsign', 'false');
  assert.equal(git(repo, 'rev-parse', '--show-object-format'), 'sha256');
  commitFile(repo, 'base.txt', `base ${randomUUID()}\n`);
  const squash = (branch: string, file: string): string => {
    git(repo, 'checkout', '-q', '-b', branch);
    commitFile(repo, file, `${branch} ${randomUUID()}\n`);
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--squash', branch);
    git(repo, 'commit', '-q', '-m', `squash ${branch}`);
    const sha = git(repo, 'rev-parse', 'HEAD');
    assert.match(sha, /^[0-9a-f]{64}$/);
    assert.throws(() => git(repo, 'merge-base', '--is-ancestor', branch, 'main'));
    return sha;
  };
  return { repo, branchA: 'feature-a', squashA: squash('feature-a', 'a.txt'), branchB: 'feature-b', squashB: squash('feature-b', 'b.txt') };
}

function mergeChain(repo: string, branch: string): TaskRow {
  const codeId = randomUUID();
  dbApi.createTask(codeId, branch, 'witness', { type: 'code', baseBranch: 'main' });
  dbApi.setTaskWorktree(codeId, repo, branch, 'main');
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, `review ${branch}`, 'witness', { type: 'review', deps: [codeId], baseBranch: 'main' });
  dbApi.setTaskWorktree(reviewId, repo, branch, 'main');
  dbApi.setTaskVerificationMeta(reviewId, 1, codeId);
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, `merge ${branch}`, 'witness', { type: 'merge', deps: [reviewId], baseBranch: 'main' });
  dbApi.setTaskWorktree(mergeId, repo, `timon/merge/${mergeId}`, 'main');
  return dbApi.getTask(mergeId)!;
}

test('a SHA-256 squash closes through the normal routes, and 41 or 65 hex is refused', { skip: sha256 ? false : 'this git cannot init a SHA-256 repository' }, async () => {
  const { repo, squashA, branchA, squashB, branchB } = sha256Repo();
  const viaClose = mergeChain(repo, branchA);
  const viaDone = mergeChain(repo, branchB);
  const untouched = () => {
    for (const id of [viaClose.id, viaDone.id]) {
      const task = dbApi.getTask(id)!;
      assert.notEqual(task.status, 'DONE');
      assert.equal(task.merged_commit_sha, null);
    }
  };

  const bad = async (method: string, path: string, body: unknown) => {
    const r = await call(method, path, body);
    assert.equal(r.status, 400, `${method} ${path} ${JSON.stringify(body)} → ${r.status} ${r.json.error}`);
    assert.equal(r.json.code, 'sha_invalid');
    untouched();
  };
  const lengths = [squashA.slice(0, 41), `${squashA}a`];
  assert.equal(lengths[0]!.length, 41);
  assert.equal(lengths[1]!.length, 65);
  for (const sha of lengths) {
    await bad('POST', `/api/tasks/${viaDone.id}/merged-sha`, { sha });
    await bad('POST', '/api/tasks/close', { id: viaClose.id, outcome: 'done', comment: 'merged', merged_sha: sha });
    await bad('PUT', `/api/tasks/${viaClose.id}`, { merged_commit_sha: sha });
    await bad('POST', `/api/tasks/${viaDone.id}/mark-merged`, { sha });
  }
  // Below 7 stays refused: the short form git shows proves nothing.
  await bad('POST', `/api/tasks/${viaDone.id}/merged-sha`, { sha: squashA.slice(0, 6) });

  // `timon task mark-as-done --merged-sha` and MCP `kanban_mark_as_done`.
  const closed = await call('POST', '/api/tasks/close', { id: viaClose.id, outcome: 'done', comment: 'merged', merged_sha: squashA });
  assert.equal(closed.status, 200, closed.json.error);
  assert.equal(closed.json.task?.status, 'DONE');
  assert.equal(closed.json.task?.merged_commit_sha, squashA);
  assert.equal(dbApi.getTask(viaClose.id)!.status, 'DONE');

  // `timon task done --merged-sha`: the sha is recorded, then the task is closed.
  const recorded = await call('POST', `/api/tasks/${viaDone.id}/merged-sha`, { sha: squashB });
  assert.equal(recorded.status, 200, recorded.json.error);
  assert.equal(dbApi.getTask(viaDone.id)!.merged_commit_sha, squashB);
  assert.notEqual(dbApi.getTask(viaDone.id)!.status, 'DONE');
  const done = await call('PUT', `/api/tasks/${viaDone.id}`, { status: 'DONE', done_comment: 'merged' });
  assert.equal(done.status, 200, done.json.error);
  assert.equal(done.json.task?.status, 'DONE');
  assert.equal(dbApi.getTask(viaDone.id)!.merged_commit_sha, squashB);

  // `kanban_update` and the board's mark-merged take the same id.
  const blocked = randomUUID();
  dbApi.createTask(blocked, 'merged outside', 'witness', { type: 'code', baseBranch: 'main' });
  dbApi.setTaskWorktree(blocked, repo, branchB, 'main');
  db.prepare(`UPDATE tasks SET status = 'BLOCKED', blocked_reason = ?, updated_at = ? WHERE id = ?`).run('merged on the forge', Date.now(), blocked);
  const updated = await call('PUT', `/api/tasks/${blocked}`, { merged_commit_sha: squashB });
  assert.equal(updated.status, 200, updated.json.error);
  assert.equal(dbApi.getTask(blocked)!.merged_commit_sha, squashB);
  db.prepare(`UPDATE tasks SET merged_commit_sha = NULL, updated_at = ? WHERE id = ?`).run(Date.now(), blocked);
  const marked = await call('POST', `/api/tasks/${blocked}/mark-merged`, { sha: squashB });
  assert.equal(marked.status, 200, marked.json.error);
  assert.equal(dbApi.getTask(blocked)!.status, 'DONE');
  assert.equal(dbApi.getTask(blocked)!.merged_commit_sha, squashB);
});
