/**
 * The git worktree of a task, created and disposed through one path for the
 * routes (`plugins-bundled/kanban-code`) and the plugin facade
 * (`plugins/worktrees-facade.ts`). The bodies are the routes' own, with
 * `res.status(..).json(..)` turned into a thrown `WorktreeServiceError`.
 */
import { existsSync } from 'node:fs';
import { loadConfig } from './agent.js';
import { parseMergedSourceHeads } from './code-gate.js';
import { dbApi, type TaskRow } from './db.js';
import { liveTaskHolder } from './task-launch-guard.js';
import { taskWorkspaceRefusal } from './task-workspace.js';
import {
  createWorktree, isGitRepo, releaseWorktreeFolder, removeWorktreeGuarded,
  type GuardedRemovalResult, type WorktreeInfo,
} from './worktree.js';

/** `invalid` (400: no cwd, not a repo, bad base), `busy` (409: the task is
 *  running), `failed` (500: git refused). */
export type WorktreeErrorCode = 'invalid' | 'busy' | 'failed';

export class WorktreeServiceError extends Error {
  constructor(readonly code: WorktreeErrorCode, message: string) {
    super(message);
    this.name = 'WorktreeServiceError';
  }
}

/** A base is handed to `git worktree add` as a positional argument: a leading `-` would be read as an option. */
const BASE_REF = /^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,199}$/;

export function worktreeOfTask(task: TaskRow): {
  task_id: string;
  worktree_path: string | null;
  branch_name: string | null;
  base_branch: string | null;
  merged_commit_sha: string | null;
} {
  return {
    task_id: task.id, worktree_path: task.worktree_path, branch_name: task.branch_name,
    base_branch: task.base_branch, merged_commit_sha: task.merged_commit_sha,
  };
}

export async function createTaskWorktree(task: TaskRow, base?: string): Promise<WorktreeInfo> {
  const cfg = loadConfig(task.agent_name);
  const detail = taskWorkspaceRefusal(task, cfg.cwd ?? null);
  if (detail) throw new WorktreeServiceError('invalid', detail);
  if (!cfg.cwd) throw new WorktreeServiceError('invalid', 'agent has no cwd');
  if (!(await isGitRepo(cfg.cwd))) throw new WorktreeServiceError('invalid', `agent cwd is not a git repo: ${cfg.cwd}`);
  if (base !== undefined && !BASE_REF.test(base)) throw new WorktreeServiceError('invalid', `invalid base ref: "${base}"`);
  try {
    const info = await createWorktree(task.id, cfg.cwd, base);
    dbApi.setTaskWorktree(task.id, info.path, info.branch, info.base);
    return info;
  } catch (err) {
    throw new WorktreeServiceError('failed', (err as Error).message);
  }
}

/**
 * Where a task's work must already be before its worktree or branch may go:
 * the merge sha it recorded, its base, or the repository's current branch
 * (base `dev`, everything ends up on `main`).
 */
export function taskHolders(task: TaskRow): string[] {
  return [task.merged_commit_sha, task.base_branch, 'HEAD'].filter((ref): ref is string => Boolean(ref));
}

const MERGED_SHA = /^[0-9a-f]{7,64}$/i;

/**
 * Merge commits the task or its chain recorded. The garbage collector proves
 * a squash against these, once one of them already sits in a holder. A lookup
 * that throws yields none: ancestry stays the only proof, and the task's own
 * sha is still a holder when the caller listed it.
 */
export function chainMergedShas(task: TaskRow): string[] {
  try {
    const chain = dbApi.listVerificationChain(task.verification_root_id ?? task.id);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const row of chain) {
      const sha = row.merged_commit_sha?.trim().toLowerCase() ?? '';
      if (!MERGED_SHA.test(sha) || seen.has(sha)) continue;
      seen.add(sha);
      out.push(sha);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Source heads a squash proof recorded on the task or its chain. The collector
 * reclaims a squash only when the worktree HEAD and the branch tip are exactly
 * one of these. A close from before that record, or a lookup that throws, yields
 * none: the worktree and the branch stay.
 */
export function chainSquashHeads(task: TaskRow): string[] {
  try {
    const chain = dbApi.listVerificationChain(task.verification_root_id ?? task.id);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const row of chain) {
      for (const sha of parseMergedSourceHeads(row.merged_source_heads)) {
        if (seen.has(sha)) continue;
        seen.add(sha);
        out.push(sha);
      }
    }
    return out;
  } catch {
    return [];
  }
}

// Dispatch must not hand a worktree to a new mission while Git is removing it.
const detachingWorktrees = new Set<string>();

export function worktreeIsDetaching(path: string | null): boolean {
  return path !== null && detachingWorktrees.has(path);
}

/**
 * Removes a DONE task's worktree and branch under the guards of
 * `removeWorktreeGuarded`. The task is read again and the folder detached from
 * every task naming it in one transaction, only while all of them are DONE; a
 * refused removal gives it back. Once the branch is gone (or was already),
 * the tasks forget it. Shared by the GC and `timon worktree dispose`.
 */
export async function disposeDoneTaskWorktree(
  task: TaskRow,
  repo: string,
  opts: {
    /** Refs the worktree's HEAD must be in, instead of the task's own holders. */
    holders?: readonly string[];
    gc?: boolean;
  } = {},
): Promise<GuardedRemovalResult> {
  const path = task.worktree_path;
  const branch = task.branch_name;
  if (!path || !branch) return { ok: false, reason: 'the task has no worktree', retry: false };
  let detached: string[] = [];
  const result = await removeWorktreeGuarded({
    path,
    sourceRepo: repo,
    holders: opts.holders ?? taskHolders(task),
    squashShas: chainMergedShas(task),
    sourceHeads: chainSquashHeads(task),
    branch,
    gc: opts.gc,
    claim: () => {
      if (worktreeIsDetaching(path)) return null;
      const fresh = dbApi.getTask(task.id);
      if (!fresh || fresh.status !== 'DONE' || fresh.worktree_path !== path) return null;
      const ids = dbApi.detachDoneTaskWorktree(task.id, path);
      if (!ids) return null;
      detached = ids;
      return () => dbApi.restoreTaskWorktree(ids, path);
    },
    stillClaimed: () => detached.every((id) => dbApi.getTask(id)?.status === 'DONE'),
  });
  if (result.ok && (result.branch === 'deleted' || result.branch === 'absent')) {
    for (const id of detached) dbApi.forgetTaskBranch(id, branch);
  }
  return result;
}

/**
 * Idempotent: a task with no worktree answers `disposed: false`. Only a DONE
 * task's, clean and merged: anything else is refused (`busy`), and detaching
 * the worktree is the gesture that frees a folder while keeping its branch.
 * Git is never asked to force a removal (a `force` from an older caller is
 * dropped before it gets here).
 */
export async function disposeTaskWorktree(task: TaskRow): Promise<{ disposed: boolean }> {
  if (!task.worktree_path || !task.branch_name) return { disposed: false };
  // Folder already gone (removed by hand with git): only the stale reference is
  // left. It needs neither the agent's cwd nor git, and the branch itself is
  // left in the repository in case it still holds unmerged commits (TIM-0113).
  if (!existsSync(task.worktree_path)) {
    dbApi.clearTaskWorktree(task.id);
    return { disposed: true };
  }
  if (task.status !== 'DONE') {
    throw new WorktreeServiceError('busy', `The task is ${task.status}, not DONE: its worktree is kept. Use timon worktree detach ${task.id} to free the folder and keep its branch once the task has stopped.`);
  }
  const cfg = loadConfig(task.agent_name);
  if (!cfg.cwd) throw new WorktreeServiceError('invalid', 'agent has no cwd');
  const result = await disposeDoneTaskWorktree(task, cfg.cwd);
  if (!result.ok) throw new WorktreeServiceError('busy', `The worktree is kept: ${result.reason}.`);
  if (result.branch === 'kept') console.warn(`[worktree] branch ${task.branch_name} kept: ${result.branchReason ?? 'not merged'}`);
  return { disposed: true };
}

/**
 * Detaches a task from its worktree (TIM-0113): the folder goes, the branch and
 * its commits stay, and the next dispatch reattaches to the branch. Unlike
 * {@link disposeTaskWorktree}, which deletes the branch once it is merged,
 * this can keep unmerged commits. Discarding changes requires a blocked task
 * and explicit consent. A running task sharing the folder always keeps it.
 */
export async function detachTaskWorktree(
  task: TaskRow,
  { discard = false, canDetach = () => true }: { discard?: boolean; canDetach?: (owner: TaskRow) => boolean } = {},
): Promise<{ detached: boolean }> {
  const path = task.worktree_path;
  if (!path) return { detached: false };
  if (worktreeIsDetaching(path)) throw new WorktreeServiceError('busy', 'This worktree is already being detached.');
  const check = () => {
    const fresh = dbApi.getTask(task.id);
    if (fresh?.worktree_path !== path) throw new WorktreeServiceError('busy', 'The task no longer uses this worktree.');
    const owners = dbApi.tasksOnWorktree(path);
    if (owners.some((owner) => !canDetach(owner))) {
      throw new WorktreeServiceError('busy', 'This worktree is shared with a task you cannot change.');
    }
    if (owners.some((owner) => owner.status === 'IN_PROGRESS' || liveTaskHolder(owner, path))) {
      throw new WorktreeServiceError('busy', 'A task or mission is running in this worktree. Stop it first.');
    }
    if (discard && (fresh.status !== 'BLOCKED' || owners.some((owner) => owner.status === 'PENDING'))) {
      throw new WorktreeServiceError('busy', 'Only a blocked task may discard uncommitted changes, and no pending task may share its worktree.');
    }
  };
  check();
  detachingWorktrees.add(path);
  try {
    if (existsSync(path)) await releaseWorktreeFolder(path, { discard, check });
    dbApi.detachWorktreeOwners(path);
    return { detached: true };
  } catch (err) {
    if (err instanceof WorktreeServiceError) throw err;
    throw new WorktreeServiceError('failed', (err as Error).message);
  } finally {
    detachingWorktrees.delete(path);
  }
}
