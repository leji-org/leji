import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LEJI_IGNORE_CONTENT, adoptLayer, ensureCiWorkflow, ensureLocalHook, renderBadge } from '../dist/index.js';
import { CI_PROVIDERS, HOOK_BODY, HUSKY_BLOCK, KNOWN_GENERATED, ciVariants, shQuote } from '../dist/commands/init.js';
import { detectEcosystem, managerRunnerArgv, runnerArgv } from '../dist/lib/ecosystem.js';
import { CONFORMANCE_LEVELS } from '../dist/lib/manifest.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const goldens = path.join(repoRoot, 'fixtures', 'ci-goldens');
const golden = (name: string) => fs.readFileSync(path.join(goldens, name), 'utf8');
const CLI = path.join(repoRoot, 'packages', 'sdk', 'dist', 'cli.js');

const REL: Record<string, string> = {
   github: '.github/workflows/leji.yml',
   gitlab: '.gitlab-ci.yml',
   circleci: '.circleci/config.yml',
   azure: '.azure-pipelines/leji.yml',
};

const temps: string[] = [];

function plant(files: Record<string, string>): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-ci-gen-'));
   temps.push(dir);
   for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** The providers that own a whole file, and the committed bytes of their earlier releases. */
const WHOLE_FILE = ['github', 'circleci', 'azure'] as const;
const HISTORICAL = (p: string) => [
   `legacy-1.3-${p}-local.yml`,
   `legacy-1.3-${p}-fallback.yml`,
   `legacy-1.4-${p}-node-fallback.yml`,
];
/** What earlier releases wrote for a Go job. The Azure job has not changed since 1.4.0, so
 * its earlier file is the one 1.3.x wrote. */
const EARLIER_GO = (p: string, key: string) =>
   p === 'azure'
      ? ['legacy-1.3-azure-fallback.yml']
      : [`legacy-1.4-${p}-${key}.yml`, ...(p === 'github' ? [`legacy-1.5.2-github-${key}.yml`] : [])];
const sha256 = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

const declaredPkg = (extra = {}) =>
   JSON.stringify({ name: 'demo', devDependencies: { '@leji-org/leji': '^1' }, ...extra }, null, 2) + '\n';

/** A repository that declares the CLI and carries the manager's lock evidence. */
const ROOTS = {
   pnpm: { 'package.json': declaredPkg(), 'pnpm-lock.yaml': '' },
   npm: { 'package.json': declaredPkg(), 'package-lock.json': '' },
   uv: { 'pyproject.toml': '[project]\nname = "d"\nversion = "0"\ndependencies = ["leji"]\n', 'uv.lock': '' },
   go: {
      'go.mod': 'module example.com/d\n\ngo 1.24.0\n\ntool github.com/leji-org/leji/packages/sdk-go/cmd/leji\n',
   },
   undeclared: { 'package.json': '{"name":"demo"}\n', 'package-lock.json': '' },
   none: {},
};

// --- the goldens -----------------------------------------------------------

test('ci goldens: every generated variant matches its committed bytes', () => {
   const variants = ciVariants();
   assert.equal(variants.length, CI_PROVIDERS.length * 12, 'nine local managers plus three fallbacks per provider');
   for (const v of variants) {
      assert.equal(v.bytes, golden(`${v.provider}-${v.key}.yml`), `${v.provider}/${v.key}`);
   }
   // And nothing committed is orphaned: every golden is produced by the generator.
   const expected = new Set([
      ...variants.map((v) => `${v.provider}-${v.key}.yml`),
      ...['npm', 'pnpm', 'yarn', 'bun', 'uv', 'poetry', 'pdm', 'pipenv', 'go', 'fallback'].flatMap((m) => [
         `hook-${m}.sh`,
         `husky-${m}.sh`,
      ]),
      ...WHOLE_FILE.flatMap((p) => HISTORICAL(p)),
      ...CI_PROVIDERS.flatMap((p) => ['go-local', 'go-fallback'].flatMap((key) => EARLIER_GO(p, key))),
      'action-pins.json',
   ]);
   assert.deepEqual(fs.readdirSync(goldens).sort(), [...expected].sort());
});

test('ci goldens: the hook bodies match, for every runner', () => {
   for (const m of ['npm', 'pnpm', 'yarn', 'bun', 'uv', 'poetry', 'pdm', 'pipenv', 'go']) {
      const argv = managerRunnerArgv(m)!;
      assert.equal(HOOK_BODY(argv), golden(`hook-${m}.sh`), m);
      assert.equal(HUSKY_BLOCK(argv), golden(`husky-${m}.sh`), m);
   }
   assert.equal(HOOK_BODY(['leji']), golden('hook-fallback.sh'));
   assert.equal(HUSKY_BLOCK(['leji']), golden('husky-fallback.sh'));
});

test('ci goldens: no text leji generates for a comparison holds a carriage return', async () => {
   // A file is recognized with each CRLF read as LF, which keeps every file recognized
   // today recognized only while no text it is compared with holds a CR of its own.
   const texts: [string, string][] = [
      ...ciVariants().map((v): [string, string] => [`${v.provider}/${v.key}`, v.bytes]),
      ...fs.readdirSync(goldens).map((name): [string, string] => [name, golden(name)]),
      ...CONFORMANCE_LEVELS.map((level): [string, string] => [`the ${level} badge`, renderBadge(level)]),
      ['.leji/.gitignore', LEJI_IGNORE_CONTENT],
   ];
   // The archive's own lines, around a vendor file that holds no CR.
   const dir = plant({ 'CLAUDE.md': 'first rule\nsecond rule\n' });
   await adoptLayer({ dir, yes: true });
   texts.push([
      'the migration doc',
      fs.readFileSync(path.join(dir, 'docs', 'governance', 'imported-claude.md'), 'utf8'),
   ]);
   for (const [what, text] of texts) assert.ok(!text.includes('\r'), `${what} holds a carriage return`);
});

test('ci: the digests of this release, for the next release to append to KNOWN_GENERATED', () => {
   // Not an assertion about the registry's contents: the CURRENT variants are matched
   // by bytes, which is stronger than a digest. This prints what the NEXT release
   // must carry once these bytes are history.
   const lines = ciVariants().map((v) => `   '${sha256(v.bytes)}', // ${v.provider} ${v.key}`);
   assert.equal(lines.length, 48);
   if (process.env.LEJI_PRINT_CI_DIGESTS) console.log(lines.join('\n'));
});

test('ci pins: every action the GitHub template uses carries the tag action-pins.json records', () => {
   // The roster is the definition of "current": an action it does not name, a
   // reference that is not a release tag, or a tag other than the recorded one fails.
   // A floating major (`v7`) and an exact release (`v10.2.0`) are both tags, and the
   // emitted one must equal the recorded one exactly, so neither turns into the other.
   const { refreshed, ...pins } = JSON.parse(golden('action-pins.json')) as Record<string, string>;
   assert.match(refreshed, /^\d{4}-\d{2}-\d{2}$/, 'the roster records the day it was refreshed');
   let seen = 0;
   for (const v of ciVariants().filter((v) => v.provider === 'github')) {
      for (const line of v.bytes.split('\n').filter((l) => /\buses:/.test(l))) {
         seen++;
         const ref = /^\s*- uses: ([\w.-]+\/[\w.-]+)@(v\d+(?:\.\d+\.\d+)?)$/.exec(line);
         assert.ok(
            ref,
            `github/${v.key}: malformed reference, want <owner>/<name>@v<major>[.<minor>.<patch>]: ${line}`,
         );
         const [, action, tag] = ref;
         assert.ok(Object.hasOwn(pins, action), `github/${v.key}: ${action} is not in action-pins.json`);
         assert.equal(
            tag,
            pins[action],
            `github/${v.key}: ${action}@${tag}, but action-pins.json records ${pins[action]}`,
         );
      }
   }
   assert.ok(seen > 0, 'the GitHub template uses at least one action');
});

/** A registry's digests per provider, read from another SDK's source as text: only
 * the lines inside the registry literal, each under the provider block it sits in. */
function registryFromSource(file: string, opener: string): Record<string, string[]> {
   const src = fs.readFileSync(path.join(repoRoot, file), 'utf8');
   const start = src.indexOf(opener);
   assert.ok(start >= 0, `${file}: the registry "${opener}" was not found`);
   const out: Record<string, string[]> = {};
   let provider: string | null = null;
   for (const line of src.slice(start + opener.length, src.indexOf('\n}', start)).split('\n')) {
      const key = /^\s*"(\w+)":/.exec(line);
      if (key) out[(provider = key[1])] = [];
      const digest = /^\s*"([0-9a-f]{64})",/.exec(line);
      if (digest) {
         assert.ok(provider, `${file}: a digest outside any provider block`);
         out[provider].push(digest[1]);
      }
   }
   return out;
}

test('ci registry: the three SDKs register the same digests per provider, every earlier release among them', () => {
   const registries = {
      python: registryFromSource('packages/sdk-py/src/leji/cigen.py', 'KNOWN_GENERATED: dict[str, list[str]] = {'),
      go: registryFromSource(
         'packages/sdk-go/internal/commands/init/cigen.go',
         'var knownGenerated = map[string][]string{',
      ),
   };
   for (const [sdk, registry] of Object.entries(registries)) {
      assert.deepEqual(Object.keys(registry).sort(), [...CI_PROVIDERS].sort(), `${sdk}: the provider blocks`);
      for (const provider of CI_PROVIDERS) {
         assert.deepEqual(registry[provider].sort(), [...KNOWN_GENERATED[provider]].sort(), `${sdk}/${provider}`);
      }
   }
   // Equal sets could be equally incomplete: each must hold every committed earlier file.
   for (const provider of WHOLE_FILE) {
      for (const earlier of HISTORICAL(provider)) {
         assert.ok(
            KNOWN_GENERATED[provider].includes(sha256(golden(earlier))),
            `${provider}: ${earlier} is registered`,
         );
      }
   }
});

test(
   'ci registry: every whole file this release writes is registered, for the next release to recognize',
   {
      skip:
         process.env.LEJI_CI_DIGESTS_PENDING === '1'
            ? "LEJI_CI_DIGESTS_PENDING=1: this release's digests are appended at the release pre-flight"
            : false,
   },
   () => {
      const missing = ciVariants()
         .filter((v) => v.provider !== 'gitlab' && !KNOWN_GENERATED[v.provider].includes(sha256(v.bytes)))
         .map((v) => `${v.provider} ${v.key} ${sha256(v.bytes)}`);
      assert.deepEqual(missing, [], 'append these to the registry in all three SDKs (LEJI_PRINT_CI_DIGESTS=1)');
   },
);

// --- the table -------------------------------------------------------------

test('ci table: a declared, lock-evidenced repository gets its own manager job', () => {
   for (const [name, expected] of [
      ['pnpm', 'pnpm-local'],
      ['npm', 'npm-local'],
      ['uv', 'uv-local'],
      ['go', 'go-local'],
   ] as const) {
      const dir = plant(ROOTS[name]);
      for (const provider of CI_PROVIDERS) {
         const r = ensureCiWorkflow(dir, provider);
         assert.equal(r.action, 'created', `${name}/${provider}`);
         assert.equal(
            fs.readFileSync(path.join(dir, REL[provider]), 'utf8'),
            golden(`${provider}-${expected}.yml`),
            `${name}/${provider}`,
         );
      }
   }
});

test('ci table: local needs BOTH the declaration and the lock evidence', () => {
   // Declared but no lockfile: `npm ci`-class installs would fail before leji ran.
   const unlocked = plant({ 'package.json': declaredPkg() });
   ensureCiWorkflow(unlocked, 'github');
   assert.equal(
      fs.readFileSync(path.join(unlocked, REL.github), 'utf8'),
      golden('github-node-fallback.yml'),
      'declared without a lock takes the fallback',
   );
   // Locked but undeclared: `npx --no-install` would find nothing.
   const undeclared = plant(ROOTS.undeclared);
   ensureCiWorkflow(undeclared, 'github');
   assert.equal(fs.readFileSync(path.join(undeclared, REL.github), 'utf8'), golden('github-node-fallback.yml'));
});

test('ci table: each ecosystem falls back to a job that needs no manifest', () => {
   const cases: [Record<string, string>, string][] = [
      [ROOTS.none, 'node-fallback'],
      [ROOTS.undeclared, 'node-fallback'],
      [{ 'package.json': '{}\n', 'package-lock.json': '', 'yarn.lock': '' }, 'node-fallback'], // ambiguous
      [{ 'package.json': '{"packageManager":"hermit@1.0.0"}\n' }, 'node-fallback'], // unsupported
      [{ 'pyproject.toml': '[project]\nname = "d"\nversion = "0"\n' }, 'python-fallback'],
      [{ 'requirements.txt': 'requests\n' }, 'python-fallback'],
      [{ 'go.mod': 'module example.com/d\n\ngo 1.23\n' }, 'go-fallback'],
      [{ 'go.mod': 'module example.com/d\n\ngo 1.24.0\n' }, 'go-fallback'], // 1.24 but undeclared
      [{ 'package.json': '{}\n', 'pyproject.toml': '[project]\nname="d"\nversion="0"\n' }, 'node-fallback'], // multiple
   ];
   for (const [files, expected] of cases) {
      const dir = plant(files);
      ensureCiWorkflow(dir, 'github');
      assert.equal(fs.readFileSync(path.join(dir, REL.github), 'utf8'), golden(`github-${expected}.yml`), expected);
   }
});

test('ci table: the bootstrap disclosure appears exactly once, only where a tool is unpinned', () => {
   const note = /^\s*#\s(poetry|pdm|pipenv|uv) is installed unpinned here; pin it if your project pins it\.$/m;
   for (const v of ciVariants()) {
      const hits = v.bytes.split('\n').filter((l) => /is installed unpinned here/.test(l));
      const wantsNote = /^(poetry|pdm|pipenv)-local$/.test(v.key) || (v.key === 'uv-local' && v.provider !== 'github');
      assert.equal(hits.length, wantsNote ? 1 : 0, `${v.provider}/${v.key}`);
      if (wantsNote) assert.match(v.bytes, note, `${v.provider}/${v.key}`);
   }
   // uv on GitHub uses its own setup action, so nothing is pip-installed there.
   assert.match(golden('github-uv-local.yml'), /astral-sh\/setup-uv@v10\.2\.0/);
   assert.doesNotMatch(golden('github-uv-local.yml'), /pip install uv/);
   assert.match(golden('gitlab-uv-local.yml'), /pip install uv && uv sync --locked/);
});

test('ci: the marker names the generator version on every whole file, and never inside the GitLab block', () => {
   for (const v of ciVariants()) {
      if (v.provider === 'gitlab') {
         assert.doesNotMatch(v.bytes, /generated by leji ci \(managed\)/, 'the GitLab block keeps its own markers');
         assert.match(v.bytes, /^# >>> leji ci \(managed\) >>>\n/);
      } else {
         assert.match(v.bytes, /^# generated by leji ci \(managed\) v2\n/, `${v.provider}/${v.key}`);
      }
   }
});

// --- ownership -------------------------------------------------------------

test('ci ownership: a file generated by an EARLIER release is upgraded, not abandoned', () => {
   for (const provider of WHOLE_FILE) {
      for (const earlier of HISTORICAL(provider)) {
         const dir = plant(ROOTS.pnpm);
         const abs = path.join(dir, REL[provider]);
         fs.mkdirSync(path.dirname(abs), { recursive: true });
         fs.writeFileSync(abs, golden(earlier));
         const r = ensureCiWorkflow(dir, provider);
         assert.equal(r.action, 'updated', earlier);
         assert.equal(fs.readFileSync(abs, 'utf8'), golden(`${provider}-pnpm-local.yml`), earlier);
      }
   }
});

test('ci ownership: a Go job an earlier release wrote is refreshed, at every provider', () => {
   for (const [key, files] of [
      ['go-local', ROOTS.go],
      ['go-fallback', { 'go.mod': 'module example.com/d\n\ngo 1.24.0\n' }],
   ] as const) {
      for (const provider of CI_PROVIDERS) {
         const current = golden(`${provider}-${key}.yml`);
         for (const earlier of EARLIER_GO(provider, key)) {
            if (provider !== 'gitlab') {
               assert.ok(KNOWN_GENERATED[provider].includes(sha256(golden(earlier))), `${earlier} is registered`);
            }
            const dir = plant(files);
            const abs = path.join(dir, REL[provider]);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, golden(earlier));
            assert.equal(ensureCiWorkflow(dir, provider).action, 'updated', earlier);
            assert.equal(fs.readFileSync(abs, 'utf8'), current, earlier);
         }
      }
   }
});

test('ci ownership: the legacy registry is scoped to its own provider', () => {
   // The same bytes are leji's workflow at one provider's path and somebody else's
   // file at another's. A digest match must therefore be provider-scoped, or a
   // hand-written Azure pipeline that happens to hold CircleCI-shaped bytes gets
   // silently replaced.
   const CROSS: [string, string][] = [
      ['github', 'legacy-1.3-circleci-local.yml'],
      ['github', 'legacy-1.3-azure-fallback.yml'],
      ['circleci', 'legacy-1.3-github-local.yml'],
      ['circleci', 'legacy-1.3-azure-local.yml'],
      ['azure', 'legacy-1.3-github-fallback.yml'],
      ['azure', 'legacy-1.3-circleci-fallback.yml'],
   ];
   for (const [provider, foreign] of CROSS) {
      const dir = plant(ROOTS.pnpm);
      const abs = path.join(dir, REL[provider]);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const bytes = golden(foreign);
      fs.writeFileSync(abs, bytes);
      const r = ensureCiWorkflow(dir, provider as 'github' | 'circleci' | 'azure');
      assert.equal(r.action, 'manual', `${foreign} at the ${provider} path is foreign`);
      assert.equal(fs.readFileSync(abs, 'utf8'), bytes, `${provider}: left untouched`);
   }
   // And the same bytes at their OWN provider's path are still recognized.
   for (const provider of ['github', 'circleci', 'azure'] as const) {
      const dir = plant(ROOTS.pnpm);
      const abs = path.join(dir, REL[provider]);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, golden(`legacy-1.3-${provider}-local.yml`));
      assert.equal(ensureCiWorkflow(dir, provider).action, 'updated', provider);
   }
});

test('ci ownership: a re-run is byte-identical and reported unchanged', () => {
   for (const provider of CI_PROVIDERS) {
      const dir = plant(ROOTS.uv);
      assert.equal(ensureCiWorkflow(dir, provider).action, 'created', provider);
      const after = fs.readFileSync(path.join(dir, REL[provider]), 'utf8');
      const again = ensureCiWorkflow(dir, provider);
      assert.equal(again.action, 'unchanged', provider);
      assert.equal(fs.readFileSync(path.join(dir, REL[provider]), 'utf8'), after, provider);
   }
});

test('ci ownership: a manager change rewrites the job leji owns', () => {
   const dir = plant(ROOTS.pnpm);
   const abs = path.join(dir, REL.github);
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   // A file this generator wrote for a different manager: still leji's.
   fs.writeFileSync(abs, golden('github-npm-local.yml'));
   const r = ensureCiWorkflow(dir, 'github');
   assert.equal(r.action, 'updated');
   assert.equal(fs.readFileSync(abs, 'utf8'), golden('github-pnpm-local.yml'));
});

test('ci ownership: an edited generated file and a foreign file are both left alone', () => {
   for (const provider of WHOLE_FILE) {
      // Edited: the marker is still there, the bytes are not ours. The edit IS the
      // opt-out, so it is honored rather than overwritten, whether the file came from
      // this release or an earlier one.
      for (const base of [`${provider}-pnpm-local.yml`, `legacy-1.4-${provider}-node-fallback.yml`]) {
         const edited = plant(ROOTS.pnpm);
         const eAbs = path.join(edited, REL[provider]);
         fs.mkdirSync(path.dirname(eAbs), { recursive: true });
         const mine = golden(base) + '      - run: echo mine\n';
         fs.writeFileSync(eAbs, mine);
         const eRes = ensureCiWorkflow(edited, provider);
         assert.equal(eRes.action, 'manual', `${base} edited`);
         assert.ok(eRes.snippet, `${base} edited: a snippet to merge by hand`);
         assert.equal(fs.readFileSync(eAbs, 'utf8'), mine, `${base}: untouched`);
      }

      const foreign = plant(ROOTS.pnpm);
      const fAbs = path.join(foreign, REL[provider]);
      fs.mkdirSync(path.dirname(fAbs), { recursive: true });
      fs.writeFileSync(fAbs, 'name: someone-elses-pipeline\n');
      const fRes = ensureCiWorkflow(foreign, provider);
      assert.equal(fRes.action, 'manual', `${provider} foreign`);
      assert.equal(fs.readFileSync(fAbs, 'utf8'), 'name: someone-elses-pipeline\n', `${provider}: untouched`);
   }
});

test('ci ownership: a manual result names its reason, edited or foreign', () => {
   const leftAlone = (provider: (typeof WHOLE_FILE)[number], text: string) => {
      const dir = plant(ROOTS.pnpm);
      const abs = path.join(dir, REL[provider]);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text);
      const r = ensureCiWorkflow(dir, provider);
      return { r, after: fs.readFileSync(abs, 'utf8') };
   };
   for (const provider of WHOLE_FILE) {
      for (const [text, reason] of [
         [golden(`${provider}-pnpm-local.yml`) + '      - run: echo mine\n', 'edited'],
         ['name: someone-elses-pipeline\n', 'foreign'],
      ]) {
         const { r, after } = leftAlone(provider, text);
         assert.equal(r.action, 'manual', `${provider} ${reason}`);
         assert.equal(r.reason, reason, `${provider} ${reason}`);
         assert.equal(after, text, `${provider} ${reason}: untouched`);
      }
   }

   // The marker line is any line that opens with the prefix, at any version; the
   // prefix anywhere else on a line, or after leading space, is not one.
   const current = golden('github-pnpm-local.yml');
   const [marker] = current.split('\n');
   const TABLE: [string, string][] = [
      ['current, one line appended', current + '      - run: echo mine\n'],
      ['the 1.4.0 file, one line appended', golden('legacy-1.4-github-node-fallback.yml') + '      - run: echo mine\n'],
      ['a line above the marker', '# my note\n' + current],
      ['a line above the marker, CRLF', ('# my note\n' + current).replace(/\n/g, '\r\n')],
      ['another marker version', current.replace(marker, marker.replace(/ v2$/, ' v9'))],
      ['the bare prefix', current.replace(marker, '# generated by leji ci (managed)')],
   ];
   for (const [label, text] of TABLE) {
      const { r, after } = leftAlone('github', text);
      assert.equal(r.action, 'manual', label);
      assert.equal(r.reason, 'edited', label);
      assert.equal(after, text, `${label}: untouched`);
   }
   for (const [label, text] of [
      ['the prefix mid-line', 'name: x # generated by leji ci (managed) v2\n'],
      ['an indented marker', '  # generated by leji ci (managed) v2\nname: x\n'],
      ['no marker', 'name: someone-elses-pipeline\n'],
      ['the 1.3.x file, one line appended', golden('legacy-1.3-github-local.yml') + '      - run: echo mine\n'],
   ]) {
      const { r, after } = leftAlone('github', text);
      assert.equal(r.action, 'manual', label);
      assert.equal(r.reason, 'foreign', label);
      assert.equal(after, text, `${label}: untouched`);
   }

   // A 1.3.x file carries no marker, and its registered digest still makes it leji's.
   const { r, after } = leftAlone('github', golden('legacy-1.3-github-local.yml'));
   assert.equal(r.action, 'updated');
   assert.equal('reason' in r, false, 'only a manual result carries a reason');
   assert.equal(after, current);
});

// The line-ending spellings a file leji wrote can be handed back in. A checkout that
// converts line endings gives every line CRLF; the others pin what is not a CRLF pair.
const crlf = (text: string) => text.replace(/\n/g, '\r\n');
const crlfOnFirstLine = (text: string) => text.replace('\n', '\r\n');
const crInsideSecondLine = (text: string) => {
   const at = text.indexOf('\n') + 3;
   return text.slice(0, at) + '\r' + text.slice(at);
};
const crForLastLf = (text: string) => text.slice(0, -1) + '\r';
const crCrLf = (text: string) => text.replace(/\n/g, '\r\r\n');
const MINE = '      - run: echo mine\n';

test('ci ownership: a whole file that is generated text but for CRLF line endings is recognized', async (t) => {
   // Recognition reads each CRLF in the file as LF, and only that: a lone CR, CR CR LF,
   // an added line or a byte that is not UTF-8 is an edit, and is left alone.
   for (const [i, provider] of WHOLE_FILE.entries()) {
      const current = golden(`${provider}-pnpm-local.yml`);
      const earlier13 = golden(`legacy-1.3-${provider}-local.yml`);
      const earlier14 = golden(`legacy-1.4-${provider}-node-fallback.yml`);
      const other = WHOLE_FILE[(i + 1) % WHOLE_FILE.length];
      const ROWS: [string, string, 'unchanged' | 'updated' | 'manual', 'edited' | 'foreign' | null][] = [
         ['current, CRLF on every line', crlf(current), 'unchanged', null],
         ['current, CRLF on the first line only', crlfOnFirstLine(current), 'unchanged', null],
         ['the 1.3 file, CRLF on every line', crlf(earlier13), 'updated', null],
         ['the 1.4 file, CRLF on every line', crlf(earlier14), 'updated', null],
         ['current, a CR inside the second line', crInsideSecondLine(current), 'manual', 'edited'],
         ['current, a CR in place of the last LF', crForLastLf(current), 'manual', 'edited'],
         ['current, CR CR LF on every line', crCrLf(current), 'manual', 'edited'],
         ['current, CRLF on every line, one line added', crlf(current + MINE), 'manual', 'edited'],
         ['the 1.3 file, CRLF on every line, one line added', crlf(earlier13 + MINE), 'manual', 'foreign'],
         [
            `the ${other} 1.3 file, CRLF on every line`,
            crlf(golden(`legacy-1.3-${other}-local.yml`)),
            'manual',
            'foreign',
         ],
         [
            'current, CRLF on every line, then a line that is not UTF-8',
            crlf(current) + '# \xff\r\n',
            'manual',
            'edited',
         ],
      ];
      for (const [label, before, action, reason] of ROWS) {
         await t.test(`${provider}: ${label}`, () => {
            const dir = plant(ROOTS.pnpm);
            const abs = path.join(dir, REL[provider]);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, Buffer.from(before, 'latin1'));
            const r = ensureCiWorkflow(dir, provider);
            assert.equal(r.action, action);
            assert.equal(r.reason, reason ?? undefined);
            assert.equal(fs.readFileSync(abs, 'latin1'), action === 'updated' ? current : before);
         });
      }
   }
});

test('ci: the command prints the sentence for each reason, and --json carries the reason before the snippet', () => {
   const dir = plant({});
   execFileSync(process.execPath, [CLI, 'init', '--dir', dir, '--yes', '--name', 'demo'], { stdio: 'ignore' });
   const abs = path.join(dir, REL.github);
   fs.mkdirSync(path.dirname(abs), { recursive: true });
   const ci = (text: string, json: boolean) => {
      fs.writeFileSync(abs, text);
      const args = [CLI, 'ci', '--root', dir, '--provider', 'github', ...(json ? ['--json'] : [])];
      return execFileSync(process.execPath, args, { encoding: 'utf8' });
   };
   // A layer with no package manifest takes the job that needs none.
   const current = golden('github-node-fallback.yml');
   const LEAD = {
      edited: `${REL.github} was generated by leji and edited since; not modifying it. Merge this yourself:`,
      foreign: `${REL.github} already exists and was not generated by leji; not modifying it. Add this yourself:`,
   };
   for (const [reason, text] of [
      ['edited', current + '      - run: echo mine\n'],
      ['foreign', 'name: someone-elses-pipeline\n'],
   ] as const) {
      const out = ci(text, false);
      assert.ok(out.startsWith(`${LEAD[reason]}\n\n${current}`), `${reason}: the sentence, then the snippet`);
      assert.equal(fs.readFileSync(abs, 'utf8'), text, `${reason}: untouched`);

      const j = JSON.parse(ci(text, true));
      assert.deepEqual(
         Object.keys(j),
         ['command', 'ok', 'provider', 'workflow', 'action', 'created', 'reason', 'snippet', 'ecosystem'],
         reason,
      );
      assert.equal(j.action, 'manual', reason);
      assert.equal(j.reason, reason);
      assert.equal(j.snippet, current, reason);
      assert.equal(fs.readFileSync(abs, 'utf8'), text, `${reason} --json: untouched`);
   }

   const legacy = golden('legacy-1.3-github-local.yml');
   assert.ok(ci(legacy, false).startsWith(`Updated ${REL.github}\n`));
   assert.equal(fs.readFileSync(abs, 'utf8'), current, 'the 1.3.x file is replaced');
   const j = JSON.parse(ci(legacy, true));
   assert.equal(j.action, 'updated');
   assert.equal('reason' in j, false, 'no reason off the manual action');
   assert.equal('snippet' in j, false, 'no snippet off the manual action');
});

test('ci ownership: GitLab still owns only its marked block', () => {
   const dir = plant(ROOTS.pnpm);
   const abs = path.join(dir, REL.gitlab);
   fs.writeFileSync(abs, 'stages:\n  - test\n');
   assert.equal(ensureCiWorkflow(dir, 'gitlab').action, 'updated');
   const merged = fs.readFileSync(abs, 'utf8');
   assert.ok(merged.startsWith('stages:\n  - test\n'), 'the surrounding config is preserved');
   assert.ok(merged.includes(golden('gitlab-pnpm-local.yml')), 'the managed block is exact');
});

const GL_START = '# >>> leji ci (managed) >>>\n';
const GL_END = '# <<< leji ci (managed) <<<\n';
/** A block an older run left: the markers around a job that is no longer current. */
const GL_STALE = `${GL_START}leji-validate:\n  image: node:18\n${GL_END}`;

test('ci ownership: GitLab keeps the lines after a start marker that has no end marker', () => {
   const dir = plant(ROOTS.pnpm);
   const abs = path.join(dir, REL.gitlab);
   const team = `stages:\n  - test\n${GL_START}lint:\n  script: make lint\n`;
   // (a) No block at all: the stray marker and the team's job are kept, and the block is appended.
   fs.writeFileSync(abs, team);
   assert.equal(ensureCiWorkflow(dir, 'gitlab').action, 'updated');
   assert.equal(fs.readFileSync(abs, 'utf8'), `${team}\n${golden('gitlab-pnpm-local.yml')}`);
   assert.equal(ensureCiWorkflow(dir, 'gitlab').action, 'unchanged');
   // (b) A stale block after them: the block opens at its own start marker, not the stray one.
   fs.writeFileSync(abs, `${team}${GL_STALE}`);
   assert.equal(ensureCiWorkflow(dir, 'gitlab').action, 'updated');
   assert.equal(fs.readFileSync(abs, 'utf8'), `${team}${golden('gitlab-pnpm-local.yml')}`);
   assert.equal(ensureCiWorkflow(dir, 'gitlab').action, 'unchanged');
});

test('ci ownership: GitLab keeps every team line across duplicate blocks', () => {
   const dir = plant(ROOTS.pnpm);
   const abs = path.join(dir, REL.gitlab);
   const block = golden('gitlab-pnpm-local.yml');
   // The pinned case: a start marker left between two blocks, and a team job after it.
   fs.writeFileSync(abs, `stages:\n  - test\n${block}${GL_START}${GL_STALE}lint:\n  script: make lint\n${GL_END}`);
   assert.equal(ensureCiWorkflow(dir, 'gitlab').action, 'updated');
   assert.equal(fs.readFileSync(abs, 'utf8'), `stages:\n  - test\n${block}lint:\n  script: make lint\n${GL_END}`);
   assert.equal(ensureCiWorkflow(dir, 'gitlab').action, 'unchanged');

   // Every layout of up to eight start-marker, end-marker and team lines that holds two
   // or more blocks. The blocks are found here by this test's own reading of the span
   // rule (the first start marker, the first end marker after it, and back to the last
   // start marker before that end), so the expected lines never come from the code
   // under test.
   const report = detectEcosystem(dir);
   const blocksOf = (layout: string[]): [number, number][] => {
      const found: [number, number][] = [];
      for (let from = 0; ;) {
         const s = layout.indexOf('S', from);
         const e = s === -1 ? -1 : layout.indexOf('E', s);
         if (e === -1) return found;
         found.push([layout.lastIndexOf('S', e), e]);
         from = e + 1;
      }
   };
   let layouts = 0;
   const visit = (layout: string[]): void => {
      const blocks = blocksOf(layout);
      if (blocks.length >= 2) {
         layouts++;
         const line = (c: string, i: number) => (c === 'S' ? GL_START : c === 'E' ? GL_END : `team${i}: x\n`);
         const kept = layout
            .map((c, i) => [c, i] as const)
            .filter(([c, i]) => c === 'T' && !blocks.some(([s, e]) => i > s && i < e))
            .map(([c, i]) => line(c, i));
         fs.writeFileSync(abs, layout.map(line).join(''));
         for (const call of [1, 2, 3]) {
            const r = ensureCiWorkflow(dir, 'gitlab', report);
            if (call > 1) assert.equal(r.action, 'unchanged', `${layout.join('')}: call ${call}`);
            const now = fs.readFileSync(abs, 'utf8');
            let at = 0;
            for (const t of kept) {
               const found = now.indexOf(t, at);
               assert.ok(found !== -1, `${layout.join('')}: ${t.trim()} after call ${call}`);
               at = found + t.length;
            }
         }
      }
      if (layout.length < 8) for (const c of ['S', 'E', 'T']) visit([...layout, c]);
   };
   visit([]);
   assert.equal(layouts, 2161);
});

// The files below are spelled one byte per character (`latin1`), so a byte that is not
// UTF-8 is written and compared as itself.
const NOT_UTF8 = '# caf\xe9 \xff\n';
const asBytes = (text: string) => Buffer.from(text, 'utf8').toString('latin1');

test('ci ownership: GitLab keeps the bytes of a file that is not UTF-8', async (t) => {
   const dir = plant(ROOTS.pnpm);
   const abs = path.join(dir, REL.gitlab);
   const block = asBytes(golden('gitlab-pnpm-local.yml'));
   const valid = asBytes('stages:\n  - test\n# café ✓\n');
   const ROWS: [string, string, string][] = [
      ['no block, a trailing line feed', `stages:\n  - test\n${NOT_UTF8}`, `stages:\n  - test\n${NOT_UTF8}\n${block}`],
      [
         'no block, no trailing line feed, last byte 0xe9',
         'stages:\n  - test\n# caf\xe9',
         `stages:\n  - test\n# caf\xe9\n\n${block}`,
      ],
      [
         'a stale block between two such lines',
         `# one \xe9\n${GL_STALE}# two \xff\n`,
         `# one \xe9\n${block}# two \xff\n`,
      ],
      ['a valid UTF-8 team line with non-ASCII characters', valid, `${valid}\n${block}`],
      // The replaced block takes the file's only such byte with it.
      [
         'a stale block holding the only such byte',
         `before: 1\n${GL_START}leji-validate:\n  image: node:18 # \xe9\n${GL_END}after: 2\n`,
         `before: 1\n${block}after: 2\n`,
      ],
   ];
   for (const [label, before, after] of ROWS) {
      await t.test(label, () => {
         fs.writeFileSync(abs, Buffer.from(before, 'latin1'));
         assert.equal(ensureCiWorkflow(dir, 'gitlab').action, 'updated');
         assert.equal(fs.readFileSync(abs, 'latin1'), after);
         assert.equal(ensureCiWorkflow(dir, 'gitlab').action, 'unchanged', 'a second run');
         assert.equal(fs.readFileSync(abs, 'latin1'), after, 'a second run');
      });
   }
});

test('ci ownership: GitLab leaves a current block with CRLF line endings as it is', async (t) => {
   // The merge is judged on the file with each CRLF read as LF; what it writes, when it
   // writes, is still the merge of the bytes as read.
   const block = golden('gitlab-pnpm-local.yml');
   const teamLines = 'stages:\n  - test\n';
   const team = `${teamLines}\n${block}`;
   const withLineInBlock = team.replace(GL_START, `${GL_START}  # mine\n`);
   const ROWS: [string, string, 'unchanged' | 'updated', string | null][] = [
      ['the block, CRLF on every line', crlf(block), 'unchanged', null],
      ['the block, CRLF on the first line only', crlfOnFirstLine(block), 'unchanged', null],
      ['a team file, CRLF on every line', crlf(team), 'unchanged', null],
      ['the team lines with CRLF, the block with LF', crlf(`${teamLines}\n`) + block, 'unchanged', null],
      ['the block, a CR inside the second line', crInsideSecondLine(block), 'updated', block],
      ['the block, a CR in place of the last LF', crForLastLf(block), 'updated', block],
      ['the block, CR CR LF on every line', crCrLf(block), 'updated', block],
      [
         'a team file, CRLF on every line, one line added inside the block',
         crlf(withLineInBlock),
         'updated',
         crlf(`${teamLines}\n`) + block,
      ],
      ['the team lines with CRLF and no block', crlf(teamLines), 'updated', `${crlf(teamLines)}\n${block}`],
   ];
   for (const [label, before, action, after] of ROWS) {
      await t.test(label, () => {
         const dir = plant(ROOTS.pnpm);
         const abs = path.join(dir, REL.gitlab);
         fs.writeFileSync(abs, Buffer.from(before, 'latin1'));
         assert.equal(ensureCiWorkflow(dir, 'gitlab').action, action);
         assert.equal(fs.readFileSync(abs, 'latin1'), after ?? before);
      });
   }
});

test('ci ownership: a whole file that is not UTF-8 is left alone with its reason', async (t) => {
   for (const provider of WHOLE_FILE) {
      for (const [text, reason] of [
         [`name: someone-elses-pipeline\n${NOT_UTF8}`, 'foreign'],
         [golden(`${provider}-pnpm-local.yml`) + NOT_UTF8, 'edited'],
      ]) {
         await t.test(`${provider}, ${reason}`, () => {
            const dir = plant(ROOTS.pnpm);
            const abs = path.join(dir, REL[provider]);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, Buffer.from(text, 'latin1'));
            const r = ensureCiWorkflow(dir, provider);
            assert.equal(r.action, 'manual');
            assert.equal(r.reason, reason);
            assert.ok(r.snippet, 'a snippet to merge by hand');
            assert.equal(fs.readFileSync(abs, 'latin1'), text, 'untouched');
         });
      }
   }
});

// --- the hook --------------------------------------------------------------

test('hook: the runner is the repository’s when the CLI is declared, else the plain binary', () => {
   for (const [name, expected] of [
      ['pnpm', ['pnpm', 'exec', 'leji']],
      ['uv', ['uv', 'run', 'leji']],
      ['go', ['go', 'tool', 'leji']],
      ['undeclared', ['leji']],
      ['none', ['leji']],
   ] as const) {
      const dir = plant(ROOTS[name]);
      assert.deepEqual(runnerArgv(detectEcosystem(dir)), expected, name);
   }
});

test('hook: every argv element is single-quoted for sh, with the one legal escape', () => {
   assert.equal(shQuote('pnpm'), "'pnpm'");
   assert.equal(shQuote("we'ird"), "'we'\\''ird'");
   assert.equal(shQuote('a b'), "'a b'");
   assert.equal(shQuote('x$HOME'), "'x$HOME'");
   // The generated body never leaves an unquoted expansion, substitution or glob.
   const body = HOOK_BODY(['weird bin', "quo'te", '$HOME', '`cmd`', '*']);
   assert.match(body, /^'weird bin' 'quo'\\''te' '\$HOME' '`cmd`' '\*' validate \|\| exit 1$/m);
   // The stale-index message keeps its own shell quoting: the backticks stay literal.
   assert.match(body, /echo 'leji: stored index is stale; run `leji index` and stage the result\.' >&2/);
});

test('hook: the shim is gone; nothing reaches node_modules/.bin', () => {
   for (const argv of [['leji'], ['pnpm', 'exec', 'leji'], ['go', 'tool', 'leji']]) {
      const body = HOOK_BODY(argv);
      assert.doesNotMatch(body, /node_modules/);
      assert.doesNotMatch(body, /LEJI=/);
      assert.doesNotMatch(body, /\$LEJI/);
      assert.doesNotMatch(HUSKY_BLOCK(argv), /node_modules/);
   }
});

test('hook: written into a repository, it carries that repository’s runner', () => {
   const dir = plant(ROOTS.pnpm);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   const r = ensureLocalHook(dir);
   assert.equal(r.action, 'created');
   const body = fs.readFileSync(path.join(dir, r.path), 'utf8');
   assert.equal(body, golden('hook-pnpm.sh'));
   assert.equal(ensureLocalHook(dir).action, 'unchanged', 'idempotent');
});

const HK_START = '# >>> leji hooks (managed) >>>\n';
const HK_END = '# <<< leji hooks (managed) <<<\n';

/** A repository whose committed hooks directory holds a pre-commit with these bytes. */
function plantHook(body: string): { dir: string; hook: string } {
   const dir = plant(ROOTS.none);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['config', 'core.hooksPath', 'githooks'], { cwd: dir });
   const hook = path.join(dir, 'githooks', 'pre-commit');
   fs.mkdirSync(path.dirname(hook), { recursive: true });
   fs.writeFileSync(hook, body, { mode: 0o755 });
   return { dir, hook };
}

test('hook: a start marker with no end marker keeps the lines after it', () => {
   const { dir, hook } = plantHook(`#!/bin/sh\n${HK_START}echo mine\n`);
   const r = ensureLocalHook(dir, ['leji']);
   assert.equal(r.action, 'updated');
   assert.equal(r.managed, 'block');
   assert.equal(fs.readFileSync(hook, 'utf8'), `#!/bin/sh\n${golden('husky-fallback.sh')}\n${HK_START}echo mine\n`);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'unchanged');
});

test('hook: duplicate blocks around a team line keep it', () => {
   const block = golden('husky-fallback.sh');
   const { dir, hook } = plantHook(`#!/bin/sh\n${block}${HK_START}${golden('husky-pnpm.sh')}echo mine\n${HK_END}`);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'updated');
   assert.equal(fs.readFileSync(hook, 'utf8'), `#!/bin/sh\n${block}echo mine\n${HK_END}`);
   assert.equal(ensureLocalHook(dir, ['leji']).action, 'unchanged');
});
