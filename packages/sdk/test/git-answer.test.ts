import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../dist/index.js';
import * as gitLib from '../dist/lib/git.js';
import { copyTree } from './helpers/copytree.ts';

// What a command can say about git for its root: git named a working tree
// (`repository`), there is nothing for git to find or git said there is none
// (`no-repository`), or a `.git` entry stands at or above the root and git did not
// confirm a repository (`no-answer`). The case table runs the answer function; the
// output tests run the CLI in process, each tree under a ceiling at its own top.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(pkgRoot, '..', '..', 'fixtures', 'valid-badge-indexed');
const WIN = process.platform === 'win32';
const DATE = '2020-01-02';
/** The search path this process started with, where the real git is found. */
const REAL_PATH = process.env.PATH ?? '';

const NO_ANSWER = 'git gave no answer here (git is missing, failed or timed out)';
const TEXT = {
   unverifiable: {
      none: 'not a git repository; append-only discipline cannot be verified',
      noAnswer: `${NO_ANSWER}; append-only discipline cannot be verified`,
   },
   required: {
      none: 'context layer is not in a git repository; core conformance requires git (a degraded, no-git copy cannot claim conformance)',
      noAnswer: `${NO_ANSWER}; core conformance requires git, and this run could not confirm the repository`,
   },
   item: {
      none: 'not a git repository here; a degraded copy cannot verify conformance',
      noAnswer: `${NO_ANSWER}; this run could not confirm the repository`,
   },
   hookRow: { none: 'not a git repository', noAnswer: NO_ANSWER },
   hooksError: {
      none: 'not a git repository; hooks need one',
      noAnswer: `${NO_ANSWER}; hooks need a repository git can read`,
   },
};

type Class = 'repository' | 'no-repository' | 'no-answer';

/** This process's environment with every GIT_* variable left out. */
function withoutGitVars(): NodeJS.ProcessEnv {
   return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
}

/** The real git, building a tree: a fixed identity and no configuration from the machine. */
function realGit(T: string, cwd: string, ...args: string[]): void {
   const config = path.join(T, 'gitconfig');
   if (!fs.existsSync(config)) fs.writeFileSync(config, '');
   execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      stdio: 'ignore',
      env: {
         ...withoutGitVars(),
         PATH: REAL_PATH,
         GIT_AUTHOR_NAME: 'Leji Fixtures',
         GIT_AUTHOR_EMAIL: 'fixtures@leji.org',
         GIT_COMMITTER_NAME: 'Leji Fixtures',
         GIT_COMMITTER_EMAIL: 'fixtures@leji.org',
         GIT_AUTHOR_DATE: `${DATE}T00:00:00Z`,
         GIT_COMMITTER_DATE: `${DATE}T00:00:00Z`,
         GIT_CONFIG_NOSYSTEM: '1',
         GIT_CONFIG_GLOBAL: config,
         GIT_CEILING_DIRECTORIES: T,
      },
   });
}

/** Which git a run finds: the real one, none (an empty directory on the path), or a
 * shell stub. */
type Git = 'real' | 'none' | 'exit-1' | 'ownership' | 'quoted-path' | 'warning-first';

const STUB: Record<Exclude<Git, 'real' | 'none'>, (root: string) => string> = {
   'exit-1': () => 'exit 1\n',
   ownership: (root) =>
      `printf '%s\\n' "fatal: detected dubious ownership in repository at '${root}'" >&2\n` +
      `printf '%s\\n' "To add an exception for this directory, call:" >&2\n` +
      'exit 128\n',
   'quoted-path': () =>
      `printf '%s\\n' "fatal: detected dubious ownership in repository at '/x/not a git repository/y'" >&2\nexit 128\n`,
   'warning-first': () => `printf '%s\\n' "warning: x" "fatal: not a git repository" >&2\nexit 128\n`,
};

/** The search path for `git`, made under `T`. */
function searchPath(T: string, git: Git, root: string): string {
   if (git === 'real') return REAL_PATH;
   const bin = path.join(T, `bin-${git}`);
   fs.mkdirSync(bin, { recursive: true });
   if (git !== 'none') fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${STUB[git](root)}`, { mode: 0o755 });
   return bin;
}

/** Set `vars` on this process for the length of `fn`, then put back what was there. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
   const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
   for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
   }
   try {
      return await fn();
   } finally {
      for (const [k, v] of Object.entries(saved)) {
         if (v === undefined) delete process.env[k];
         else process.env[k] = v;
      }
   }
}

/** The environment of one run: no inherited GIT_* variable but the ceiling and `extra`,
 * and the search path for `git`. */
function runEnv(ceiling: string, PATH: string, extra: Record<string, string> = {}): Record<string, string | undefined> {
   const cleared = Object.fromEntries(
      Object.keys(process.env)
         .filter((k) => k.startsWith('GIT_'))
         .map((k) => [k, undefined]),
   );
   return { ...cleared, GIT_CEILING_DIRECTORIES: ceiling, PATH, ...extra };
}

/** A link that could not be made, which skips the case. */
class LinkError extends Error {}

function link(target: string, at: string, type: 'file' | 'dir'): void {
   try {
      fs.symlinkSync(target, at, type);
   } catch (e) {
      throw new LinkError((e as Error).message);
   }
}

async function inTemp(t: TestContext, fn: (T: string) => Promise<void>): Promise<void> {
   const T = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-git-answer-')));
   try {
      await fn(T);
   } catch (e) {
      if (e instanceof LinkError) t.skip(`a link cannot be made here: ${e.message}`);
      else throw e;
   } finally {
      if (!WIN) {
         for (const dir of [T, ...fs.readdirSync(T).map((n) => path.join(T, n))]) {
            if (fs.lstatSync(dir).isDirectory()) fs.chmodSync(dir, 0o755);
         }
      }
      fs.rmSync(T, { recursive: true, force: true });
   }
}

// --- the case table ---

interface Arranged {
   root: string;
   /** The ceiling, `T` unless the case names another. */
   ceiling?: string;
   /** GIT_* variables the run inherits. */
   inherit?: Record<string, string>;
}

interface Case {
   id: string;
   name: string;
   gits: Git[];
   expect: Class;
   /** The arrangement under `T`; returns null when the platform cannot make it. */
   make: (T: string, t: TestContext) => Arranged | null;
}

function plainRoot(T: string): string {
   const root = path.join(T, 'root');
   fs.mkdirSync(root);
   return root;
}

function repository(T: string): Arranged {
   const root = plainRoot(T);
   realGit(T, root, 'init', '-q', '-b', 'main');
   return { root };
}

/** A repository two levels up, a regular file `f` at the level between, and the ceilings
 * `T` and that level followed by `names`. */
function besideFile(T: string, ...names: string[]): Arranged {
   const mid = path.join(T, 'up', 'mid');
   const root = path.join(mid, 'root');
   fs.mkdirSync(root, { recursive: true });
   fs.writeFileSync(path.join(mid, 'f'), '');
   realGit(T, path.join(T, 'up'), 'init', '-q', '-b', 'main');
   return { root, ceiling: [T, [mid, ...names].join(path.sep)].join(path.delimiter) };
}

function gitfile(T: string, content: string): Arranged {
   const root = plainRoot(T);
   fs.writeFileSync(path.join(root, '.git'), content);
   return { root };
}

const CASES: Case[] = [
   { id: 'a', name: 'a repository', gits: ['real'], expect: 'repository', make: repository },
   {
      id: 'b',
      name: 'no .git at or above the root, git says there is none',
      gits: ['real'],
      expect: 'no-repository',
      make: (T) => ({ root: plainRoot(T) }),
   },
   {
      id: 'c',
      name: 'no .git at or above the root, no git on the path',
      gits: ['none'],
      expect: 'no-repository',
      make: (T) => ({ root: plainRoot(T) }),
   },
   {
      id: 'd',
      name: 'no .git at or above the root, a git that exits 1 and prints nothing',
      gits: ['exit-1'],
      expect: 'no-repository',
      make: (T) => ({ root: plainRoot(T) }),
   },
   { id: 'e', name: 'a repository, no git on the path', gits: ['none'], expect: 'no-answer', make: repository },
   {
      id: 'f',
      name: 'a repository, a git that exits 1 and prints nothing',
      gits: ['exit-1'],
      expect: 'no-answer',
      make: repository,
   },
   {
      id: 'g',
      name: 'a repository, a git that refuses it on ownership',
      gits: ['ownership'],
      expect: 'no-answer',
      make: repository,
   },
   {
      id: 'h',
      name: 'a .git file naming a directory that is not there',
      gits: ['real', 'none'],
      expect: 'no-repository',
      make: (T) => gitfile(T, `gitdir: ${path.join(T, 'missing')}\n`),
   },
   {
      id: 'i',
      name: 'a repository one level up, with a ceiling at that level',
      gits: ['real', 'none'],
      expect: 'no-repository',
      make: (T) => {
         const up = path.join(T, 'up');
         const root = path.join(up, 'root');
         fs.mkdirSync(root, { recursive: true });
         realGit(T, up, 'init', '-q', '-b', 'main');
         return { root, ceiling: up };
      },
   },
   {
      id: 'k',
      name: 'no .git in the root, under a directory that cannot be searched',
      gits: ['none'],
      expect: 'no-answer',
      make: (T, t) => {
         if (WIN) {
            t.skip('a mode does not make a directory unsearchable on Windows');
            return null;
         }
         const locked = path.join(T, 'locked');
         const root = path.join(locked, 'root');
         fs.mkdirSync(root, { recursive: true });
         fs.chmodSync(locked, 0o000);
         try {
            fs.lstatSync(path.join(root, '.git'));
         } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { root };
         }
         t.skip('this process can search a directory whose mode is 000 (a superuser)');
         return null;
      },
   },
   {
      id: 'l',
      name: 'a repository, an ownership refusal quoting a path that holds the words',
      gits: ['quoted-path'],
      expect: 'no-answer',
      make: repository,
   },
   {
      id: 'm',
      name: 'a repository, GIT_DIR inherited naming a missing directory',
      gits: ['real'],
      expect: 'no-answer',
      make: (T) => ({ ...repository(T), inherit: { GIT_DIR: path.join(T, 'missing') } }),
   },
   {
      id: 'n',
      name: "a repository, a warning line before git's sentence",
      gits: ['warning-first'],
      expect: 'no-answer',
      make: repository,
   },
   {
      id: 'o',
      name: 'no .git at or above the root, GIT_DIR and GIT_WORK_TREE inherited naming a repository elsewhere',
      gits: ['none'],
      expect: 'no-answer',
      make: (T) => {
         const other = path.join(T, 'other');
         fs.mkdirSync(other);
         realGit(T, other, 'init', '-q', '-b', 'main');
         return {
            root: plainRoot(T),
            inherit: { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other },
         };
      },
   },
   {
      id: 'p',
      name: 'a .git file whose target spans two lines, the first naming nothing',
      gits: ['none'],
      expect: 'no-answer',
      make: (T) => gitfile(T, `gitdir: ${path.join(T, 'meta')}\nsub\n`),
   },
   {
      id: 'q',
      name: 'a .git link to a .git file naming a missing directory',
      gits: ['none'],
      expect: 'no-answer',
      make: (T) => {
         const root = plainRoot(T);
         const target = path.join(T, 'target-gitfile');
         fs.writeFileSync(target, `gitdir: ${path.join(T, 'missing')}\n`);
         link(target, path.join(root, '.git'), 'file');
         return { root };
      },
   },
   {
      id: 'r',
      name: 'a .git file naming a link to a missing place',
      gits: ['none'],
      expect: 'no-answer',
      make: (T) => {
         const dangling = path.join(T, 'dangling');
         link(path.join(T, 'nowhere'), dangling, 'dir');
         return gitfile(T, `gitdir: ${dangling}\n`);
      },
   },
   {
      id: 's',
      name: 'no .git at or above the root, GIT_EDITOR inherited',
      gits: ['real'],
      expect: 'no-repository',
      make: (T) => ({ root: plainRoot(T), inherit: { GIT_EDITOR: 'true' } }),
   },
   {
      id: 't',
      name: 'no .git at or above the root, GIT_COMMON_DIR inherited',
      gits: ['real'],
      expect: 'no-answer',
      make: (T) => ({ root: plainRoot(T), inherit: { GIT_COMMON_DIR: path.join(T, 'missing') } }),
   },
   {
      id: 'u',
      name: 'a .git file whose target, reached through a link and then .., is there',
      gits: ['none'],
      expect: 'no-answer',
      make: (T, t) => {
         if (WIN) {
            t.skip('Windows takes a .. from the spelling before it reaches any link');
            return null;
         }
         fs.mkdirSync(path.join(T, 'deep', 'a'), { recursive: true });
         fs.mkdirSync(path.join(T, 'deep', 'meta'));
         link(path.join(T, 'deep', 'a'), path.join(T, 'l'), 'dir');
         return gitfile(T, 'gitdir: ../l/../meta\n');
      },
   },
   {
      id: 'v',
      name: 'a repository two levels up, the ceilings an empty entry and then a link to the level between',
      gits: ['none'],
      expect: 'no-answer',
      make: (T) => {
         const up = path.join(T, 'up');
         const root = path.join(up, 'mid', 'root');
         fs.mkdirSync(root, { recursive: true });
         realGit(T, up, 'init', '-q', '-b', 'main');
         link(path.join(up, 'mid'), path.join(T, 'alias'), 'dir');
         return { root, ceiling: [T, '', path.join(T, 'alias')].join(path.delimiter) };
      },
   },
   {
      id: 'w',
      name: 'a repository two levels up, the ceiling at the level between spelled through a link and then ..',
      gits: ['real', 'none'],
      expect: 'no-repository',
      make: (T, t) => {
         if (WIN) {
            t.skip('Windows takes a .. from the spelling before it reaches any link');
            return null;
         }
         const up = path.join(T, 'up');
         const root = path.join(up, 'mid', 'root');
         fs.mkdirSync(root, { recursive: true });
         fs.mkdirSync(path.join(T, 'deep', 'a'), { recursive: true });
         realGit(T, up, 'init', '-q', '-b', 'main');
         link(path.join(T, 'deep', 'a'), path.join(T, 'l'), 'dir');
         return { root, ceiling: [T, path.join(T, 'l') + '/../../up/mid'].join(path.delimiter) };
      },
   },
   {
      id: 'x',
      name: 'a repository two levels up, the ceiling a directory beside it named up\\mid',
      gits: ['none'],
      expect: 'no-answer',
      make: (T, t) => {
         if (WIN) {
            t.skip('a backslash separates names on Windows');
            return null;
         }
         const up = path.join(T, 'up');
         const root = path.join(up, 'mid', 'root');
         fs.mkdirSync(root, { recursive: true });
         fs.mkdirSync(path.join(T, 'up\\mid'));
         realGit(T, up, 'init', '-q', '-b', 'main');
         return { root, ceiling: [T, path.join(T, 'up\\mid')].join(path.delimiter) };
      },
   },
   {
      id: 'y',
      name: 'a repository two levels up, the ceiling the level between spelled through a file and then ..',
      gits: ['real', 'none'],
      expect: 'no-repository',
      make: (T) => besideFile(T, 'f', '..'),
   },
   {
      id: 'y2',
      name: 'a repository two levels up, the ceiling a name under a file and then .. twice',
      gits: ['none'],
      expect: 'no-answer',
      make: (T) => besideFile(T, 'f', 'x', '..', '..'),
   },
   {
      id: 'y3',
      name: 'a repository two levels up, the ceiling a missing name and then ..',
      gits: ['none'],
      expect: 'no-answer',
      make: (T) => besideFile(T, 'missing', '..'),
   },
];

for (const c of CASES) {
   for (const git of c.gits) {
      test(`gitAnswer, case ${c.id}: ${c.name}, git ${git}: ${c.expect}`, (t) =>
         inTemp(t, async (T) => {
            if (git !== 'real' && git !== 'none' && WIN) {
               t.skip('a shell stub cannot stand in for git.exe on Windows');
               return;
            }
            const arranged = c.make(T, t);
            if (arranged === null) return;
            const PATH = searchPath(T, git, arranged.root);
            const answer = await withEnv(runEnv(arranged.ceiling ?? T, PATH, arranged.inherit), () =>
               gitLib.gitAnswer(arranged.root),
            );
            assert.equal(answer, c.expect);
         }));
   }
}

// --- the outputs, through the CLI in process ---

interface Step {
   code: number;
   out: string;
   err: string;
}

/** One in-process run of the CLI, its standard output and error captured. */
async function cli(argv: string[]): Promise<Step> {
   const out: string[] = [];
   const err: string[] = [];
   const writeOut = process.stdout.write.bind(process.stdout);
   const writeErr = process.stderr.write.bind(process.stderr);
   (process.stdout as unknown as { write: unknown }).write = (s: unknown): boolean => {
      out.push(String(s));
      return true;
   };
   (process.stderr as unknown as { write: unknown }).write = (s: unknown): boolean => {
      err.push(String(s));
      return true;
   };
   let code: number;
   try {
      code = await run(argv);
   } finally {
      (process.stdout as unknown as { write: unknown }).write = writeOut;
      (process.stderr as unknown as { write: unknown }).write = writeErr;
   }
   return { code, out: out.join(''), err: err.join('') };
}

/** The example layer at `T/layer`: committed, a `.git` file naming a missing directory, or
 * no `.git` at all. */
function layer(T: string, kind: 'committed' | 'gitfile' | 'plain'): string {
   const root = path.join(T, 'layer');
   copyTree(fixture, root);
   if (kind === 'committed') {
      realGit(T, root, 'init', '-q', '-b', 'main');
      realGit(T, root, 'add', '-A');
      realGit(T, root, 'commit', '-q', '-m', 'seed');
   } else if (kind === 'gitfile') {
      fs.writeFileSync(path.join(root, '.git'), `gitdir: ${path.join(T, 'missing')}\n`);
   }
   return root;
}

/** Every file under `dir`, `.git` aside, by its path from `dir`. */
function files(dir: string): Record<string, string> {
   const out: Record<string, string> = {};
   const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
         if (e.name === '.git') continue;
         const abs = path.join(d, e.name);
         if (e.isDirectory()) walk(abs);
         else out[path.relative(dir, abs)] = fs.readFileSync(abs, 'utf8');
      }
   };
   walk(dir);
   return out;
}

interface Item {
   id: string;
   status: string;
   detail?: string;
}

interface Finding {
   rule: string;
   severity: string;
   path?: string;
   message: string;
}

const gitFindings = (out: string): Finding[] =>
   (JSON.parse(out).findings as Finding[]).filter(
      (f) => f.rule === 'changelog-unverifiable' || f.rule === 'git-required',
   );

const rulesOf = (out: string): string[] => (JSON.parse(out).findings as Finding[]).map((f) => f.rule);

const gitItem = (out: string): Item | undefined => (JSON.parse(out).items as Item[]).find((i) => i.id === 'git');

const hookRow = (out: string): unknown =>
   (JSON.parse(out).checks as { id: string }[]).find((c) => c.id === 'hook') ?? null;

function unverifiableLine(message: string): RegExp {
   const escaped = message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
   return new RegExp(`^warning +changelog-unverifiable docs/context-changelog\\.json: ${escaped}$`, 'm');
}

/** A runner of the CLI that finds `git` as `git` says, under a ceiling at `T`. */
function asRun(T: string, git: Git, root: string): (argv: string[]) => Promise<Step> {
   const env = runEnv(T, searchPath(T, git, root));
   return (argv) => withEnv(env, () => cli(argv));
}

for (const [id, git] of [
   ['e', 'none'],
   ['f', 'exit-1'],
] as const) {
   test(`case ${id}, a committed layer with git ${git}: every output says git gave no answer`, (t) =>
      inTemp(t, async (T) => {
         if (git !== 'none' && WIN) {
            t.skip('a shell stub cannot stand in for git.exe on Windows');
            return;
         }
         const root = layer(T, 'committed');
         const leji = asRun(T, git, root);

         const validate = await leji(['validate', '--json', '--root', root]);
         assert.equal(validate.code, 0, validate.out);
         assert.deepEqual(gitFindings(validate.out), [
            {
               rule: 'changelog-unverifiable',
               severity: 'warning',
               path: 'docs/context-changelog.json',
               message: TEXT.unverifiable.noAnswer,
            },
            { rule: 'git-required', severity: 'warning', path: 'leji.json', message: TEXT.required.noAnswer },
         ]);

         const check = await leji(['changelog', 'check', '--root', root]);
         assert.equal(check.code, 0, check.out);
         assert.match(check.out, unverifiableLine(TEXT.unverifiable.noAnswer));

         const conformance = await leji(['conformance', '--json', '--root', root]);
         assert.deepEqual(gitItem(conformance.out), {
            id: 'git',
            level: 'core',
            description: 'the context layer lives in a git repository, versioned with the work it describes',
            status: 'unknown',
            detail: TEXT.item.noAnswer,
         });
         assert.ok(!rulesOf(conformance.out).includes('conformance-claim'), conformance.out);
         assert.equal(JSON.parse(conformance.out).verifiedLevel, 'none');
         assert.equal(conformance.code, 0, conformance.out);

         const doctor = await leji(['doctor', '--json', '--root', root]);
         assert.deepEqual(hookRow(doctor.out), {
            id: 'hook',
            status: 'missing',
            detail: TEXT.hookRow.noAnswer,
            fix: null,
         });

         const hooks = await leji(['ci', '--hooks', '--root', root]);
         assert.equal(hooks.code, 2);
         assert.equal(hooks.err, `leji: ${TEXT.hooksError.noAnswer}\n`);

         const before = files(root);
         const badge = await leji(['badge', '--json', '--root', root]);
         assert.equal(badge.code, 1, badge.out);
         assert.ok(rulesOf(badge.out).includes('badge-unverified'), badge.out);
         assert.ok(!rulesOf(badge.out).includes('conformance-claim'), badge.out);
         assert.deepEqual(files(root), before, 'badge writes no file');
      }));
}

for (const git of ['real', 'none'] as const) {
   test(`case h, a .git file naming a missing directory, git ${git}: conformance fails the git item`, (t) =>
      inTemp(t, async (T) => {
         const root = layer(T, 'gitfile');
         const conformance = await asRun(T, git, root)(['conformance', '--json', '--root', root]);
         assert.equal(gitItem(conformance.out)?.status, 'fail');
         assert.equal(gitItem(conformance.out)?.detail, TEXT.item.none);
         assert.ok(rulesOf(conformance.out).includes('conformance-claim'), conformance.out);
         assert.equal(conformance.code, 1, conformance.out);
      }));
}

test('case c, a layer with no .git and no git on the path: every output says there is no repository', (t) =>
   inTemp(t, async (T) => {
      const root = layer(T, 'plain');
      const leji = asRun(T, 'none', root);

      const validate = await leji(['validate', '--json', '--root', root]);
      assert.equal(validate.code, 0, validate.out);
      assert.deepEqual(
         gitFindings(validate.out).map((f) => f.message),
         [TEXT.unverifiable.none, TEXT.required.none],
      );

      const check = await leji(['changelog', 'check', '--root', root]);
      assert.match(check.out, unverifiableLine(TEXT.unverifiable.none));

      const conformance = await leji(['conformance', '--json', '--root', root]);
      assert.equal(gitItem(conformance.out)?.status, 'fail');
      assert.equal(gitItem(conformance.out)?.detail, TEXT.item.none);
      assert.ok(rulesOf(conformance.out).includes('conformance-claim'), conformance.out);
      assert.equal(conformance.code, 1, conformance.out);

      const doctor = await leji(['doctor', '--json', '--root', root]);
      assert.deepEqual(hookRow(doctor.out), { id: 'hook', status: 'missing', detail: TEXT.hookRow.none, fix: null });

      const hooks = await leji(['ci', '--hooks', '--root', root]);
      assert.equal(hooks.code, 2);
      assert.equal(hooks.err, `leji: ${TEXT.hooksError.none}\n`);
   }));
