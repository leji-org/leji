import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { ensureApprovalGuard, ensureLocalHook, run } from '../dist/index.js';

// Every command that writes or reads a layer file pairs the root it resolved with a
// candidate it built. Spelled under the root as the command was given it, the
// candidate would be a spelling of the root the containment walk does not hold, and a
// legitimate write would be refused as an escape. This runs the commands on a root
// reached through a symlinked ancestor and on a twin at its resolved spelling, and
// requires the same exits, no refusal, the same trees, and the same output once each
// run's own root spelling is replaced by one placeholder.
//
// The raw spelling is one component shallower than its resolution, as macOS reaches
// `/private/var` through `/var`: a candidate rebased twice then lands one level deeper,
// where the walk refuses it, instead of coming back right by accident.

const temps: string[] = [];
after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

const SKIP = process.platform === 'win32' ? 'POSIX only: the Windows job covers an 8.3 temporary root' : false;

/** Fixed identity and dates, and no configuration from the machine, so the two trees
 * are made by the same git. */
const GIT_ENV: Record<string, string> = {
   GIT_AUTHOR_NAME: 'Leji Fixtures',
   GIT_AUTHOR_EMAIL: 'fixtures@leji.org',
   GIT_COMMITTER_NAME: 'Leji Fixtures',
   GIT_COMMITTER_EMAIL: 'fixtures@leji.org',
   GIT_AUTHOR_DATE: '2026-01-01T00:00:00 +0000',
   GIT_COMMITTER_DATE: '2026-01-01T00:00:00 +0000',
   GIT_CONFIG_NOSYSTEM: '1',
};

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

function git(cwd: string, ...args: string[]): string {
   return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      env: { ...process.env, GIT_DIR: undefined },
      encoding: 'utf8',
   }).trim();
}

interface Step {
   name: string;
   code: number;
   out: string;
   err: string;
}

/** One in-process run of the CLI, its standard output and error captured. */
async function cli(name: string, argv: string[]): Promise<Step> {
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
   return { name, code, out: out.join(''), err: err.join('') };
}

/** One recipe commit in the mount's source repository. */
function commit(repo: string, file: string): string {
   fs.writeFileSync(path.join(repo, file), `# ${file.replace(/\.md$/, '')}\n`);
   git(repo, 'add', '-A');
   git(repo, 'commit', '-q', '-m', file.replace(/\.md$/, ''));
   return git(repo, 'rev-parse', 'HEAD');
}

const MOUNT_SOURCE = 'https://github.com/acme/product-context';

/**
 * The command sequence on one root, and on two more roots for `adopt`, each spelled as
 * the caller gives it. `sibling` is the mount's source repository, reached through
 * git's own URL rewriting so no network is involved.
 */
async function sequence(root: string, adopted: string, wired: string, sibling: string, pin: string): Promise<Step[]> {
   const steps: Step[] = [];
   const step = async (name: string, argv: string[]): Promise<void> => {
      steps.push(await cli(name, argv));
   };
   git(root, 'init', '-q', '-b', 'main', '.');
   await step('init', ['init', '--yes', '--level', 'indexed', '--name', 'demo', '--dir', root]);
   await step('ci --hooks', ['ci', '--hooks', '--root', root]);
   for (const provider of ['github', 'gitlab']) {
      await step(`ci ${provider}, create`, ['ci', '--provider', provider, '--root', root]);
      await step(`ci ${provider}, re-run`, ['ci', '--provider', provider, '--root', root]);
   }
   try {
      steps.push({ name: 'the approval guard', code: 0, out: ensureApprovalGuard(root, 'docs/'), err: '' });
   } catch (e) {
      steps.push({ name: 'the approval guard', code: 1, out: '', err: (e as Error).message });
   }
   await step('agent', ['agent', '--name', 'reviewer', '--root', root]);
   // The seed runs only where no changelog stands, so the one init wrote goes first.
   const manifestPath = path.join(root, 'leji.json');
   const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   const changelogRel: string = manifest.machine?.changelogPath ?? 'docs/context-changelog.json';
   const changelog = path.join(root, ...changelogRel.split('/'));
   fs.rmSync(changelog);
   await step('index, seeding the changelog', ['index', '--root', root]);
   const log = JSON.parse(fs.readFileSync(changelog, 'utf8'));
   log.entries.push({ ...log.entries[0], id: 'second-entry', summary: 'A second entry, for the compaction.' });
   fs.writeFileSync(changelog, JSON.stringify(log, null, 2) + '\n');
   await step('changelog compact', ['changelog', 'compact', '--keep', '1', '--root', root]);
   await step('viewer', ['viewer', '--root', root]);
   const current = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
   current.federation = {
      mounts: [
         {
            name: 'product-context',
            source: MOUNT_SOURCE,
            pin,
            trackingRef: 'refs/heads/main',
            owner: { name: 'Product Owner' },
         },
      ],
   };
   fs.writeFileSync(manifestPath, JSON.stringify(current, null, 2) + '\n');
   await withEnv(
      { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${sibling}.insteadOf`, GIT_CONFIG_VALUE_0: MOUNT_SOURCE },
      async () => {
         await step('mounts hydrate', ['mounts', 'hydrate', '--fetch', '--root', root]);
         await step('mounts update-pin', ['mounts', 'update-pin', 'product-context', '--fetch', '--root', root]);
      },
   );
   await step('validate', ['validate', '--root', root]);
   // A direct husky hooks directory holding a hook of its own without its execute bit:
   // the managed block is merged into it and the bit is given.
   git(root, 'config', 'core.hooksPath', '.husky');
   fs.mkdirSync(path.join(root, '.husky'));
   fs.writeFileSync(path.join(root, '.husky', 'pre-commit'), '#!/bin/sh\necho mine\n', { mode: 0o644 });
   await step('ci --hooks, husky', ['ci', '--hooks', '--root', root]);
   // An existing repository with a vendor entrypoint, adopted and then wired, and
   // another adopted and wired in one run. Adoption refuses a dirty tree, so each is
   // committed first.
   for (const dir of [adopted, wired]) {
      git(dir, 'init', '-q', '-b', 'main', '.');
      fs.mkdirSync(path.join(dir, 'docs'));
      fs.writeFileSync(path.join(dir, 'docs', 'notes.md'), '# Notes\n');
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests.\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'existing');
   }
   await step('adopt', ['adopt', '--yes', '--dir', adopted]);
   await step('adopt --wire-adapters, after adopt', ['adopt', '--wire-adapters', '--yes', '--dir', adopted]);
   await step('adopt --wire-adapters, in one run', ['adopt', '--wire-adapters', '--yes', '--dir', wired]);
   return steps;
}

/** Every file, link and empty directory under `dir`, with the volatile fields
 * normalized and git's own directories left out: what "byte-identical" compares. */
function tree(dir: string): string[] {
   const entries: string[] = [];
   const walk = (d: string): void => {
      const items = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
      if (items.length === 0 && d !== dir) entries.push(`${path.relative(dir, d)}/ (empty)`);
      for (const it of items) {
         const abs = path.join(d, it.name);
         const rel = path.relative(dir, abs);
         if (it.name === '.git' || rel === path.join('.leji', 'mounts', 'store')) continue;
         if (it.isSymbolicLink()) entries.push(`${rel} -> ${fs.readlinkSync(abs)}`);
         else if (it.isDirectory()) walk(abs);
         else {
            const mode = fs.statSync(abs).mode & 0o111 ? 'x' : '-';
            const text = fs
               .readFileSync(abs, 'utf8')
               .replace(/("(?:generatedAt|hydratedAt|observedAt)": ")[^"]*"/g, '$1<TIME>"');
            entries.push(`${rel} [${mode}]\n${text}`);
         }
      }
   };
   walk(dir);
   return entries;
}

/** A step's output with its own run's root spellings replaced by placeholders. */
function normalized(s: Step, spellings: [string, string][]): Step {
   const swap = (text: string): string =>
      spellings
         .reduce((t, [from, to]) => t.split(from).join(to), text)
         .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<TIME>');
   return { name: s.name, code: s.code, out: swap(s.out), err: swap(s.err) };
}

test(
   'census: a root reached through a symlinked ancestor writes and reads as its resolved spelling does',
   { skip: SKIP },
   async (t) => {
      const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-census-')));
      temps.push(T);
      const dirs = ['repo', 'adopted', 'wired'];
      for (const d of dirs) {
         fs.mkdirSync(path.join(T, 'nested', 'real', d), { recursive: true });
         fs.mkdirSync(path.join(T, 'twin', d), { recursive: true });
      }
      fs.symlinkSync(path.join('nested', 'real'), path.join(T, 'alias'));
      const emptyConfig = path.join(T, 'gitconfig');
      fs.writeFileSync(emptyConfig, '');

      await withEnv({ ...GIT_ENV, GIT_CONFIG_GLOBAL: emptyConfig }, async () => {
         const sibling = path.join(T, 'sibling');
         fs.mkdirSync(sibling);
         git(sibling, 'init', '-q', '-b', 'main', '.');
         const pin = commit(sibling, 'a.md');
         commit(sibling, 'b.md');
         git(sibling, 'config', 'uploadpack.allowAnySHA1InWant', 'true');

         const at = (base: string): [string, string, string] =>
            dirs.map((d) => path.join(base, d)) as [string, string, string];
         const raw = at(path.join(T, 'alias'));
         const twin = at(path.join(T, 'twin'));
         const rawSteps = await sequence(...raw, sibling, pin);
         const twinSteps = await sequence(...twin, sibling, pin);
         const placeholders = (spelled: string[]): [string, string][] => spelled.map((s, i) => [s, `<${dirs[i]}>`]);

         t.diagnostic(rawSteps.map((s) => `${s.name}: ${s.code}`).join('; '));
         // Every step does its work: a sequence that failed early on both trees alike
         // would compare equal and prove nothing. `validate` reports the template's own
         // findings, so its exit is only compared with the twin's.
         for (const s of rawSteps) {
            if (s.name !== 'validate') assert.equal(s.code, 0, `${s.name}: exit 0 (${s.err}${s.out})`);
         }
         assert.match(rawSteps.find((s) => s.name === 'mounts update-pin')!.out, /updated|moved|->/i);
         const refusal = /refus|escapes|outside the|resolves outside/i;
         for (const [i, s] of rawSteps.entries()) {
            const twinStep = twinSteps[i]!;
            assert.equal(s.code, twinStep.code, `${s.name}: the exit status the twin gets (${s.err}${s.out})`);
            assert.doesNotMatch(`${s.out}${s.err}`, refusal, `${s.name}: no refusal`);
            assert.deepEqual(
               normalized(s, placeholders(raw)),
               normalized(twinStep, placeholders(twin)),
               `${s.name}: the same output once each run's own root spelling is replaced`,
            );
         }
         for (const [i, d] of dirs.entries()) {
            assert.deepEqual(
               tree(path.join(T, 'nested', 'real', d)),
               tree(twin[i]!),
               `${d}: byte-identical to its twin`,
            );
         }
         assert.equal(fs.existsSync(path.join(T, 'nested', 'nested')), false, 'nothing was rebased twice');

         // The hook step with an absolute `core.hooksPath` git reports under the resolved
         // root: handed on unchanged, never rebased a second time.
         const hooked = path.join(T, 'nested', 'real', 'hooked');
         fs.mkdirSync(hooked);
         git(hooked, 'init', '-q', '-b', 'main', '.');
         git(hooked, 'config', 'core.hooksPath', path.join(hooked, 'githooks'));
         const spelledRaw = path.join(T, 'alias', 'hooked');
         const first = ensureLocalHook(spelledRaw, ['leji']);
         assert.equal(first.action, 'created', `the hook is written, not handed back (${JSON.stringify(first)})`);
         assert.equal(ensureLocalHook(spelledRaw, ['leji']).action, 'unchanged', 'and it is current on the re-run');
         const hook = path.join(hooked, 'githooks', 'pre-commit');
         assert.ok(fs.statSync(hook).mode & 0o100, 'the managed hook is executable');
         assert.match(fs.readFileSync(hook, 'utf8'), /leji/);
         assert.equal(fs.existsSync(path.join(T, 'nested', 'nested')), false, 'nothing under a double rebase');

         // A relative root that climbs, from a sibling directory entered through the
         // link: the same exit and output as the root's absolute spelling.
         fs.mkdirSync(path.join(T, 'nested', 'real', 'sibling'));
         const absolute = await cli('validate, absolute', ['validate', '--root', raw[0]]);
         const cwd = process.cwd();
         let relative: Step;
         try {
            process.chdir(path.join(T, 'alias', 'sibling'));
            relative = await cli('validate, absolute', ['validate', '--root', path.join('..', 'repo')]);
         } finally {
            process.chdir(cwd);
         }
         assert.deepEqual(relative, absolute, 'validate --root ../repo reads the layer as its absolute spelling does');
      });
   },
);
