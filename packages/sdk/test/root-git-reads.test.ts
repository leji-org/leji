import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../dist/index.js';
import * as gitLib from '../dist/lib/git.js';
import { cacheKeyFor, normalizeSource } from '../dist/lib/mounts.js';
import { copyTree } from './helpers/copytree.ts';

// A root spelled `x/../repo`, where `x` is a link to `other/deep`, names `repo` when its
// `..` is cleaned first and `other/repo` when the operating system follows `x` first. The
// context layer is read at the cleaned spelling, so every git read a command makes for its root
// has to judge that directory too: run with the spelling, each command gives what it
// gives with `--root repo`, with each of the two candidates in turn the only repository.
// The same holds for a `..` after a name the operating system cannot pass through (one
// that is missing, a regular file, or a directory that cannot be searched), where git
// could not enter the spelling at all. Spellings that name one directory either way keep
// their own reading.
//
// Every command runs in process from the directory that holds both candidates, on a tree
// of its own, so one run never sees another's writes.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(pkgRoot, '..', '..', 'fixtures', 'valid-badge-indexed');
const WIN = process.platform === 'win32';
const DATE = '2020-01-02';
const SOURCE = 'https://github.com/acme/product-context';
const PIN = '0123456789abcdef0123456789abcdef01234567';

/** Fixed identity and dates, and no configuration from the machine. */
const GIT_ENV: Record<string, string> = {
   GIT_AUTHOR_NAME: 'Leji Fixtures',
   GIT_AUTHOR_EMAIL: 'fixtures@leji.org',
   GIT_COMMITTER_NAME: 'Leji Fixtures',
   GIT_COMMITTER_EMAIL: 'fixtures@leji.org',
   GIT_AUTHOR_DATE: `${DATE}T00:00:00Z`,
   GIT_COMMITTER_DATE: `${DATE}T00:00:00Z`,
   GIT_CONFIG_NOSYSTEM: '1',
};

/** The candidates that are git repositories. */
type Arrangement = 'repo' | 'other' | 'both';
type Candidate = 'repo' | 'other';

const ARRANGED: Record<Arrangement, string> = {
   repo: 'only repo is a repository',
   other: 'only other/repo is a repository',
   both: 'both are repositories',
};

interface Tree {
   T: string;
   repo: string;
   other: string;
   config: string;
}

interface Step {
   code: number;
   out: string;
   err: string;
}

interface Run extends Step {
   /** Every file under `repo`, `.git` aside, by its path from `repo`. */
   files: Record<string, string>;
   /** The dates a run could have taken for today. */
   todays: string[];
}

interface Row {
   name: string;
   argv: (root: string) => string[];
   /** The candidates hold one file of their own instead of the fixture. */
   oneFile?: boolean;
   /** Run on every candidate before the repositories commit. */
   prepare?: (dir: string, which: Candidate, repository: boolean) => void;
   /** Run on every candidate after the repositories commit. */
   after?: (dir: string, which: Candidate, repository: boolean, tree: Tree) => void;
   /** The literal result for `--root repo`; `repository` says whether `repo` is one. */
   expect: (r: Run, tree: Tree, repository: boolean) => void;
   /** The standard output as the two runs are compared, where another row pins a part of it. */
   compared?: (out: string) => string;
}

/** Set `vars` on this process for the length of `fn`, then put back what was there. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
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

/** The environment of every run and every git call that builds a tree: the identity,
 * an empty global configuration, and a ceiling at the tree, so a candidate that is no
 * repository reads as none wherever the temporary directory sits. */
function isolation(tree: Tree): Record<string, string | undefined> {
   return {
      ...GIT_ENV,
      GIT_CONFIG_GLOBAL: tree.config,
      GIT_CEILING_DIRECTORIES: tree.T,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
   };
}

function git(tree: Tree, cwd: string, ...args: string[]): string {
   return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      env: { ...process.env, ...isolation(tree) },
      encoding: 'utf8',
   }).trim();
}

/** A link that could not be made, which skips the cell on Windows. */
class LinkError extends Error {}

function link(target: string, at: string): void {
   try {
      fs.symlinkSync(target, at, 'dir');
   } catch (e) {
      throw new LinkError((e as Error).message);
   }
}

/**
 * The tree every check runs in: `repo`, `other/repo`, `other/deep`, the link
 * `x -> other/deep`, the regular file `file` and the directory `noperm`, with no
 * `missing`. `noperm` is made unsearchable last, by {@link lock}.
 */
function skeleton(parent: string, name: string): Tree {
   const T = path.join(parent, name);
   const tree = {
      T,
      repo: path.join(T, 'repo'),
      other: path.join(T, 'other', 'repo'),
      config: path.join(parent, 'gitconfig'),
   };
   fs.mkdirSync(tree.repo, { recursive: true });
   fs.mkdirSync(tree.other, { recursive: true });
   fs.mkdirSync(path.join(T, 'other', 'deep'));
   fs.writeFileSync(path.join(T, 'file'), 'a regular file\n');
   fs.mkdirSync(path.join(T, 'noperm'));
   if (!fs.existsSync(tree.config)) fs.writeFileSync(tree.config, '');
   link(path.join('other', 'deep'), path.join(T, 'x'));
   return tree;
}

function lock(tree: Tree): void {
   if (!WIN) fs.chmodSync(path.join(tree.T, 'noperm'), 0o000);
}

/** The tree with the row's candidates in it, and the arrangement's repositories committed. */
function makeTree(parent: string, name: string, row: Row, arrangement: Arrangement): Tree {
   const tree = skeleton(parent, name);
   const candidates: [Candidate, string][] = [
      ['repo', tree.repo],
      ['other', tree.other],
   ];
   const isRepository = (which: Candidate): boolean => arrangement === 'both' || arrangement === which;
   for (const [which, dir] of candidates) {
      if (row.oneFile) fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\n');
      else copyTree(fixture, dir);
      row.prepare?.(dir, which, isRepository(which));
   }
   for (const [which, dir] of candidates) {
      if (!isRepository(which)) continue;
      git(tree, dir, 'init', '-q', '-b', 'main');
      git(tree, dir, 'add', '-A');
      git(tree, dir, 'commit', '-q', '-m', 'seed');
      git(tree, dir, 'remote', 'add', 'origin', `https://gitlab.com/acme/${which}.git`);
   }
   for (const [which, dir] of candidates) row.after?.(dir, which, isRepository(which), tree);
   lock(tree);
   return tree;
}

/** Remove a cell's trees; a directory left unsearchable could not be removed, so its
 * mode goes back first. */
function removeTemp(parent: string): void {
   if (!WIN) {
      for (const name of fs.readdirSync(parent)) {
         const noperm = path.join(parent, name, 'noperm');
         if (fs.existsSync(noperm)) fs.chmodSync(noperm, 0o755);
      }
   }
   fs.rmSync(parent, { recursive: true, force: true });
}

function snapshot(dir: string): Record<string, string> {
   const out: Record<string, string> = {};
   const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
         if (e.name === '.git') continue;
         const abs = path.join(d, e.name);
         const rel = path.relative(dir, abs).split(path.sep).join('/');
         if (e.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(abs)}`;
         else if (e.isDirectory()) walk(abs);
         else out[rel] = fs.readFileSync(abs, 'utf8');
      }
   };
   walk(dir);
   return out;
}

const utcToday = (): string => new Date().toISOString().slice(0, 10);

/** One run of the CLI from the tree's top, with nothing written under `other/repo`. */
async function runIn(tree: Tree, argv: string[]): Promise<Run> {
   const elsewhere = snapshot(tree.other);
   const todays = [utcToday()];
   const cwd = process.cwd();
   process.chdir(tree.T);
   let step: Step;
   try {
      step = await withEnv(isolation(tree), () => cli(argv));
   } finally {
      process.chdir(cwd);
   }
   todays.push(utcToday());
   assert.deepEqual(snapshot(tree.other), elsewhere, 'nothing is written under other/repo');
   return { ...step, files: snapshot(tree.repo), todays };
}

/** A run as two runs are compared: each tree's own top and today's date replaced by one
 * placeholder, and the index's `generatedAt` left out. */
function comparable(r: Run, tree: Tree): Step & { files: Record<string, string> } {
   const norm = (s: string): string => {
      let text = s.split(tree.T).join('<T>').split(JSON.stringify(tree.T).slice(1, -1)).join('<T>');
      for (const day of r.todays) text = text.split(day).join('<today>');
      return text;
   };
   const files = Object.fromEntries(
      Object.entries(r.files).map(([rel, body]) => [
         rel,
         norm(body).replace(/("generatedAt": ")[^"]*"/g, '$1<generatedAt>"'),
      ]),
   );
   return { code: r.code, out: norm(r.out), err: norm(r.err), files };
}

const lastLine = (s: string): string => s.trimEnd().split('\n').at(-1) ?? '';

function rules(r: Run): string[] {
   return (JSON.parse(r.out).findings as { rule: string }[]).map((f) => f.rule).sort();
}

function head(tree: Tree, dir: string): string {
   return git(tree, dir, 'rev-parse', 'HEAD');
}

// --- the caller classes ---

const validateGit: Row = {
   name: "validate's git check",
   argv: (root) => ['validate', '--json', '--root', root],
   expect: (r, _tree, repository) => {
      assert.equal(r.code, 0);
      assert.deepEqual(rules(r), repository ? [] : ['changelog-unverifiable', 'git-required']);
   },
};

const appendOnly: Row = {
   name: 'the append-only check',
   argv: (root) => ['changelog', 'check', '--root', root],
   expect: (r, _tree, repository) => {
      assert.equal(r.code, 0);
      if (repository) {
         assert.equal(lastLine(r.out), 'ok (0 errors, 0 warnings)');
      } else {
         assert.match(r.out, /^warning +changelog-unverifiable docs\/context-changelog\.json: not a git repository/m);
         assert.equal(lastLine(r.out), 'ok (0 errors, 1 warning)');
      }
   },
};

/** `repo`'s HEAD holds the fixture's entries and its working copy none; `other/repo`,
 * where it is a repository, has a HEAD equal to its working copy. */
const appendOnlyHead: Row = {
   name: 'the append-only check against HEAD',
   argv: (root) => ['changelog', 'check', '--root', root],
   after: (dir, which) => {
      if (which !== 'repo') return;
      const file = path.join(dir, 'docs', 'context-changelog.json');
      const log = JSON.parse(fs.readFileSync(file, 'utf8'));
      log.entries = [];
      fs.writeFileSync(file, JSON.stringify(log, null, 2) + '\n');
   },
   expect: (r) => {
      assert.equal(r.code, 1);
      assert.match(r.out, /^error +artifact-schema /m);
      assert.match(r.out, /^error +changelog-append-only /m);
      assert.equal(lastLine(r.out), 'failed (2 errors, 0 warnings)');
   },
};

const conformanceGit: Row = {
   name: "conformance's git check",
   argv: (root) => ['conformance', '--json', '--root', root],
   expect: (r, _tree, repository) => {
      const report = JSON.parse(r.out);
      const item = (report.items as { id: string; status: string }[]).find((i) => i.id === 'git');
      assert.equal(r.code, repository ? 0 : 1);
      assert.equal(item?.status, repository ? 'pass' : 'fail');
      assert.equal(rules(r).includes('conformance-claim'), !repository);
   },
};

const indexDates: Row = {
   name: 'the index dates',
   argv: (root) => ['index', '--root', root],
   expect: (r, tree, repository) => {
      assert.equal(r.code, 0);
      const index = JSON.parse(fs.readFileSync(path.join(tree.repo, 'docs', 'context-index.json'), 'utf8'));
      const dates = (index.entries as { lastModified?: string }[]).flatMap((e) => e.lastModified ?? []);
      assert.ok(dates.length > 0, 'the index carries dates');
      // Membership only, never today's date, so a run across midnight cannot fail it.
      if (repository)
         assert.ok(
            dates.every((d) => d === DATE),
            `every date is ${DATE}: ${dates.join(', ')}`,
         );
      else assert.ok(!dates.includes(DATE), `no date is ${DATE}: ${dates.join(', ')}`);
   },
};

const ciProvider: Row = {
   name: "ci's provider",
   argv: (root) => ['ci', '--root', root],
   expect: (r, tree, repository) => {
      const gitlab = fs.existsSync(path.join(tree.repo, '.gitlab-ci.yml'));
      const github = fs.existsSync(path.join(tree.repo, '.github', 'workflows', 'leji.yml'));
      assert.equal(
         r.out.split('\n')[0],
         repository
            ? 'No --provider given; origin remote (https://gitlab.com/acme/repo.git) → gitlab.'
            : 'No --provider given and no recognizable origin remote; defaulting to github.',
      );
      assert.deepEqual({ gitlab, github }, { gitlab: repository, github: !repository });
   },
};

const selfProjection: Row = {
   name: 'the self projection',
   argv: (root) => ['status', '--json', '--root', root],
   expect: (r, tree, repository) => {
      const projection = JSON.parse(r.out).projection;
      if (repository) assert.deepEqual(projection, { state: 'ok', commit: head(tree, tree.repo), files: 8 });
      else assert.equal(projection.state, 'no-commit');
   },
};

const TRACKED = path.join('.leji', 'mounts', 'tracked.txt');

function trackCache(dir: string, _which: Candidate, repository: boolean): void {
   if (!repository) return;
   fs.mkdirSync(path.dirname(path.join(dir, TRACKED)), { recursive: true });
   fs.writeFileSync(path.join(dir, TRACKED), 'a cache file a checkout carries\n');
}

const trackedCache: Row = {
   name: 'the tracked-cache check',
   argv: (root) => ['mounts', 'hydrate', '--root', root],
   prepare: trackCache,
   expect: (r, _tree, repository) => {
      if (repository) {
         assert.equal(r.code, 1);
         assert.ok(
            r.err
               .split('\n')
               .includes(
                  'leji: git-tracked files under .leji/mounts/ (.leji/mounts/tracked.txt); the cache is never committed',
               ),
            r.err,
         );
      } else {
         assert.equal(r.code, 0);
         assert.equal(lastLine(r.out), 'ok (0/0 mounts available)');
      }
   },
};

/** One declared mount whose projection is hydrated, its marker at the cache key the SDK's
 * own key function gives, and written after the commit, so only the cache file named by
 * {@link TRACKED} is tracked. */
const trackedThroughValidator: Row = {
   name: 'the tracked-cache check through the validator',
   argv: (root) => ['validate', '--json', '--root', root],
   prepare: (dir, which, repository) => {
      const manifestPath = path.join(dir, 'leji.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.federation = {
         mounts: [{ name: 'product-context', source: SOURCE, pin: PIN, owner: { name: 'Product Owner' } }],
      };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      trackCache(dir, which, repository);
   },
   after: (dir) => {
      const key = cacheKeyFor(normalizeSource(SOURCE)!, PIN);
      const projection = path.join(dir, '.leji', 'mounts', 'cache', key, 'projection');
      fs.mkdirSync(projection, { recursive: true });
      fs.writeFileSync(path.join(projection, 'complete'), '');
   },
   expect: (r, _tree, repository) => {
      const findings = JSON.parse(r.out).findings as { rule: string; path?: string }[];
      const unavailable = findings.some((f) => f.rule === 'mount-unavailable' && f.path === 'product-context');
      assert.equal(unavailable, repository, r.out);
   },
   // Validate's own git findings, and the warning count they add, are pinned by the
   // validate git row; this row compares the rest.
   compared: (out) => {
      const report = JSON.parse(out);
      const gitCheck = (f: { rule: string }): boolean =>
         f.rule === 'changelog-unverifiable' || f.rule === 'git-required';
      const left = (report.findings as { rule: string; severity: string }[]).filter(gitCheck);
      report.findings = report.findings.filter((f: { rule: string }) => !gitCheck(f));
      report.summary.warnings -= left.filter((f) => f.severity === 'warning').length;
      return JSON.stringify(report, null, 2);
   },
};

const initArgv = (root: string): string[] => ['init', '--yes', '--level', 'indexed', '--name', 'demo', '--dir', root];

function initWrote(r: Run, tree: Tree, repository: boolean, refusal: string): void {
   const manifests = {
      repo: fs.existsSync(path.join(tree.repo, 'leji.json')),
      other: fs.existsSync(path.join(tree.other, 'leji.json')),
   };
   if (repository) {
      assert.equal(r.code, 2);
      assert.ok(r.err.startsWith(refusal), r.err);
      assert.deepEqual(manifests, { repo: false, other: false });
   } else {
      assert.equal(r.code, 0);
      assert.deepEqual(manifests, { repo: true, other: false });
   }
}

const initCleanTree: Row = {
   name: "init's clean-tree check",
   argv: initArgv,
   oneFile: true,
   after: (dir, _which, repository) => {
      if (repository) fs.writeFileSync(path.join(dir, 'untracked.md'), '# Untracked\n');
   },
   expect: (r, tree, repository) => initWrote(r, tree, repository, 'leji: the working tree has uncommitted changes'),
};

const initTrackedLeji: Row = {
   name: "init's tracked .leji preflight",
   argv: initArgv,
   oneFile: true,
   prepare: (dir, _which, repository) => {
      if (!repository) return;
      fs.mkdirSync(path.join(dir, '.leji'));
      fs.writeFileSync(path.join(dir, '.leji', 'keep.txt'), 'tracked\n');
   },
   expect: (r, tree, repository) => initWrote(r, tree, repository, 'leji: 1 file(s) under .leji/ are tracked by git'),
};

const hooksPath: Row = {
   name: 'the hooks path read',
   argv: (root) => ['ci', '--hooks', '--root', root],
   after: (dir, _which, repository, tree) => {
      if (repository) git(tree, dir, 'config', 'core.hooksPath', '.husky/_');
   },
   expect: (r, tree, repository) => {
      if (repository) {
         assert.equal(r.code, 0);
         assert.ok(r.out.includes('Wrote leji hook block to .husky/pre-commit'), r.out);
         assert.ok(fs.existsSync(path.join(tree.repo, '.husky', 'pre-commit')));
      } else {
         assert.equal(r.code, 2);
         assert.ok(r.err.includes('leji: not a git repository; hooks need one'), r.err);
      }
   },
};

// --- the platform's own reading of each spelling, asserted before the cell runs ---

const ERRNO: Record<string, string> = { missing: 'ENOENT', file: 'ENOTDIR', noperm: 'EACCES' };

function statError(p: string): string | null {
   try {
      fs.statSync(p);
      return null;
   } catch (e) {
      return (e as NodeJS.ErrnoException).code ?? 'unknown';
   }
}

/**
 * Asserts how this platform reads the spelling, so a cell cannot pass without testing
 * anything; false when the cell is skipped. The branch is on the platform, never on what
 * the resolver answers. On POSIX the kernel reads `x/../repo` through the link and cannot
 * traverse a `..` after `missing`, `file` or `noperm`; Windows is inferred to clean every
 * `..` before the file system sees the path, so each spelling names `repo` there.
 */
function assertReading(t: TestContext, tree: Tree, parts: string[]): boolean {
   const spelled = [tree.T, ...parts].join(path.sep);
   const repo = fs.realpathSync.native(tree.repo);
   const first = parts[0]!;
   if (first === 'noperm' && WIN) {
      t.skip('a mode does not make a directory unsearchable on Windows');
      return false;
   }
   if (WIN) {
      assert.equal(
         fs.realpathSync.native(spelled),
         repo,
         `Windows is inferred to read ${parts.join('\\')} lexically, as repo`,
      );
      return true;
   }
   if (first === 'x') {
      assert.equal(
         fs.realpathSync.native(spelled),
         fs.realpathSync.native(tree.other),
         'the kernel reads x/../repo through the link, as other/repo',
      );
      return true;
   }
   assert.equal(fs.existsSync(path.join(tree.T, 'missing')), false, 'missing is absent');
   assert.ok(fs.statSync(path.join(tree.T, 'file')).isFile(), 'file is a regular file');
   const error = statError(spelled);
   if (first === 'noperm' && error === null) {
      t.skip('this process can search noperm despite its mode (a superuser), so noperm/../repo reads as repo here');
      return false;
   }
   assert.equal(error, ERRNO[first], `the kernel cannot traverse ${parts.join('/')}`);
   return true;
}

async function inTemp(t: TestContext, fn: (parent: string) => Promise<void>): Promise<void> {
   const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-root-git-')));
   try {
      await fn(parent);
   } catch (e) {
      if (e instanceof LinkError && WIN) t.skip(`a link cannot be made here: ${e.message}`);
      else throw e;
   } finally {
      removeTemp(parent);
   }
}

/** The cell: the literal result for `--root repo`, then the same exit, output, error and
 * files under `repo` for the spelling, each on a tree of its own. */
function moves(row: Row, arrangement: Arrangement, parts: string[]): void {
   test(`${parts.join('/')} gives --root repo's outcome: ${row.name}, ${ARRANGED[arrangement]}`, (t) =>
      inTemp(t, async (parent) => {
         const spelled = makeTree(parent, 'b', row, arrangement);
         if (!assertReading(t, spelled, parts)) return;
         const plain = makeTree(parent, 'a', row, arrangement);
         const before = await runIn(plain, row.argv('repo'));
         row.expect(before, plain, arrangement !== 'other');
         const after = await runIn(spelled, row.argv(parts.join(path.sep)));
         const compared = (r: Run): Run => (row.compared ? { ...r, out: row.compared(r.out) } : r);
         assert.deepEqual(comparable(compared(after), spelled), comparable(compared(before), plain));
      }));
}

// The shape, per caller class, with each candidate in turn the only repository.
const SHAPE = ['x', '..', 'repo'];
for (const row of [validateGit, appendOnly, conformanceGit, indexDates, ciProvider, selfProjection]) {
   moves(row, 'repo', SHAPE);
   moves(row, 'other', SHAPE);
}
moves(appendOnlyHead, 'both', SHAPE);
for (const row of [trackedCache, trackedThroughValidator, initCleanTree, initTrackedLeji, hooksPath]) {
   moves(row, 'repo', SHAPE);
   moves(row, 'other', SHAPE);
}

// The three spellings whose `..` follows a name the kernel cannot pass, with `repo` the
// only repository.
for (const first of ['missing', 'file', 'noperm']) {
   for (const row of [
      validateGit,
      appendOnly,
      appendOnlyHead,
      conformanceGit,
      indexDates,
      ciProvider,
      selfProjection,
      trackedCache,
      trackedThroughValidator,
   ]) {
      moves(row, 'repo', [first, '..', 'repo']);
   }
}

// Spellings that name one directory for the context layer and for git alike keep their own
// reading: the literal of the directory each names.
const STILL: { name: string; spell: (tree: Tree) => string; names: Candidate }[] = [
   { name: 'other/repo', spell: () => ['other', 'repo'].join(path.sep), names: 'other' },
   { name: 'the absolute path of repo', spell: (tree) => tree.repo, names: 'repo' },
   { name: 'via, a link to repo', spell: () => 'via', names: 'repo' },
   { name: 'y/repo, y a link to other', spell: () => ['y', 'repo'].join(path.sep), names: 'other' },
];
for (const still of STILL) {
   for (const row of [validateGit, conformanceGit]) {
      for (const arrangement of ['repo', 'other'] as const) {
         test(`${still.name} keeps its own reading: ${row.name}, ${ARRANGED[arrangement]}`, (t) =>
            inTemp(t, async (parent) => {
               const tree = makeTree(parent, 'a', row, arrangement);
               link('repo', path.join(tree.T, 'via'));
               link('other', path.join(tree.T, 'y'));
               const spelling = still.spell(tree);
               const named = still.names === 'repo' ? tree.repo : tree.other;
               assert.equal(
                  fs.realpathSync.native(path.resolve(tree.T, spelling)),
                  fs.realpathSync.native(named),
                  `${still.name} names ${still.names === 'repo' ? 'repo' : 'other/repo'}`,
               );
               row.expect(await runIn(tree, row.argv(spelling)), tree, still.names === arrangement);
            }));
      }
   }
}

test('dirForGit: the directory made absolute against the working directory and cleaned, or as given when no working directory can be read', (t) =>
   inTemp(t, async (parent) => {
      const tree = skeleton(parent, 'a');
      lock(tree);
      const cwd = process.cwd();
      process.chdir(tree.T);
      try {
         for (const spelling of ['x/../repo', 'missing/../repo', 'file/../repo', 'noperm/../repo']) {
            assert.equal(gitLib.dirForGit(spelling), tree.repo, spelling);
         }
         assert.equal(gitLib.dirForGit(tree.repo), tree.repo, 'an absolute clean path comes back unchanged');
         assert.equal(gitLib.dirForGit(''), tree.T, 'the empty string names the working directory');
         const readCwd = process.cwd;
         process.cwd = () => {
            throw Object.assign(new Error('ENOENT: the working directory was removed'), { code: 'ENOENT' });
         };
         try {
            assert.equal(gitLib.dirForGit('x/../repo'), 'x/../repo', 'the argument as given');
         } finally {
            process.cwd = readCwd;
         }
      } finally {
         process.chdir(cwd);
      }
   }));
