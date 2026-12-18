import { execFileSync } from 'node:child_process';
import fs from './diskfs.js';
import * as path from 'node:path';
import { diskPath } from './diskname.js';
import { guardRoot, resolvedUnderRoot, toPosix } from './fsx.js';

/**
 * The spelling git is handed for a directory: made absolute against the working directory
 * and cleaned, as the context layer's root is read. Git changes directory through the
 * operating system, which follows a link before the `..` after it and cannot pass a `..`
 * after a name that is missing, is not a directory, or cannot be searched; cleaned first,
 * git and the context layer name one directory. The argument comes back as given when no
 * working directory can be read, so git fails on it as it would have.
 */
export function dirForGit(dir: string): string {
   try {
      return path.resolve(dir);
   } catch {
      return dir;
   }
}

/**
 * Run git read-only at `root`. With `lastArg`, the bytes of one final argument: a child
 * process argument from this runtime is a string, which cannot carry a byte that is not
 * UTF-8, so the bytes and one NUL go to `xargs -0` on standard input and it runs git
 * itself, the bytes as one argument after the fixed ones. No shell is involved, and a
 * missing `xargs` fails as a missing git does.
 */
function git(
   root: string,
   args: string[],
   timeoutMs = 10_000,
   env: NodeJS.ProcessEnv = process.env,
   lastArg?: Buffer,
): string | null {
   const fixed = ['-C', dirForGit(root), ...args];
   const [bin, argv]: [string, string[]] = lastArg === undefined ? ['git', fixed] : ['xargs', ['-0', 'git', ...fixed]];
   try {
      return execFileSync(bin, argv, {
         encoding: 'utf8',
         input: lastArg === undefined ? undefined : Buffer.concat([lastArg, Buffer.of(0)]),
         stdio: [lastArg === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
         timeout: timeoutMs,
         env: {
            ...env,
            // `git status` refreshes and can rewrite `.git/index`, and a promisor
            // clone can reach the network from a command documented as offline and
            // non-mutating. The mounts resolver already sets both; these are the same
            // guarantees for every other read-only git call.
            GIT_OPTIONAL_LOCKS: '0',
            GIT_NO_LAZY_FETCH: '1',
         },
      });
   } catch {
      return null;
   }
}

/** The origin remote URL, or null when not in git or no origin is configured. */
export function gitOriginUrl(root: string): string | null {
   const out = git(root, ['remote', 'get-url', 'origin']);
   return out ? out.trim() : null;
}

/**
 * The only GIT_* variables a lookup that must answer for the directory it NAMED can
 * safely inherit. Everything else git reads from the environment can redirect it at
 * another repository or another ref store (GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR,
 * GIT_NAMESPACE, GIT_OBJECT_DIRECTORY, GIT_REFERENCE_BACKEND, ...), and the list only
 * grows with git, so this is an allowlist rather than a list of the known offenders:
 * GIT_CEILING_DIRECTORIES can only stop the upward search, which every caller here
 * already handles as "not in git", and GIT_EXEC_PATH only locates git's own helpers.
 */
const KEPT_GIT_ENV = ['GIT_CEILING_DIRECTORIES', 'GIT_EXEC_PATH'];

/** A copy of this process's environment with every GIT_* variable dropped except the
 * two that cannot change which repository answers. `process.env` is never mutated. */
function envForNamedRoot(): NodeJS.ProcessEnv {
   const env: NodeJS.ProcessEnv = {};
   for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith('GIT_') || KEPT_GIT_ENV.includes(key)) env[key] = value;
   }
   return env;
}

/**
 * The seven-hex short revision of HEAD at root, or null on anything else: no git,
 * no repository, no commit yet, a timeout, or output that is not seven hex digits
 * (git widens a short revision when seven would be ambiguous). Callers treat null
 * as "the revision could not be read", never as "not a checkout".
 *
 * The answer is about `root` and nothing else, so the environment this call runs with
 * keeps no GIT_* variable that could point git somewhere else.
 */
export function gitShortRevision(root: string, timeoutMs: number): string | null {
   const out = git(root, ['rev-parse', '--short=7', 'HEAD'], timeoutMs, envForNamedRoot())?.trim();
   return out && /^[0-9a-f]{7}$/.test(out) ? out : null;
}

/** Absolute path of the git worktree containing root, or null when not in git. */
export function gitToplevel(root: string): string | null {
   const out = git(root, ['rev-parse', '--show-toplevel']);
   return out ? out.trim() : null;
}

/**
 * What git says of a directory: `repository` when it names a working tree for it,
 * `no-repository` when there is nothing for git to find or git says there is none, and
 * `no-answer` when git did not confirm a repository (git is missing, failed or timed out)
 * and the run cannot rule one out: a `.git` entry stands at or above the directory, an
 * entry on the way up cannot be read, or `GIT_DIR`, `GIT_WORK_TREE` or `GIT_COMMON_DIR`
 * is inherited.
 */
export type GitAnswer = 'repository' | 'no-repository' | 'no-answer';

/** The words every output uses where git gave no answer. */
export const GIT_NO_ANSWER = 'git gave no answer here (git is missing, failed or timed out)';

/** What the file system shows of the nearest `.git` at or above a directory. */
type RepositoryEvidence = 'absent' | 'degraded' | 'unreadable' | 'present';

/** The entry's own status, undefined when the file system answers that there is no such
 * entry, or null when it could not be read. */
function lstatOrAbsent(p: string): fs.Stats | undefined | null {
   try {
      return fs.lstatSync(p);
   } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : null;
   }
}

/** A directory as a ceiling is compared: without one trailing separator. */
function ceilingKey(dir: string): string {
   return dir.endsWith('/') || dir.endsWith(path.sep) ? dir.slice(0, -1) : dir;
}

/** What separates names in a path, as git reads one: `/`, and on Windows `\` as well. */
const SEPARATOR = path.sep === '\\' ? /[\\/]/ : /\//;

/** A ceiling entry resolved as git resolves one: name by name, each link followed where
 * it stands, each `..` taken from what is resolved so far, the names kept as written.
 * Null where the entry names no directory that stands: a name that cannot be read, or
 * too many links. */
function resolvedCeiling(entry: string): string | null {
   let dir = path.parse(entry).root;
   const names = entry.slice(dir.length).split(SEPARATOR);
   for (let links = 0; names.length > 0; ) {
      const name = names.shift()!;
      if (name === '' || name === '.') continue;
      if (name === '..') {
         dir = path.dirname(dir);
         continue;
      }
      const next = path.join(dir, name);
      try {
         if (!fs.lstatSync(next).isSymbolicLink()) {
            dir = next;
            continue;
         }
         if (++links > 32) return null;
         const target = fs.readlinkSync(next);
         if (path.isAbsolute(target)) dir = path.parse(target).root;
         names.unshift(...target.slice(path.parse(target).root.length).split(SEPARATOR));
      } catch {
         return null;
      }
   }
   return dir;
}

/** The directories `GIT_CEILING_DIRECTORIES` names, as git reads them: absolute entries
 * only, each resolved, except that after an empty entry they are taken as written. */
function ceilingDirectories(): Set<string> {
   const ceilings = new Set<string>();
   let resolve = true;
   for (const entry of (process.env.GIT_CEILING_DIRECTORIES ?? '').split(path.delimiter)) {
      if (entry === '') resolve = false;
      if (!path.isAbsolute(entry)) continue;
      const dir = resolve ? resolvedCeiling(entry) : entry;
      if (dir !== null) ceilings.add(ceilingKey(dir));
   }
   return ceilings;
}

/**
 * The nearest `.git` from `R` upward, stopping below a directory
 * `GIT_CEILING_DIRECTORIES` names, as git's own search stops: `absent` when every
 * directory answers that there is no such entry; `degraded` when it is a regular file
 * of one `gitdir: <path>` line whose path, as the operating system resolves it from the
 * file's directory, is not there; `unreadable` when an entry or that file cannot be read;
 * `present` for anything else, a directory, a link or a file naming a place that exists
 * among them.
 */
function repositoryEvidence(R: string): RepositoryEvidence {
   const ceilings = ceilingDirectories();
   for (let dir = R; ; ) {
      const dotGit = path.join(dir, '.git');
      const stat = lstatOrAbsent(dotGit);
      if (stat === null) return 'unreadable';
      if (stat !== undefined) {
         if (!stat.isFile()) return 'present';
         let text: string;
         try {
            text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(dotGit));
         } catch {
            return 'unreadable';
         }
         const line = text.replace(/\r?\n$/, '');
         if (/[\r\n]/.test(line)) return 'present';
         if (!line.startsWith('gitdir: ')) return 'unreadable';
         const named = line.slice('gitdir: '.length);
         const target = lstatOrAbsent(path.isAbsolute(named) ? named : `${dir}${path.sep}${named}`);
         if (target === null) return 'unreadable';
         return target === undefined ? 'degraded' : 'present';
      }
      const parent = path.dirname(dir);
      if (parent === dir || ceilings.has(ceilingKey(parent))) return 'absent';
      dir = parent;
   }
}

/**
 * The {@link GitAnswer} for `root`. Git's toplevel read decides `repository`. Otherwise
 * only positive evidence gives `no-repository`: the file system showing no `.git`, or a
 * `.git` file naming metadata that is not there, or git's own first line of standard
 * error beginning `fatal: not a git repository` after git ran to its own exit. Neither
 * counts when this process inherits `GIT_DIR`, `GIT_WORK_TREE` or `GIT_COMMON_DIR`, with
 * any value: those point git at a repository the walk never examined, and no other
 * variable moves where git looks. Everything else, a missing git, a timeout, a signal,
 * any other message and an entry that cannot be read among them, is `no-answer`.
 */
export function gitAnswer(root: string): GitAnswer {
   let exited = false;
   let stderr = '';
   try {
      const out = execFileSync('git', ['-C', dirForGit(root), 'rev-parse', '--show-toplevel'], {
         encoding: 'utf8',
         stdio: ['ignore', 'pipe', 'pipe'],
         timeout: 10_000,
         env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' },
      });
      if (out.trim() !== '') return 'repository';
   } catch (e) {
      const { status, stderr: text } = e as { status?: unknown; stderr?: unknown };
      exited = typeof status === 'number' && status > 0;
      if (typeof text === 'string') stderr = text;
   }
   const elsewhere = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR'].some((k) => k in process.env);
   const evidence = repositoryEvidence(guardRoot(root));
   if (evidence === 'absent' || evidence === 'degraded') return elsewhere ? 'no-answer' : 'no-repository';
   if (evidence === 'unreadable' || !exited || elsewhere) return 'no-answer';
   const first = stderr.split('\n')[0]!.replace(/\r$/, '');
   return first.startsWith('fatal: not a git repository') ? 'no-repository' : 'no-answer';
}

/**
 * Last commit date (YYYY-MM-DD) of a file, or null when untracked, modified in
 * the working tree, or outside git. Callers fall back to the current date. Outside
 * Windows, a path holding a byte that is not UTF-8 reaches git as its bytes, so git
 * answers for the name on disk.
 */
export function gitLastModified(root: string, relPath: string): string | null {
   let onDisk: string | Buffer;
   try {
      onDisk = process.platform === 'win32' ? relPath : diskPath(relPath);
   } catch {
      return null;
   }
   const ask = (args: string[]): string | null =>
      typeof onDisk === 'string'
         ? git(root, [...args, '--', onDisk])
         : git(root, [...args, '--'], undefined, undefined, onDisk);
   const status = ask(['status', '--porcelain']);
   if (status === null || status.trim() !== '') return null;
   const out = ask(['log', '-1', '--format=%cs']);
   const date = out?.trim();
   return date ? date : null;
}

/** Content of the file at HEAD, or null (new file, no git, or no HEAD yet). */
export function gitShowHead(root: string, relPath: string): string | null {
   const top = gitToplevel(root);
   if (!top) return null;
   // Both sides resolved: on macOS /tmp is a symlink and git reports the resolved
   // toplevel, which would break the relative-path computation. The declared path is
   // walked from the root, so a link that leaves the root has no baseline, and the path
   // handed to git is where it leads, in the case the filesystem holds; a file missing
   // from the working tree still names its committed copy.
   const resolvedTop = guardRoot(top);
   const resolvedFile = resolvedUnderRoot(root, path.join(root, relPath));
   if (resolvedFile === null) return null;
   const fromTop = toPosix(path.relative(resolvedTop, resolvedFile));
   return git(root, ['show', `HEAD:${fromTop}`]);
}

/**
 * Tracked files under a repository-relative path, or null when `root` is not in
 * git. Backs the onboarding-workspace preflight: `.leji/` must hold no tracked
 * files before private artifacts may land there.
 */
export function trackedUnder(root: string, rel: string): string[] | null {
   const top = gitToplevel(root);
   if (!top) return null;
   const out = git(root, ['ls-files', '--', rel]);
   if (out === null) return null;
   return out
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
}

/**
 * Working-tree state for the init/adopt dirty-guard. null when `root` is not in
 * git (no commit-backed undo, so the guard does not apply); true when clean;
 * false on any uncommitted change (staged, unstaged, or untracked). The guard
 * refuses to mutate a dirty tree so writes stay reversible via git restore/clean.
 */
export function workingTreeClean(root: string): boolean | null {
   const top = gitToplevel(root);
   if (!top) return null;
   const status = git(top, ['status', '--porcelain', '--untracked-files=all']);
   if (status === null) return null;
   return status.trim() === '';
}
