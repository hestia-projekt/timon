/**
 * Garbage collector of the task worktrees and branches.
 *
 * ## Why
 *
 * `disposeWorktree()` has existed since the beginning, but NOTHING in the orchestrator
 * calls it: it relies on the merger agent, supposed to think of it at the end of the task.
 * When it forgets, when the chain breaks before the merge, or when the task is
 * closed by hand, the worktree and its branch remain — forever. Observed
 * on 2026-08-05: 9 leftover worktrees and 11 leftover branches, all on tasks
 * DONE for weeks.
 *
 * That is not fixed by reminding the agent to clean up (it was already written
 * in the skill, it was not enough) but by declaring the invariant and
 * reconciling it: a finished task whose work is integrated no longer has a
 * worktree.
 *
 * ## The absolute guard
 *
 * A branch is deleted only once its work is in the base, or in the fetched
 * copy of that base. Ancestry is the first proof. A squash has none: the
 * merge sha recorded on the task or its chain must itself sit in that base,
 * and `commitCarriesSquash` (the close guard's tree proof, not a second one)
 * must show that the sha is exactly the worktree's HEAD — or the branch tip,
 * once the folder is gone. A git error or a timeout keeps the work. The other
 * guards are unchanged: a task that is not DONE, one still inside the grace,
 * and a branch a task that is not DONE still names. A lingering worktree
 * costs a few MB; deleted work does not come back.
 */
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig } from './agent.js';
import { commitCarriesSquash } from './code-gate.js';
import { dbApi, type TaskRow } from './db.js';
import { settingBool, settingInt } from './settings.js';
import { WORKTREES_ROOT, disposeWorktree } from './worktree.js';
import { classifyOrphan, isWithinGrace } from './worktree-gc-guards.js';
import { purgeShell, sweepShells } from './worktree-shell.js';
import { execFileHost } from './host/index.js';

const exec = execFileHost;

/** Is the work of `branch` already contained in `base`?
 *  `merge-base --is-ancestor` exits 0 if so. A git error counts as no: an
 *  orphan has no merge sha to prove any other way, and a failure must not
 *  delete it. Task branches go through {@link taskLanded} instead. */
async function isMergedInto(repo: string, branch: string, base: string): Promise<boolean> {
  try {
    await exec('git', ['-C', repo, 'merge-base', '--is-ancestor', branch, base], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** A branch may have been integrated into its original base, or into the
 *  repo's current branch (common case: base `dev`, everything ends up on `main`).
 *  Both are tested before concluding it is not. */
async function isIntegrated(repo: string, branch: string, base: string | null): Promise<boolean> {
  try {
    await exec('git', ['-C', repo, 'rev-parse', '--verify', branch], { timeout: 5000 });
  } catch {
    return true; // branch already gone: nothing left to protect
  }
  if (base && (await isMergedInto(repo, branch, base))) return true;
  return isMergedInto(repo, branch, 'HEAD');
}

/** Main repo a worktree is attached to, read from the worktree
 *  itself: it is the only reliable source for an orphaned folder of which
 *  no task says any more which project it comes from. */
async function sourceRepoOf(worktreePath: string): Promise<string | null> {
  try {
    const r = await exec(
      'git',
      ['-C', worktreePath, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { timeout: 5000 },
    );
    const gitDir = r.stdout.trim();
    return gitDir ? dirname(gitDir) : null;
  } catch {
    return null;
  }
}

/** `loadConfig` reads an on-disk JSON: a corrupted file must not make
 *  the whole cleanup pass fail. */
function repoOfAgent(agentName: string): string | null {
  try {
    const cwd = loadConfig(agentName).cwd;
    return cwd && existsSync(cwd) ? cwd : null;
  } catch {
    return null;
  }
}

type Probe = 'yes' | 'no' | 'unknown';

/** `unknown` on any exit other than 0 or 1, and on a timeout: fail closed. */
async function ancestry(repo: string, ancestor: string, descendant: string): Promise<Probe> {
  try {
    await exec('git', ['-C', repo, 'merge-base', '--is-ancestor', '--end-of-options', ancestor, descendant], { timeout: 5000 });
    return 'yes';
  } catch (err) {
    const e = err as { code?: number; timedOut?: boolean };
    return e.timedOut || e.code !== 1 ? 'unknown' : 'no';
  }
}

/** A ref git does not have is `missing`. A timeout or any other failure is `error`. */
async function resolveRef(repo: string, ref: string): Promise<{ sha: string } | { missing: true } | { error: true }> {
  try {
    const r = await exec(
      'git',
      ['-C', repo, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
      { timeout: 5000 },
    );
    const sha = r.stdout.trim().toLowerCase();
    return /^[0-9a-f]{40}$/.test(sha) ? { sha } : { missing: true };
  } catch (err) {
    const e = err as { code?: number; timedOut?: boolean };
    return !e.timedOut && e.code === 1 ? { missing: true } : { error: true };
  }
}

/** Is `tip` an ancestor of one of `holders`? A holder git does not know is skipped. */
async function contained(repo: string, tip: string, holders: readonly string[]): Promise<Probe> {
  let unknown = false;
  const seen = new Set<string>();
  for (const holder of holders) {
    const resolved = await resolveRef(repo, holder);
    if ('error' in resolved) return 'unknown';
    if ('missing' in resolved || seen.has(resolved.sha)) continue;
    seen.add(resolved.sha);
    if (tip === resolved.sha) return 'yes';
    const answer = await ancestry(repo, tip, resolved.sha);
    if (answer === 'yes') return 'yes';
    if (answer === 'unknown') unknown = true;
  }
  return unknown ? 'unknown' : 'no';
}

/** Branch name of a remote-tracking ref (`origin/main`, or `origin/feature/main`), ignoring `HEAD`. */
function remoteBranch(ref: string): string | null {
  const prefix = 'refs/remotes/';
  if (!ref.startsWith(prefix)) return null;
  const rest = ref.slice(prefix.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const branch = rest.slice(slash + 1);
  return branch && branch !== 'HEAD' ? branch : null;
}

/** Remote-tracking copies of `base`. `error` when git could not list them. */
async function remoteCopies(repo: string, base: string | null): Promise<string[] | 'error'> {
  if (!base || base.startsWith('-')) return [];
  try {
    const r = await exec('git', ['-C', repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes'], { timeout: 5000 });
    return r.stdout.split(/\r?\n/).map((line) => line.trim()).filter((ref) => remoteBranch(ref) === base);
  } catch {
    return 'error';
  }
}

/** The merge shas of `task` and of its code → review → merge chain. Null when the database could not be read. */
function chainShas(task: TaskRow): string[] | null {
  try {
    const shas = new Set<string>();
    const take = (row: TaskRow | undefined) => {
      const sha = row?.merged_commit_sha?.trim();
      if (sha) shas.add(sha);
    };
    take(task);
    for (const member of dbApi.listVerificationChain(task.verification_root_id ?? task.id)) take(member);
    return [...shas];
  } catch {
    return null;
  }
}

/**
 * Where a recorded sha has to sit before it may prove a squash: the task's
 * base, or a fetched copy of that base. With no base, the repository's HEAD.
 * `unknown` when git could not say — that is not a landing.
 */
async function shaLanded(repo: string, sha: string, base: string | null): Promise<Probe> {
  const local = await contained(repo, sha, base ? [base] : ['HEAD']);
  if (local !== 'no') return local;
  const remotes = await remoteCopies(repo, base);
  if (remotes === 'error') return 'unknown';
  if (remotes.length === 0) return 'no';
  return contained(repo, sha, remotes);
}

/** The worktree's real HEAD, or the branch tip when the folder is gone.
 *  `gone`: nothing left on disk. `null`: git could not say, so keep it. */
async function tipOf(repo: string, task: TaskRow): Promise<string | 'gone' | null> {
  if (task.worktree_path && existsSync(task.worktree_path)) {
    const head = await resolveRef(task.worktree_path, 'HEAD');
    return 'sha' in head ? head.sha : null;
  }
  if (!task.branch_name) return 'gone';
  const tip = await resolveRef(repo, `refs/heads/${task.branch_name}`);
  if ('sha' in tip) return tip.sha;
  return 'missing' in tip ? 'gone' : null;
}

/**
 * May the GC drop this task's worktree and branch?
 *
 * Ancestry of the real HEAD (the branch tip, once the folder is gone) into
 * the base, the repository's HEAD, or a recorded merge sha. When that answers
 * no, a sha that itself sits in the base or its fetched copy can still be a
 * squash of that HEAD: the close guard's tree proof, fail closed.
 */
async function taskLanded(repo: string, task: TaskRow): Promise<boolean> {
  try {
    const tip = await tipOf(repo, task);
    if (tip === 'gone') return true;
    if (tip === null) return false;

    const inBase = await contained(repo, tip, [...(task.base_branch ? [task.base_branch] : []), 'HEAD']);
    if (inBase === 'yes') return true;
    if (inBase === 'unknown') return false;

    const shas = chainShas(task);
    if (!shas || shas.length === 0) return false;
    const inSha = await contained(repo, tip, shas);
    if (inSha === 'yes') return true;
    if (inSha === 'unknown') return false;

    for (const sha of shas) {
      const landed = await shaLanded(repo, sha, task.base_branch);
      if (landed === 'unknown') return false;
      if (landed !== 'yes') continue;
      if (commitCarriesSquash(repo, [tip], sha)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await exec('git', ['-C', repo, 'rev-parse', '--verify', branch], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

type Outcome = { disposed: number; kept: number };

/** Worktrees of DONE tasks whose work is integrated.
 *
 *  The same worktree is shared by the whole code→review→merge chain (the
 *  descendants inherit the parent's worktree through the deps): without
 *  deduplication it would be "disposed" once per task, which would inflate the
 *  count by a factor of 3 and log the same deletion three times. */
async function collectFromTasks(graceMs: number, now: number): Promise<Outcome> {
  const out: Outcome = { disposed: 0, kept: 0 };
  const seen = new Set<string>();

  for (const task of dbApi.listTasks()) {
    if (!task.worktree_path || !task.branch_name) continue;
    // BLOCKED is NOT terminal: its worktree carries work to resume.
    if (task.status !== 'DONE') continue;
    // A freshly closed task is still in the hands of the merger and of the doc
    // task that follows it; the ground is not pulled from under its feet.
    if (now - task.updated_at < graceMs) continue;

    const repo = repoOfAgent(task.agent_name);
    if (!repo) continue;

    // A recorded sha is not proof by itself: the worktree's HEAD has to be
    // inside it, or the sha has to be a squash of that HEAD and sit in the base.
    const integrated = await taskLanded(repo, task);

    if (!integrated) {
      out.kept += 1;
      continue;
    }

    // The database reference is cleaned in every case: it is what
    // makes the task reappear as a candidate on each pass.
    const first = !seen.has(task.worktree_path);
    seen.add(task.worktree_path);
    // Only count what really existed: the database keeps pointers
    // to worktrees unmounted long ago, counting them would
    // announce hundreds of imaginary deletions.
    const existed = existsSync(task.worktree_path) || (await branchExists(repo, task.branch_name));

    try {
      if (first) {
        await disposeWorktree(
          {
            taskId: task.id,
            path: task.worktree_path,
            branch: task.branch_name,
            base: task.base_branch ?? 'HEAD',
            sourceRepo: repo,
          },
          true,
        );
        if (existed) {
          out.disposed += 1;
          console.log(`[worktree-gc] disposed ${task.branch_name} (task ${task.id.slice(0, 8)} DONE, merged)`);
        }
      }
      dbApi.clearTaskWorktree(task.id);
    } catch (err) {
      console.warn(`[worktree-gc] failed on ${task.branch_name}: ${(err as Error).message}`);
    }
  }
  return out;
}

/** Branches of tasks whose worktree was detached (TIM-0113): the folder is
 *  gone and `worktree_path` is NULL, but `branch_name` still names a branch
 *  holding the task's commits. `collectFromTasks` starts from the folder and
 *  never sees them, and `collectOrphans` lists the disk, where nothing is
 *  left: without this pass the branch outlives the merge indefinitely.
 *
 *  Same absolute guard as the attached case (integration proven by the merge
 *  sha or by git), plus one more: a branch still named by a task that is not
 *  DONE is never touched. A fresh branch has no commit of its own, so git
 *  calls it "merged" — that is how a live task lost its worktree on
 *  2026-09-20. */
async function collectDetachedBranches(graceMs: number, now: number): Promise<Outcome> {
  const out: Outcome = { disposed: 0, kept: 0 };
  const tasks = dbApi.listTasks();
  const claimed = new Set(
    tasks.filter((t) => t.status !== 'DONE' && t.branch_name).map((t) => t.branch_name),
  );
  const seen = new Set<string>();

  for (const task of tasks) {
    if (task.worktree_path || !task.branch_name) continue;
    if (task.status !== 'DONE') continue;
    if (now - task.updated_at < graceMs) continue;
    if (claimed.has(task.branch_name)) continue;

    const repo = repoOfAgent(task.agent_name);
    if (!repo) continue;

    const integrated = await taskLanded(repo, task);
    if (!integrated) {
      out.kept += 1;
      continue;
    }

    const key = `${repo}\0${task.branch_name}`;
    const first = !seen.has(key);
    seen.add(key);
    try {
      if (first && (await branchExists(repo, task.branch_name))) {
        await exec('git', ['-C', repo, 'branch', '-D', task.branch_name], { timeout: 5_000 });
        out.disposed += 1;
        console.log(`[worktree-gc] deleted detached branch ${task.branch_name} (task ${task.id.slice(0, 8)} DONE, integrated)`);
      }
      dbApi.clearTaskWorktree(task.id);
    } catch (err) {
      // Typically the branch is checked out elsewhere: git refuses, the next
      // pass will retry.
      console.warn(`[worktree-gc] failed on detached branch ${task.branch_name}: ${(err as Error).message}`);
    }
  }
  return out;
}

/** Folders of `~/.timon/worktrees/` no task talks about any more — task
 *  deleted from the database, or worktree recreated under another path. The DB cannot
 *  see them: the disk has to be listed. */
async function collectOrphans(known: Set<string>, graceMs: number, now: number): Promise<Outcome> {
  const out: Outcome = { disposed: 0, kept: 0 };
  if (!existsSync(WORKTREES_ROOT)) return out;

  for (const entry of readdirSync(WORKTREES_ROOT)) {
    const path = join(WORKTREES_ROOT, entry);
    // The folder carries its task's id: a task in the database is enough to
    // claim it, even if its worktree_path column is not written yet.
    const verdict = classifyOrphan({
      isKnownPath: known.has(path),
      taskExists: Boolean(dbApi.getTask(entry)),
      withinGrace: isWithinGrace(path, graceMs, now),
    });
    if (verdict === 'skip') continue;
    if (verdict === 'grace') {
      out.kept += 1;
      continue;
    }

    const repo = await sourceRepoOf(path);
    if (!repo) {
      // No link left with git: the content can no longer be committed nor
      // recovered by git, only an ignored leftover may remain.
      purgeShell(WORKTREES_ROOT, path, graceMs, now);
      continue;
    }

    const branch = `timon/task/${entry}`;
    if (!(await isIntegrated(repo, branch, null))) {
      out.kept += 1;
      continue;
    }
    try {
      await disposeWorktree({ taskId: entry, path, branch, base: 'HEAD', sourceRepo: repo }, true);
      out.disposed += 1;
      console.log(`[worktree-gc] disposed orphan ${entry.slice(0, 8)} (no task in the database)`);
    } catch (err) {
      console.warn(`[worktree-gc] failed on orphan ${entry.slice(0, 8)}: ${(err as Error).message}`);
    }
  }
  return out;
}

/**
 * Reconciliation rule: "a DONE task whose work is integrated no longer has
 * a worktree or a branch".
 *
 * Idempotent and silent when there is nothing to do, as
 * `reconcile.ts` requires.
 */
export async function reconcileStaleWorktrees(): Promise<void> {
  if (!settingBool('TIMON_WORKTREE_GC_ENABLED')) return;

  const graceMs = Math.max(0, settingInt('TIMON_WORKTREE_GC_GRACE_MIN')) * 60_000;
  const now = Date.now();

  const known = new Set(
    dbApi.listTasks().map((t) => t.worktree_path).filter((p): p is string => Boolean(p)),
  );

  const fromTasks = await collectFromTasks(graceMs, now);
  const detached = await collectDetachedBranches(graceMs, now);
  const orphans = await collectOrphans(known, graceMs, now);

  // The two passes above start from the database, and a shell is precisely
  // what the database forgot: `clearTaskWorktree` drops the path once the
  // worktree is disposed, and `collectOrphans` skips any folder named after an
  // existing task. So the disk is swept directly, sparing only what a
  // non-DONE task still claims.
  const live = new Set<string>();
  for (const t of dbApi.listTasks()) {
    if (t.status === 'DONE') continue;
    live.add(t.id);
    if (t.worktree_path) live.add(t.worktree_path);
  }
  const shells = sweepShells(WORKTREES_ROOT, graceMs, now, (name, path) => live.has(name) || live.has(path));
  if (shells.purged > 0) {
    console.log(`[worktree-gc] ${shells.purged} worktree shell(s) purged (no .git left, only ignored files)`);
  }

  const disposed = fromTasks.disposed + detached.disposed + orphans.disposed;
  const kept = fromTasks.kept + detached.kept + orphans.kept;
  if (disposed === 0 && kept === 0) return;

  // The kept branches are told once per pass, aggregated: it is a piece of
  // information ("unintegrated work is lying around"), not an alert to repeat
  // line by line every two minutes.
  console.log(
    `[worktree-gc] ${disposed} worktree(s) disposed` +
    (kept > 0 ? `, ${kept} kept — branch not merged, deletion refused` : ''),
  );

  // `worktree prune` removes the entries whose folder disappeared under git.
  // Without it, `git worktree list` keeps ghosts that block a
  // recreation at the same path.
  const repos = new Set<string>();
  for (const t of dbApi.listTasks()) {
    const cwd = repoOfAgent(t.agent_name);
    if (cwd) repos.add(cwd);
  }
  for (const repo of repos) {
    try { await exec('git', ['-C', repo, 'worktree', 'prune'], { timeout: 10_000 }); }
    catch { /* repo unavailable: the next pass will retry */ }
  }
}
