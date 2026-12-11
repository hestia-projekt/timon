/**
 * Worktree manager — management of the git worktrees created by TIMON for the
 * `type=code` tasks (and their review/merge descendants, which inherit the
 * same worktree through the deps).
 *
 * Convention:
 *   - Root: ~/.timon/worktrees/
 *   - One worktree per task: ~/.timon/worktrees/<task-id>/
 *   - Branch: timon/task/<task-id>
 *   - Source branch: HEAD of the agent's repo at creation time
 *     (unless explicitly overridden through the 3rd arg of createWorktree).
 *
 * Lifecycle:
 *   1. The dispatcher detects task.type='code' without worktree_path → createWorktree
 *   2. The builder commits in the branch
 *   3. The reviewer reads it (always in the same worktree, shared through deps)
 *   4. The merger merges the branch into the base + gets the sha → setTaskMergedSha
 *   5. The merger, or the GC later, removes it through removeWorktreeGuarded:
 *      the worktree dir is unmounted and the local branch deleted, once both
 *      are merged. A squash has no ancestry: the close guard's tree proof is
 *      the second way a recorded merge sha shows that the HEAD landed. The DB
 *      events and the sha remain the audit.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { TIMON_HOME } from './paths.js';
import { execFileHost, getHost, linkDirectory } from './host/index.js';
import { execTree } from './host/kill-tree.js';
import { settingNum } from './settings.js';
import { purgeShell, unlinkWorktreeLinks } from './worktree-shell.js';
import { commitCarriesSquash } from './code-gate.js';
import { diskGate, diskGateMessage, type DiskGate } from './disk-gate.js';
import { invalidateGitReads } from './git-read-cache.js';

const exec = execFileHost;

// Derived from TIMON_HOME and not from a hard-coded homedir(): an instance launched with a
// test TIMON_HOME otherwise scanned the REAL worktrees, which its garbage collector
// saw as all orphaned (empty database) and deleted — worktree and branch.
export const WORKTREES_ROOT = join(TIMON_HOME, 'worktrees');

export type WorktreeInfo = {
  taskId: string;
  path: string;
  branch: string;
  base: string;
  sourceRepo: string;
};

/** Share installed dependencies for tracked packages, without installing or replacing anything. */
export async function prepareWorktreeDependencies(repoCwd: string, worktreePath: string): Promise<void> {
  try {
    const root = realpathSync(worktreePath);
    const { stdout } = await exec('git', [
      '-C', worktreePath, 'ls-files', '-z', '--', 'package.json', '**/package.json',
    ], { timeout: 10_000 });
    for (const manifest of new Set(stdout.split('\0').filter(Boolean))) {
      const packageDir = dirname(manifest);
      const source = join(repoCwd, packageDir, 'node_modules');
      const parent = join(worktreePath, packageDir);
      const destination = join(parent, 'node_modules');
      try {
        if (!existsSync(source) || !statSync(source).isDirectory() || !existsSync(parent)) continue;
        // A tracked package path must not redirect writes outside this worktree.
        const inside = relative(root, realpathSync(parent));
        if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) continue;
        // lstat also preserves dangling links and package-specific installations.
        if (lstatSync(destination, { throwIfNoEntry: false })) continue;
        // Only ignored paths can be shared without dirtying the worktree.
        try {
          await exec('git', ['-C', worktreePath, 'check-ignore', '-q', '--', join(packageDir, 'node_modules')], { timeout: 10_000 });
        } catch {
          console.warn(`[worktree] dependencies not shared for ${packageDir}: node_modules is not git-ignored`);
          continue;
        }
        linkDirectory(source, destination);
      } catch (error) {
        console.warn(`[worktree] Could not link dependencies for ${manifest}: ${(error as Error).message}`);
      }
    }
    await linkDeclaredFolders(repoCwd, worktreePath, root);
  } catch (error) {
    console.warn(`[worktree] Could not prepare dependencies: ${(error as Error).message}`);
  }
}

/** Tracked file at a repository's root listing the ignored folders a task worktree shares with the main clone. */
export const WORKTREE_LINKS_FILE = '.worktreelinks';

/**
 * Relative folder paths read from a `.worktreelinks` file: one per line, `#`
 * starts a comment. Absolute paths and paths that climb out of the repository
 * are dropped, since a link there would let a task write outside its project.
 */
export function parseWorktreeLinks(text: string): string[] {
  const paths: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim().replace(/[\\/]+$/, '');
    if (!line || isAbsolute(line) || /^[A-Za-z]:/.test(line)) continue;
    const parts = line.split(/[\\/]+/);
    if (parts.some((part) => part === '..' || part === '.' || part === '')) continue;
    paths.push(join(...parts));
  }
  return [...new Set(paths)];
}

function isInside(root: string, path: string): boolean {
  const inside = relative(root, realpathSync(path));
  return !(isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`));
}

/**
 * Creates the missing parent folders of a declared link (`.claude` for
 * `.claude/skills`: an untracked folder is absent from a fresh worktree), but
 * only inside the worktree and only when git ignores them, since a `git add -A`
 * would otherwise commit the link. Returns false when it refuses.
 */
async function createIgnoredParents(worktreePath: string, root: string, rel: string): Promise<boolean> {
  const parts = dirname(rel).split(sep);
  let depth = parts.length;
  while (depth > 0 && !existsSync(join(worktreePath, ...parts.slice(0, depth)))) depth -= 1;
  // The nearest existing ancestor may be a link: what gets created must stay in this worktree.
  if (!isInside(root, join(worktreePath, ...parts.slice(0, depth)))) {
    console.warn(`[worktree] ${rel} not linked: its parent folder resolves outside the worktree`);
    return false;
  }
  // Git never looks inside an ignored folder, so checking the topmost missing one covers its
  // descendants; the trailing slash makes git match it as the folder it will be.
  const topmost = `${parts.slice(0, depth + 1).join('/')}/`;
  try {
    await exec('git', ['-C', worktreePath, 'check-ignore', '-q', '--', topmost], { timeout: 10_000 });
  } catch {
    console.warn(`[worktree] ${rel} not linked: its parent folder ${topmost} is missing from the worktree and git does not ignore it`);
    return false;
  }
  mkdirSync(join(worktreePath, dirname(rel)), { recursive: true });
  return true;
}

/**
 * Links the folders a repository declares in `.worktreelinks` (an ignored
 * notes repository, the project's agent skills…) from the main clone into a
 * task worktree, under the same guards as the dependencies: the folder exists
 * in the main clone, git ignores it, the worktree has nothing at that path
 * yet, and the link stays inside the worktree. Missing parent folders are
 * created when git ignores them. Removing the worktree unlinks it without
 * touching the folder it points to.
 */
async function linkDeclaredFolders(repoCwd: string, worktreePath: string, root: string): Promise<void> {
  let text: string;
  try { text = readFileSync(join(worktreePath, WORKTREE_LINKS_FILE), 'utf8'); } catch { return; }
  for (const rel of parseWorktreeLinks(text)) {
    const source = join(repoCwd, rel);
    const destination = join(worktreePath, rel);
    try {
      if (!existsSync(source) || !statSync(source).isDirectory()) continue;
      const parent = dirname(destination);
      if (!existsSync(parent) && !(await createIgnoredParents(worktreePath, root, rel))) continue;
      if (!isInside(root, parent)) continue;
      if (lstatSync(destination, { throwIfNoEntry: false })) continue;
      try {
        // Checked as git will see the link: a file. A directory-only rule (`/docs/`) does not
        // cover a symlink, which would then show as untracked and be committed by a `git add -A`.
        await exec('git', ['-C', worktreePath, 'check-ignore', '-q', '--', rel], { timeout: 10_000 });
      } catch {
        console.warn(`[worktree] ${rel} not linked: ${WORKTREE_LINKS_FILE} lists it but git does not ignore it as a file (write \`/${rel.split(sep).join('/')}\`, without a trailing slash)`);
        continue;
      }
      linkDirectory(source, destination);
    } catch (error) {
      console.warn(`[worktree] Could not link ${rel}: ${(error as Error).message}`);
    }
  }
}

/**
 * Is `cwd` inside a git working tree? `unknown` when git did not answer in
 * time: a loaded machine, an antivirus scan or a cold disk is not proof that
 * the folder is no repository.
 */
export async function gitRepoProbe(cwd: string): Promise<'repo' | 'not-repo' | 'unknown'> {
  if (!existsSync(cwd)) return 'not-repo';
  try {
    const r = await exec('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], { timeout: 10_000 });
    return r.stdout.trim() === 'true' ? 'repo' : 'not-repo';
  } catch (err) {
    return (err as { timedOut?: boolean }).timedOut ? 'unknown' : 'not-repo';
  }
}

/** True if `cwd` is inside a git working tree; false when git could not tell. */
export async function isGitRepo(cwd: string): Promise<boolean> {
  return (await gitRepoProbe(cwd)) === 'repo';
}

/** Current branch (HEAD) of a repo. Null if detached or on error. */
export async function currentBranch(cwd: string): Promise<string | null> {
  try {
    const r = await exec('git', ['-C', cwd, 'branch', '--show-current'], { timeout: 2000 });
    const out = r.stdout.trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Does the ref (a branch, or any revision) resolve in this repo? */
export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  try {
    await exec('git', ['-C', cwd, 'rev-parse', '--verify', branch], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** Sha of the current HEAD. Null if not a repo. */
export async function headSha(cwd: string): Promise<string | null> {
  try {
    const r = await exec('git', ['-C', cwd, 'rev-parse', 'HEAD'], { timeout: 2000 });
    return r.stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Creates a worktree for a task. Idempotent: if a worktree for this
 * `taskId` already exists on disk, returns its info without recreating it.
 *
 * `repoCwd` must point to the main repo (typically the agent's cfg.cwd).
 * `git worktree add` runs there; the worktree lands
 * in WORKTREES_ROOT/<taskId>.
 */
/**
 * Free space where new worktrees land, against `TIMON_DISK_MIN_FREE_MB`. The
 * dispatcher pauses on it; `createWorktree` refuses on it.
 */
export function worktreeDiskGate(free?: (dir: string) => number | null): DiskGate {
  let floorMb = 0;
  try {
    floorMb = settingNum('TIMON_DISK_MIN_FREE_MB');
  } catch { /* registry unreadable: no floor rather than no work */ }
  return diskGate([WORKTREES_ROOT, TIMON_HOME], Math.max(0, floorMb) * 1024 * 1024, free);
}

export async function createWorktree(
  taskId: string,
  repoCwd: string,
  base?: string,
  branchName?: string,
): Promise<WorktreeInfo> {
  if (!(await isGitRepo(repoCwd))) {
    throw new Error(`createWorktree: ${repoCwd} is not a git repo`);
  }
  const path = join(WORKTREES_ROOT, taskId);
  // `branchName` serves the merger, which receives its OWN worktree (`timon/merge/…`)
  // instead of operating in the main repo — see `refreshWorktreeBase`
  // and the incident of 2026-08-20.
  const branch = branchName ?? `timon/task/${taskId}`;
  const stallMs = worktreeAddStallMs();
  // If the dir already exists AND is a valid worktree, we assume we
  // are in a re-spawn: idempotent return. Only once its checkout is known to be
  // complete: `.git` exists from the first second of `git worktree add`, and a
  // task started on a checkout cut short would see half of its files missing (TIM-0164).
  if (existsSync(path) && (await isGitRepo(path))) {
    const [existingRepo, requestedRepo] = await Promise.all([commonDirOf(path), commonDirOf(repoCwd)]);
    if (!existingRepo || existingRepo !== requestedRepo) {
      throw worktreeError(`The existing task worktree at ${path} is not in the requested repository. Move it with Git, then retry the task.`);
    }
    const state = await checkoutState(path, stallMs);
    if (state === 'complete') {
      const existingBase = base ?? (await currentBranch(repoCwd)) ?? 'HEAD';
      await prepareWorktreeDependencies(repoCwd, path);
      return { taskId, path, branch, base: existingBase, sourceRepo: repoCwd };
    }
    if (state === 'writing') {
      throw worktreeError(`the worktree ${path} is still being written: git holds its index.lock. Wait for git to finish, or delete that lock if no git runs any more, then move the task back to Pending.`);
    }
    if (state === 'unreadable') {
      throw worktreeError(`git status does not answer in the worktree ${path}. Check the folder, or detach the task's worktree, then move the task back to Pending.`);
    }
    // No index and nobody writing one: a checkout that never finished. Nothing
    // was ever committed from it; its branch is kept and the folder made again.
    console.warn(`[worktree] ${path} holds a checkout that never finished: making it again`);
    await discardHalfMadeWorktree(repoCwd, path);
  }
  // Only a new checkout: an existing worktree above costs nothing more. A full
  // disk mid-checkout leaves a half-made folder, then SQLite fails next.
  const room = worktreeDiskGate();
  if (!room.ok) throw worktreeError(`no worktree created: ${diskGateMessage(room)}. Free some space, then retry the task.`);
  mkdirSync(WORKTREES_ROOT, { recursive: true });
  const baseRef = base ?? (await currentBranch(repoCwd)) ?? 'HEAD';
  // The branch outlives the folder: an unmounted worktree (dispose, GC, manual
  // purge) leaves its commits behind. Recreating it with -b would fail
  // and, worse, we would restart from the base, losing sight of that work — so we
  // reattach to the existing branch rather than forge a new one.
  const addArgs = (await branchExists(repoCwd, branch))
    ? ['worktree', 'add', path, branch]
    : ['worktree', 'add', '-b', branch, path, baseRef];
  try { await addWorktree(repoCwd, path, addArgs, stallMs); }
  finally { invalidateGitReads(); }
  await prepareWorktreeDependencies(repoCwd, path);
  return { taskId, path, branch, base: baseRef, sourceRepo: repoCwd };
}

const WORKTREE_ADD_STALL_DEFAULT_MS = 120_000;
/** Against a git that loops while printing, not a delay a real checkout reaches. */
const WORKTREE_ADD_CEILING_MS = 6 * 60 * 60_000;

/** `TIMON_WORKTREE_ADD_STALL_MS`, resolved env > config > settings > default. */
function worktreeAddStallMs(): number {
  try {
    const value = settingNum('TIMON_WORKTREE_ADD_STALL_MS');
    if (Number.isFinite(value) && value > 0) return value;
  } catch { /* registry unreadable: the default */ }
  return WORKTREE_ADD_STALL_DEFAULT_MS;
}

type WorktreeError = Error & { stderr: string; stdout: string; code: number; timedOut?: boolean };

/** Shaped like an `execFileHost` failure: the dispatcher shows `stderr` as the task's reason. */
function worktreeError(reason: string, extra: { stdout?: string; code?: number; timedOut?: boolean } = {}): WorktreeError {
  const err = new Error(`git worktree add failed: ${reason}`) as WorktreeError;
  err.stderr = reason;
  err.stdout = extra.stdout ?? '';
  err.code = extra.code ?? 1;
  if (extra.timedOut) err.timedOut = true;
  return err;
}

/** Git's last words, its progress (`\r`-separated) included, without the hundreds of updates before them. */
function lastLines(output: string, count: number): string {
  return output.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean).slice(-count).join('\n');
}

/**
 * `git worktree add`, waited on for as long as it reports progress. Git prints
 * `Updating files: N% (x/y)` on its stderr, pipe included, on a checkout that
 * lasts: each new line pushes the deadline back. A fixed 30 s gave up on a
 * large repository behind an antivirus (TIM-0164) and only stopped git itself:
 * on Windows the checkout it had started went on alone, after the task was
 * blocked. Here a git silent for `stallMs` is stopped with every process it
 * started, and the half-made worktree goes with it.
 */
async function addWorktree(repoCwd: string, path: string, addArgs: string[], stallMs: number): Promise<void> {
  const existedBefore = existsSync(path);
  const r = await execTree('git', ['-C', repoCwd, ...addArgs], {
    timeout: WORKTREE_ADD_CEILING_MS,
    stallTimeout: stallMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.code === 0 && !r.timedOut) return;
  // A folder that was there before is not ours to remove: git refused it, nothing was written in it.
  if (!existedBefore) await discardHalfMadeWorktree(repoCwd, path);
  const said = lastLines(r.stderr, 4);
  if (r.timedOut) {
    throw worktreeError(
      `git reported no progress for ${Math.round(stallMs / 1000)} s and was stopped${said ? ` (last: ${said.split('\n').pop()})` : ''}. `
      + `The half-made worktree was removed and its branch kept. Raise TIMON_WORKTREE_ADD_STALL_MS for a repository this slow to check out, then move the task back to Pending.`,
      { stdout: r.stdout, code: r.code, timedOut: true },
    );
  }
  throw worktreeError(said || `git exited with code ${r.code}`, { stdout: r.stdout, code: r.code });
}

/**
 * Removes a worktree whose checkout did not finish, and KEEPS its branch.
 * `-f -f`: `git worktree add` locks the worktree ("initializing") until it is
 * done, and a stopped one leaves that lock, which a single `--force` respects.
 * The folder goes even when git could not take it, so that the next attempt
 * starts from nothing rather than reusing it.
 */
async function discardHalfMadeWorktree(repoCwd: string, path: string): Promise<void> {
  const inside = relative(WORKTREES_ROOT, path);
  if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) return;
  try {
    await exec('git', ['-C', repoCwd, 'worktree', 'remove', '--force', '--force', path], { timeout: 120_000 });
  } catch (error) {
    console.warn(`[worktree] git could not remove the half-made worktree ${path}: ${(error as Error).message}`);
    try { await exec('git', ['-C', repoCwd, 'worktree', 'unlock', path], { timeout: 10_000 }); } catch { /* not locked, or unknown */ }
  }
  try {
    // Retries: on Windows a process that was just stopped, or the antivirus, can still hold a file.
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (error) {
    console.warn(`[worktree] could not delete the half-made worktree ${path}: ${(error as Error).message}`);
  }
  try { await exec('git', ['-C', repoCwd, 'worktree', 'prune'], { timeout: 30_000 }); } catch { /* the next prune will do */ }
}

/**
 * Whether an existing worktree folder can be handed to a task as it is.
 * `writing`: git holds the index lock (a checkout still running, or a git
 * that died holding it). `unfinished`: no index at all, the checkout never
 * completed. `unreadable`: `git status` fails or does not answer in time.
 */
async function checkoutState(path: string, stallMs: number): Promise<'complete' | 'writing' | 'unfinished' | 'unreadable'> {
  let gitDir: string;
  try {
    const r = await exec('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-dir'], { timeout: 10_000 });
    gitDir = r.stdout.trim();
  } catch {
    return 'unreadable';
  }
  if (!gitDir) return 'unreadable';
  if (existsSync(join(gitDir, 'index.lock'))) return 'writing';
  if (!existsSync(join(gitDir, 'index'))) return 'unfinished';
  try {
    await exec('git', ['-C', path, 'status', '--porcelain', '--untracked-files=no'], { timeout: stallMs, maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return 'unreadable';
  }
  return 'complete';
}

/**
 * Messages of the merge commits Timon creates or prescribes. Git's default
 * (`Merge branch 'timon/task/<uuid>' into …`) carries a task id: a public
 * repository's `commit-msg` hook refuses it, which leaves the merge unfinished,
 * and a merge that does land puts internal ids into the public history. Every
 * merge of a task chain therefore names its base only, in English.
 */
export function refreshMergeMessage(base: string): string {
  return `merge: bring ${base} into the task branch`;
}

export function integrateMergeMessage(base: string): string {
  return `merge: integrate the task branch into ${base}`;
}

/** What an attempt to bring a worktree up to date with its base gave. */
export type RefreshOutcome =
  /** The branch already contained the whole base — nothing moved. */
  | { status: 'up-to-date' }
  /** The base was integrated cleanly into the branch. */
  | { status: 'merged'; base: string }
  /** Conflicts: the merge is left AS IS in the worktree, for the agent to
   *  settle. It is not aborted — an agent coding on a stale base
   *  produces work that will overwrite the others' at the final merge. */
  | { status: 'conflict'; base: string; files: string[] }
  /** Operation impossible (worktree missing, unknown base, merge refused by git
   *  without a conflict). Not fatal: the caller carries on with the base as it is, and
   *  any half-done merge is aborted so the agent does not start inside it. */
  | { status: 'failed'; reason: string };

/**
 * Brings an existing worktree up to date with its base.
 *
 * WHY: a worktree is created at the FIRST spawn of its task and reused as
 * is afterwards (re-queue, iterations `[iter:2]`, `[iter:3]`). A task that
 * iterates for three hours therefore still codes on the `main` of three hours ago, and
 * its final merge reintroduces that old state — that is the mechanism of the
 * regressions observed on 2026-08-20.
 *
 * We MERGE the base into the branch rather than rebasing: a rebase rewrites
 * commits the reviewer may already have read and quoted by sha, and it
 * multiplies the conflict points (one per commit). The merge creates a single one,
 * and the history stays true.
 *
 * Conflicts are not an error: they are left in the worktree and
 * reported to the caller, which tells the agent. It is exactly the work
 * expected of it, and hiding it would be worse.
 */
export async function refreshWorktreeBase(
  worktreePath: string,
  base: string,
): Promise<RefreshOutcome> {
  if (!existsSync(worktreePath) || !(await isGitRepo(worktreePath))) {
    return { status: 'failed', reason: `worktree missing or invalid: ${worktreePath}` };
  }
  try {
    // Already up to date: the base is an ancestor of HEAD. A cheap test that avoids
    // creating an empty merge commit on every re-spawn.
    await exec('git', ['-C', worktreePath, 'merge-base', '--is-ancestor', base, 'HEAD'], {
      timeout: 10_000,
    });
    return { status: 'up-to-date' };
  } catch {
    /* not an ancestor → there is indeed something to integrate */
  }
  try {
    await exec(
      'git',
      ['-C', worktreePath, 'merge', '--no-edit', '-m', refreshMergeMessage(base), base],
      { timeout: 120_000 },
    );
    return { status: 'merged', base };
  } catch (err) {
    // A failing merge leaves the index in a conflicted state. The files
    // concerned are listed so that the agent knows where to look without fumbling.
    let files: string[] = [];
    try {
      const r = await exec(
        'git',
        ['-C', worktreePath, 'diff', '--name-only', '--diff-filter=U'],
        { timeout: 10_000 },
      );
      files = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    } catch { /* list unavailable: the conflict is reported without detail */ }
    if (files.length === 0) {
      // No conflict, yet no merge commit: an untracked file the base would
      // overwrite, or a merge git stopped half-way. A pending merge
      // (MERGE_HEAD) would make the agent's first `git commit` that merge.
      // The repository's hooks never run here (`host/git-neutral.ts`).
      // Abort it so the task starts on its base as is, and say why.
      await abortPendingMerge(worktreePath);
      return { status: 'failed', reason: mergeFailureReason(err) };
    }
    return { status: 'conflict', base, files };
  }
}

/** The tail of git's output, where a hook or git itself says why it refused. */
function mergeFailureReason(err: unknown): string {
  const e = err as Error & { stderr?: string; stdout?: string };
  const detail = [e.stderr, e.stdout].map((t) => (t ?? '').trim()).filter(Boolean).join('\n');
  return (detail || e.message || 'git merge failed').slice(-600);
}

async function abortPendingMerge(worktreePath: string): Promise<void> {
  try {
    await exec('git', ['-C', worktreePath, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { timeout: 10_000 });
  } catch {
    return; // no merge in progress
  }
  try {
    await exec('git', ['-C', worktreePath, 'merge', '--abort'], { timeout: 30_000 });
  } catch (err) {
    console.warn(`[worktree] could not abort the pending merge in ${worktreePath}: ${(err as Error).message}`);
  }
}

/** Absolute paths of the symbolic links git tracks in a worktree; empty when git cannot say. */
async function trackedLinks(worktreePath: string): Promise<Set<string>> {
  try {
    const { stdout } = await exec('git', ['-C', worktreePath, 'ls-files', '-s', '-z'], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    const links = new Set<string>();
    for (const record of stdout.split('\0')) {
      const tab = record.indexOf('\t');
      if (tab > 0 && record.startsWith('120000 ')) links.add(join(resolve(worktreePath), ...record.slice(tab + 1).split('/')));
    }
    return links;
  } catch {
    // Unknown: every link goes, which at worst makes a removal without --force refuse.
    return new Set();
  }
}

/**
 * Removes the links a worktree shares with the main clone before git deletes
 * the folder: on Windows they are junctions, which the deletion has traversed,
 * emptying the main clone's `node_modules`. Throws when one stays, so the
 * folder is never deleted with it. A worktree kept after all (git refuses a
 * dirty one) gets its links back from the dispatcher, which re-links on reuse.
 */
export async function unlinkBeforeRemoval(worktreePath: string, check: () => void = () => undefined): Promise<void> {
  if (!existsSync(worktreePath)) return;
  const keep = await trackedLinks(worktreePath);
  check();
  unlinkWorktreeLinks(worktreePath, keep);
}

/**
 * Removes a task's worktree folder and KEEPS its branch: its commits stay, and
 * the next dispatch reattaches to it (`createWorktree`). Run from the worktree
 * itself, so it needs neither the agent's cwd nor the source repo (TIM-0113: a
 * task moved to an agent without a folder). A detach only discards changes
 * when explicitly requested, and always keeps committed work on a branch.
 *
 * The removal itself runs from the repository's common dir, never from inside
 * the folder: Windows locks a process's current directory, and a git that
 * stands in the folder it deletes fails with "Permission denied".
 */
export async function releaseWorktreeFolder(
  path: string,
  { discard = false, check = () => undefined }: { discard?: boolean; check?: () => void } = {},
): Promise<void> {
  const r = await exec(
    'git',
    ['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    { timeout: 10_000 },
  );
  const commonDir = r.stdout.trim();
  const branches = await exec('git', ['-C', path, 'for-each-ref', '--contains', 'HEAD', '--count=1', '--format=%(refname)', 'refs/heads'], { timeout: 10_000 });
  if (!branches.stdout.trim()) throw new Error('The worktree HEAD is not on a local branch. Save its commit on a branch before detaching.');
  const refusal = discard ? null : await worktreeChangesRefusal(path);
  if (refusal) throw new Error(refusal.reason);
  await unlinkBeforeRemoval(path, check);
  if (!discard) await cleanGeneratedCaches(path, check);
  check();
  await exec('git', ['-C', commonDir || path, 'worktree', 'remove', ...(discard ? ['--force'] : []), path], { timeout: 15_000 });
  invalidateGitReads();
  purgeShell(WORKTREES_ROOT, path, 0, Date.now());
}

/** A git command's exit code and output, without throwing: the guards tell "no" (1) from "cannot say". */
async function gitProbe(cwd: string, args: string[]): Promise<{ code: number; stdout: string; timedOut: boolean }> {
  try {
    const r = await getHost().execAsync('git', ['-C', cwd, ...args], { timeout: 30_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return { code: r.code, stdout: r.stdout, timedOut: Boolean(r.timedOut) };
  } catch {
    return { code: -1, stdout: '', timedOut: false };
  }
}

/** Full id git prints: SHA-1 is 40 hex, SHA-256 is 64. A length in between is not one. */
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

async function commitOf(cwd: string, ref: string): Promise<string | null> {
  const r = await gitProbe(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = r.stdout.trim();
  return r.code === 0 && COMMIT_SHA.test(sha) ? sha : null;
}

/** The repository's shared git directory, resolved through links; null when git cannot say. */
async function commonDirOf(cwd: string): Promise<string | null> {
  const r = await gitProbe(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const dir = r.stdout.trim();
  if (r.code !== 0 || !dir) return null;
  try { return realpathSync(dir); } catch { return resolve(dir); }
}

/**
 * Is `sha` in one of `holders` (refs resolved in `repo`, whose `HEAD` is the
 * main checkout's)? A holder git does not know is skipped; `unknown` when git
 * could not answer for one it knows.
 */
const gcNonAncestors = new Map<string, number>();
const GC_NON_ANCESTOR_TTL_MS = 30 * 60_000;

async function containedIn(repo: string, sha: string, holders: readonly string[], gc = false): Promise<'yes' | 'no' | 'unknown'> {
  let unknown = false;
  const checked = new Set<string>();
  for (const holder of holders) {
    const target = await commitOf(repo, holder);
    if (!target || checked.has(target)) continue;
    checked.add(target);
    if (sha === target) return 'yes';
    const key = JSON.stringify([repo, sha, target]);
    // A cached refusal can only delay collection. Re-read the tips and prove
    // every positive ancestry result before touching a branch or worktree.
    if (gc && (gcNonAncestors.get(key) ?? 0) > Date.now()) continue;
    const r = await gitProbe(repo, ['merge-base', '--is-ancestor', sha, target]);
    if (r.code === 0 && !r.timedOut) return 'yes';
    if (r.code !== 1 || r.timedOut) unknown = true;
    else if (gc) {
      gcNonAncestors.delete(key);
      gcNonAncestors.set(key, Date.now() + GC_NON_ANCESTOR_TTL_MS);
      if (gcNonAncestors.size > 1024) gcNonAncestors.delete(gcNonAncestors.keys().next().value!);
    }
  }
  return unknown ? 'unknown' : 'no';
}

/** Why a guarded removal kept something. `retry`: the next pass may decide otherwise without anyone acting. */
export type RemovalRefusal = { reason: string; retry: boolean };

const GENERATED_CACHE_DIRS = ['.grepai', 'node_modules', '__pycache__', '.pytest_cache'];

async function worktreeChangesRefusal(path: string): Promise<RemovalRefusal | null> {
  const tracked = await gitProbe(path, ['status', '--porcelain', '-z', '--untracked-files=no', '--ignore-submodules=none']);
  if (tracked.code !== 0 || tracked.timedOut) return { reason: 'git cannot read its state', retry: true };
  if (tracked.stdout) return { reason: 'it holds changes never committed', retry: false };
  // Exclude generated directories only from the untracked scan. A dependency
  // tree can be huge, and tracked edits inside it must still protect the folder.
  const untracked = await gitProbe(path, [
    'ls-files', '-z', '--others', '--directory', '--no-empty-directory', '--exclude-standard',
    ...GENERATED_CACHE_DIRS.map((name) => `--exclude=${name}/`), // portability: Git ignore pattern uses forward slashes
  ]);
  if (untracked.code !== 0 || untracked.timedOut) return { reason: 'git cannot read its state', retry: true };
  return untracked.stdout ? { reason: 'it holds changes never committed', retry: false } : null;
}

async function cleanGeneratedCaches(path: string, check: () => void): Promise<void> {
  check();
  // A single -f keeps nested Git repositories. The restricted pathspecs keep
  // other untracked files even if they appeared after the status check.
  const caches = [...GENERATED_CACHE_DIRS].map((name) => `:(glob)**/${name}/**`); // portability: Git pathspec uses forward slashes
  await exec('git', ['-C', path, 'clean', '-fdq', '--', ...caches], { timeout: 15_000 });
}

const RAW_SHA = /^[0-9a-f]{7,64}$/i;

/** Commit ids among `refs`, lowercased. Branch names are left out. */
function rawShas(refs: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const sha = ref.trim().toLowerCase();
    if (!RAW_SHA.test(sha) || seen.has(sha)) continue;
    seen.add(sha);
    out.push(sha);
  }
  return out;
}

/**
 * A recorded merge sha may prove a squash only once it sits in some other
 * holder (the base, the repository HEAD, or the remote target). The sha
 * itself is not that holder. Close APIs store 7 to 40 hex, so a string
 * compare with the full id leaves the short form in the list and
 * `containedIn` then resolves it to this same commit. Each holder is
 * resolved, and a raw id of this commit is dropped. Equal tips count: a
 * squash that is the tip of `main` is in `main`. A holder git cannot
 * resolve does not count, and the answer stays unknown.
 */
async function shaSitsInHolders(
  repo: string,
  sha: string,
  holders: readonly string[],
  gc?: boolean,
): Promise<'yes' | 'no' | 'unknown'> {
  const id = await gitProbe(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`]);
  const wanted = id.stdout.trim().toLowerCase();
  if (id.timedOut || id.code !== 0 || !COMMIT_SHA.test(wanted)) return 'unknown';
  const landing: string[] = [];
  let unknown = false;
  for (const holder of holders) {
    const raw = holder.trim();
    if (!raw) continue;
    const probe = await gitProbe(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${raw}^{commit}`]);
    if (probe.timedOut || (probe.code !== 0 && probe.code !== 1)) {
      unknown = true;
      continue;
    }
    const resolved = probe.stdout.trim().toLowerCase();
    if (probe.code !== 0 || !COMMIT_SHA.test(resolved)) continue;
    // The declaration, shortened or not. A ref whose tip is this commit stays.
    if (resolved === wanted && RAW_SHA.test(raw)) continue;
    landing.push(raw);
  }
  if (landing.length === 0) return unknown ? 'unknown' : 'no';
  const sits = await containedIn(repo, wanted, landing, gc);
  if (unknown && sits !== 'yes') return 'unknown';
  return sits;
}

/** `null` when git could not run the proof: a timeout or a throw is not a landing. */
function squashOf(repo: string, head: string, commit: string): boolean | null {
  try {
    return commitCarriesSquash(repo, [head], commit);
  } catch {
    return null;
  }
}

/**
 * True when `head` changes nothing of its own: its tree is its first parent's.
 * That commit sits above the head a squash could have integrated, so it is not
 * that head. A squash on the base is not an ancestor of the feature history,
 * and the trees still match, which would otherwise pass. Null when git cannot
 * read either tree, including a timeout.
 */
async function emptyOnItsParent(repo: string, head: string): Promise<boolean | null> {
  const tree = await gitProbe(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${head}^{tree}`]);
  const parent = await gitProbe(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${head}^^{tree}`]);
  if (tree.timedOut || parent.timedOut || tree.code !== 0 || parent.code !== 0) return null;
  const own = tree.stdout.trim().toLowerCase();
  const above = parent.stdout.trim().toLowerCase();
  if (!COMMIT_SHA.test(own) || !COMMIT_SHA.test(above)) return null;
  return own === above;
}

/**
 * True when `ancestor` is an ancestor of `descendant`: `descendant` was made
 * after that commit, or is that commit. Null when git cannot say, including a
 * timeout. Sync on purpose, so it does not add an async merge-base the ancestry
 * cache is counted on.
 */
function madeAfter(repo: string, ancestor: string, descendant: string): boolean | null {
  try {
    const r = getHost().exec('git', ['merge-base', '--is-ancestor', '--end-of-options', ancestor, descendant], {
      cwd: repo,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.timedOut || /ETIMEDOUT|timed out/i.test(r.stderr)) return null;
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    return null;
  } catch {
    return null;
  }
}

/**
 * Ancestry of `head` into `holders`, then the close guard's tree proof.
 * A squash has no ancestry. A merge sha of the task or its chain that already
 * sits in a holder proves the landing when that commit's tree is exactly
 * `head` and `head` is itself that integrated head. An empty commit on top of
 * a fast-forward has the same tree and would otherwise pass, and so does an
 * empty commit left on the feature history: its tree equals its parent's, so
 * it is not the head the squash integrated. An empty diff, a partial tree, a
 * hand resolution and any git error or timeout stay unproven.
 */
async function landedRevision(
  repo: string,
  head: string,
  holders: readonly string[],
  squashShas: readonly string[] | undefined,
  gc?: boolean,
): Promise<'yes' | 'no' | 'unknown'> {
  const contained = await containedIn(repo, head, holders, gc);
  if (contained !== 'no') return contained;
  const candidates = rawShas([...(squashShas ?? []), ...holders]);
  if (candidates.length === 0) return 'no';
  // The tree proof names `head` as the integrated head. An empty commit is a
  // later commit with that head's tree, whether or not the squash is its ancestor.
  const empty = await emptyOnItsParent(repo, head);
  if (empty === null) return 'unknown';
  if (empty) return 'no';
  let unknown = false;
  for (const raw of candidates) {
    const probe = await gitProbe(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${raw}^{commit}`]);
    if (probe.timedOut || (probe.code !== 0 && probe.code !== 1)) { unknown = true; continue; }
    const commit = probe.stdout.trim().toLowerCase();
    if (probe.code !== 0 || !COMMIT_SHA.test(commit)) continue;
    const sits = await shaSitsInHolders(repo, commit, holders, gc);
    if (sits === 'unknown') { unknown = true; continue; }
    if (sits !== 'yes') continue;
    // The same tree after the recorded commit is a later commit, not the squash.
    const later = madeAfter(repo, commit, head);
    if (later === null) { unknown = true; continue; }
    if (later) continue;
    const proven = squashOf(repo, head, commit);
    if (proven === null) { unknown = true; continue; }
    if (proven) return 'yes';
  }
  return unknown ? 'unknown' : 'no';
}

/** Where a removal may look for a squash, besides ancestry into the holders. */
type SquashCandidates = {
  /** `merged_commit_sha` of the task and of its chain. Absent: holders only. */
  squashShas?: readonly string[];
  /**
   * Local branch removed with the folder. When its tip exists and differs
   * from the worktree HEAD, both have to be proven before either goes.
   */
  branch?: string | null;
};

/**
 * The worktree's real HEAD must be in a holder, or be the clean squash a
 * recorded merge sha already in a holder carries. A commit made since that
 * merge is work too. When `branch`'s tip exists and differs from HEAD, it
 * needs the same proof: a detached HEAD that sits in the base must not drop
 * a branch that still holds a commit.
 */
async function worktreeDisposable(
  path: string,
  repo: string,
  holders: readonly string[],
  gc?: boolean,
  landing?: SquashCandidates,
): Promise<RemovalRefusal | null> {
  // Kept worktrees rarely move between sweeps. Skip the status scan until
  // there is a candidate for deletion. The final guard always rechecks both.
  if (gc) {
    const refused = await worktreeHeadRefusal(path, repo, holders, true, landing);
    if (refused) return refused;
  }
  const changes = await worktreeChangesRefusal(path);
  if (changes) return changes;
  return gc ? null : worktreeHeadRefusal(path, repo, holders, false, landing);
}

/** Prove the worktree's real HEAD is held: a commit made after a recorded merge is work. */
async function worktreeHeadRefusal(
  path: string,
  repo: string,
  holders: readonly string[],
  gc?: boolean,
  landing?: SquashCandidates,
): Promise<RemovalRefusal | null> {
  const head = await commitOf(path, 'HEAD');
  if (!head) return { reason: 'git cannot read its HEAD', retry: true };
  const headLanded = await landedRevision(repo, head, holders, landing?.squashShas, gc);
  if (headLanded === 'unknown') return { reason: 'git cannot tell whether its HEAD is merged', retry: true };
  if (headLanded === 'no') return { reason: `its HEAD ${head.slice(0, 12)} is not merged into ${holders.join(', ')}`, retry: false };
  const branch = landing?.branch;
  if (!branch) return null;
  const tipProbe = await gitProbe(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`]);
  if (tipProbe.timedOut || (tipProbe.code !== 0 && tipProbe.code !== 1)) {
    return { reason: 'git cannot tell whether its branch tip is merged', retry: true };
  }
  const tip = tipProbe.stdout.trim().toLowerCase();
  if (tipProbe.code !== 0 || !COMMIT_SHA.test(tip) || tip === head.toLowerCase()) return null;
  const tipLanded = await landedRevision(repo, tip, holders, landing?.squashShas, gc);
  if (tipLanded === 'unknown') return { reason: 'git cannot tell whether its branch tip is merged', retry: true };
  if (tipLanded === 'no') {
    return { reason: `its branch tip ${tip.slice(0, 12)} is not merged into ${holders.join(', ')}`, retry: false };
  }
  return null;
}

/** What {@link removeWorktreeGuarded} should check and who it takes the folder from. */
export type GuardedRemoval = {
  path: string;
  /** The main repository the worktree belongs to: its `HEAD` is a holder, and git runs there. */
  sourceRepo: string;
  /** Refs or shas: the worktree's HEAD, and the branch's tip, must be in one of them. */
  holders: readonly string[];
  /**
   * Merge commits recorded on the task and on its chain. A squash has no
   * ancestry: once one of these commits already sits in a holder, its tree
   * can prove the worktree HEAD and the branch tip. Absent: holders only.
   */
  squashShas?: readonly string[];
  /** Local branch deleted after the folder, only while its tip is in a holder. Absent: kept. */
  branch?: string | null;
  /**
   * Takes the folder from whoever records it (the tasks in the database), in
   * one transaction that reads them again. Returns how to give it back after a
   * refusal, or null when someone still needs it.
   */
  claim?: () => (() => void) | null;
  /** Asked again right before git removes the folder and before the branch goes: false keeps both. */
  stillClaimed?: () => boolean;
  /** Folder its leftovers may be purged from. */
  root?: string;
  /** Automatic collection can defer a refusal until the next pass. */
  gc?: boolean;
};

export type GuardedRemovalResult =
  | { ok: true; folder: 'removed' | 'absent'; branch: 'deleted' | 'absent' | 'kept' | 'untouched'; branchReason?: string }
  | ({ ok: false } & RemovalRefusal);

/**
 * The one way a task worktree is deleted. Every path that removes one (the GC,
 * `timon worktree dispose`, a merger's cleanup) goes through these guards,
 * because a fresh worktree has no commit of its own and git calls it merged:
 * that is how a live task lost its worktree on 2026-09-20.
 *
 * - the folder belongs to `sourceRepo`;
 * - the only uncommitted entries allowed are untracked generated caches;
 * - the worktree's real HEAD is in a holder, or is the clean squash a recorded
 *   merge commit already in a holder carries. When the branch tip exists and
 *   differs, it needs the same proof before the folder goes;
 * - `claim` takes it from its owners, reading them again, before anything goes;
 * - after the shared links are removed, `stillClaimed` and the two checks
 *   above run again, as late as possible, then `git worktree remove` WITHOUT
 *   `--force`, so git refuses a folder that changed in between.
 *
 * What a guard or git refused stays, gets its links and its owners back. The
 * branch goes last, under the same containment guard; `git branch -D` itself
 * refuses a branch checked out anywhere.
 */
export async function removeWorktreeGuarded(r: GuardedRemoval): Promise<GuardedRemovalResult> {
  const root = r.root ?? WORKTREES_ROOT;
  let folder: 'removed' | 'absent' = 'absent';
  if (existsSync(r.path)) {
    const own = await commonDirOf(r.path);
    if (!own) return { ok: false, reason: 'it is not a git worktree', retry: false };
    if (own !== (await commonDirOf(r.sourceRepo))) return { ok: false, reason: `it is not a worktree of ${r.sourceRepo}`, retry: false };
    const landing = { squashShas: r.squashShas, branch: r.branch };
    const refused = await worktreeDisposable(r.path, r.sourceRepo, r.holders, r.gc, landing);
    if (refused) return { ok: false, ...refused };
    const giveBack = r.claim ? r.claim() : () => undefined;
    if (!giveBack) return { ok: false, reason: 'a task that is not DONE still uses it', retry: true };
    const late: { refusal: RemovalRefusal | null } = { refusal: null };
    const check = () => {
      if (r.stillClaimed && !r.stillClaimed()) {
        late.refusal = { reason: 'a task was reopened before its removal', retry: true };
        throw new Error(late.refusal.reason);
      }
    };
    try {
      await unlinkBeforeRemoval(r.path, check);
      late.refusal = await worktreeDisposable(r.path, r.sourceRepo, r.holders, undefined, landing);
      if (late.refusal) throw new Error(late.refusal.reason);
      await cleanGeneratedCaches(r.path, check);
      check();
      // From the common dir, never from inside the folder: Windows locks a process's current directory.
      await exec('git', ['-C', own, 'worktree', 'remove', r.path], { timeout: 15_000 });
      invalidateGitReads();
    } catch (err) {
      giveBack();
      if (existsSync(r.path)) await prepareWorktreeDependencies(r.sourceRepo, r.path);
      return { ok: false, ...(late.refusal ?? { reason: (err as Error).message.split('\n')[0] ?? 'git refused', retry: false }) };
    }
    // No grace: git has just let go of this folder. A failed remove leaves its `.git`, which purgeShell refuses to touch.
    purgeShell(root, r.path, 0, Date.now());
    folder = 'removed';
  } else if (r.claim && !r.claim()) {
    return { ok: false, reason: 'a task that is not DONE still records it', retry: true };
  }

  if (!r.branch) return { ok: true, folder, branch: 'untouched' };
  const branch = await deleteBranchGuarded(r.sourceRepo, r.branch, r.holders, r.stillClaimed, r.gc, r.squashShas);
  return branch.branch === 'kept'
    ? { ok: true, folder, branch: 'kept', branchReason: branch.reason }
    : { ok: true, folder, branch: branch.branch };
}

/** Is `branch` checked out in a working directory of `repo` (the user's own included)? Null when git cannot say. */
async function branchCheckedOut(repo: string, branch: string): Promise<boolean | null> {
  const r = await gitProbe(repo, ['worktree', 'list', '--porcelain']);
  if (r.code !== 0 || r.timedOut) return null;
  return r.stdout.split('\n').some((line) => line.trim() === `branch refs/heads/${branch}`);
}

/**
 * Deletes a local branch only while its tip is in one of `holders` and
 * `stillClaimed` (asked last) agrees. A squash has no ancestry: `squashShas`
 * are merge commits of the task or its chain, and a tip whose tree is the
 * clean squash of one that already sits in a holder is merged too. A git
 * error or a timeout is not that proof. The deletion names the tip that was
 * proven (`update-ref -d <ref> <tip>`): git refuses it if a commit moved the
 * branch since. `update-ref` does not refuse a branch checked out somewhere,
 * so that is read before and after; one checked out in between is put back.
 */
export async function deleteBranchGuarded(
  repo: string,
  branch: string,
  holders: readonly string[],
  stillClaimed?: () => boolean,
  gc?: boolean,
  squashShas?: readonly string[],
): Promise<{ branch: 'deleted' | 'absent' } | { branch: 'kept'; reason: string }> {
  const ref = `refs/heads/${branch}`;
  const tip = await commitOf(repo, ref);
  if (!tip) return { branch: 'absent' };
  const landed = await landedRevision(repo, tip, holders, squashShas, gc);
  if (landed !== 'yes') {
    return { branch: 'kept', reason: landed === 'no' ? `its tip ${tip.slice(0, 12)} is not merged` : 'git cannot tell whether its tip is merged' };
  }
  const used = await branchCheckedOut(repo, branch);
  if (used !== false) return { branch: 'kept', reason: used ? 'it is checked out in a working directory' : 'git cannot list the working directories' };
  if (stillClaimed && !stillClaimed()) return { branch: 'kept', reason: 'a task was reopened' };
  try {
    await exec('git', ['-C', repo, 'update-ref', '-d', ref, tip], { timeout: 5_000 });
  } catch (err) {
    return { branch: 'kept', reason: (err as Error).message.split('\n')[0] ?? 'git refused' };
  }
  if ((await branchCheckedOut(repo, branch)) !== false) {
    // Checked out between the read and the deletion: its HEAD names it, so it comes back on the same commit.
    const back = await gitProbe(repo, ['update-ref', ref, tip, '']);
    invalidateGitReads();
    console.warn(`[worktree] ${branch} put back on ${tip.slice(0, 12)}: it was checked out while it was deleted${back.code === 0 ? '' : ` (restoring it failed: run \`git branch ${branch} ${tip}\`)`}`);
    return { branch: 'kept', reason: 'it was checked out while it was deleted' };
  }
  invalidateGitReads();
  return { branch: 'deleted' };
}

/**
 * Unmounts a worktree and deletes its local branch, under the guards of
 * {@link removeWorktreeGuarded}: the worktree's HEAD and the branch's tip must
 * be in `info.base` or the repository's HEAD. Throws when the folder is kept.
 */
export async function disposeWorktree(info: WorktreeInfo): Promise<void> {
  const result = await removeWorktreeGuarded({
    path: info.path,
    sourceRepo: info.sourceRepo,
    holders: [info.base, 'HEAD'],
    branch: info.branch,
  });
  if (!result.ok) throw new Error(`worktree ${info.path} kept: ${result.reason}`);
}
