import * as crypto from 'node:crypto';
import fs from './diskfs.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { exists, guardRoot, isDir, isFile, mkdirpGuarded, readTextWithin, resolvedUnderRoot } from './fsx.js';
import { dirForGit } from './git.js';
import { MOUNTS_REL } from './layout.js';
import { type LejiIgnoreContext, ensureLejiIgnoreFile, newLejiIgnoreContext } from './leji-ignore.js';
import { type Manifest, allStringsScalar } from './manifest.js';
import { schemaErrors } from './schemas.js';
import { byteCompare } from './text.js';
import { nameFromDisk, shownName } from './diskname.js';

/**
 * The federation resolver: materializes a mount's pinned layer projection into
 * the gitignored cache under `.leji/mounts/` (distribution.md pattern 3).
 *
 * Contracts:
 * - The pin is resolved from a git object store, never a working tree.
 * - the projection includes the closure `spec/distribution.md` defines for a
 *   mount. Gitlinks are recorded in metadata, never materialized; LFS pointers
 *   extract as the pointers they are.
 * - Caches are keyed by sha256(source identity \n pin \n cache format version) and
 *   published by rename-if-absent under a `complete` marker; no global lock.
 * - The sidecar is evidence, never proof: verification reads the object store.
 * - No network unless the caller passes fetch: true (git fetch into the
 *   resolver-managed store); everything else is offline.
 * - The witness namespace is the resolver's own: `hydrate --fetch` and
 *   `update-pin --fetch` write refs/leji-witness/v1/ in the managed store, so pin
 *   ancestry has a ref to compare against without `status` ever fetching.
 */

/** The single cache-invalidation epoch: bump it and every key changes.
 * "2": the projection closure (boot profile, machine artifacts, category indexes,
 * bound agent profiles, indexed governed paths) replaced the root-tree-only
 * extraction; entries under "1" hold incomplete projections for the same pin. */
export const CACHE_FORMAT_VERSION = '2';

/** The resolver-owned witness namespace in the managed store. */
export const WITNESS_REF_NAMESPACE = 'refs/leji-witness';

/** The resolver-owned pin namespace: what keeps the version of record from being pruned. */
export const PIN_REF_NAMESPACE = 'refs/leji-pin';

/** Normative projection limits, identical across SDKs. */
export const MAX_PROJECTION_FILES = 65536;
export const MAX_PROJECTION_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_PROJECTION_PATH = 4096;

/**
 * What one whole-tree listing may occupy in transport.
 *
 * This bounds tree *metadata* (one mode/type/oid/path record per entry in the
 * pinned commit), not projected content, which is what MAX_PROJECTION_BYTES caps.
 * The two are deliberately different numbers: the listing enumerates the entire
 * repository so that selection can happen in-process, so capping it at the
 * content limit would fail a large repository that holds a perfectly small valid
 * projection. At the normative 65,536-file limit this leaves about 4 KiB per
 * entry, against a path limit of MAX_PROJECTION_PATH and roughly 60 bytes of
 * fixed record overhead.
 */
export const MAX_TREE_LISTING_BYTES = 256 * 1024 * 1024;

export interface MountDecl {
   name: string;
   source: string;
   pin: string;
   trackingRef?: string;
}

/**
 * Why a projection failed, tagged where the failure is created and carried
 * outward unchanged. `unavailable` is degraded knowledge of the pinned layer (the
 * declaration is sound; the pin's content is missing or malformed), `safety` is a
 * guard the projection refuses to cross. Nothing downstream re-derives the class
 * from the detail text: a stable sentence is output, never a classifier.
 */
export type ProjectionFailureKind = 'unavailable' | 'safety';

/** Purely derived state: every field is recomputable from the manifest and the
 * cache, so last-writer-wins is correct by construction. */
export interface HydrateOutcome {
   name: string;
   status: 'hydrated' | 'cached' | 'unavailable' | 'error';
   detail?: string;
   cacheKey?: string;
   objectSource?: string;
   /** Present when `--fetch` was requested: did the managed store get established? */
   storeFetched?: boolean;
   /** Present only when this run attempted the witness refresh and it did not
    * publish. The run reporting on itself, never a remembered observation: nothing
    * about it is recorded, and a later `status` neither reads nor reports it. */
   witnessRefreshFailed?: boolean;
   /** Present when the projection itself decided this outcome, which separates an
    * `unavailable` mount whose pinned layer would not project from one no reachable
    * object store holds. */
   projectionFailed?: boolean;
}

export interface LocateResult {
   name: string;
   sourceIdentity: string | null;
   pin: string | null;
   present: boolean;
   verified: boolean;
   path: string | null;
   detail?: string;
}

export interface StatusResult {
   name: string;
   sourceIdentity: string | null;
   pin: string;
   trackingRef: string | null;
   present: boolean;
   verified: boolean | null;
   pinReport: {
      state: 'behind' | 'ahead' | 'diverged' | 'unrelated' | 'up-to-date' | 'unknown';
      /** Omitted, never null, when a count was not computed. */
      behind?: number;
      ahead?: number;
      comparedRef: string | null;
      /** Which repository the pin and the witness were both read from. */
      comparisonRepository: 'managed-store' | 'hint' | 'submodule' | null;
      /** `managed`: the resolver's own witness ref; `unmanaged`: a ref the tool does not own. */
      witnessProvenance: 'managed' | 'unmanaged' | null;
      /** Commit-ancestry completeness only: unshallow history and both counts
       * computed. Never a claim that the remote was observed. */
      ancestryComplete: boolean;
      /** Stable code, present only when the report is degraded. */
      reason?: string;
      observedAt: string;
   };
}

/**
 * Normalize a repository locator to its canonical identity: https://, ssh://, or
 * SCP-style (git@host:path, rewritten to ssh://git@host/path). Lowercases scheme
 * and host, strips userinfo except the ssh user, strips one trailing "/" and one
 * trailing ".git". Returns null for anything else (local paths belong in hints).
 */
export function normalizeSource(raw: string): string | null {
   let s = raw.trim();
   if (s === '') return null;
   // SCP-style: user@host:path (no scheme, single colon before the path).
   const scp = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(s);
   if (scp) s = `ssh://${scp[1]}@${scp[2]}/${scp[3]}`;
   const m = /^(https|ssh):\/\/(?:([^@/]+)@)?([A-Za-z0-9.-]+)(?::(\d+))?\/(.*)$/.exec(s);
   if (!m) return null;
   const scheme = m[1].toLowerCase();
   const user = m[2];
   const host = m[3].toLowerCase();
   const port = m[4] ? `:${m[4]}` : '';
   let p = m[5];
   if (p.endsWith('/')) p = p.slice(0, -1);
   if (p.endsWith('.git')) p = p.slice(0, -4);
   if (p === '' || p.includes('\\')) return null;
   // Userinfo is stripped except the ssh user; credentials never enter identities.
   const userPart = scheme === 'ssh' && user ? `${user.split(':')[0]}@` : '';
   return `${scheme}://${userPart}${host}${port}/${p}`;
}

export function sha256Hex(input: string | Buffer): string {
   return crypto.createHash('sha256').update(input).digest('hex');
}

export function cacheKeyFor(sourceIdentity: string, pin: string): string {
   return sha256Hex(`${sourceIdentity}\n${pin}\n${CACHE_FORMAT_VERSION}`);
}

export function mountsDir(root: string): string {
   return path.join(root, MOUNTS_REL);
}

/**
 * Establish one mounts DESTINATION (a managed store, a cache entry, a staging
 * directory) through the write chokepoint, and hand back the RESOLVED directory it
 * was created at. Null when the rule refuses it: a planted `.leji/mounts` symlink
 * into another role or out of the repository is caught here, once, instead of being
 * followed by every per-entry write underneath.
 *
 * The per-entry protocol below (hashed identities, contained relative paths, the
 * symlink-escape rules, publish-by-rename) is the declared exception to the
 * chokepoint, and it holds only because every one of its acts happens under a root
 * this function checked and returned, never under a path re-joined from `root`.
 */
function establishMountsDir(root: string, dirAbs: string, ignoreContext?: LejiIgnoreContext): string | null {
   // Every caller builds `dirAbs` under the `root` it hands here, so it is spelled
   // under the resolved root the chokepoint is handed, which is the one it holds.
   const rootReal = guardRoot(root);
   const established = mkdirpGuarded(rootReal, path.join(rootReal, path.relative(root, dirAbs)), MOUNTS_REL);
   if (!established.ok) return null;
   // A role under `.leji/` now exists, so the tool's own ignore file is ensured here
   // as it is at every other establisher. A refusal is this destination refusing:
   // the caller reports it as it reports any destination it could not establish.
   if (ensureLejiIgnoreFile(root, ignoreContext) === 'refused') return null;
   return established.real;
}

/** Machine-local resolution hints (never committed): .leji/mounts.local.json. */
export function readHints(root: string): Record<string, string> {
   const raw = readTextWithin(path.resolve(root), path.join(root, '.leji', 'mounts.local.json'));
   if (raw === null) return {};
   try {
      const parsed = JSON.parse(raw) as { mounts?: Record<string, { repo?: unknown }> };
      const out: Record<string, string> = {};
      for (const [name, entry] of Object.entries(parsed.mounts ?? {})) {
         if (entry && typeof entry.repo === 'string' && entry.repo !== '') out[name] = entry.repo;
      }
      return out;
   } catch {
      return {};
   }
}

/**
 * Configuration every git process the resolver starts runs under. A command-line value
 * is read after every configuration file, so these win over the repository's own.
 *
 * A store, a hint and a submodule are repositories this code did not write every byte
 * of, and git runs a repository's hooks on ordinary commands. No hook is ever wanted
 * here, so the hooks path names a place no file can stand under on any platform: below
 * a device on POSIX, and through a name Windows does not allow on Windows, where
 * `/dev/null` alone is an ordinary path any user can create. The two event switches
 * stop hooks that configuration defines, on the git versions that honour them. No
 * declared source is reached through the `ext` transport, whose address is a command
 * line. This is a short list and not a sandbox: git still reads the rest of a
 * repository's configuration.
 */
const GIT_OVERRIDES = [
   '-c',
   'core.hooksPath=/dev/null/?',
   '-c',
   'protocol.ext.allow=never',
   '-c',
   'hook.reference-transaction.enabled=false',
   '-c',
   'hook.pre-auto-gc.enabled=false',
];

/** The resolver writes each pathspec's magic itself and asks git to read it as written,
 * so the variables that change how git reads every pathspec are not passed on. */
const PATHSPEC_VARIABLES: ReadonlySet<string> = new Set([
   'GIT_LITERAL_PATHSPECS',
   'GIT_GLOB_PATHSPECS',
   'GIT_NOGLOB_PATHSPECS',
   'GIT_ICASE_PATHSPECS',
]);

/** `env` without the pathspec variables. Windows reads an environment name without
 * regard to case, so there a name in any case is removed. */
export function withoutPathspecVariables(
   env: NodeJS.ProcessEnv,
   platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
   const fold = platform === 'win32';
   return Object.fromEntries(
      Object.entries(env).filter(([name]) => !PATHSPEC_VARIABLES.has(fold ? name.toUpperCase() : name)),
   );
}

/** `env` with the entry `ext` taken out of an inherited `GIT_ALLOW_PROTOCOL`. Git reads
 * that list in place of the `protocol.*.allow` configuration, so an `ext` entry there
 * would reopen the transport the overrides close. Every other entry stays, in order,
 * and a list that held only `ext` becomes empty, which allows nothing: the user's
 * restriction is never widened. The name is matched as the pathspec variables are. */
export function withoutExtTransport(
   env: NodeJS.ProcessEnv,
   platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
   const fold = platform === 'win32';
   return Object.fromEntries(
      Object.entries(env).map(([name, value]) =>
         (fold ? name.toUpperCase() : name) === 'GIT_ALLOW_PROTOCOL' && value !== undefined
            ? [
                 name,
                 value
                    .split(':')
                    .filter((entry) => entry !== 'ext')
                    .join(':'),
              ]
            : [name, value],
      ),
   );
}

/** The inherited names that begin `GIT_` and still reach the git processes the resolver
 * starts. None of them says where a repository, an object store, a ref store, an index or
 * a work tree is. */
export const MOUNTS_KEPT_GIT_ENV: ReadonlySet<string> = new Set([
   // The bounds of git's upward search for a repository.
   'GIT_CEILING_DIRECTORIES',
   'GIT_DISCOVERY_ACROSS_FILESYSTEM',
   // Where git's own programs are installed.
   'GIT_EXEC_PATH',
   // The program fetch runs in place of ssh, and how its arguments are spelled.
   'GIT_SSH',
   'GIT_SSH_COMMAND',
   'GIT_SSH_VARIANT',
   // The program git asks for a password.
   'GIT_ASKPASS',
   // The proxy for the git protocol.
   'GIT_PROXY_COMMAND',
   // Which protocols may be used: each can only refuse a transport.
   'GIT_ALLOW_PROTOCOL',
   'GIT_PROTOCOL_FROM_USER',
   // TLS to the server.
   'GIT_SSL_NO_VERIFY',
   'GIT_SSL_CAINFO',
   'GIT_SSL_CAPATH',
   'GIT_SSL_CERT',
   'GIT_SSL_KEY',
   'GIT_SSL_CERT_PASSWORD_PROTECTED',
   'GIT_SSL_CERT_TYPE',
   'GIT_SSL_KEY_TYPE',
   'GIT_SSL_VERSION',
   'GIT_SSL_CIPHER_LIST',
   // An HTTPS proxy.
   'GIT_HTTP_PROXY_AUTHMETHOD',
   'GIT_PROXY_SSL_CAINFO',
   'GIT_PROXY_SSL_CERT',
   'GIT_PROXY_SSL_KEY',
   'GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED',
   // HTTP behaviour.
   'GIT_HTTP_USER_AGENT',
   'GIT_HTTP_LOW_SPEED_LIMIT',
   'GIT_HTTP_LOW_SPEED_TIME',
   'GIT_HTTP_MAX_REQUESTS',
   'GIT_HTTP_KEEPALIVE_IDLE',
   'GIT_HTTP_KEEPALIVE_INTERVAL',
   'GIT_HTTP_KEEPALIVE_COUNT',
   'GIT_HTTP_RETRY_AFTER',
   'GIT_HTTP_MAX_RETRIES',
   'GIT_HTTP_MAX_RETRY_TIME',
   'GIT_CURL_FTP_NO_EPSV',
   // Where the user's git configuration comes from, with the numbered pairs below.
   'GIT_CONFIG_GLOBAL',
   'GIT_CONFIG_SYSTEM',
   'GIT_CONFIG_NOSYSTEM',
   'GIT_CONFIG_COUNT',
   // Git's switch that makes every repository look owned by another user: it can only make
   // git refuse a repository.
   'GIT_TEST_ASSUME_DIFFERENT_OWNER',
]);

/** The numbered configuration pairs `GIT_CONFIG_COUNT` counts. */
export const MOUNTS_KEPT_GIT_ENV_INDEXED = /^GIT_CONFIG_(KEY|VALUE)_[0-9]+$/;

/**
 * The inherited part of a resolver git process's environment: `inherited` without the
 * names that begin `GIT_`, except the kept ones. Every command here names the repository
 * it acts on, but git reads the repository, its object store, its ref store, its index and
 * its work tree from the environment before it looks at `-C`, and the names that can do
 * that grow with git, so the list is of what is kept: the bounds of git's search, the place
 * of git's own programs, the variables git documents for its transport settings, since
 * `--fetch` is where the resolver reaches a remote, the sources of the user's git
 * configuration, and one switch that can only make git refuse a repository. Every name
 * that does not begin `GIT_` passes with its own spelling and value.
 *
 * Windows looks a name up without regard to case, so there a kept name is handed on once,
 * spelled in upper case, with the value a read of that name returns: git and every reader
 * of the environment in this process see one value. Computed at each call, since the
 * environment can change between calls; `inherited` is not changed.
 */
export function inheritedEnvForGit(
   inherited: NodeJS.ProcessEnv = process.env,
   platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
   const windows = platform === 'win32';
   const out: [string, string | undefined][] = [];
   for (const key of Object.keys(inherited)) {
      if (inherited[key] === undefined) continue;
      const name = windows ? key.replace(/[a-z]/g, (c) => c.toUpperCase()) : key;
      if (!name.startsWith('GIT_')) out.push([key, inherited[key]]);
      else if (MOUNTS_KEPT_GIT_ENV.has(name) || MOUNTS_KEPT_GIT_ENV_INDEXED.test(name)) {
         if (!windows) out.push([key, inherited[key]]);
         else if (inherited[name] !== undefined) out.push([name, inherited[name]]);
      }
   }
   return Object.fromEntries(out);
}

/** Run git with a fixed, non-interactive environment; argv-array only, never a shell. */
export function runGit(
   args: string[],
   opts: { cwd?: string; maxBuffer?: number } = {},
): {
   ok: boolean;
   stdout: Buffer;
   /** git's exit status: callers that read an answer out of it (merge-base) must
    * separate the answer's exit codes from operational failure. */
   code: number | null;
   error?: string;
   /** The output did not fit `maxBuffer`. Tagged here, where the errno is still
    * available, so no caller has to recognize a transport failure by its message. */
   overflowed?: boolean;
   /** No git program could be found: the one failure a caller may read as "no git here". */
   missing?: boolean;
} {
   try {
      const stdout = execFileSync('git', ['--no-replace-objects', ...GIT_OVERRIDES, ...args], {
         cwd: opts.cwd,
         env: {
            ...withoutExtTransport(withoutPathspecVariables(inheritedEnvForGit())),
            LC_ALL: 'C',
            GIT_PAGER: 'cat',
            GIT_TERMINAL_PROMPT: '0',
            GIT_OPTIONAL_LOCKS: '0',
            // A promisor clone used as a hint or submodule would otherwise reach the
            // network from commands documented as offline.
            GIT_NO_LAZY_FETCH: '1',
         },
         maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
         stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout), code: 0 };
   } catch (e) {
      const err = e as { stderr?: Buffer; message?: string; status?: number | null; code?: string };
      const stderr = err.stderr ? err.stderr.toString('utf8').trim() : '';
      return {
         ok: false,
         stdout: Buffer.alloc(0),
         code: typeof err.status === 'number' ? err.status : null,
         error: stderr || err.message || 'git failed',
         // Node reports an exceeded maxBuffer as ENOBUFS with no exit status.
         ...(err.code === 'ENOBUFS' ? { overflowed: true } : {}),
         ...(err.code === 'ENOENT' && typeof err.status !== 'number' ? { missing: true } : {}),
      };
   }
}

function isGitRepo(dir: string): boolean {
   if (!isDir(dir)) return false;
   return runGit(['-C', dir, 'rev-parse', '--git-dir'], {}).ok;
}

/** The leading arguments of a git command on `repo`. With `safe.bareRepository` set to
 * `explicit`, git refuses a bare repository it finds by searching from a directory, and
 * the managed store is one. The resolver made the store and owns it, so its own commands
 * on the store lift that policy for themselves alone; every other repository, a hint's
 * and the one that holds the context layer included, keeps git's policy. */
export function gitRepoArgs(repo: string, managedStore = false): string[] {
   return managedStore ? ['-C', repo, '-c', 'safe.bareRepository=all'] : ['-C', repo];
}

/** Git's output as the bytes it printed, less one trailing line feed and a carriage
 * return directly before it. Nothing else is removed: a path git prints may begin or end
 * with a space, and an inherited `GIT_DIR` is printed as given. */
function gitAnswer(stdout: Buffer): string {
   let text = stdout.toString('latin1');
   if (text.endsWith('\n')) {
      text = text.slice(0, -1);
      if (text.endsWith('\r')) text = text.slice(0, -1);
   }
   return text;
}

/** True when `dir` is a repository of its own. Git searches upward, so for a store
 * directory that is not a repository it answers with the repository whose work tree the
 * store sits in, and every `git -C <store>` after that would read and write there. Only
 * git's `.` says the search ended at the store. That question lifts git's bare-repository
 * policy, and lifted from a directory that is not a repository, the search would be
 * answered by a bare repository around it. So git is first asked, without opening any
 * repository, whether this directory is one. */
function isStoreRepo(dir: string): boolean {
   if (!isDir(dir)) return false;
   const shape = runGit(['-C', dir, 'rev-parse', '--resolve-git-dir', '.']);
   if (!shape.ok || gitAnswer(shape.stdout) !== '.') return false;
   const r = runGit([...gitRepoArgs(dir, true), 'rev-parse', '--git-dir']);
   return r.ok && gitAnswer(r.stdout) === '.';
}

/** Make the store a repository of its own when it is not one, and say whether it now is.
 * The init is trusted only by a second test: `git init` exits 0 on a directory it could
 * not make a repository, and with a `GIT_DIR` in the environment the commands that follow
 * would act on another repository. */
function ensureStoreRepo(store: string): boolean {
   if (isStoreRepo(store)) return true;
   if (!runGit(['init', '--bare', '-q', store]).ok) return false;
   return isStoreRepo(store);
}

/** Git's common directory for `dir` as an absolute path, or null when git gives none. A
 * git before 2.31 does not know `--path-format`, prints it back and exits 0, so only one
 * line that is an absolute path counts as an answer. */
function commonGitDir(dir: string): string | null {
   const r = runGit(['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
   if (!r.ok) return null;
   const answer = gitAnswer(r.stdout);
   return answer !== '' && !answer.includes('\n') && path.isAbsolute(answer) ? answer : null;
}

/** True when a submodule path is a repository of its own, apart from the one that holds
 * the context layer. A submodule that is not initialized is an empty directory, which git
 * answers for with the repository around it. Git answers for the context layer's own
 * repository, and for a worktree of it, exactly as for a submodule, so the common
 * directories git gives are compared. Where git gives the root none, a ceiling in the
 * environment may be what hides the root's repository, so no path counts then. */
function isOwnWorkTree(dir: string, root: string): boolean {
   if (!isDir(dir)) return false;
   const top = runGit(['-C', dir, 'rev-parse', '--is-inside-work-tree', '--show-prefix']);
   if (!top.ok) return false;
   // Git ends each line with a line feed, and only a carriage return directly before one
   // is part of that ending, so the raw text is two lines and nothing after the last.
   const parts = top.stdout.toString('latin1').split('\n');
   if (parts.length !== 3 || parts[2] !== '') return false;
   const [first, second] = parts.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
   if (first !== 'true' || second !== '') return false;
   const own = commonGitDir(dir);
   if (own === null) return false;
   const layers = commonGitDir(root);
   if (layers === null) return (process.env.GIT_CEILING_DIRECTORIES ?? '') === '';
   return own !== layers;
}

function hasCommit(repo: string, pin: string, managedStore = false): boolean {
   return runGit([...gitRepoArgs(repo, managedStore), 'cat-file', '-e', `${pin}^{commit}`]).ok;
}

/** Resolve a revision to a commit id in `repo`; null when it does not resolve. */
export function revOid(repo: string, rev: string, managedStore = false): string | null {
   const r = runGit([...gitRepoArgs(repo, managedStore), 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
   return r.ok ? r.stdout.toString('utf8').trim() : null;
}

/** The resolver-managed bare store for a source identity. */
function storeDir(root: string, sourceIdentity: string): string {
   return path.join(mountsDir(root), 'store', sha256Hex(sourceIdentity));
}

/** The managed store's location by the walk from the root, or null when the walk refuses
 * it. Every read of the store and every git command run in it takes this location: a
 * link at `.leji` or below it would otherwise carry them out of the repository. */
function storeLocation(root: string, sourceIdentity: string): string | null {
   return resolvedUnderRoot(root, storeDir(root, sourceIdentity));
}

/**
 * A declared witness ref is a fully qualified branch or tag that `git
 * check-ref-format` would accept: no control characters, whitespace, glob or
 * revision metacharacters, no `..`, `@{`, empty or dot-leading component,
 * `.lock` suffix, or trailing `/` or `.`.
 */
export function validTrackingRef(ref: string): boolean {
   if (!/^refs\/(heads|tags)\//.test(ref)) return false;
   // Control characters, space, and the glob and revision metacharacters git forbids.
   if (/[\u0000-\u0020\u007F~^:?*[\\]/.test(ref)) return false;
   if (ref.includes('..') || ref.includes('@{')) return false;
   if (ref.endsWith('/') || ref.endsWith('.')) return false;
   const components = ref.split('/');
   if (components.length < 3) return false;
   return components.every((c) => c !== '' && !c.startsWith('.') && !c.endsWith('.lock'));
}

/**
 * The managed witness ref for a source and its tracking ref:
 * refs/leji-witness/v1/<sha256(identity)>/<sha256(trackingRef)>. Both components
 * are fixed-length lowercase hex, so no declaration can outgrow a filesystem's
 * per-component limit and no case-insensitive filesystem folds two onto one.
 */
export function witnessRefFor(sourceIdentity: string, trackingRef: string): string {
   return `${WITNESS_REF_NAMESPACE}/v1/${sha256Hex(sourceIdentity)}/${sha256Hex(trackingRef)}`;
}

/**
 * The ref that retains a pin in the managed store: refs/leji-pin/v1/<source-key>/<oid>.
 * A fetch leaves the pin reachable only through FETCH_HEAD, which the witness fetch
 * then overwrites: without this ref, git maintenance may prune the version of record.
 */
export function pinRefFor(sourceIdentity: string, pinOid: string): string {
   return `${PIN_REF_NAMESPACE}/v1/${sha256Hex(sourceIdentity)}/${pinOid}`;
}

/** Discover host submodules whose .gitmodules URL normalizes to the identity. */
function submoduleCandidates(root: string, sourceIdentity: string): string[] {
   const raw = readTextWithin(path.resolve(root), path.join(root, '.gitmodules'));
   if (raw === null) return [];
   const out: string[] = [];
   let currentPath: string | null = null;
   for (const line of raw.split('\n')) {
      const sec = /^\s*\[submodule\s+"(.+)"\]\s*$/.exec(line);
      if (sec) currentPath = null;
      const pm = /^\s*path\s*=\s*(.+?)\s*$/.exec(line);
      if (pm) currentPath = pm[1];
      const um = /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
      if (um && currentPath) {
         const ident = normalizeSource(um[1]);
         if (ident !== null && ident === sourceIdentity) out.push(path.join(root, currentPath));
      }
   }
   // Each path is walked from the root, and git runs on the location: a submodule path
   // that leads out of the root is no candidate.
   return out.map((p) => resolvedUnderRoot(root, p)).filter((p): p is string => p !== null && isOwnWorkTree(p, root));
}

export type ObjectSourceKind = 'hint' | 'store' | 'submodule';

/**
 * Every object source holding the pin, in the deterministic offline precedence:
 * explicit hint, then the resolver-managed store, then a unique matching
 * submodule. Ambiguous submodule matches are reported, never ordered around: the
 * flag is about the submodules alone, because a caller that walks past the other
 * candidates ends up with repositories it never consulted either way.
 * Callers needing a second operand (a witness ref) walk the list; callers needing
 * only the pin take the first.
 */
export function objectSourceCandidates(
   root: string,
   mount: MountDecl,
   sourceIdentity: string,
   tracked?: boolean,
): { candidates: { repo: string; kind: ObjectSourceKind }[]; ambiguous: boolean } {
   const candidates: { repo: string; kind: ObjectSourceKind }[] = [];
   const hint = readHints(root)[mount.name];
   if (hint) {
      const abs = path.isAbsolute(hint) ? hint : path.join(root, hint);
      if (isGitRepo(abs) && hasCommit(abs, mount.pin)) candidates.push({ repo: abs, kind: 'hint' });
   }
   if (!mountsTracked(root, tracked)) {
      const store = storeLocation(root, sourceIdentity);
      if (store !== null && isStoreRepo(store) && hasCommit(store, mount.pin, true)) {
         candidates.push({ repo: store, kind: 'store' });
      }
   }
   const subs = submoduleCandidates(root, sourceIdentity);
   if (subs.length === 1 && hasCommit(subs[0], mount.pin)) candidates.push({ repo: subs[0], kind: 'submodule' });
   return { candidates, ambiguous: subs.length > 1 };
}

/** The first object source holding the pin: what hydration projects from. */
export function findObjectSource(
   root: string,
   mount: MountDecl,
   sourceIdentity: string,
   tracked?: boolean,
): { repo: string | null; kind: ObjectSourceKind | null; ambiguous?: boolean } {
   const { candidates, ambiguous } = objectSourceCandidates(root, mount, sourceIdentity, tracked);
   if (candidates.length > 0) return { repo: candidates[0].repo, kind: candidates[0].kind };
   return { repo: null, kind: null, ...(ambiguous ? { ambiguous: true } : {}) };
}

/**
 * Establish the managed store and retain ONE commit in it: fetch the object by id
 * from the declared source when the store does not already hold it, then keep it
 * reachable under `refs/leji-pin/v1/`. Nothing here refreshes a witness, so a
 * caller that needs more than one commit retained pays exactly one round trip per
 * commit and no extra observation of a moving ref.
 *
 * The declared pin and an explicitly named target are both retained through this,
 * so the version of record and the version being moved to are equally safe from
 * git maintenance.
 */
/**
 * Test-only fault injection for {@link retainPinInStore}: with
 * LEJI_TEST_FAIL_PIN_REF set to a commit id, retaining exactly that commit fails at
 * the ref. It exists because the TARGET-retention refusal has no other reachable
 * path: by the time the target is retained, the comparison repository IS the
 * managed store and already holds the commit, so the fetch never runs and only the
 * ref update can fail.
 */
function retentionInjectedFailure(oid: string): boolean {
   return process.env.LEJI_TEST_FAIL_PIN_REF === oid;
}

export function retainPinInStore(
   root: string,
   mount: MountDecl,
   sourceIdentity: string,
   oid: string,
   ignoreContext?: LejiIgnoreContext,
): { repo: string | null; error?: string } {
   // Details are stable, Leji-authored text: git stderr never reaches output.
   const failed = (error: string) => ({ repo: null, error });
   // The locator becomes argv here: anything option-shaped is refused, never passed.
   if (mount.source.startsWith('-')) return failed('the source locator may not begin with "-"');
   if (mountsTracked(root)) return failed('the managed store could not be initialized');
   const store = establishMountsDir(root, storeDir(root, sourceIdentity), ignoreContext);
   if (store === null) return failed('the managed store could not be initialized');
   if (!ensureStoreRepo(store)) return failed('the managed store could not be initialized');
   // A commit id is immutable: a store that already holds it needs no round trip.
   // The id is resolved directly, never read back out of FETCH_HEAD, so the fetch
   // has no reason to write one and races with a concurrent fetch.
   if (!hasCommit(store, oid, true)) {
      const spec = [
         ...gitRepoArgs(store, true),
         '-c',
         'fetch.recurseSubmodules=no',
         'fetch',
         '-q',
         '--no-write-fetch-head',
         mount.source,
         oid,
      ];
      if (!runGit(spec).ok) return failed('the pin could not be fetched from the source');
   }
   // Retain it by a ref of our own: without it, git maintenance may prune the
   // version of record.
   const pinOid = revOid(store, oid, true);
   if (pinOid === null) return failed('fetched, but the pin is not reachable');
   if (
      retentionInjectedFailure(pinOid) ||
      !runGit([...gitRepoArgs(store, true), 'update-ref', pinRefFor(sourceIdentity, pinOid), pinOid]).ok
   ) {
      return failed('the pin could not be retained by a ref in the managed store');
   }
   return { repo: store };
}

/**
 * Fetch the pin and refresh the managed witness ref in the store. `status` never
 * fetches, so a mount whose pin a hint already resolves still needs its store
 * populated here.
 */
export function fetchIntoStore(
   root: string,
   mount: MountDecl,
   sourceIdentity: string,
   ignoreContext?: LejiIgnoreContext,
): { repo: string | null; witnessRefreshFailed?: boolean; error?: string; witnessError?: string } {
   const retained = retainPinInStore(root, mount, sourceIdentity, mount.pin, ignoreContext);
   if (retained.repo === null) return retained;
   const store = retained.repo;
   // The witness refresh is the second half of what `--fetch` was asked to do, so a
   // run that attempts it and does not publish says so on its own terms. Reported
   // only when it was actually attempted: a run that never got this far has already
   // reported the fetch failure that stopped it.
   if (mount.trackingRef !== undefined && validTrackingRef(mount.trackingRef)) {
      // The witness reason travels beside the flag, never in `error`: that one is
      // the store's own failure, and a mount whose store WAS established must not
      // start reporting the witness reason as the reason nothing holds its pin.
      const refreshed = refreshWitness(store, mount, sourceIdentity);
      if (!refreshed.ok) return { repo: store, witnessRefreshFailed: true, witnessError: refreshed.error };
   }
   return { repo: store };
}

/** The raw object a ref points at, unpeeled; null when the ref does not exist. */
export function refOid(repo: string, ref: string, managedStore = false): string | null {
   const r = runGit([...gitRepoArgs(repo, managedStore), 'rev-parse', '--verify', '--quiet', ref]);
   return r.ok ? r.stdout.toString('utf8').trim() : null;
}

/**
 * Refresh the managed witness ref: fetch the tracking ref to a unique temporary
 * ref, publish it onto the canonical witness with git's own compare-and-swap,
 * then drop the temporary. Forced (`+`), so the witness follows a non-fast-forward
 * upstream move. No lock: git's ref update is atomic, a lost swap means another
 * writer published first (a valid outcome), and a failure leaves the previous
 * witness in place.
 *
 * A refusal names which half did not happen, in stable Leji-authored text: the
 * caller reports the witness act, and the act alone says nothing about why.
 */
export function refreshWitness(
   store: string,
   mount: MountDecl,
   sourceIdentity: string,
): { ok: boolean; error?: string } {
   const witnessRef = witnessRefFor(sourceIdentity, mount.trackingRef!);
   const tempRef = `${WITNESS_REF_NAMESPACE}/tmp/${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
   const spec = `+${mount.trackingRef}:${tempRef}`;
   // `--no-write-fetch-head` for the same reason retention passes it: the ref this
   // fetch cares about is the temporary one in the refspec, and a FETCH_HEAD left
   // behind is a per-run path recorded inside the managed store.
   const fetch = runGit([
      ...gitRepoArgs(store, true),
      '-c',
      'fetch.recurseSubmodules=no',
      'fetch',
      '-q',
      '--no-write-fetch-head',
      mount.source,
      spec,
   ]);
   const tip = fetch.ok ? refOid(store, tempRef, true) : null;
   // An empty <oldvalue> is git's "must not exist yet".
   const expected = refOid(store, witnessRef, true) ?? '';
   let published = false;
   if (tip !== null) {
      const cas = runGit([...gitRepoArgs(store, true), 'update-ref', witnessRef, tip, expected]);
      if (cas.ok) {
         published = true;
      } else {
         // A lost compare-and-swap is only a confirmed mismatch on <oldvalue>: another
         // writer published while we fetched, which is a valid outcome. Permission,
         // malformed-ref, lock and disk failures are not lost races, so the ref itself
         // decides: a valid witness present means someone published, anything else is
         // an operational failure that must not read as success.
         published = refOid(store, witnessRef, true) !== null && refOid(store, witnessRef, true) !== expected;
      }
   }
   // Cleanup is not part of the outcome: the canonical ref has already moved, and a
   // surviving temporary is inert (nothing reads the tmp namespace as a witness).
   runGit([...gitRepoArgs(store, true), 'update-ref', '-d', tempRef]);
   if (published) return { ok: true };
   // Two failure classes, and no third: the tracking ref never arrived, or it
   // arrived and the canonical ref would not take it.
   return {
      ok: false,
      error:
         tip === null
            ? 'the tracking ref could not be fetched from the source'
            : 'the witness ref could not be published',
   };
}

interface TreeEntry {
   mode: string;
   type: string;
   oid: string;
   relPath: string;
}

/**
 * Every entry in the pinned tree, enumerated once and selected from in-process.
 *
 * Deliberately no pathspec: a declared path is a *name*, and git would read it as
 * a glob, so a governed file called `a[b].md` selects `ab.md` and reports itself
 * missing. One argv per indexed path also reaches ARG_MAX long before the
 * file-count limit does. Both hazards are structural, and both disappear when the
 * only thing git is asked for is the tree.
 *
 * Because the enumeration is the whole repository, nothing here may fail on an
 * entry the projection does not select. A path with no UTF-8 form is therefore
 * routed by `selectsRawPath` before it is judged: inside the projection it is the
 * safety failure it has always been, outside it is another repository's business.
 */
function listTree(
   repo: string,
   pin: string,
   selectsRawPath: (raw: Buffer) => boolean,
   managedStore = false,
): { entries: TreeEntry[]; error?: string; kind?: ProjectionFailureKind } {
   const args = [...gitRepoArgs(repo, managedStore), 'ls-tree', '-r', '-z', '--full-tree', pin];
   const r = runGit(args, { maxBuffer: MAX_TREE_LISTING_BYTES });
   if (!r.ok) {
      // Transport, not content: the listing did not fit, so nothing can be said
      // about the projection either way.
      if (r.overflowed) {
         return { entries: [], error: 'the pinned tree listing exceeds the transport limit', kind: 'safety' };
      }
      return { entries: [], error: 'the pinned tree could not be listed', kind: 'safety' };
   }
   const entries: TreeEntry[] = [];
   for (const chunk of r.stdout.toString('binary').split('\0')) {
      if (chunk === '') continue;
      const tab = chunk.indexOf('\t');
      if (tab < 0) continue;
      const [mode, type, oid] = chunk.slice(0, tab).split(' ');
      const rawPath = Buffer.from(chunk.slice(tab + 1), 'binary');
      const utf8 = rawPath.toString('utf8');
      if (Buffer.from(utf8, 'utf8').compare(rawPath) !== 0) {
         // The routing decision needs no decode: the selections compare as bytes.
         if (!selectsRawPath(rawPath)) continue;
         const shown = shownName(nameFromDisk(rawPath));
         return { entries: [], error: `non-UTF-8 path in the pinned tree: ${shown}`, kind: 'safety' };
      }
      entries.push({ mode, type, oid, relPath: utf8 });
   }
   return { entries };
}

function catBlob(repo: string, oid: string, managedStore = false): Buffer | null {
   const r = runGit([...gitRepoArgs(repo, managedStore), 'cat-file', 'blob', oid], { maxBuffer: MAX_PROJECTION_BYTES });
   return r.ok ? r.stdout : null;
}

function containedRelPath(p: string): boolean {
   // UTF-8 bytes, which is the unit the limit is declared in and the only one the
   // three SDKs can agree on: `p.length` is UTF-16 code units here, code points in
   // Python and bytes in Go, so one constant was three different thresholds and a
   // path of astral characters crossed them at three different lengths.
   if (p === '' || Buffer.byteLength(p, 'utf8') > MAX_PROJECTION_PATH) return false;
   if (p.startsWith('/') || p.includes('\\')) return false;
   const segs = p.split('/');
   return segs.every((s) => s !== '' && s !== '.' && s !== '..');
}

/**
 * A parsed JSON value that may be dereferenced as a mapping. Pinned content is
 * untrusted and only has to be valid JSON to get this far, so every property
 * access on it clears this first: `null` is `typeof "object"` in JavaScript and an
 * array is not a mapping, and either one reaching a dereference throws where the
 * closure owes its caller a tagged failure instead.
 */
function isRecord(v: unknown): v is Record<string, unknown> {
   return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Normalize a manifest-declared directory path ("docs/", "./docs") to a prefix. */
function declaredDir(p: string): string | null {
   let s = p.trim();
   if (s.startsWith('./')) s = s.slice(2);
   while (s.endsWith('/')) s = s.slice(0, -1);
   if (s === '' || s === '.') return '';
   return containedRelPath(s) ? s : null;
}

export interface ProjectionResult {
   ok: boolean;
   error?: string;
   /** Set with `error`, never without it. */
   kind?: ProjectionFailureKind;
   commit?: string;
   tree?: string;
   files?: number;
   bytes?: number;
   gitlinks?: { path: string; oid: string }[];
   siblingName?: string;
}

/** Normalize a manifest-declared file path ("./docs/x.md") for use as a selection. */
function declaredFile(p: string): string | null {
   let s = p.trim();
   if (s.startsWith('./')) s = s.slice(2);
   return containedRelPath(s) ? s : null;
}

interface ClosureResult {
   ok: boolean;
   error?: string;
   /** Set with `error`, never without it. */
   kind?: ProjectionFailureKind;
   commit?: string;
   tree?: string;
   siblingName?: string;
   /** Directory prefixes ('.' = whole tree): the symlink-containment set. */
   prefixes?: Set<string>;
   /** Blob entries to materialize, deduplicated, path-validated. */
   writes?: { relPath: string; oid: string; mode: number }[];
   symlinks?: { relPath: string; target: string }[];
   gitlinks?: { path: string; oid: string }[];
}

/**
 * Compute the layer-projection closure at a pinned commit: the deduplicated union of
 * the root manifest, the rootPath tree, the boot profile, the machine artifacts when
 * present, the profiles/decisions trees when present, every bound agent profile,
 * every category index, and every governed path in the pinned generated index. The
 * sibling's own manifest at the pin defines the projection; the host never curates it.
 *
 * The failure boundary: a referenced or schema-required file absent from the pinned
 * tree fails the closure with a code naming the declaring artifact and the missing
 * path; an absent directory or an absent defaulted machine artifact contributes
 * nothing (git cannot represent an empty directory; a core layer has no index).
 * Everything runs against the object store only: no working tree, no network.
 *
 * Every failure is tagged with its class where it is created, so the caller decides
 * unavailability from provenance rather than from the sentence it is about to print.
 */
function computeClosure(repo: string, pin: string, managedStore = false): ClosureResult {
   const unavailable = (error: string): ClosureResult => ({ ok: false, error, kind: 'unavailable' });
   const unsafe = (error: string): ClosureResult => ({ ok: false, error, kind: 'safety' });

   const commitR = runGit([...gitRepoArgs(repo, managedStore), 'rev-parse', `${pin}^{commit}`]);
   if (!commitR.ok) return unavailable('pin does not resolve to a commit');
   const commit = commitR.stdout.toString('utf8').trim();
   const treeR = runGit([...gitRepoArgs(repo, managedStore), 'rev-parse', `${pin}^{tree}`]);
   const tree = treeR.ok ? treeR.stdout.toString('utf8').trim() : '';

   const manifestRaw = runGit([...gitRepoArgs(repo, managedStore), 'cat-file', 'blob', `${commit}:leji.json`]);
   if (!manifestRaw.ok) return unavailable('the pinned tree has no leji.json at its root');
   let parsedManifest: unknown;
   try {
      parsedManifest = JSON.parse(manifestRaw.stdout.toString('utf8'));
   } catch {
      return unavailable('the pinned leji.json is not valid JSON');
   }
   // A sibling manifest is untrusted input like any other: its strings reach hashing,
   // sorting and path construction, so they clear the same scalar gate as the host's.
   // The gate runs before the shape guard, so a malformed string is reported as the
   // safety failure it is whatever shape carried it.
   if (!allStringsScalar(parsedManifest)) {
      return unsafe('the pinned leji.json contains a malformed string');
   }
   if (!isRecord(parsedManifest)) {
      return unavailable('the pinned leji.json is not an object');
   }
   // A mapping, which is all the guard proves: every field below is still checked
   // for its own type before it is used.
   const sibling = parsedManifest as unknown as Manifest;
   if (typeof sibling.rootPath !== 'string') {
      return unavailable('the pinned leji.json declares no rootPath');
   }
   const rootPrefix = declaredDir(sibling.rootPath);
   if (rootPrefix === null) return unsafe(`uncontained rootPath: ${sibling.rootPath}`);

   // Every mapping the closure is about to walk, checked once here rather than at
   // each property access. Absent is normal and contributes nothing; present but
   // not a mapping is an ordinary sibling-shape defect, so it is unavailability.
   if (sibling.machine !== undefined && !isRecord(sibling.machine)) {
      return unavailable('the pinned leji.json has no machine object');
   }
   // One level down, because the declared type is a claim about the host's own
   // manifest and says nothing about pinned bytes. A present non-string here either
   // throws in the path helpers or reads as absent and silently defaults, and a
   // default is not what the sibling declared. Undefined is absent, which is normal.
   for (const field of ['indexPath', 'changelogPath', 'agentProfilesPath', 'decisionRecordsPath'] as const) {
      const declared: unknown = sibling.machine?.[field];
      if (declared !== undefined && typeof declared !== 'string') {
         return unavailable(`the pinned leji.json machine.${field} is not a string`);
      }
   }
   if (sibling.categories !== undefined && !isRecord(sibling.categories)) {
      return unavailable('the pinned leji.json has no categories object');
   }
   if (sibling.agents !== undefined && !isRecord(sibling.agents)) {
      return unavailable('the pinned leji.json has no agents object');
   }

   // Directory selections. Absence contributes nothing: a selection matching no
   // entry is an empty contribution, never a failure.
   const prefixes = new Set<string>();
   prefixes.add(rootPrefix === '' ? '.' : rootPrefix);
   const dirSelections = (raw: string | undefined, what: string): string | ClosureResult => {
      if (typeof raw !== 'string') return '';
      const d = declaredDir(raw);
      if (d === null) return unsafe(`uncontained ${what}: ${raw}`);
      return d;
   };
   for (const [raw, what] of [
      [sibling.machine?.agentProfilesPath, 'agentProfilesPath'],
      [sibling.machine?.decisionRecordsPath, 'decisionRecordsPath'],
   ] as [string | undefined, string][]) {
      const d = dirSelections(raw, what);
      if (typeof d !== 'string') return d;
      if (d !== '' && rootPrefix !== '' && !(d === rootPrefix || d.startsWith(rootPrefix + '/'))) {
         prefixes.add(d);
      }
   }

   // File selections. `critical` maps each required path to its declaring artifact;
   // `optional` files are included when present at the pin and owe nothing absent.
   const critical = new Map<string, string>();
   const optional = new Set<string>();
   const addCritical = (raw: unknown, declaring: string): ClosureResult | null => {
      if (typeof raw !== 'string') return unavailable(`the pinned leji.json declares no ${declaring}`);
      const f = declaredFile(raw);
      if (f === null) return unsafe(`uncontained ${declaring}: ${raw}`);
      if (!critical.has(f)) critical.set(f, declaring);
      return null;
   };
   {
      const err = addCritical(sibling.bootProfilePath, 'bootProfilePath');
      if (err !== null) return err;
   }
   for (const [id, cat] of Object.entries(sibling.categories ?? {})) {
      if (!isRecord(cat)) return unavailable(`the pinned leji.json categories.${id} is not an object`);
      const indexes = cat.indexes;
      if (indexes === undefined) continue;
      if (!Array.isArray(indexes)) return unavailable(`the pinned leji.json categories.${id} has no indexes array`);
      for (const idx of indexes) {
         const err = addCritical(idx, `categories.${id} index`);
         if (err !== null) return err;
      }
   }
   for (const [role, rel] of Object.entries(sibling.agents ?? {})) {
      const err = addCritical(rel, `agents.${role} profile`);
      if (err !== null) return err;
   }
   // Machine artifacts: included when present, whether their effective path was
   // declared or defaulted: presence is the criterion, declaration is not.
   const machineFiles: string[] = [];
   for (const raw of [
      sibling.machine?.indexPath ?? joinPosix(rootPrefix, 'context-index.json'),
      sibling.machine?.changelogPath ?? joinPosix(rootPrefix, 'context-changelog.json'),
   ]) {
      const f = declaredFile(raw);
      if (f === null) return unsafe(`uncontained machine path: ${raw}`);
      optional.add(f);
      machineFiles.push(f);
   }

   // The canonical schema, not a hand-rolled restatement of it. Each pinned artifact
   // clears its own pointed guards first, because those name the exact field and read
   // better than "does not validate"; the schema is the backstop for what a guard
   // cannot see, a field the schema requires and the closure never dereferences
   // (`leji`, `name`, `owners`, and a `categories` map that is absent rather than
   // misshapen). A pinned artifact missing one is malformed pinned content, which
   // distribution.md classes as availability. Every detail here is stable Leji text,
   // never the validator's error list: three validators phrase and order their
   // messages differently, and the class is what the caller acts on. All of it runs
   // before the tree is enumerated, so nothing schema-invalid is traversed, let alone
   // published. The same pattern repeats for the index and the changelog below.
   if (schemaErrors('context-manifest', parsedManifest).length > 0) {
      return unavailable('the pinned leji.json does not validate against the manifest schema');
   }

   // Content closure: the pinned generated index names the governed paths, which are
   // required wherever they live. Read as JSON from the object store; no new parser.
   const indexPath = machineFiles[0];
   const indexRaw = runGit([...gitRepoArgs(repo, managedStore), 'cat-file', 'blob', `${commit}:${indexPath}`]);
   if (indexRaw.ok) {
      let stored: unknown;
      try {
         stored = JSON.parse(indexRaw.stdout.toString('utf8'));
      } catch {
         return unavailable('the pinned context index is not valid JSON');
      }
      if (!allStringsScalar(stored)) {
         return unsafe('the pinned context index contains a malformed string');
      }
      if (!isRecord(stored)) return unavailable('the pinned context index is not an object');
      const entries = stored.entries;
      if (entries !== undefined && !Array.isArray(entries)) {
         return unavailable('the pinned context index has no entries array');
      }
      for (const entry of entries ?? []) {
         if (!isRecord(entry)) return unavailable('the pinned context index entry is not an object');
         const err = addCritical(entry.path, 'context index entry');
         if (err !== null) return err;
      }
      if (schemaErrors('context-index', stored).length > 0) {
         return unavailable('the pinned context index does not validate against the index schema');
      }
   }

   // The changelog contributes no path to the closure, so it is read for one reason:
   // it is a pinned machine artifact, and a projection that publishes one which does
   // not validate hands the host malformed content under the schema's name. Absent is
   // normal (a core layer has no changelog) and contributes nothing.
   const changelogRaw = runGit([
      ...gitRepoArgs(repo, managedStore),
      'cat-file',
      'blob',
      `${commit}:${machineFiles[1]}`,
   ]);
   if (changelogRaw.ok) {
      let storedChangelog: unknown;
      try {
         storedChangelog = JSON.parse(changelogRaw.stdout.toString('utf8'));
      } catch {
         return unavailable('the pinned context changelog is not valid JSON');
      }
      if (!allStringsScalar(storedChangelog)) {
         return unsafe('the pinned context changelog contains a malformed string');
      }
      if (schemaErrors('context-changelog', storedChangelog).length > 0) {
         return unavailable('the pinned context changelog does not validate against the changelog schema');
      }
   }

   // Selection is a literal comparison against the enumerated tree: a name is
   // matched as a name, and a directory by its prefix. Nothing is handed to git as
   // a pattern, so a path carrying `*`, `?` or `[` selects itself and only itself.
   const selected = (p: string): boolean =>
      p === 'leji.json' || isUnderAny(p, prefixes) || critical.has(p) || optional.has(p);

   // The same selection expressed as bytes, for the one entry kind that cannot be
   // decoded into `selected`'s argument. Every selection came from a JSON string
   // that cleared the scalar gate, so each has a well-defined UTF-8 form; the two
   // predicates must agree, and this one mirrors `selected` term for term.
   const selectsEverything = [...prefixes].some((p) => p === '.' || p === '');
   const fileBytes = ['leji.json', ...critical.keys(), ...optional].map((f) => Buffer.from(f, 'utf8'));
   const dirBytes = [...prefixes].filter((p) => p !== '.' && p !== '').map((p) => Buffer.from(p, 'utf8'));
   const selectsRawPath = (raw: Buffer): boolean => {
      if (selectsEverything) return true;
      if (fileBytes.some((f) => raw.equals(f))) return true;
      return dirBytes.some(
         (d) =>
            raw.equals(d) ||
            // 0x2f is "/": the entry sits under the prefix rather than merely
            // sharing its opening bytes.
            (raw.length > d.length && raw[d.length] === 0x2f && raw.subarray(0, d.length).equals(d)),
      );
   };

   const listed = listTree(repo, commit, selectsRawPath, managedStore);
   if (listed.error) return { ok: false, error: listed.error, kind: listed.kind };

   let files = 0;
   const seen = new Set<string>();
   const lowered = new Set<string>();
   const gitlinks: { path: string; oid: string }[] = [];
   const symlinks: { relPath: string; target: string }[] = [];
   const writes: { relPath: string; oid: string; mode: number }[] = [];

   for (const e of listed.entries) {
      // Filtered before any per-entry rule runs: the enumeration is the whole tree,
      // and a case collision or an unsupported mode outside the projection is not
      // this projection's business.
      if (!selected(e.relPath)) continue;
      // Overlapping selections legitimately reach the same entry; the projection is
      // their deduplicated union.
      if (seen.has(e.relPath)) continue;
      seen.add(e.relPath);
      if (!containedRelPath(e.relPath)) return unsafe(`unsafe path in the pinned tree: ${e.relPath}`);
      const lower = asciiFold(e.relPath);
      if (lowered.has(lower)) return unsafe(`case collision in the pinned tree: ${e.relPath}`);
      lowered.add(lower);
      const atResolverName = resolverFileNameRefusal(e.mode, e.relPath);
      if (atResolverName !== null) return unsafe(atResolverName);
      if (e.mode === '160000') {
         gitlinks.push({ path: e.relPath, oid: e.oid });
         continue;
      }
      if (e.mode === '120000') {
         const target = catBlob(repo, e.oid, managedStore);
         if (target === null) return unsafe(`unreadable symlink ${e.relPath}`);
         // A target that is not valid UTF-8 is refused rather than decoded. The three
         // runtimes disagree about what decoding even means here (Node substitutes
         // U+FFFD, Python has to be told to, Go carries the raw bytes through), so a
         // decoded target is a different string in each and the containment check
         // below would then be checking three different things. There is no portable
         // form to fall back to, so there is nothing to do but refuse it.
         const decoded = target.toString('utf8');
         if (Buffer.from(decoded, 'utf8').compare(target) !== 0) {
            return unsafe(`symlink target is not valid UTF-8 in ${e.relPath}`);
         }
         // An empty target is malformed pinned content, not a link to anything: the
         // system call that would materialize it fails, and resolving it produced a
         // different answer in each SDK (Python read it as the containing directory,
         // Node and Go as the entry itself). Refused, so all three agree on nothing.
         if (decoded === '') return unsafe(`symlink target is empty in ${e.relPath}`);
         symlinks.push({ relPath: e.relPath, target: decoded });
         continue;
      }
      if (e.type !== 'blob' || (e.mode !== '100644' && e.mode !== '100755')) {
         return unsafe(`unsupported entry ${e.mode} ${e.relPath} in the pinned tree`);
      }
      writes.push({ relPath: e.relPath, oid: e.oid, mode: e.mode === '100755' ? 0o755 : 0o644 });
      files++;
      if (files > MAX_PROJECTION_FILES) return unsafe('projection exceeds the file-count limit');
   }

   // The failure boundary: every closure-critical file resolves at the pin, or the
   // projection fails naming the declaring artifact and the missing path. Symlinked
   // criticals count as present (their targets are containment-checked below).
   //
   // Byte order, not map order: with several criticals missing, the one the failure
   // names has to be the same in every SDK, and a Go map iterates at random.
   const present = new Set<string>([...writes.map((w) => w.relPath), ...symlinks.map((s) => s.relPath)]);
   for (const f of [...critical.keys()].sort(byteCompare)) {
      if (!present.has(f)) {
         return unavailable(`closure-critical path missing at the pin: ${critical.get(f)} ${f}`);
      }
   }

   // Symlink targets must stay inside the projection after resolution.
   const refusal = projectedLinkRefusal(
      writes.map((w) => w.relPath),
      symlinks,
      prefixes,
   );
   if (refusal !== null) return unsafe(refusal);

   return {
      ok: true,
      commit,
      tree,
      siblingName: typeof sibling.name === 'string' ? sibling.name : undefined,
      prefixes,
      writes,
      symlinks,
      gitlinks,
   };
}

/**
 * The message refusing an entry of the pinned tree that stands at one of the cache
 * entry's own file names, or null. The cache entry's own files are written at
 * `metadata.json` and `complete` in the projection's top directory, so no file or link
 * of the pinned tree is projected there, ASCII letter case ignored. A gitlink is not
 * projected and is not refused.
 */
export function resolverFileNameRefusal(mode: string, relPath: string): string | null {
   // Folding keeps a path's length, so a path of another length is neither name.
   if (mode === '160000' || (relPath.length !== 8 && relPath.length !== 13)) return null;
   const folded = asciiFold(relPath);
   if (folded !== 'metadata.json' && folded !== 'complete') return null;
   return `unsupported entry ${mode} ${relPath} in the pinned tree`;
}

/**
 * The projected-link check: the message of the first rule a projected link breaks, or
 * null. `files` and `links` are the projected regular files and links in listing order,
 * and `prefixes` the selected directories ('.' = the whole tree). It reads neither git
 * nor the disk.
 *
 * Each target is judged as text first: one that is absolute, holds a backslash, or
 * cleans to a path outside the projection is refused. A target whose second code point
 * is `:` names a drive on Windows, and a pinned tree means the same on every platform,
 * so it is refused everywhere. No projected path may lie beneath a projected link,
 * ASCII letter case ignored. Then each target is resolved as the operating system
 * resolves it inside the projection, following every projected link it names, and must
 * end at a projected file or under a selected directory.
 */
export function projectedLinkRefusal(
   files: string[],
   links: { relPath: string; target: string }[],
   prefixes: Set<string>,
): string | null {
   const projected = new Set(files);
   for (const s of links) {
      if (s.target.startsWith('/') || s.target.includes('\\')) {
         return `unsafe symlink target in ${s.relPath}`;
      }
      // Trailing slashes come off the resolved path before it is compared. An
      // ordinary directory symlink (`ln -s sub/ link`) resolves to `dir/sub/`, which
      // is not a key of any projected path and not a prefix any selection carries, so
      // a conforming sibling was refused for pointing inside itself. Go's path.Join
      // already Cleaned the slash away and hydrated it; the explicit strip is what
      // makes all three answer the same. Containment itself is unchanged: an escaping
      // trailing-slash target is still refused, because `..` resolves before this.
      const resolved = stripTrailingSlashes(
         path.posix.normalize(path.posix.join(path.posix.dirname(s.relPath), s.target)),
      );
      if (!containedRelPath(resolved) || (!projected.has(resolved) && !isUnderAny(resolved, prefixes))) {
         return `symlink ${s.relPath} escapes the projection`;
      }
   }
   for (const s of links) {
      if (Array.from(s.target)[1] === ':') return `unsafe symlink target in ${s.relPath}`;
   }
   const paths = [...files, ...links.map((s) => s.relPath)];
   const foldedLinks = new Set(links.map((s) => asciiFold(s.relPath)));
   for (const p of paths) {
      const folded = asciiFold(p);
      for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) {
         if (foldedLinks.has(folded.slice(0, i))) return `unsafe path in the pinned tree: ${p}`;
      }
   }

   // The directories extraction creates: the top and every proper ancestor of an entry.
   const dirs = new Set<string>(['']);
   for (const p of paths) {
      for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) dirs.add(p.slice(0, i));
   }
   const byPath = new Map(links.map((s) => [s.relPath, s]));
   type Place = { names: string[]; onMap: boolean; followed: number };
   const resolved = new Map<string, Place>();
   const resolving = new Set<string>();
   // A place is on the map while it is a directory extraction creates. A `..` steps out
   // only of such a directory. Out of any other name, what the name is depends on the
   // filesystem, so the target is refused. At most 255 links are followed, as the
   // containment walk follows, and nesting stops at the same depth.
   const resolve = (link: { relPath: string; target: string }): Place | null => {
      const done = resolved.get(link.relPath);
      if (done !== undefined) return done;
      if (resolving.has(link.relPath) || resolving.size > 255) return null;
      resolving.add(link.relPath);
      let names = link.relPath.split('/').slice(0, -1);
      let onMap = true;
      let followed = 0;
      for (const name of link.target.split('/')) {
         if (name === '' || name === '.') continue;
         if (name === '..') {
            if (names.length === 0 || !onMap) return null;
            names.pop();
            continue;
         }
         const next = [...names, name].join('/');
         const through = byPath.get(next);
         if (through !== undefined) {
            const r = resolve(through);
            if (r === null) return null;
            followed += 1 + r.followed;
            if (followed > 255) return null;
            names = [...r.names];
            onMap = r.onMap;
         } else if (foldedLinks.has(asciiFold(next))) {
            // A link in another letter case: followed on a filesystem that folds case
            // and not on one that does not.
            return null;
         } else {
            names.push(name);
            onMap = dirs.has(next);
         }
      }
      resolving.delete(link.relPath);
      const end = names.join('/');
      if (!containedRelPath(end) || (!projected.has(end) && !isUnderAny(end, prefixes))) return null;
      const place = { names, onMap, followed };
      resolved.set(link.relPath, place);
      return place;
   };
   for (const s of links) {
      if (resolve(s) === null) return `symlink ${s.relPath} escapes the projection`;
   }
   return null;
}

/** Every trailing `/` removed. A resolved symlink target names an entry, and an
 * entry's name never ends in a separator; the three runtimes' path normalizers
 * disagree about whether one survives. */
function stripTrailingSlashes(p: string): string {
   let out = p;
   while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
   return out;
}

/** POSIX join for a possibly-empty prefix ('' means repository root). */
function joinPosix(prefix: string, name: string): string {
   return prefix === '' ? name : `${prefix}/${name}`;
}

/**
 * Extract the layer projection of the pinned sibling into `destDir`: the closure,
 * materialized. Byte limits bind here, where content is actually read.
 */
export function extractProjection(repo: string, pin: string, destDir: string, managedStore = false): ProjectionResult {
   const closure = computeClosure(repo, pin, managedStore);
   if (!closure.ok) return { ok: false, error: closure.error, kind: closure.kind };

   let bytes = 0;
   for (const w of closure.writes!) {
      const blob = catBlob(repo, w.oid, managedStore);
      if (blob === null) return { ok: false, error: `unreadable blob for ${w.relPath}`, kind: 'safety' };
      bytes += blob.length;
      if (bytes > MAX_PROJECTION_BYTES) {
         return { ok: false, error: 'projection exceeds the byte limit', kind: 'safety' };
      }
      const abs = path.join(destDir, ...w.relPath.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, blob, { mode: w.mode });
   }
   // Every directory is made before any link, so each link is created in a real
   // directory and none is created through another link. A link at a name the
   // filesystem already holds fails here, and nothing is published.
   for (const s of closure.symlinks!) {
      fs.mkdirSync(path.dirname(path.join(destDir, ...s.relPath.split('/'))), { recursive: true });
   }
   for (const s of closure.symlinks!) {
      fs.symlinkSync(s.target, path.join(destDir, ...s.relPath.split('/')));
   }

   return {
      ok: true,
      commit: closure.commit,
      tree: closure.tree,
      files: closure.writes!.length,
      bytes,
      gitlinks: closure.gitlinks,
      siblingName: closure.siblingName,
   };
}

/** The `leji status` projection section: would this layer, at HEAD, project
 * completely if a host mounted it? Enumeration-level (closure completeness and
 * per-entry rules against the object store); read-only, offline, deterministic. */
export type SelfProjection =
   | { state: 'ok'; commit: string; files: number }
   | { state: 'fail'; commit: string; detail: string }
   | { state: 'no-commit' };

export function selfProjection(root: string): SelfProjection {
   const at = dirForGit(root);
   const head = runGit(['-C', at, 'rev-parse', 'HEAD^{commit}']);
   if (!head.ok) return { state: 'no-commit' };
   const commit = head.stdout.toString('utf8').trim();
   const closure = computeClosure(at, commit);
   if (!closure.ok) return { state: 'fail', commit, detail: closure.error! };
   return { state: 'ok', commit, files: closure.writes!.length + closure.symlinks!.length };
}

/**
 * ASCII-only case folding: the portable rule the case-collision check uses, and the
 * porting contract for it. `A`-`Z` fold to `a`-`z`; every other code point is left
 * exactly as it is.
 *
 * Deliberately not the runtime's own lowercase mapping. JavaScript's
 * `toLowerCase`, Go's `strings.ToLower` and Python's `str.lower` implement
 * different Unicode versions with different special cases, so the same pinned tree
 * can collide in one SDK and not in another; a shared versioned Unicode table was
 * considered and rejected, because pinning a table version is the same problem one
 * layer down. The cost is stated rather than hidden: a case-insensitive filesystem
 * that folds non-ASCII will still collide on a pair this check passes, so the guard
 * is a portable floor, not a claim about any particular filesystem.
 *
 * Byte-safe in every SDK: no byte of a multi-byte UTF-8 sequence falls in 0x41-0x5A.
 */
function asciiFold(s: string): string {
   let out = '';
   for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      out += c >= 0x41 && c <= 0x5a ? String.fromCharCode(c + 32) : s[i];
   }
   return out;
}

function isUnderAny(relPath: string, prefixes: Set<string>): boolean {
   for (const p of prefixes) {
      if (p === '.' || p === '') return true;
      if (relPath === p || relPath.startsWith(p + '/')) return true;
   }
   return false;
}

// --- Cache publication -------------------------------------------------------
//
// There is no lock over the cache. Git owns object-store and ref concurrency,
// refs publish by compare-and-swap, and the cache is content-addressed, so every
// producer for a key stages byte-identical content. What remains is publishing an
// entry exactly once, which `rename` already decides.

/** The publication marker, written *inside* the staged tree before it is moved.
 * Publishing the content and its completion evidence in one atomic move closes the
 * window where an entry exists without its marker: without that, a producer racing a
 * live publisher reads "destination without marker" and wrongly calls it poison. */
function completeMarker(projection: string): string {
   return path.join(projection, 'complete');
}

/** The published projection for a cache key, marker and all. */
function projectionDir(root: string, key: string): string {
   return path.join(mountsDir(root), 'cache', key, 'projection');
}

/** True when the projection's completion marker stands at the location the walk from
 * the root gives it: the one file test of the role's paths. */
function markerPublished(root: string, projection: string): boolean {
   const marker = resolvedUnderRoot(root, completeMarker(projection));
   return marker !== null && isFile(marker);
}

/** True when this cache key holds a published entry. The directory existing proves
 * nothing; only the marker inside it does. A marker the walk refuses, such as one
 * reached through a link that leaves the root, is an entry that is not there. */
function cacheEntryPublished(root: string, key: string, tracked?: boolean): boolean {
   if (mountsTracked(root, tracked)) return false;
   return markerPublished(root, projectionDir(root, key));
}

/**
 * `rename` onto an existing non-empty directory: POSIX reports ENOTEMPTY or EEXIST,
 * Windows fails whenever the destination exists (EPERM or EACCES). The whole set is
 * matched rather than one code assumed, so no other failure is read as "destination
 * exists" by inference.
 */
const DESTINATION_EXISTS = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES']);

function destinationExists(e: unknown): boolean {
   return DESTINATION_EXISTS.has((e as NodeJS.ErrnoException).code ?? '');
}

/** Unique staging names, so two producers never stage into the same directory. */
function stagingToken(): string {
   return `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
}

type PublishResult = { status: 'hydrated' | 'cached' } | { status: 'error'; detail: string };

/**
 * Write one of the cache entry's own files. The name is created exclusively: when
 * anything already stands there, nothing is written and nothing is followed. True when
 * the file was written.
 */
export function writeResolverFile(directory: string, name: string, bytes: string | Buffer): boolean {
   return createResolverFileExclusive(path.join(directory, name), bytes);
}

/** Create `file` exclusively: false, with nothing written, when anything already stands
 * at the name, a link included, whether or not the link's target exists. */
export function createResolverFileExclusive(file: string, bytes: string | Buffer): boolean {
   try {
      fs.writeFileSync(file, bytes, { flag: 'wx' });
      return true;
   } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e;
   }
}

/**
 * Publish the staged tree as this key's projection.
 *
 * The sidecar and the marker are written into staging first, so the single rename
 * publishes a complete entry or nothing at all. A published projection therefore
 * always holds at least the marker and is never empty, which is what makes the
 * rename exclusive in practice: POSIX replaces only an *empty* destination
 * directory.
 *
 * Poison, meaning a projection with no marker, is never repaired. Repairing it would
 * mean deciding from the outside that no other process is mid-publish, and that
 * decision cannot be made without reintroducing the race this protocol removes.
 */
export function publishCacheEntry(
   root: string,
   cacheDir: string,
   staging: string,
   metadataJson: string,
): PublishResult {
   let written = false;
   try {
      written = writeResolverFile(staging, 'metadata.json', metadataJson) && writeResolverFile(staging, 'complete', '');
   } catch {
      // A filesystem failure on either write is this entry's failure, not the run's.
   }
   if (!written) {
      fs.rmSync(staging, { recursive: true, force: true });
      return { status: 'error', detail: 'the projection could not be published into the cache' };
   }
   const target = path.join(cacheDir, 'projection');
   try {
      fs.renameSync(staging, target);
      return { status: 'hydrated' };
   } catch (e) {
      fs.rmSync(staging, { recursive: true, force: true });
      if (!destinationExists(e)) {
         return { status: 'error', detail: 'the projection could not be published into the cache' };
      }
   }
   if (markerPublished(root, target)) return { status: 'cached' };
   return { status: 'error', detail: 'the cache entry is incomplete and is not repaired automatically' };
}

/** What the repository holding the role's directory says of it: nothing tracked under
 * it, a tracked path (relative to the layer root, with forward slashes), or a listing
 * that failed, with its cause. */
export type TrackedAnswer =
   | { state: 'none' }
   | { state: 'tracked'; path: string }
   | { state: 'unknown'; cause: string };

/**
 * The top of the repository that holds `start`: the first directory, from `start`
 * upward, that holds an entry named `.git`. A repository cannot carry an entry of that
 * name, so its content cannot add one. Every directory up to the layer root `R` is
 * looked at, as git never passes over the directory it starts in; above `R`, a
 * directory `GIT_CEILING_DIRECTORIES` names stops the search, as it stops git's own.
 */
function repositoryTop(start: string, R: string): string | null {
   const ceilings = new Set<string>();
   for (const entry of (process.env.GIT_CEILING_DIRECTORIES ?? '').split(path.delimiter)) {
      if (!path.isAbsolute(entry)) continue;
      ceilings.add(guardRoot(entry));
   }
   let aboveR = false;
   for (let dir = start; ; ) {
      try {
         if (fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false }) !== undefined) return dir;
      } catch {
         // An entry that cannot be read is no entry.
      }
      if (dir === R) aboveR = true;
      const parent = path.dirname(dir);
      if (parent === dir || (aboveR && ceilings.has(parent))) return null;
      dir = parent;
   }
}

function swapAsciiCase(s: string): string {
   let out = '';
   for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      out +=
         c >= 0x41 && c <= 0x5a
            ? String.fromCharCode(c + 32)
            : c >= 0x61 && c <= 0x7a
              ? String.fromCharCode(c - 32)
              : s[i];
   }
   return out;
}

/**
 * Whether `dir` folds letter case, asked of the file system itself at its entry `name`:
 * the entry as the directory spells it, with the case of each ASCII letter swapped,
 * finds an entry the listing does not hold. False when the entry or the listing is
 * missing. The directory is asked where it is, rather than git's `core.ignoreCase`,
 * which records where the repository was made.
 */
export function foldsCase(dir: string, name: string): boolean {
   let listing: string[];
   try {
      listing = fs.readdirSync(dir);
   } catch {
      return false;
   }
   const held = listing.includes(name) ? name : listing.find((n) => asciiFold(n) === asciiFold(name));
   if (held === undefined) return false;
   const swapped = swapAsciiCase(held);
   if (swapped === held || listing.includes(swapped)) return false;
   try {
      return fs.lstatSync(path.join(dir, swapped), { throwIfNoEntry: false }) !== undefined;
   } catch {
      return false;
   }
}

/**
 * Whether a path git listed lies under the queried path: each of its components equals
 * the queried one exactly or, where the directory holding that component folds case
 * (`folds`, one flag per queried component), ignoring ASCII case. Git compares a folded
 * pathspec as a whole, so a case variant held by a directory that keeps case apart is
 * another directory and is dropped here. Components below the queried path are not
 * compared.
 */
export function keptByFold(listed: string, queried: string[], folds: boolean[]): boolean {
   const parts = listed.split('/');
   return queried.every(
      (q, i) => parts[i] === q || (folds[i] === true && parts[i] !== undefined && asciiFold(parts[i]) === asciiFold(q)),
   );
}

/**
 * Whether the role's store or cache may have come from a checkout. An answer other than
 * none means nothing under `.leji/mounts` is used, and a listing that fails is not read
 * as "nothing tracked".
 *
 * The question is asked of the repository that holds the directory, found by its `.git`
 * entry and never by letting git search from the layer root: a repository cannot carry
 * `.git`, but it can carry a directory git would take for a repository. The search
 * starts inside what the containment walk accepted, so it never looks beneath a link the
 * walk refused, and it never starts above the root. The path is matched without regard
 * to case only where a directory on it folds case, as the file system will open it.
 * `folds` is the case probe, replaceable so a layout no file system here can make is
 * still asked.
 */
export function trackedCacheFiles(
   root: string,
   folds: (dir: string, name: string) => boolean = foldsCase,
): TrackedAnswer {
   const R = guardRoot(root);
   const spelled = path.join(R, '.leji', 'mounts');
   const located = resolvedUnderRoot(root, mountsDir(root));
   const below = located !== null && located !== R;
   // Git is handed no inherited location variable (`runGit`), so the repository found
   // here is the one git reads.
   const top = repositoryTop(below ? path.dirname(located) : R, R);
   if (top === null) return { state: 'none' };
   const outside = (rel: string): boolean => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
   const parts = (p: string): string[] | null => {
      const rel = path.relative(top, p);
      if (rel === '') return [];
      return outside(rel) ? null : rel.split(path.sep);
   };
   // The directories that may be asked whether they fold: the root's ancestors from the
   // top down, the root, and the link-free location inside it. None is beneath a link.
   const real = new Set<string>();
   for (let d = R; ; d = path.dirname(d)) {
      real.add(d);
      if (d === top || path.dirname(d) === d || parts(d) === null) break;
   }
   if (below) for (let d = path.dirname(located); d !== R && d.startsWith(R); d = path.dirname(d)) real.add(d);
   const queried = (located === null ? [spelled] : located === R ? [spelled, R] : [located, spelled])
      .filter((q, i, all) => all.indexOf(q) === i)
      .map(parts)
      .filter((q): q is string[] => q !== null);
   // A component held by a directory that is not asked (one beneath a link) folds when
   // any directory of the layer that was asked does.
   const flags = queried.map((q) =>
      q.map((name, i) => {
         const holder = path.join(top, ...q.slice(0, i));
         return real.has(holder) ? folds(holder, name) : null;
      }),
   );
   const inner = flags.some((f, n) =>
      f.some((v, i) => v === true && !outside(path.relative(R, path.join(top, ...queried[n]!.slice(0, i))))),
   );
   const resolved = flags.map((f) => f.map((v) => v ?? inner));
   const icase = resolved.some((f) => f.some(Boolean));
   const specs = queried.map((q) => `:(literal${icase ? ',icase' : ''})${q.join('/') || '.'}`);
   const r = runGit(['-C', top, 'ls-files', '-z', '--', ...specs]);
   if (!r.ok) {
      if (r.missing) return { state: 'none' };
      if (r.overflowed) return { state: 'unknown', cause: 'git ls-files printed more than 64 MiB' };
      if (typeof r.code === 'number') return { state: 'unknown', cause: `git ls-files exited ${r.code}` };
      return { state: 'unknown', cause: 'git ls-files did not finish' };
   }
   const first = nameFromDisk(r.stdout)
      .split('\0')
      .find((listed) => listed !== '' && queried.some((q, n) => keptByFold(listed, q, resolved[n]!)));
   if (first === undefined) return { state: 'none' };
   // Named from the layer root: the root's own prefix from the top is removed by its
   // component count, so a prefix spelled in another case is removed too.
   const rootParts = parts(R);
   const named =
      rootParts === null
         ? [...path.relative(R, top).split(path.sep), first].join('/')
         : first.split('/').slice(rootParts.length).join('/');
   return { state: 'tracked', path: named };
}

/** The guard's answer: the caller's, when it already asked, else asked now. */
function mountsTracked(root: string, tracked?: boolean): boolean {
   return tracked ?? trackedCacheFiles(root).state !== 'none';
}

/** The refusal for an answer other than none, or null: the one place either sentence is
 * written. */
export function trackedMountsRefusal(root: string, answer: TrackedAnswer = trackedCacheFiles(root)): string | null {
   if (answer.state === 'tracked') {
      return `git-tracked files under .leji/mounts/ (${answer.path}); the cache is never committed`;
   }
   if (answer.state === 'unknown') {
      return `could not list git-tracked files under .leji/mounts/ (${answer.cause}); the cache is never committed`;
   }
   return null;
}

function declaredMounts(manifest: Manifest): MountDecl[] {
   return (manifest.federation?.mounts ?? []).map((m) => ({
      name: m.name,
      source: m.source,
      pin: m.pin,
      trackingRef: m.trackingRef,
   }));
}

/**
 * Hydrate the declared mounts. `reasons` carries the resolver's own reason for the
 * one `--fetch` act that failed per mount, keyed by mount name, for the caller's
 * findings; it is a transport, never a document member, and the writers of
 * `mounts hydrate --json` pick their fields explicitly so it is never serialized.
 */
export function hydrateMounts(
   root: string,
   manifest: Manifest,
   opts: { fetch?: boolean; names?: string[]; ignoreContext?: LejiIgnoreContext } = {},
): { outcomes: HydrateOutcome[]; fatal?: string; reasons: Map<string, string> } {
   // One context for the whole run: hydration establishes a store and a staging
   // directory per declared mount, and they are all one invocation.
   const ignoreContext = opts.ignoreContext ?? newLejiIgnoreContext();
   const reasons = new Map<string, string>();
   const fatal = trackedMountsRefusal(root);
   if (fatal !== null) return { outcomes: [], fatal, reasons };
   const mounts = declaredMounts(manifest).filter((m) => !opts.names || opts.names.includes(m.name));
   const outcomes: HydrateOutcome[] = [];
   for (const mount of mounts) {
      const identity = normalizeSource(mount.source);
      // Details never echo a declaration back: a source may be a local path, and
      // canonical output carries no filesystem paths. The mount name locates it.
      if (identity === null) {
         outcomes.push({
            name: mount.name,
            status: 'error',
            detail: 'source is not a normalizable locator',
         });
         continue;
      }
      if (mount.trackingRef !== undefined && !validTrackingRef(mount.trackingRef)) {
         outcomes.push({
            name: mount.name,
            status: 'error',
            detail: 'trackingRef is not a fully qualified branch or tag',
         });
         continue;
      }
      // --fetch populates the store for every declared mount, cached or already
      // resolvable: the store is the only witness namespace the resolver owns,
      // and `status` never fetches.
      const fetched = opts.fetch ? fetchIntoStore(root, mount, identity, ignoreContext) : null;
      // At most one act can fail: a store that was not established is never asked to
      // refresh a witness, so one reason per mount is the whole vocabulary here.
      const failedAct = fetched?.repo === null ? fetched.error : fetched?.witnessError;
      if (failedAct !== undefined) reasons.set(mount.name, failedAct);
      // A requested fetch that did not establish the store is reported on its own
      // terms, whatever the projection then manages from a hint or the cache.
      const outcome = (o: HydrateOutcome): HydrateOutcome => ({
         ...o,
         ...(fetched === null ? {} : { storeFetched: fetched.repo !== null }),
         ...(fetched?.witnessRefreshFailed ? { witnessRefreshFailed: true } : {}),
      });
      const key = cacheKeyFor(identity, mount.pin);
      const cacheDir = path.join(mountsDir(root), 'cache', key);
      if (cacheEntryPublished(root, key, false)) {
         outcomes.push(outcome({ name: mount.name, status: 'cached', cacheKey: key }));
         continue;
      }
      const src = findObjectSource(root, mount, identity, false);
      if (src.ambiguous) {
         outcomes.push(
            outcome({
               name: mount.name,
               status: 'error',
               detail:
                  'more than one submodule matches the source; declare an explicit hint in .leji/mounts.local.json',
            }),
         );
         continue;
      }
      if (src.repo === null) {
         outcomes.push(
            outcome({
               name: mount.name,
               status: 'unavailable',
               detail: fetched?.error ?? 'no reachable object store holds the pin (declare a hint, or pass --fetch)',
            }),
         );
         continue;
      }
      // Staged inside the entry's own directory, so publication is a rename on one
      // filesystem, and under a per-process name, so no two producers collide. The
      // staging directory is established through the chokepoint and every act below
      // works from the RESOLVED path it returned, the cache entry included.
      const staging = establishMountsDir(root, path.join(cacheDir, `.staging-${stagingToken()}`), ignoreContext);
      if (staging === null) {
         outcomes.push(
            outcome({
               name: mount.name,
               status: 'error',
               detail: 'the cache entry destination could not be established',
            }),
         );
         continue;
      }
      const cacheEntryDir = path.dirname(staging);
      const projected = extractProjection(src.repo, mount.pin, staging, src.kind === 'store');
      if (!projected.ok) {
         fs.rmSync(staging, { recursive: true, force: true });
         // The class the failure was tagged with at its own site decides this, never
         // the detail text: a pinned layer that is absent or malformed leaves the
         // mount unavailable (hydrate is best-effort), while a safety guard the
         // projection refused to cross is an error the run fails on.
         outcomes.push(
            outcome({
               name: mount.name,
               status: projected.kind === 'unavailable' ? 'unavailable' : 'error',
               detail: projected.error,
               projectionFailed: true,
            }),
         );
         continue;
      }
      const hostManifestRaw = readTextWithin(path.resolve(root), path.join(root, 'leji.json')) ?? '';
      const metadata = {
         name: mount.name,
         sourceIdentity: identity,
         pin: mount.pin,
         commit: projected.commit,
         tree: projected.tree,
         cacheFormatVersion: CACHE_FORMAT_VERSION,
         resolverVersion: 'leji-sdk',
         manifestDigest: sha256Hex(hostManifestRaw),
         files: projected.files,
         bytes: projected.bytes,
         gitlinks: projected.gitlinks,
         siblingName: projected.siblingName ?? null,
         completionState: 'complete',
         hydratedAt: new Date().toISOString(),
      };
      // The whole tree is extracted and validated before it is publishable.
      const published = publishCacheEntry(root, cacheEntryDir, staging, JSON.stringify(metadata, null, 2) + '\n');
      if (published.status === 'error') {
         outcomes.push(outcome({ name: mount.name, status: 'error', detail: published.detail }));
         continue;
      }
      outcomes.push(
         outcome({
            name: mount.name,
            status: published.status,
            cacheKey: key,
            ...(published.status === 'hydrated' ? { objectSource: src.kind ?? undefined } : {}),
         }),
      );
   }
   // Nothing is recorded: a mount's cache key is derivable from its declaration, and
   // whether it is hydrated is the marker on disk. A state file would only be a second
   // copy of both, and one that two concurrent partial runs can each drop entries from.
   return { outcomes, reasons };
}

/**
 * Verify a cached projection against a reachable object store: every projected
 * file's bytes and mode against the pinned tree. Returns null when a prerequisite
 * for verifying is unavailable (no reachable object store, an unresolvable pin,
 * no writable temp dir), leaving the projection unverified rather than judged;
 * true/false otherwise. The projection and its sidecar are read at the locations the
 * walk from the root gives them: one the walk refuses does not match, and neither does
 * an entry of the projection that names another location.
 */
export function verifyProjection(root: string, mount: MountDecl, tracked?: boolean): boolean | null {
   const identity = normalizeSource(mount.source);
   if (identity === null) return false;
   const key = cacheKeyFor(identity, mount.pin);
   const storeTracked = mountsTracked(root, tracked);
   if (!cacheEntryPublished(root, key, storeTracked)) return false;
   const projDir = resolvedUnderRoot(root, projectionDir(root, key));
   if (projDir === null) return false;
   const src = findObjectSource(root, mount, identity, storeTracked);
   if (src.repo === null) return null;
   const commitR = runGit([...gitRepoArgs(src.repo, src.kind === 'store'), 'rev-parse', `${mount.pin}^{commit}`]);
   if (!commitR.ok) return null;
   const commit = commitR.stdout.toString('utf8').trim();
   // Staging happens outside the host: verifying is a read-only question, so asking
   // it must not write into the tree being asked about (a read-only or shared
   // checkout could not answer otherwise). The name is allocated, never constructed
   // and pre-deleted: a guessed path is a path a concurrent verification is already
   // using, and deleting it is how one run made another fail. Cleanup is installed
   // the moment allocation succeeds. A failed allocation is one more unavailable
   // prerequisite: unverifiable, never an error and never an in-tree fallback.
   let staging: string;
   try {
      staging = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-verify-'));
   } catch {
      return null;
   }
   try {
      const projected = extractProjection(src.repo, commit, staging, src.kind === 'store');
      if (!projected.ok) return false;
      // The published entry carries two resolver files the pinned tree does not: the
      // completion marker and the sidecar. Staging them too keeps the comparison a
      // comparison of sibling content, rather than one that always finds two extras.
      // A refusal means the published entry is one the resolver would not publish.
      if (!writeResolverFile(staging, 'complete', '')) return false;
      const sidecar = resolvedUnderRoot(root, path.join(projectionDir(root, key), 'metadata.json'));
      if (sidecar === null) return false;
      if (!writeResolverFile(staging, 'metadata.json', fs.readFileSync(sidecar))) return false;
      return treesEqual(staging, projDir);
   } finally {
      fs.rmSync(staging, { recursive: true, force: true });
   }
}

/**
 * Each entry is typed by the listing, which follows nothing: on Windows the listing
 * types every reparse point as a link, while `lstat` of one the runtime cannot read as a
 * link follows it, as the containment walk's own classifier reads it. A link or such a
 * reparse point is a leaf, never descended.
 */
function treesEqual(a: string, b: string): boolean {
   const listA = walkAll(a).sort((x, y) => byteCompare(x.rel, y.rel));
   const listB = walkAll(b).sort((x, y) => byteCompare(x.rel, y.rel));
   if (listA.length !== listB.length || listA.some((p, i) => p.rel !== listB[i].rel)) return false;
   for (const [i, { rel, link }] of listA.entries()) {
      const fa = path.join(a, rel);
      const fb = path.join(b, rel);
      if (link !== listB[i].link) return false;
      if (link) {
         // Bytes, not decoded strings. Two targets that differ in bytes can decode to
         // the same string (a replacement character stands in for any invalid
         // sequence), and integrity is a claim about what is on disk: the string
         // compare reported a tampered link as verified.
         const ta = fs.readlinkSync(fa, { encoding: 'buffer' });
         let tb: Buffer;
         try {
            tb = fs.readlinkSync(fb, { encoding: 'buffer' });
         } catch (e) {
            // Listed as a link and not one by `lstat`: on Windows, a reparse point the
            // runtime cannot read as a link, which is not followed and does not match.
            // Any other failure to read a link is an error.
            if (!fs.lstatSync(fb).isSymbolicLink()) return false;
            throw e;
         }
         if (ta.compare(tb) !== 0) return false;
         continue;
      }
      const sa = fs.lstatSync(fa);
      const sb = fs.lstatSync(fb);
      if ((sa.mode & 0o777) !== (sb.mode & 0o777)) return false;
      if (fs.readFileSync(fa).compare(fs.readFileSync(fb)) !== 0) return false;
   }
   return true;
}

function walkAll(dir: string, prefix = ''): { rel: string; link: boolean }[] {
   const out: { rel: string; link: boolean }[] = [];
   const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => byteCompare(x.name, y.name));
   for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) out.push(...walkAll(path.join(dir, entry.name), rel));
      else out.push({ rel, link: entry.isSymbolicLink() });
   }
   return out;
}

export function locateMount(root: string, manifest: Manifest, name: string): LocateResult {
   const mount = declaredMounts(manifest).find((m) => m.name === name);
   if (!mount) {
      return {
         name,
         sourceIdentity: null,
         pin: null,
         present: false,
         verified: false,
         path: null,
         detail: 'no mount with this name is declared',
      };
   }
   const identity = normalizeSource(mount.source);
   if (identity === null) {
      return {
         name,
         sourceIdentity: null,
         pin: mount.pin,
         present: false,
         verified: false,
         path: null,
         detail: 'source is not a normalizable locator',
      };
   }
   const key = cacheKeyFor(identity, mount.pin);
   const projDir = path.join(mountsDir(root), 'cache', key, 'projection');
   const tracked = mountsTracked(root);
   const present = cacheEntryPublished(root, key, tracked);
   const verified = present ? verifyProjection(root, mount, tracked) === true : false;
   return {
      name,
      sourceIdentity: identity,
      pin: mount.pin,
      present,
      verified,
      path: present ? projDir : null,
      ...(present && !verified
         ? {
              detail:
                 'projection present but not verified: it does not match its pin, or verification prerequisites are unavailable',
           }
         : {}),
   };
}

/** Which repository answers a pin comparison, and the ONE witness snapshot it
 * answered with. `reason` is the degraded alternative: a stable status code and
 * nothing selected. */
export type ComparisonSelection =
   | {
        repo: string;
        comparisonRepository: NonNullable<StatusResult['pinReport']['comparisonRepository']>;
        witnessProvenance: NonNullable<StatusResult['pinReport']['witnessProvenance']>;
        comparedRef: string;
        tipOid: string;
     }
   | { reason: string };

/**
 * The store-first availability matrix, resolved once: the resolver's own witness
 * in the managed store first, then the first object source that holds BOTH the pin
 * and the compared ref. The pin and the witness always come from the same
 * repository, and nothing here fetches.
 *
 * `tipOid` is the single witness snapshot for the whole operation. `status` reports
 * from it and `update-pin` targets, counts and gates from it, so no caller can end
 * up describing two different commits by re-reading a ref that moved in between.
 */
export function selectComparison(
   root: string,
   mount: MountDecl,
   effectiveRef: string,
   tracked?: boolean,
): ComparisonSelection {
   const identity = normalizeSource(mount.source);
   if (identity === null) return { reason: 'mount-source-unnormalizable' };
   if (!validTrackingRef(effectiveRef)) return { reason: 'mount-tracking-ref-invalid' };
   // Row 1: the managed store holds the pin and the resolver's own witness.
   const storeTracked = mountsTracked(root, tracked);
   const store = storeTracked ? null : storeLocation(root, identity);
   const managedTip =
      store !== null && isStoreRepo(store) && hasCommit(store, mount.pin, true)
         ? revOid(store, witnessRefFor(identity, effectiveRef), true)
         : null;
   // Row 2: the first pin-holding source that also resolves the ref itself. A
   // candidate holding only the pin is passed over, never allowed to mask a
   // later one holding both.
   const offline =
      managedTip === null
         ? objectSourceCandidates(root, mount, identity, storeTracked)
         : { candidates: [], ambiguous: false };
   let selected: { repo: string; kind: ObjectSourceKind; tip: string } | null =
      managedTip === null || store === null ? null : { repo: store, kind: 'store', tip: managedTip };
   for (const candidate of offline.candidates) {
      const tip = revOid(candidate.repo, effectiveRef, candidate.kind === 'store');
      if (tip !== null) {
         selected = { ...candidate, tip };
         break;
      }
   }
   if (selected === null) {
      // Ambiguity is its own answer: those repositories were never consulted,
      // so reporting the pin or the witness unavailable would claim more than
      // was checked.
      if (offline.ambiguous) return { reason: 'mount-source-ambiguous' };
      return { reason: offline.candidates.length === 0 ? 'mount-pin-unavailable' : 'mount-witness-unavailable' };
   }
   return {
      repo: selected.repo,
      comparisonRepository: selected.kind === 'store' ? 'managed-store' : selected.kind,
      witnessProvenance: managedTip !== null ? 'managed' : 'unmanaged',
      comparedRef: effectiveRef,
      tipOid: selected.tip,
   };
}

/**
 * Report every declared mount's pin against its witness, offline. Comparison is
 * the availability matrix: the resolver's own witness in the managed store first,
 * then any object source that holds both the pin and the tracking ref. The pin and
 * the witness always come from the same repository, and nothing here fetches.
 */
export function mountStatus(
   root: string,
   manifest: Manifest,
   opts: { checkIntegrity?: boolean; now?: () => Date } = {},
): StatusResult[] {
   // One observation time for the whole execution, injectable so tests are stable.
   const observedAt = (opts.now ? opts.now() : new Date()).toISOString();
   // Asked once for the whole operation, on first need.
   let trackedAnswer: boolean | undefined;
   const tracked = (): boolean => (trackedAnswer ??= mountsTracked(root));
   return [...declaredMounts(manifest)]
      .sort((a, b) => byteCompare(a.name, b.name))
      .map((mount) => {
         const identity = normalizeSource(mount.source);
         const present = identity !== null && cacheEntryPublished(root, cacheKeyFor(identity, mount.pin), tracked());
         const base = {
            name: mount.name,
            sourceIdentity: identity,
            pin: mount.pin,
            trackingRef: mount.trackingRef ?? null,
            present,
            verified: opts.checkIntegrity && present ? verifyProjection(root, mount, tracked()) : null,
         };
         const unknown = (
            reason: string,
            comparisonRepository: StatusResult['pinReport']['comparisonRepository'] = null,
            witnessProvenance: StatusResult['pinReport']['witnessProvenance'] = null,
         ): StatusResult => ({
            ...base,
            pinReport: {
               state: 'unknown',
               comparedRef: mount.trackingRef ?? null,
               comparisonRepository,
               witnessProvenance,
               ancestryComplete: false,
               reason,
               observedAt,
            },
         });
         if (identity === null) return unknown('mount-source-unnormalizable');
         if (mount.trackingRef === undefined) return unknown('mount-no-tracking-ref');
         if (!validTrackingRef(mount.trackingRef)) return unknown('mount-tracking-ref-invalid');

         const selection = selectComparison(root, mount, mount.trackingRef, tracked());
         if ('reason' in selection) return unknown(selection.reason);
         const { repo, tipOid, comparisonRepository, witnessProvenance } = selection;

         const comparison = comparePins(repo, mount.pin, tipOid, comparisonRepository === 'managed-store');
         if ('reason' in comparison) {
            return unknown(comparison.reason, comparisonRepository, witnessProvenance);
         }
         return {
            ...base,
            pinReport: {
               state: comparison.state,
               behind: comparison.behind,
               ahead: comparison.ahead,
               comparedRef: mount.trackingRef,
               comparisonRepository,
               witnessProvenance,
               ancestryComplete: comparison.ancestryComplete,
               observedAt,
            },
         };
      });
}

/** A settled pin comparison: never `unknown`, because a repository that cannot
 * answer the range returns the reason instead. */
export interface PinComparison {
   state: Exclude<StatusResult['pinReport']['state'], 'unknown'>;
   behind: number;
   ahead: number;
   ancestryComplete: boolean;
}

/**
 * Where the pin stands against ONE witness snapshot, in ONE repository. Shared by
 * `status`, which reports it, and `update-pin`, which additionally gates on it, so
 * the two can never describe the same pair of commits differently.
 */
export function comparePins(
   repo: string,
   pin: string,
   tipOid: string,
   managedStore = false,
): PinComparison | { reason: 'mount-ancestry-incomplete' } {
   const incomplete = { reason: 'mount-ancestry-incomplete' } as const;
   const behind = countRange(repo, pin, tipOid, managedStore);
   const ahead = countRange(repo, tipOid, pin, managedStore);
   if (behind === null || ahead === null) return incomplete;
   const shallow = runGit([...gitRepoArgs(repo, managedStore), 'rev-parse', '--is-shallow-repository']);
   const ancestryComplete = shallow.ok && shallow.stdout.toString('utf8').trim() === 'false';
   // Both counts positive is either divergence or two unrelated histories, and
   // only a merge base tells them apart. Exit 1 is the answer "no merge base";
   // any other failure is the repository unable to answer, never an answer.
   // Truncated history can also lose a merge base that exists, so `unrelated`
   // is a claim only complete ancestry makes.
   let disjoint = false;
   if (behind > 0 && ahead > 0) {
      const mergeBase = runGit([...gitRepoArgs(repo, managedStore), 'merge-base', pin, tipOid]);
      if (!mergeBase.ok && mergeBase.code !== 1) return incomplete;
      disjoint = !mergeBase.ok;
      if (disjoint && !ancestryComplete) return incomplete;
   }
   const state: PinComparison['state'] =
      behind === 0 && ahead === 0
         ? 'up-to-date'
         : behind > 0 && ahead > 0
           ? disjoint
              ? 'unrelated'
              : 'diverged'
           : behind > 0
             ? 'behind'
             : 'ahead';
   return { state, behind, ahead, ancestryComplete };
}

/** Commits in `from..to`, or null when the range cannot be counted (missing objects). */
function countRange(repo: string, from: string, to: string, managedStore = false): number | null {
   const r = runGit([...gitRepoArgs(repo, managedStore), 'rev-list', '--count', `${from}..${to}`]);
   if (!r.ok) return null;
   const n = parseInt(r.stdout.toString('utf8').trim(), 10);
   return Number.isFinite(n) ? n : null;
}

/**
 * The ref a source advertises as its default branch: `HEAD`'s symref target, read
 * with `ls-remote --symref`. The one lookup in this module that reaches the network
 * without the caller having named a ref, so both failures stay distinguishable:
 * the source could not be reached at all, or it advertises no symref to follow.
 */
export function resolveDefaultRef(source: string): { ref: string } | { error: 'unreachable' | 'no-symref' } {
   // The locator becomes argv here: anything option-shaped is refused, never passed.
   if (source.startsWith('-')) return { error: 'unreachable' };
   const head = runGit(['ls-remote', '--symref', source, 'HEAD']);
   if (!head.ok) return { error: 'unreachable' };
   const m = /^ref:\s+(\S+)\s+HEAD/m.exec(head.stdout.toString('utf8'));
   return m ? { ref: m[1] } : { error: 'no-symref' };
}

export interface ReachabilityResult {
   state: 'reachable' | 'unreachable' | 'unknown';
   witnessRef: string | null;
   detail?: string;
}

/**
 * The networked conformance probe: is the pin reachable from an advertised ref of
 * `source`? Advertisement comes from `git ls-remote` against the declared source
 * (never a hint: hint-only resolution is availability, not conformance). The
 * witness is `trackingRef`, or the source's advertised HEAD symref when absent.
 * Ancestry is then established by fetching the witness ref into the resolver
 * store. Any failure to reach the source reports `unknown`, never a guess, and
 * every detail is stable text: git stderr never reaches conformance output.
 */
export function checkPinReachability(
   root: string,
   mount: MountDecl,
   ignoreContext?: LejiIgnoreContext,
): ReachabilityResult {
   const identity = normalizeSource(mount.source);
   if (identity === null) {
      return { state: 'unknown', witnessRef: null, detail: 'source is not a normalizable locator' };
   }
   // Resolve the witness ref: declared, or the source's advertised default branch.
   let witnessRef = mount.trackingRef ?? null;
   if (witnessRef === null) {
      const resolved = resolveDefaultRef(mount.source);
      if ('error' in resolved) {
         return {
            state: 'unknown',
            witnessRef: null,
            detail:
               resolved.error === 'unreachable'
                  ? 'the source could not be reached'
                  : 'source advertises no HEAD symref',
         };
      }
      witnessRef = resolved.ref;
   }
   const adv = runGit(['ls-remote', mount.source, witnessRef]);
   if (!adv.ok) return { state: 'unknown', witnessRef, detail: 'the source could not be reached' };
   const line = adv.stdout.toString('utf8').trim();
   if (line === '') return { state: 'unreachable', witnessRef, detail: `source does not advertise ${witnessRef}` };
   const tip = line.split('\t')[0];
   // Establish ancestry in the resolver store: fetch the witness ref (full history,
   // no promisor state), then ask whether the pin is an ancestor of its tip.
   if (mountsTracked(root))
      return { state: 'unknown', witnessRef, detail: 'the managed store could not be initialized' };
   const store = establishMountsDir(root, path.join(mountsDir(root), 'store', sha256Hex(identity)), ignoreContext);
   if (store === null) {
      return { state: 'unknown', witnessRef, detail: 'the managed store could not be initialized' };
   }
   if (!ensureStoreRepo(store)) {
      return { state: 'unknown', witnessRef, detail: 'the managed store could not be initialized' };
   }
   const fetch = runGit([
      ...gitRepoArgs(store, true),
      '-c',
      'fetch.recurseSubmodules=no',
      'fetch',
      '-q',
      mount.source,
      witnessRef,
   ]);
   if (!fetch.ok) {
      return { state: 'unknown', witnessRef, detail: 'the witness ref could not be fetched from the source' };
   }
   const anc = runGit([...gitRepoArgs(store, true), 'merge-base', '--is-ancestor', mount.pin, tip]);
   if (anc.ok) return { state: 'reachable', witnessRef };
   // is-ancestor distinguishes "no" (exit 1) from "cannot answer" (missing objects).
   const pinKnown = hasCommit(store, mount.pin, true);
   if (!pinKnown) {
      return { state: 'unreachable', witnessRef, detail: 'the pin is not in the history advertised by the source' };
   }
   return { state: 'unreachable', witnessRef, detail: `the pin is not an ancestor of ${witnessRef}` };
}

export interface EnforcementFinding {
   rule: string;
   severity: 'error';
   message: string;
   path: string;
}

/**
 * Opt-in federation enforcement for `leji validate --federation=<mode>`.
 * `available`: every cleanly declared mount must be hydrated AND verified against
 * a reachable object store (a restored or unverifiable cache is not evidence).
 * `required`: only mounts the given task paths route to (category overlap, the
 * routing algorithm's machine-decidable signal) must be available; `requiredWhen`
 * stays the agent's judgment. Never mutates; run `mounts hydrate` first.
 */
export function federationEnforcement(
   root: string,
   manifest: Manifest,
   mode: 'available' | 'required',
   taskMountNames: Set<string> | null,
): EnforcementFinding[] {
   const out: EnforcementFinding[] = [];
   // Asked once for the whole operation, on first need.
   let trackedAnswer: boolean | undefined;
   const tracked = (): boolean => (trackedAnswer ??= mountsTracked(root));
   for (const mount of declaredMounts(manifest)) {
      if (mode === 'required' && (taskMountNames === null || !taskMountNames.has(mount.name))) continue;
      const identity = normalizeSource(mount.source);
      if (identity === null) continue; // declaration errors are ordinary validation's
      if (!cacheEntryPublished(root, cacheKeyFor(identity, mount.pin), tracked())) {
         out.push({
            rule: 'mount-enforcement',
            severity: 'error',
            message: `mount "${mount.name}" is required ${mode === 'required' ? 'by this task' : 'by --federation=available'} but is not hydrated; run \`leji mounts hydrate\``,
            path: mount.name,
         });
         continue;
      }
      const verified = verifyProjection(root, mount, tracked());
      if (verified !== true) {
         out.push({
            rule: 'mount-enforcement',
            severity: 'error',
            message:
               verified === false
                  ? `mount "${mount.name}" projection does not match its pin; re-run \`leji mounts hydrate\``
                  : `mount "${mount.name}" projection cannot be verified (verification prerequisites unavailable: no reachable object store, unresolvable pin, or no writable temp dir); an unverified cache is not evidence`,
            path: mount.name,
         });
      }
   }
   return out;
}
