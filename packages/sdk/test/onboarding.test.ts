import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
   addAgent,
   adoptLayer,
   detectHosts,
   enterLayer,
   enteringAdopted,
   ensureLocalHook,
   handoffOffer,
   ensureApprovalGuard,
   offerMcpInstall,
   initLayer,
   validateLayer,
   writeIndex,
   loadManifest,
   checkIndex,
} from '../dist/index.js';
import { quoteArgument } from '../dist/commands/init.js';
import { copyTree } from './helpers/copytree.ts';

const temps: string[] = [];

function tmpdir(): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-onboarding-'));
   temps.push(dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

test('init --dry-run writes nothing and reports the plan', async () => {
   const dir = tmpdir();
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'some existing agent config\n');
   const result = await initLayer({ dir, yes: true, dryRun: true });

   assert.equal(result.dryRun, true);
   assert.deepEqual(result.written, []);
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false, 'dry-run creates no manifest');

   const creates = result.plan.filter((e) => e.status === 'create').map((e) => e.rel);
   assert.ok(creates.includes('leji.json'));
   assert.ok(creates.includes('.leji/work/onboarding-brief.md'));
   // The existing vendor file is detected and explicitly left untouched.
   const untouched = result.plan.find((e) => e.rel === 'CLAUDE.md');
   assert.equal(untouched?.status, 'wont-modify');
});

test('init writes the onboarding brief in the workspace role, excluded from the index', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true, level: 'indexed', name: 'acme-context' });

   const brief = path.join(dir, '.leji', 'work', 'onboarding-brief.md');
   assert.ok(fs.existsSync(brief), 'brief is written');

   const { manifest } = loadManifest(dir);
   const result = writeIndex(dir, manifest!);
   const indexedPaths = result.index!.entries.map((e) => e.path);
   assert.ok(
      !indexedPaths.some((p) => p.includes('.leji')),
      'the transient brief never appears in the generated index',
   );
});

test('validate --content warns on a fresh scaffold but never errors', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true });
   const result = validateLayer(dir, { content: true });

   const rules = result.findings.map((f) => f.rule);
   assert.ok(rules.includes('content-identity'), 'flags the generic identity');
   assert.ok(rules.includes('content-placeholder'), 'flags placeholder text');
   assert.ok(rules.includes('content-thin'), 'flags thin categories');
   // Content findings are warning-only; the layer remains error-free.
   assert.equal(result.findings.filter((f) => f.severity === 'error').length, 0);
});

test('validate without --content does not emit content findings', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true });
   const result = validateLayer(dir);
   assert.ok(!result.findings.some((f) => f.rule.startsWith('content-')));
});

test('a populated layer passes the content lint clean', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true });
   // Replace the placeholder scaffold with real, repo-specific content.
   fs.writeFileSync(
      path.join(dir, 'docs', 'boot-profile.md'),
      [
         '# Boot Profile',
         '',
         '## Identity',
         '',
         'Acme is a B2B invoicing platform in production since 2024.',
         '',
         '## Loading',
         '',
         '- docs/engineering/invariants.md: the rules every change lives with',
         '',
         '## Posture',
         '',
         '- Proceed without asking: doc fixes.',
         '- Stop and ask: settlement math.',
         '- Never: bypass the ledger.',
         '',
         '## Maintenance',
         '',
         'Append to docs/decisions when you change this layer.',
         '',
      ].join('\n'),
   );
   fs.writeFileSync(
      path.join(dir, 'docs', 'product', 'glossary.md'),
      '---\nsummary: terms\n---\n\n# Glossary\n\n- Invoice: a request for payment.\n- Credit note: reduces an invoice.\n- Settlement: matching funds to invoices.\n',
   );
   fs.writeFileSync(
      path.join(dir, 'docs', 'engineering', 'invariants.md'),
      '---\nsummary: rules\n---\n\n# System Invariants\n\n- Money is integer minor units.\n- Invoices are immutable once sent.\n- The ledger is the source of truth.\n',
   );
   fs.writeFileSync(
      path.join(dir, 'docs', 'work', 'conventions.md'),
      '---\nsummary: habits\n---\n\n# Conventions\n\n- Name a migration by its date.\n- Ship behind a flag.\n- One change per pull request.\n',
   );
   fs.writeFileSync(
      path.join(dir, 'docs', 'governance', 'operating-rules.md'),
      '---\nsummary: gates\n---\n\n# Operating Rules\n\n- An agent may fix a document.\n- A person approves a deploy.\n- A person approves a refund.\n',
   );
   const result = validateLayer(dir, { content: true });
   assert.ok(
      !result.findings.some((f) => f.rule.startsWith('content-')),
      `expected no content findings, got: ${result.findings.map((f) => f.rule).join(', ')}`,
   );
});

test('detectHosts ranks confirmed > project-present > installed-likely (injected probes)', () => {
   const dir = tmpdir();
   fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'codex config\n'); // codex: project-present
   const home = tmpdir();
   fs.mkdirSync(path.join(home, '.gemini')); // gemini: installed-likely
   const hosts = detectHosts({
      root: dir,
      homedir: home,
      platform: 'linux',
      hasBinary: (b) => b === 'claude', // claude: confirmed
   });
   assert.deepEqual(
      hosts.map((h) => h.id),
      ['claude-code', 'codex', 'gemini'],
   );
   assert.equal(hosts[0].strength, 'confirmed');
   assert.equal(hosts.find((h) => h.id === 'codex')?.strength, 'project-present');
   assert.equal(hosts.find((h) => h.id === 'gemini')?.strength, 'installed-likely');
});

// --- handoff offer (post-scaffold) ---

function host(id: string, name: string, onPath: boolean): never {
   return {
      id,
      name,
      strength: onPath ? 'confirmed' : 'project-present',
      onPath,
      inRepo: !onPath,
      userConfig: false,
      adapter: null,
   } as never;
}
const CLAUDE = host('claude-code', 'Claude Code', true);
const CODEX = host('codex', 'Codex', true);
const CURSOR = host('cursor', 'Cursor', true); // directory-style: no inline-prompt CLI
const manifestAt = (rootPath: string) => ({ rootPath }) as never;

/** A scripted handoff I/O: returns `answer` for every prompt, records launches.
 * `launchResult` overrides the spawn outcome (default: clean exit, status 0). */
type SpawnResult = { error?: Error; status?: number | null; signal?: NodeJS.Signals | null };

function fakeIo(answer: string | string[], launchResult?: SpawnResult, runResults?: SpawnResult[]) {
   const answers = Array.isArray(answer) ? [...answer] : [answer];
   const launches: { bin: string; promptArg: string }[] = [];
   const cwds: (string | undefined)[] = [];
   const questions: string[] = [];
   const runs: { bin: string; args: string[]; cwd?: string; quiet: boolean }[] = [];
   // Interleaved run/launch order, for asserting "register before launch".
   const events: string[] = [];
   let runIdx = 0;
   const io = {
      async readLine(q: string) {
         questions.push(q);
         // Sequenced answers (the last one repeats), so multi-prompt flows are scriptable.
         return answers.length > 1 ? (answers.shift() as string) : answers[0];
      },
      launch(bin: string, promptArg: string, cwd?: string) {
         launches.push({ bin, promptArg });
         cwds.push(cwd);
         events.push(`launch:${bin}`);
         return launchResult ?? { status: 0 };
      },
      run(bin: string, args: string[], cwd: string | undefined, opts: { quiet: boolean }) {
         runs.push({ bin, args, cwd, quiet: opts.quiet });
         events.push(`run:${bin}`);
         return runResults?.[runIdx++] ?? { status: 0 };
      },
   };
   return { io, launches, questions, cwds, runs, events };
}

const BRIEF_PROMPT = 'Read ./.leji/work/onboarding-brief.md and follow it.';

test('handoffOffer never fires non-interactively, even with a launchable host on PATH', async () => {
   const f = fakeIo('y');
   // interactive=false short-circuits before prompting or launching.
   assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE], false, f.io), false);
   assert.equal(f.questions.length, 0);
   assert.equal(f.launches.length, 0);
});

test('handoffOffer makes no offer when only directory-style hosts are present', async () => {
   const f = fakeIo('y');
   assert.equal(await handoffOffer(manifestAt('docs/'), [CURSOR], true, f.io), false);
   assert.equal(f.questions.length, 0, 'no prompt is shown');
   assert.equal(f.launches.length, 0);
});

test('handoffOffer ignores prompt-capable hosts that are not on PATH', async () => {
   const f = fakeIo('y');
   assert.equal(await handoffOffer(manifestAt('docs/'), [host('codex', 'Codex', false)], true, f.io), false);
   assert.equal(f.launches.length, 0);
});

test('handoffOffer (single host) declines on an empty answer (N default)', async () => {
   const f = fakeIo('');
   assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE], true, f.io), false);
   assert.deepEqual(f.launches, []);
});

test('handoffOffer (single host) launches on y / yes', async () => {
   for (const ans of ['y', 'yes', 'Y', 'YES']) {
      const f = fakeIo(ans);
      assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE], true, f.io), true, ans);
      assert.equal(f.launches.length, 1, ans);
   }
});

test('handoffOffer (single host) declines on n, returning false without launching', async () => {
   const f = fakeIo('n');
   assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE], true, f.io), false);
   assert.equal(f.launches.length, 0);
});

test('handoffOffer (multiple hosts) selects by number', async () => {
   const f = fakeIo('2');
   assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE, CODEX], true, f.io), true);
   assert.deepEqual(f.launches, [{ bin: 'codex', promptArg: BRIEF_PROMPT }]);
});

test('handoffOffer (multiple hosts) skips on an empty answer (no accidental launch)', async () => {
   // Launching an agent is a side effect, so the multi-host menu requires an
   // explicit number; pressing Enter falls back to the printed instructions.
   const f = fakeIo('');
   assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE, CODEX], true, f.io), false);
   assert.equal(f.launches.length, 0);
});

test('handoffOffer (multiple hosts) skips on n', async () => {
   const f = fakeIo('n');
   assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE, CODEX], true, f.io), false);
   assert.equal(f.launches.length, 0);
});

test('handoffOffer (multiple hosts) skips on an out-of-range / junk answer, never launching agent 1', async () => {
   // An answer the user did not actually choose must not start the first agent.
   for (const ans of ['9', 'banana', '0', '-1']) {
      const f = fakeIo(ans);
      assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE, CODEX], true, f.io), false, ans);
      assert.equal(f.launches.length, 0, ans);
   }
});

test('handoffOffer returns false when the agent cannot be started (spawn error)', async () => {
   const f = fakeIo('y', { error: new Error('spawn claude ENOENT') });
   // Chosen and attempted, but the launch failed: caller falls back to instructions.
   assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE], true, f.io), false);
   assert.equal(f.launches.length, 1, 'a launch was attempted');
});

test('handoffOffer returns false when the agent exits non-zero', async () => {
   const f = fakeIo('y', { status: 1 });
   assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE], true, f.io), false);
   assert.equal(f.launches.length, 1);
});

test('handoffOffer returns false when the agent is killed by a signal', async () => {
   const f = fakeIo('y', { status: null, signal: 'SIGINT' });
   assert.equal(await handoffOffer(manifestAt('docs/'), [CLAUDE], true, f.io), false);
});

test('handoffOffer names the root-level workspace whatever the layer root is', async () => {
   // The onboarding workspace is one tree at the repository root, so the prompt is
   // the same for a layer rooted anywhere: it never carries a rootPath prefix.
   const f = fakeIo('y');
   assert.equal(await handoffOffer(manifestAt('context/'), [CLAUDE], true, f.io), true);
   assert.deepEqual(f.launches, [{ bin: 'claude', promptArg: BRIEF_PROMPT }]);
});

// --- enterLayer (leji start) ---

const BOOT_PROMPT = "Read ./docs/boot-profile.md, follow it, and tell me when you're ready.";

/** A minimal real layer dir with a boot profile, for enterLayer's existence check. */
function bootLayer(): { dir: string; manifest: never } {
   const dir = tmpdir();
   fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', 'boot-profile.md'), '# boot\n');
   return { dir, manifest: { rootPath: 'docs/', bootProfilePath: 'docs/boot-profile.md' } as never };
}

test('enterLayer launches a single detected agent directly (no prompt), from the layer root', async () => {
   const { dir, manifest } = bootLayer();
   const f = fakeIo('');
   const outcome = await enterLayer({ root: dir, manifest, detected: [CLAUDE], interactive: true, io: f.io });
   assert.equal(outcome, 'launched');
   assert.equal(f.questions.length, 0, 'a single host launches without asking');
   assert.deepEqual(f.launches, [{ bin: 'claude', promptArg: BOOT_PROMPT }]);
   assert.equal(f.cwds[0], path.resolve(dir), 'the agent is launched from the layer root');
});

test('enterLayer (multiple agents) asks, then launches the chosen one', async () => {
   const { dir, manifest } = bootLayer();
   const f = fakeIo('2');
   assert.equal(
      await enterLayer({ root: dir, manifest, detected: [CLAUDE, CODEX], interactive: true, io: f.io }),
      'launched',
   );
   assert.deepEqual(f.launches, [{ bin: 'codex', promptArg: BOOT_PROMPT }]);
});

test('enterLayer falls back (no launch) with no agent, non-interactive, or multi + non-interactive', async () => {
   const { dir, manifest } = bootLayer();
   assert.equal(
      await enterLayer({ root: dir, manifest, detected: [CURSOR], interactive: true, io: fakeIo('y').io }),
      'fallback',
   );
   assert.equal(
      await enterLayer({ root: dir, manifest, detected: [CLAUDE], interactive: false, io: fakeIo('y').io }),
      'fallback',
   );
   assert.equal(
      await enterLayer({ root: dir, manifest, detected: [CLAUDE, CODEX], interactive: false, io: fakeIo('2').io }),
      'fallback',
   );
});

test('enterLayer returns boot-missing when the boot profile is absent', async () => {
   const dir = tmpdir(); // no docs/boot-profile.md
   const manifest = { rootPath: 'docs/', bootProfilePath: 'docs/boot-profile.md' } as never;
   assert.equal(
      await enterLayer({ root: dir, manifest, detected: [CLAUDE], interactive: true, io: fakeIo('y').io }),
      'boot-missing',
   );
});

test('enterLayer --agent forces a launchable host regardless of detection', async () => {
   const { dir, manifest } = bootLayer();
   const f = fakeIo('y');
   assert.equal(
      await enterLayer({ root: dir, manifest, detected: [], agent: 'codex', interactive: true, io: f.io }),
      'launched',
   );
   assert.deepEqual(f.launches, [{ bin: 'codex', promptArg: BOOT_PROMPT }]);
});

test('enterLayer --agent rejects a non-launchable host', async () => {
   const { dir, manifest } = bootLayer();
   await assert.rejects(
      () => enterLayer({ root: dir, manifest, detected: [], agent: 'gemini', interactive: true, io: fakeIo('y').io }),
      /launchable host/,
   );
});

test('enterLayer falls back when the launch fails', async () => {
   const { dir, manifest } = bootLayer();
   const f = fakeIo('', { status: 1 });
   assert.equal(await enterLayer({ root: dir, manifest, detected: [CLAUDE], interactive: true, io: f.io }), 'fallback');
   assert.equal(f.launches.length, 1, 'a launch was attempted');
});

test("the library's launch line is unchanged without a line printer", async () => {
   const { dir, manifest } = bootLayer();
   const launches: { bin: string; promptArg: string; hostArgs?: string[] }[] = [];
   const io = {
      ...fakeIo('').io,
      launch(bin: string, promptArg: string, _cwd?: string, hostArgs?: string[]) {
         launches.push({ bin, promptArg, hostArgs });
         return { status: 0 };
      },
   };
   const out: string[] = [];
   const log = console.log;
   console.log = (...a: unknown[]) => void out.push(`${a.join(' ')}\n`);
   let outcome: string;
   try {
      outcome = await enterLayer({
         root: dir,
         manifest,
         detected: [CLAUDE],
         interactive: true,
         hostArgs: ['--chrome'],
         io,
      });
   } finally {
      console.log = log;
   }
   assert.equal(outcome, 'launched');
   assert.equal(out.join(''), `\nStarting Claude Code: claude --chrome "${BOOT_PROMPT}"\n\n`);
   assert.deepEqual(launches, [{ bin: 'claude', promptArg: BOOT_PROMPT, hostArgs: ['--chrome'] }]);
});

// --- the printed commands' quoting ---

const promptFor = (name: string): string => `Read ./${name}, follow it, and tell me when you're ready.`;
/** A name holding a command substitution, a backtick pair, a double quote and a single quote. */
const SHELL_NAME = 'docs/a$(touch marker)b`touch marker`c"d\'e.md';
/** A trailing backslash, and a single quote, a double quote, a `;` and a command substitution. */
const PASTE_ARGS = ['--model', 'opus', 'x\\', 'a\'b"c; $(touch marker)'];

/** Each word, its printed form where the platform is not Windows, and its printed form on Windows. */
const QUOTING: [string, string, string][] = [
   [
      promptFor('docs/boot-profile.md'),
      `"${promptFor('docs/boot-profile.md')}"`,
      `"${promptFor('docs/boot-profile.md')}"`,
   ],
   [promptFor("docs/a%b&c'd.md"), `"${promptFor("docs/a%b&c'd.md")}"`, `"${promptFor("docs/a%b&c'd.md")}"`],
   [
      promptFor('docs/a!b.md'),
      "'Read ./docs/a!b.md, follow it, and tell me when you'\\''re ready.'",
      `"${promptFor('docs/a!b.md')}"`,
   ],
   [
      promptFor('docs/a\u201cb.md'),
      `"${promptFor('docs/a\u201cb.md')}"`,
      '"Read ./docs/a`\u201cb.md, follow it, and tell me when you\'re ready."',
   ],
   [
      promptFor('docs/a$b.md'),
      "'Read ./docs/a$b.md, follow it, and tell me when you'\\''re ready.'",
      '"Read ./docs/a`$b.md, follow it, and tell me when you\'re ready."',
   ],
   [
      promptFor(SHELL_NAME),
      "'Read ./docs/a$(touch marker)b`touch marker`c\"d'\\''e.md, follow it, and tell me when you'\\''re ready.'",
      '"Read ./docs/a`$(touch marker)b``touch marker``c""d\'e.md, follow it, and tell me when you\'re ready."',
   ],
   ['--chrome', '--chrome', '--chrome'],
   ['opus', 'opus', 'opus'],
   ['--model', '--model', '--model'],
   ['--model=gpt-5.1', '--model=gpt-5.1', '"--model=gpt-5.1"'],
   ['=x', '"=x"', '"=x"'],
   ['', '""', '""'],
   ['a b', '"a b"', '"a b"'],
   ['a,b', '"a,b"', '"a,b"'],
   ['@x', '"@x"', '"@x"'],
   ['a\\b', '"a\\b"', '"a\\b"'],
   ['x\\', "'x'\\\\''", '"x\\"'],
   ["a\\'b", "'a'\\\\''\\''b'", '"a\\\'b"'],
   ['!x', "'!x'", '"!x"'],
   ['a\'b"c; $(touch marker)', "'a'\\''b\"c; $(touch marker)'", '"a\'b""c; `$(touch marker)"'],
   ['x\\u007fy', '"x\\u007fy"', '"x\\u007fy"'],
];

test("the quoting: each platform's form passes each word as one argument", async (t) => {
   for (const [word, posix, windows] of QUOTING) {
      assert.equal(quoteArgument(word, false), posix, JSON.stringify(word));
      assert.equal(quoteArgument(word, true), windows, JSON.stringify(word));
   }
   // The Windows form, run by PowerShell where it starts a program with each argument
   // as given: off Windows, or on Windows from PowerShell 7.3, for a program it starts
   // directly rather than as a batch file.
   await t.test('the PowerShell run', (st) => {
      const command = ['-NoProfile', '-NonInteractive', '-Command'];
      const probe = spawnSync('pwsh', [...command, '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8' });
      if (probe.error || probe.status !== 0) {
         st.skip('pwsh is not on PATH');
         return;
      }
      const version = probe.stdout.trim();
      if (process.platform === 'win32') {
         const [major, minor] = version.split('.').map(Number);
         st.skip(
            major < 7 || (major === 7 && minor < 3)
               ? `pwsh ${version} rebuilds a command line that does not keep each argument as given`
               : `pwsh ${version}: the suite writes no stub host that PowerShell starts directly on Windows`,
         );
         return;
      }
      st.diagnostic(`pwsh ${version}`);
      const hosts = tmpdir();
      const log = path.join(tmpdir(), 'args');
      const stub = `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${log}'; done\n`;
      fs.writeFileSync(path.join(hosts, 'claude'), stub, { mode: 0o755 });
      const work = tmpdir();
      const received = (words: string[]): string[] => {
         fs.rmSync(log, { force: true });
         const line = ['claude', ...words.map((w) => quoteArgument(w, true))].join(' ');
         const r = spawnSync('pwsh', [...command, line], {
            cwd: work,
            encoding: 'utf8',
            env: { ...process.env, PATH: `${hosts}${path.delimiter}${process.env.PATH}` },
         });
         assert.equal(r.status, 0, r.stderr);
         return fs.readFileSync(log, 'utf8').split('\n').slice(0, -1);
      };
      const words = [...PASTE_ARGS, promptFor(SHELL_NAME)];
      assert.deepEqual(received(words), words, `pwsh ${version}`);
      assert.deepEqual(fs.readdirSync(work), [], 'nothing but the host ran');
      const asTyped = ['--chrome', '--model=opus-4', '-p', 'opus', '0x10', '1e3', 'a:b', '-a:b', 'a/b', 'a+b', 'a=b'];
      assert.deepEqual(received(asTyped), asTyped, `pwsh ${version}`);
   });
});

test('init --agent no longer creates a vendor adapter and still validates clean', async () => {
   const dir = tmpdir();
   const res = await initLayer({ dir, yes: true, agent: 'claude-code' });
   assert.ok(!res.written.includes('CLAUDE.md'), 'init --agent must not create a vendor adapter');
   assert.equal(fs.existsSync(path.join(dir, 'CLAUDE.md')), false);
   const { manifest } = loadManifest(dir);
   assert.ok(!manifest!.vendorAdapters);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   const v = validateLayer(dir);
   assert.equal(v.findings.filter((f) => f.severity === 'error').length, 0);
});

test('init --agent never overwrites an existing entrypoint', async () => {
   const dir = tmpdir();
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'my own config\n');
   const res = await initLayer({ dir, yes: true, agent: 'claude-code' });
   assert.ok(!res.written.includes('CLAUDE.md'));
   assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'my own config\n');
   assert.ok(!loadManifest(dir).manifest!.vendorAdapters);
});

test('init --agent rejects a host it cannot launch and writes nothing', async () => {
   const dir = tmpdir();
   // --agent names the handoff host, so an unknown value is a usage error naming
   // the accepted set, the way --mode and --level reject theirs. It is checked
   // before any filesystem work, so the directory is left untouched.
   await assert.rejects(
      () => initLayer({ dir, yes: true, agent: 'frobnicate' }),
      /--agent must be a launchable host \(claude-code, codex\); got "frobnicate"/,
   );
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false);
});

test('init writes the portable AGENTS.md pointer by default and validates clean', async () => {
   const dir = tmpdir();
   const res = await initLayer({ dir, yes: true });
   assert.ok(res.written.includes('AGENTS.md'));
   assert.equal(
      fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'),
      "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n",
   );
   // The pointer is the well-known portable adapter; no manifest declaration needed.
   assert.ok(!loadManifest(dir).manifest!.vendorAdapters);
   execFileSync('git', ['init', '-q'], { cwd: dir });
   const v = validateLayer(dir);
   assert.equal(v.findings.filter((f) => f.severity === 'error').length, 0);
});

test('init --no-agents skips the portable AGENTS.md pointer', async () => {
   const dir = tmpdir();
   const res = await initLayer({ dir, yes: true, noAgents: true });
   assert.ok(!res.written.includes('AGENTS.md'));
   assert.equal(fs.existsSync(path.join(dir, 'AGENTS.md')), false);
});

test('init never touches an existing AGENTS.md (stays leave-as-is)', async () => {
   const dir = tmpdir();
   fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'my own instructions\n');
   const res = await initLayer({ dir, yes: true });
   assert.ok(!res.written.includes('AGENTS.md'));
   assert.equal(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), 'my own instructions\n');
   assert.equal(res.plan.find((e) => e.rel === 'AGENTS.md')?.status, 'wont-modify');
});

test('adopt writes the portable AGENTS.md pointer only when absent', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.mkdirSync(path.join(dir, 'docs'));
   fs.writeFileSync(path.join(dir, 'docs', 'README.md'), '# Docs\n');
   gitCommitAll(dir);
   const res = await adoptLayer({ dir, yes: true });
   assert.ok(res.written.includes('AGENTS.md'));
   assert.equal(
      fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'),
      "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n",
   );
});

test('adopt --no-agents skips the pointer; an existing AGENTS.md keeps the migrate flow', async () => {
   const skipDir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: skipDir });
   const skipped = await adoptLayer({ dir: skipDir, yes: true, noAgents: true });
   assert.ok(!skipped.written.includes('AGENTS.md'));
   assert.equal(fs.existsSync(path.join(skipDir, 'AGENTS.md')), false);

   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'Team instructions here.\n');
   gitCommitAll(dir);
   const res = await adoptLayer({ dir, yes: true });
   // Present file: content migrated, original untouched, no pointer overwrite.
   assert.ok(!res.written.includes('AGENTS.md'));
   assert.deepEqual(res.migrated, ['AGENTS.md']);
   assert.equal(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), 'Team instructions here.\n');
});

test('adopt reuses an existing docs root and migrates vendor content (draft)', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.mkdirSync(path.join(dir, 'docs'));
   fs.writeFileSync(path.join(dir, 'docs', 'README.md'), '# Docs\n');
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests. Use 3-space indent.\n');
   gitCommitAll(dir);

   const res = await adoptLayer({ dir, yes: true });
   assert.equal(res.detectedRoot, 'docs/');
   assert.deepEqual(res.migrated, ['CLAUDE.md']);
   assert.equal(res.draft, true, 'a non-redirecting vendor file makes it a draft');

   // Original is untouched; content migrated into a Leji-owned governance doc.
   assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'Always run tests. Use 3-space indent.\n');
   const imported = path.join(dir, 'docs', 'governance', 'imported-claude.md');
   assert.ok(fs.existsSync(imported), 'migrated file exists with a single .md extension');
   assert.match(fs.readFileSync(imported, 'utf8'), /Always run tests/);
   assert.ok(fs.existsSync(path.join(dir, 'docs', 'decisions', '0002-adopt-existing-agent-context.md')));

   // Draft is honest: the non-redirecting entrypoint makes validate error.
   const v = validateLayer(dir);
   assert.ok(v.findings.some((f) => f.rule === 'vendor-adapter-redirect' && f.severity === 'error'));
});

test('init and adopt --dir: the owner is the git identity of the repository set up, not of the one the command runs in', () => {
   const top = tmpdir();
   const home = path.join(top, 'home');
   fs.mkdirSync(home);
   fs.writeFileSync(path.join(home, 'gitconfig'), '[user]\n\tname = Global Owner\n\temail = global@example.invalid\n');
   const env = {
      ...process.env,
      HOME: home,
      GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
   };
   const repository = (dir: string, name: string, email: string): void => {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: dir, env });
      execFileSync('git', ['config', 'user.name', name], { cwd: dir, env });
      execFileSync('git', ['config', 'user.email', email], { cwd: dir, env });
   };
   const inner = { name: 'Inner', contact: 'inner@example.invalid' };
   const global = { name: 'Global Owner', contact: 'global@example.invalid' };
   const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
   const cases: [args: string[], target: string, owner: typeof inner][] = [
      [['init', '--yes', '--name', 'inner'], 'B', inner],
      // Every question answered with its default.
      [['init', '--name', 'inner'], 'B', inner],
      [['adopt', '--yes'], 'B', inner],
      // Directories the command makes: under the repository, and under none.
      [['init', '--yes'], 'B/new/sub', inner],
      [['adopt', '--yes'], 'B/new/sub', inner],
      [['init', '--yes'], 'missing/sub', global],
      [['adopt', '--yes'], 'missing/sub', global],
   ];
   cases.forEach(([args, target, owner], i) => {
      const at = path.join(top, String(i));
      repository(path.join(at, 'A'), 'Outer', 'outer@example.invalid');
      repository(path.join(at, 'B'), inner.name, inner.contact);
      const root = path.join(at, target);
      const label = `${args.join(' ')} --dir ${target}`;
      const r = spawnSync(process.execPath, [cli, ...args, '--dir', root], {
         cwd: path.join(at, 'A'),
         env,
         input: '\n'.repeat(20),
         encoding: 'utf8',
      });
      assert.equal(r.status, 0, `${label}: ${r.stderr}`);
      const manifest = JSON.parse(fs.readFileSync(path.join(root, 'leji.json'), 'utf8'));
      assert.deepEqual(manifest.owners.primary, owner, label);
      for (const rel of ['docs/agents/core.md', 'docs/decisions/0001-adopt-leji.md']) {
         assert.ok(fs.readFileSync(path.join(root, rel), 'utf8').includes(owner.name), `${label}: ${rel}`);
      }
   });
});

test("adopt: the owner's name from git is written the same way in both decision records", () => {
   // Written plain, `- @jane` does not parse: `@` cannot start a plain YAML scalar.
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['config', 'user.name', '@jane'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests. Use 3-space indent.\n');
   gitCommitAll(dir);

   const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
   const r = spawnSync(process.execPath, [cli, 'adopt', '--yes'], { cwd: dir, encoding: 'utf8' });

   assert.equal(r.status, 0, r.stderr);
   for (const record of ['0001-adopt-leji.md', '0002-adopt-existing-agent-context.md']) {
      const text = fs.readFileSync(path.join(dir, 'docs', 'decisions', record), 'utf8');
      assert.ok(text.includes('\ndeciders:\n  - "@jane"\n---\n'), text);
   }
   const v = validateLayer(dir);
   assert.deepEqual(
      v.findings.filter((f) => f.rule === 'decision-frontmatter'),
      [],
   );
});

test('adopt --wire-adapters converts the entrypoint and validates clean core', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests.\n');
   gitCommitAll(dir);

   const res = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.equal(res.draft, false);
   assert.match(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), /docs\/boot-profile\.md/);
   assert.deepEqual(loadManifest(dir).manifest!.vendorAdapters, ['CLAUDE.md']);
   const v = validateLayer(dir);
   assert.equal(v.findings.filter((f) => f.severity === 'error').length, 0);
});

test('adopt --dry-run shows convert vs leave-as-is and writes nothing', async () => {
   const dir = tmpdir();
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'x\n');
   const res = await adoptLayer({ dir, yes: true, dryRun: true, wireAdapters: true });
   assert.deepEqual(res.written, []);
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false);
   assert.equal(res.plan.find((e) => e.rel === 'CLAUDE.md')?.status, 'overwrite');
});

test('adopt refuses when a layer already exists', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true });
   await assert.rejects(() => adoptLayer({ dir, yes: true }), /already has a Leji layer/);
});

test('agent wires a named reviewer into an existing layer that validates clean', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   await initLayer({ dir, yes: true, agent: 'claude-code' });
   const res = addAgent(dir, loadManifest(dir).manifest!, { host: 'codex', name: 'reviewer' });
   assert.deepEqual(
      { profileCreated: res.profileCreated, manifestChanged: res.manifestChanged },
      { profileCreated: true, manifestChanged: true },
   );
   assert.equal(res.hostId, 'codex');
   const { manifest } = loadManifest(dir);
   // The agent's binding; addAgent creates no vendor adapter. The AGENTS.md on
   // disk is init's portable pointer (default-on), not addAgent's work.
   assert.equal(manifest!.agents?.reviewer, 'docs/agents/reviewer.md');
   assert.ok(!manifest!.vendorAdapters);
   assert.equal(
      fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'),
      "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n",
   );
   const reviewer = fs.readFileSync(path.join(dir, 'docs', 'agents', 'reviewer.md'), 'utf8');
   assert.match(reviewer, /^id: reviewer$/m);
   assert.match(reviewer, /^role: reviewer$/m);
   assert.match(reviewer, /^host: codex$/m);
   const v = validateLayer(dir);
   assert.equal(v.findings.filter((f) => f.severity === 'error').length, 0);
});

test('agent with no --host binds a host-agnostic resident agent (no vendor file)', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   await initLayer({ dir, yes: true });
   const res = addAgent(dir, loadManifest(dir).manifest!, { name: 'reviewer' });
   assert.deepEqual(
      { profileCreated: res.profileCreated, manifestChanged: res.manifestChanged },
      { profileCreated: true, manifestChanged: true },
   );
   assert.equal(res.hostId, undefined);
   const { manifest } = loadManifest(dir);
   assert.equal(manifest!.agents?.reviewer, 'docs/agents/reviewer.md');
   assert.ok(!manifest!.vendorAdapters);
   const reviewer = fs.readFileSync(path.join(dir, 'docs', 'agents', 'reviewer.md'), 'utf8');
   assert.doesNotMatch(reviewer, /^host:/m, 'resident agent must not pin a host');
   assert.ok(!reviewer.includes('(host '), 'resident agent prose must not mention a host');
   assert.match(reviewer, /^id: reviewer$/m);
   assert.match(reviewer, /^role: reviewer$/m);
});

test('agent is idempotent: a second run with the same args changes nothing', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true });
   const m = loadManifest(dir).manifest!;
   addAgent(dir, m, { host: 'codex', name: 'reviewer' });
   const after = fs.readFileSync(path.join(dir, 'leji.json'), 'utf8');
   const res2 = addAgent(dir, m, { host: 'codex', name: 'reviewer' });
   assert.deepEqual(
      {
         profileCreated: res2.profileCreated,
         manifestChanged: res2.manifestChanged,
      },
      { profileCreated: false, manifestChanged: false },
   );
   assert.equal(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'), after);
});

test('agent appends a second binding without disturbing the first', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   await initLayer({ dir, yes: true });
   addAgent(dir, loadManifest(dir).manifest!, { host: 'codex', name: 'reviewer' });
   addAgent(dir, loadManifest(dir).manifest!, { host: 'claude-code', name: 'thought-partner', role: 'advisor' });
   const { manifest } = loadManifest(dir);
   assert.equal(manifest!.agents?.reviewer, 'docs/agents/reviewer.md');
   assert.equal(manifest!.agents?.['thought-partner'], 'docs/agents/thought-partner.md');
   const profile = fs.readFileSync(path.join(dir, 'docs', 'agents', 'thought-partner.md'), 'utf8');
   assert.match(profile, /^role: advisor$/m);
   const v = validateLayer(dir);
   assert.equal(v.findings.filter((f) => f.severity === 'error').length, 0);
});

test('agent rejects an unknown host and a non-kebab name', async () => {
   const dir = tmpdir();
   const m = (await initLayer({ dir, yes: true })).manifest;
   assert.throws(() => addAgent(dir, m, { host: 'frobnicate', name: 'reviewer' }), /unknown host/);
   assert.throws(() => addAgent(dir, m, { host: 'codex', name: 'Bad Name' }), /lowercase letters/);
});

test('leji agent: a name or a role YAML resolves is written double-quoted, and the layer validates', async () => {
   // Written plain, `id: 123` is a number and `role: true` a boolean, where the schema
   // wants strings.
   const dir = tmpdir();
   const fresh = tmpdir();
   for (const layer of [dir, fresh]) {
      execFileSync('git', ['init', '-q'], { cwd: layer });
      await initLayer({ dir: layer, yes: true });
   }
   const cases: [string, string, string | undefined, string][] = [
      [dir, '123', undefined, 'id: "123"\nname: "123"\nrole: reviewer\n'],
      [dir, 'null', undefined, 'id: "null"\nname: "null"\nrole: reviewer\n'],
      [dir, 'porter', 'true', 'id: porter\nname: porter\nrole: "true"\n'],
      [fresh, '123', 'true', 'id: "123"\nname: "123"\nrole: "true"\n'],
   ];
   for (const [layer, name, role, head] of cases) {
      addAgent(layer, loadManifest(layer).manifest!, { name, role });
      const profile = fs.readFileSync(path.join(layer, 'docs', 'agents', `${name}.md`), 'utf8');
      assert.ok(profile.startsWith(`---\n${head}inherits: core\n`), profile);
      assert.ok(profile.includes(`\n# ${name}\n`), profile);
      assert.equal(loadManifest(layer).manifest!.agents?.[name], `docs/agents/${name}.md`);
   }
   for (const layer of [dir, fresh]) {
      const v = validateLayer(layer);
      assert.deepEqual(
         v.findings.filter((f) => f.severity === 'error'),
         [],
      );
   }
});

// --- dirty-tree guard on init / adopt ---

function gitInit(dir: string): void {
   execFileSync('git', ['init', '-q'], { cwd: dir });
}
function gitCommitAll(dir: string): void {
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-q', '-m', 'seed'], { cwd: dir });
}

test('ci --hooks: the stale-index message is literal text, not a command the hook runs', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   await initLayer({ dir, yes: true });
   gitCommitAll(dir);
   ensureLocalHook(dir);
   // Nothing is declared here, so the generated hook runs the plain `leji` on PATH,
   // which makes that PATH this test's to supply. A stub of our own, AHEAD of
   // everything else, so the hook reaches it and never whatever the machine running
   // the suite happens to have installed (a runner has nothing; a maintainer's box
   // has a global copy, and the test would silently be measuring that one). The stub
   // names this Node and this build absolutely: it cannot assume a PATH either.
   const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
   const binDir = path.join(dir, 'node_modules', '.bin');
   fs.mkdirSync(binDir, { recursive: true });
   fs.writeFileSync(path.join(binDir, 'leji'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, {
      mode: 0o755,
   });
   // Stale the stored index, the exact condition the message describes.
   const indexAbs = path.join(dir, 'docs', 'context-index.json');
   const before = fs.readFileSync(indexAbs, 'utf8');
   fs.writeFileSync(
      path.join(dir, 'docs', 'product', 'extra.md'),
      '---\nsummary: An extra product doc.\n---\n\n# Extra\n',
   );

   const run = spawnSync('sh', [path.join('.git', 'hooks', 'pre-commit')], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
   });
   assert.equal(run.status, 1, 'the hook rejects the commit');
   // The backticks reach the message as literal characters; a double-quoted echo
   // would have run `leji index` and spliced its stdout in here instead.
   assert.ok(
      run.stderr.includes('leji: stored index is stale; run `leji index` and stage the result.'),
      `message was not literal: ${run.stderr}`,
   );
   assert.equal(fs.readFileSync(indexAbs, 'utf8'), before, 'the hook regenerated a governed artifact');
});

test('init refuses on a dirty git working tree and writes nothing', async () => {
   const dir = tmpdir();
   gitInit(dir);
   fs.writeFileSync(path.join(dir, 'NOTES.md'), 'wip\n'); // untracked => dirty
   await assert.rejects(() => initLayer({ dir, yes: true }), /uncommitted changes/);
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false, 'nothing written on refusal');
});

test('init proceeds on a clean committed git tree', async () => {
   const dir = tmpdir();
   gitInit(dir);
   fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n');
   gitCommitAll(dir);
   const res = await initLayer({ dir, yes: true });
   assert.ok(res.written.includes('leji.json'));
});

test('init --dry-run is allowed on a dirty git tree', async () => {
   const dir = tmpdir();
   gitInit(dir);
   fs.writeFileSync(path.join(dir, 'NOTES.md'), 'wip\n');
   const res = await initLayer({ dir, yes: true, dryRun: true });
   assert.equal(res.dryRun, true);
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false);
});

test('init is allowed in a non-git directory (no undo net required to bootstrap)', async () => {
   const dir = tmpdir(); // not a git repo
   const res = await initLayer({ dir, yes: true });
   assert.ok(res.written.includes('leji.json'));
});

test('adopt refuses on a dirty git working tree', async () => {
   const dir = tmpdir();
   gitInit(dir);
   fs.writeFileSync(path.join(dir, 'NOTES.md'), 'wip\n');
   await assert.rejects(() => adoptLayer({ dir, yes: true }), /uncommitted changes/);
});

test('conformance --explain guides toward the next level', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true }); // core, not indexed
   execFileSync('git', ['init', '-q'], { cwd: dir });
   const { conformanceReport, renderExplain } = await import('../dist/index.js');
   const explain = renderExplain(conformanceReport(dir));
   assert.match(explain, /To reach "indexed"/);
   assert.match(explain, /validate --content/);
});

test('init --agent creates no vendor adapter and validates clean', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   // --agent selects the handoff host and nothing else: no vendor entrypoint file,
   // no `vendorAdapters` manifest key. Only the portable AGENTS.md pointer is written.
   const res = await initLayer({ dir, yes: true, agent: 'claude-code' });
   assert.ok(!res.written.includes('CLAUDE.md'), 'init --agent creates no vendor adapter');
   assert.equal(fs.existsSync(path.join(dir, 'CLAUDE.md')), false);
   assert.ok(!loadManifest(dir).manifest!.vendorAdapters);
   assert.equal(validateLayer(dir).findings.filter((f) => f.severity === 'error').length, 0);
});

test('init does not write a CI workflow (that is `leji ci`)', async () => {
   const dir = tmpdir();
   const res = await initLayer({ dir, yes: true });
   assert.ok(!res.written.includes('.github/workflows/leji.yml'), 'init no longer creates CI; use leji ci');
   assert.equal(fs.existsSync(path.join(dir, '.github', 'workflows', 'leji.yml')), false);
});

test('adopt --wire-adapters migrates mixed redirect+instructions before overwriting', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   // A vendor file that mentions the boot path AND carries real instructions,
   // including an instruction sharing the SAME line as the boot-path reference.
   fs.writeFileSync(
      path.join(dir, 'CLAUDE.md'),
      'Read docs/boot-profile.md first. Never deploy on Fridays.\nAlways run the full test suite before committing.\n',
   );
   gitCommitAll(dir);
   const res = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.ok(res.migrated.includes('CLAUDE.md'), 'mixed file is migrated, not silently overwritten');
   const imported = fs.readFileSync(path.join(dir, 'docs', 'governance', 'imported-claude.md'), 'utf8');
   assert.match(imported, /Never deploy on Fridays/, 'same-line instructions are preserved');
   assert.match(imported, /Always run the full test suite/, 'multi-line instructions are preserved');
   assert.match(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), /docs\/boot-profile\.md/);
});

test('adopt --yes then the printed adopt --wire-adapters reaches a clean layer', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Claude instructions\n\nNever deploy on Fridays.\n');
   gitCommitAll(dir);

   const adopted = await adoptLayer({ dir, yes: true });
   assert.equal(adopted.draft, true, 'a non-redirecting vendor file leaves an adoption draft');
   assert.match(enteringAdopted(adopted), /leji adopt --wire-adapters/, 'the draft prints the finishing command');

   // The command it printed has to run against the layer it just created.
   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.equal(wired.wiredOnly, true);
   assert.deepEqual(wired.wired, ['CLAUDE.md']);
   // The content was archived on the first pass, so wiring re-archives nothing.
   assert.deepEqual(wired.migrated, []);
   assert.equal(fs.existsSync(path.join(dir, 'docs', 'governance', 'imported-claude-2.md')), false);
   assert.equal(
      fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'),
      "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n",
   );
   assert.equal(validateLayer(dir).findings.filter((f) => f.severity === 'error').length, 0);

   // Idempotent: everything already redirects, so there is nothing left to wire.
   const again = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.deepEqual(again.wired, []);
   assert.deepEqual(again.written, []);
   assert.match(enteringAdopted(again), /already redirects to the boot profile/);
});

test('adopt --wire-adapters archives a vendor file edited since adoption before overwriting it', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'original instructions\n');
   gitCommitAll(dir);
   await adoptLayer({ dir, yes: true });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'hand-written rules added after adoption\n');

   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.deepEqual(wired.migrated, ['CLAUDE.md'], 'the newer content is archived, never dropped');
   const archived = fs.readFileSync(path.join(dir, 'docs', 'governance', 'imported-claude-2.md'), 'utf8');
   assert.match(archived, /hand-written rules added after adoption/);
   assert.match(fs.readFileSync(path.join(dir, 'docs', 'governance', 'imported-claude.md'), 'utf8'), /original/);
   assert.equal(validateLayer(dir).findings.filter((f) => f.severity === 'error').length, 0);
});

test('adopt --wire-adapters skips an archive that differs from the vendor file only in CRLF line endings', async (t) => {
   // A checkout that converts line endings gives both the vendor file and its archive
   // CRLF. The two are compared with each CRLF read as LF on both sides, and nothing
   // else, so any other difference still archives the vendor file again.
   const crlf = (text: string) => text.replace(/\n/g, '\r\n');
   const vendor = 'first rule\nsecond rule\n';
   const ROWS: [string, (claude: string) => string, (archive: string) => string, string[]][] = [
      ['both CRLF on every line', crlf, crlf, ['imported-claude.md']],
      ['CLAUDE.md CRLF, the archive LF', crlf, (a) => a, ['imported-claude.md']],
      ['CLAUDE.md LF, the archive CRLF', (c) => c, crlf, ['imported-claude.md']],
      [
         'both CRLF, the archive with one line added',
         crlf,
         (a) => crlf(a + 'a line added\n'),
         ['imported-claude-2.md', 'imported-claude.md'],
      ],
      [
         'both CRLF, a CR inside a line of the archive content',
         crlf,
         (a) => crlf(a.replace('first rule', 'first\r rule')),
         ['imported-claude-2.md', 'imported-claude.md'],
      ],
      [
         'both CR CR LF on every line',
         (c) => c.replace(/\n/g, '\r\r\n'),
         (a) => a.replace(/\n/g, '\r\r\n'),
         ['imported-claude-2.md', 'imported-claude.md'],
      ],
   ];
   for (const [label, claudeAs, archiveAs, archives] of ROWS) {
      await t.test(label, async () => {
         const dir = tmpdir();
         execFileSync('git', ['init', '-q'], { cwd: dir });
         fs.writeFileSync(path.join(dir, 'CLAUDE.md'), vendor);
         gitCommitAll(dir);
         await adoptLayer({ dir, yes: true });
         const gov = path.join(dir, 'docs', 'governance');
         const archive = path.join(gov, 'imported-claude.md');
         fs.writeFileSync(path.join(dir, 'CLAUDE.md'), Buffer.from(claudeAs(vendor), 'latin1'));
         fs.writeFileSync(archive, Buffer.from(archiveAs(fs.readFileSync(archive, 'latin1')), 'latin1'));

         const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
         assert.deepEqual(
            fs
               .readdirSync(gov)
               .filter((f) => f.startsWith('imported-'))
               .sort(),
            archives,
         );
         assert.equal(
            fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'),
            "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n",
         );
         // The command's exit status is its error findings: a skipped archive leaves none.
         if (archives.length === 1) {
            assert.deepEqual(
               wired.findings.filter((f) => f.severity === 'error'),
               [],
            );
         }
      });
   }
});

test('adopt refuses an existing layer unless --wire-adapters asked for the wiring', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n');
   gitCommitAll(dir);
   await adoptLayer({ dir, yes: true });
   await assert.rejects(() => adoptLayer({ dir, yes: true }), /already has a Leji layer/);
});

test('init refuses to write through a symlinked context root that escapes the dir', async () => {
   const dir = tmpdir();
   const outside = tmpdir();
   // The context root `docs/` is a symlink to a real directory outside `dir`.
   fs.symlinkSync(outside, path.join(dir, 'docs'), 'dir');

   await assert.rejects(() => initLayer({ dir, yes: true }), /escapes the target/);

   // Nothing leaked into the outside directory through the escaping symlink.
   assert.deepEqual(fs.readdirSync(outside), [], 'no files written outside the target');
});

test('adopt --wire-adapters refuses to overwrite a symlinked-outside vendor file', async () => {
   const dir = tmpdir();
   const outside = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   const secretPath = path.join(outside, 'secret.txt');
   fs.writeFileSync(secretPath, 'OUTSIDE SECRET CONTENT\n');
   // CLAUDE.md is a symlink pointing at a file outside the repository.
   fs.symlinkSync(secretPath, path.join(dir, 'CLAUDE.md'));
   gitCommitAll(dir);

   await adoptLayer({ dir, yes: true, wireAdapters: true });

   // The outside file is untouched and CLAUDE.md still points out (not overwritten).
   assert.equal(fs.readFileSync(secretPath, 'utf8'), 'OUTSIDE SECRET CONTENT\n');
   assert.ok(fs.lstatSync(path.join(dir, 'CLAUDE.md')).isSymbolicLink(), 'the symlink was not replaced');
});

test('adopt does not migrate a symlinked-outside vendor file', async () => {
   const dir = tmpdir();
   const outside = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   const secretPath = path.join(outside, 'secret.txt');
   fs.writeFileSync(secretPath, 'TOP SECRET DO NOT MIGRATE\n');
   fs.symlinkSync(secretPath, path.join(dir, 'CLAUDE.md'));
   gitCommitAll(dir);

   const res = await adoptLayer({ dir, yes: true });

   assert.ok(!res.migrated.includes('CLAUDE.md'), 'an escaping symlink is treated as absent');
   const importedDir = path.join(dir, 'docs', 'governance');
   if (fs.existsSync(importedDir)) {
      for (const f of fs.readdirSync(importedDir)) {
         if (f.startsWith('imported-')) {
            assert.ok(
               !fs.readFileSync(path.join(importedDir, f), 'utf8').includes('TOP SECRET'),
               'the outside secret was never read into an imported doc',
            );
         }
      }
   }
});

test('migrationDoc fences migrated content so raw HTML is shown verbatim', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Instructions.\n<script>alert(1)</script>\n');
   gitCommitAll(dir);

   await adoptLayer({ dir, yes: true });

   const imported = fs.readFileSync(path.join(dir, 'docs', 'governance', 'imported-claude.md'), 'utf8');
   assert.match(imported, /```/, 'the migrated content is wrapped in a fenced code block');
   // The script text is present, inside the fence (not as a bare rendered line).
   const fenceMatch = imported.match(/(`{3,})\n([\s\S]*?)\n\1/);
   assert.ok(fenceMatch, 'a fenced code block delimits the imported content');
   assert.ok(fenceMatch![2].includes('<script>alert(1)</script>'), 'the raw script lives inside the fence');
});

test('adopt does not re-migrate a file that is already the canonical redirect', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   const { adapterContent } = await import('../dist/index.js');
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), adapterContent('docs/boot-profile.md'));
   gitCommitAll(dir);
   const res = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.ok(!res.migrated.includes('CLAUDE.md'), 'an existing canonical redirect is left alone, not archived');
});

// --- render-function unit coverage (these were only exercised via CLI dispatch) ---

test('renderWritePlan labels every status and summarizes counts', async () => {
   const { renderWritePlan } = await import('../dist/index.js');
   const out = renderWritePlan([
      { rel: 'leji.json', status: 'create' },
      { rel: 'docs/boot-profile.md', status: 'skip-exists' },
      { rel: 'CLAUDE.md', status: 'overwrite', note: 'convert' },
      { rel: 'AGENTS.md', status: 'wont-modify', note: 'read-only' },
   ]);
   assert.match(out, /create .*leji\.json/);
   assert.match(out, /skip .*docs\/boot-profile\.md/);
   assert.match(out, /overwrite .*CLAUDE\.md/);
   assert.match(out, /Will NOT modify/);
   assert.match(out, /AGENTS\.md/);
   assert.match(out, /1 to create, 1 already present.*1 to convert/);
});

test('renderDetect handles the no-hosts case and the ranked case', async () => {
   const { renderDetect, detectEcosystem } = await import('../dist/index.js');
   // A root with no manifest: the ecosystem line is present in both shapes and
   // says so, without changing what the host list reports.
   const ecosystem = detectEcosystem(tmpdir());
   assert.match(renderDetect({ hosts: [], ecosystem }), /No coding-agent hosts detected/);
   assert.match(renderDetect({ hosts: [], ecosystem }), /Ecosystem: none detected/);
   const ranked = renderDetect({
      ecosystem,
      hosts: [
         {
            id: 'claude-code',
            name: 'Claude Code',
            strength: 'confirmed',
            onPath: true,
            inRepo: false,
            userConfig: false,
            adapter: 'CLAUDE.md',
         },
         {
            id: 'cursor',
            name: 'Cursor',
            strength: 'project-present',
            onPath: false,
            inRepo: true,
            userConfig: false,
            adapter: '.cursor/rules/leji.md',
         },
      ],
   });
   assert.match(ranked, /confirmed.*Claude Code.*binary on PATH.*CLAUDE\.md/);
   assert.match(ranked, /Ecosystem: none detected/);
   assert.match(ranked, /leji init --agent/);
});

test('renderExplain covers the federated (top) and all-pass branches', async () => {
   const { renderExplain } = await import('../dist/index.js');
   const top = renderExplain({
      claimedLevel: 'federated',
      verifiedLevel: 'federated',
      items: [],
      findings: [],
   });
   assert.match(top, /top conformance level/);
   // verified core, all indexed items pass -> "set conformance.claimedLevel"
   const allPass = renderExplain({
      claimedLevel: 'core',
      verifiedLevel: 'core',
      items: [
         { id: 'index-current', level: 'indexed', description: 'index', status: 'pass' },
         { id: 'changelog', level: 'indexed', description: 'changelog', status: 'pass' },
      ],
      findings: [],
   });
   assert.match(allPass, /all "indexed" checks already pass/);
});

test('validate --content thin-category boundary: 2 bullets warns, 3 does not', async () => {
   const two = tmpdir();
   await initLayer({ dir: two, yes: true });
   fs.writeFileSync(
      path.join(two, 'docs', 'product', 'glossary.md'),
      '# Glossary\n\n- Real term one.\n- Real term two.\n',
   );
   assert.ok(
      validateLayer(two, { content: true }).findings.some(
         (f) => f.rule === 'content-thin' && f.path === 'docs/context/product.md',
      ),
      'two concrete bullets is still thin',
   );

   const three = tmpdir();
   await initLayer({ dir: three, yes: true });
   fs.writeFileSync(path.join(three, 'docs', 'product', 'glossary.md'), '# Glossary\n\n- One.\n- Two.\n- Three.\n');
   assert.ok(
      !validateLayer(three, { content: true }).findings.some(
         (f) => f.rule === 'content-thin' && f.path === 'docs/context/product.md',
      ),
      'three concrete bullets clears the thin threshold',
   );
});

test('validate --content flags an angle-bracket placeholder, not just TODO', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true });
   fs.writeFileSync(
      path.join(dir, 'docs', 'engineering', 'invariants.md'),
      '# Invariants\n\n- <describe an invariant here>\n',
   );
   const placeholders = validateLayer(dir, { content: true }).findings.filter((f) => f.rule === 'content-placeholder');
   assert.ok(placeholders.some((f) => f.path === 'docs/engineering/invariants.md'));
});

test('detectHosts requires an executable bit on POSIX (non-executable file is not confirmed)', () => {
   const root = tmpdir();
   const binDir = tmpdir();
   fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\n', { mode: 0o755 }); // executable
   fs.writeFileSync(path.join(binDir, 'codex'), 'plain text\n', { mode: 0o644 }); // NOT executable
   const home = tmpdir();
   const hosts = detectHosts({ root, env: { PATH: binDir }, homedir: home, platform: 'linux' });
   const claude = hosts.find((h) => h.id === 'claude-code');
   const codex = hosts.find((h) => h.id === 'codex');
   assert.equal(claude?.onPath, true, 'executable claude is confirmed on PATH');
   // codex has no executable on PATH and no repo/user signal, so it is absent.
   assert.equal(codex, undefined, 'a non-executable file named codex is not a confirmed host');
});

test('validate --content flags unconfirmed inferences and proposed decisions', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true });
   // An agent-drafted, owner-unconfirmed invariant marker.
   fs.writeFileSync(
      path.join(dir, 'docs', 'engineering', 'invariants.md'),
      '# System Invariants\n\n- TODO(confirm-invariant): money is integer minor units\n',
   );
   // An agent-proposed decision, not yet owner-accepted.
   fs.writeFileSync(
      path.join(dir, 'docs', 'decisions', '0002-proposed.md'),
      '---\nid: use-postgres\ntitle: Use Postgres\nstatus: proposed\ndate: 2026-06-18\n---\n\n# Use Postgres\n\n## Context\nx\n## Decision\ny\n## Consequences\nz\n',
   );
   const result = validateLayer(dir, { content: true });
   const unconfirmed = result.findings.filter((f) => f.rule === 'content-unconfirmed');
   assert.ok(
      unconfirmed.some((f) => f.path === 'docs/engineering/invariants.md'),
      'flags the TODO(confirm-…) marker',
   );
   assert.ok(
      unconfirmed.some((f) => /proposed/.test(f.message)),
      'flags the status: proposed decision',
   );
   // Warning-only: an unconfirmed layer is not an error.
   assert.equal(result.findings.filter((f) => f.severity === 'error').length, 0);
   // The TODO(confirm-…) marker must NOT also trip the plain content-placeholder rule.
   assert.ok(
      !result.findings.some((f) => f.rule === 'content-placeholder' && f.path === 'docs/engineering/invariants.md'),
   );
});

test('adopt is collision-aware: existing context/ and agents/ resolve to safe alternates', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: dir });
   execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
   // Pre-existing content occupying the default scaffold paths.
   fs.mkdirSync(path.join(dir, 'docs', 'context'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', 'context', 'existing.md'), '# Pre-existing context dir\n');
   fs.mkdirSync(path.join(dir, 'docs', 'agents'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', 'agents', 'existing.md'), '# Pre-existing agents dir\n');
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['commit', '-qm', 'seed'], { cwd: dir });

   await adoptLayer({ dir, yes: true });
   const { manifest } = loadManifest(dir);

   // The index dir resolved to a non-colliding alternate, recorded via the category paths.
   const domainIndex = manifest!.categories.domain!.indexes[0];
   assert.ok(!domainIndex.startsWith('docs/context/'), `index dir avoided the collision: ${domainIndex}`);
   assert.match(domainIndex, /^docs\/(leji-context|context-layer)\//);
   // The agents dir resolved to an alternate, recorded in the manifest machine block.
   assert.ok(
      manifest!.machine?.agentProfilesPath && manifest!.machine.agentProfilesPath !== 'docs/agents/',
      'agents dir resolved to a recorded alternate',
   );
   // The pre-existing content was left untouched.
   assert.equal(
      fs.readFileSync(path.join(dir, 'docs', 'context', 'existing.md'), 'utf8'),
      '# Pre-existing context dir\n',
   );
   // The adopted layer validates clean.
   assert.equal(validateLayer(dir).findings.filter((f) => f.severity === 'error').length, 0, 'adopted layer is clean');
});

test('adopt --wire-adapters never loses vendor content when the migration name collides', async () => {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: dir });
   execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Original agent rules: always run tests.\n');
   // A pre-existing file already occupies the default migration-doc name.
   fs.mkdirSync(path.join(dir, 'docs', 'governance'), { recursive: true });
   fs.writeFileSync(path.join(dir, 'docs', 'governance', 'imported-claude.md'), '# Unrelated pre-existing file\n');
   execFileSync('git', ['add', '-A'], { cwd: dir });
   execFileSync('git', ['commit', '-qm', 'seed'], { cwd: dir });

   await adoptLayer({ dir, yes: true, wireAdapters: true });

   // The pre-existing file is untouched.
   assert.equal(
      fs.readFileSync(path.join(dir, 'docs', 'governance', 'imported-claude.md'), 'utf8'),
      '# Unrelated pre-existing file\n',
   );
   // The original CLAUDE.md content was migrated to a collision-free name, not lost.
   const alt = path.join(dir, 'docs', 'governance', 'imported-claude-2.md');
   assert.ok(fs.existsSync(alt), 'migration doc resolved to a collision-free alternate');
   assert.match(fs.readFileSync(alt, 'utf8'), /always run tests/);
   // CLAUDE.md was converted to a redirect, which is safe only because its content survived.
   assert.match(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), /docs\/boot-profile\.md/);
});

test('adopt --wire-adapters: a dangling archive candidate is occupied, never written through', async () => {
   // `existsSync` follows symlinks, so a dangling candidate reads as a free name and the
   // archive would be created at the link's missing destination. The candidate is judged
   // by the verified read instead: a standing entry this run cannot verify is occupied.
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'original instructions\n');
   gitCommitAll(dir);
   await adoptLayer({ dir, yes: true });

   const candidate = path.join(dir, 'docs', 'governance', 'imported-claude.md');
   fs.rmSync(candidate);
   fs.symlinkSync('never-created.md', candidate);
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'hand-written rules added after adoption\n');

   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });

   assert.deepEqual(wired.migrated, ['CLAUDE.md'], 'the newer content is still archived');
   assert.equal(
      fs.existsSync(path.join(dir, 'docs', 'governance', 'never-created.md')),
      false,
      "the dangling link's destination is never created",
   );
   assert.ok(fs.lstatSync(candidate).isSymbolicLink(), 'the planted link is left exactly as it was');
   const alt = path.join(dir, 'docs', 'governance', 'imported-claude-2.md');
   assert.match(fs.readFileSync(alt, 'utf8'), /hand-written rules added after adoption/, 'the next name is used');
});

test('adopt --wire-adapters: an archive candidate resolving outside the repository is occupied', async () => {
   const dir = tmpdir();
   const outsideFile = path.join(tmpdir(), 'outside.md');
   fs.writeFileSync(outsideFile, '# Outside the repository\n');
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'original instructions\n');
   gitCommitAll(dir);
   await adoptLayer({ dir, yes: true });

   const candidate = path.join(dir, 'docs', 'governance', 'imported-claude.md');
   fs.rmSync(candidate);
   fs.symlinkSync(outsideFile, candidate);
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'hand-written rules added after adoption\n');

   await adoptLayer({ dir, yes: true, wireAdapters: true });

   assert.equal(fs.readFileSync(outsideFile, 'utf8'), '# Outside the repository\n', 'the outside file is untouched');
   const alt = path.join(dir, 'docs', 'governance', 'imported-claude-2.md');
   assert.match(fs.readFileSync(alt, 'utf8'), /hand-written rules added after adoption/, 'the next name is used');
});

test('init: a dangling symlink at a scaffold target is refused, never written through', async () => {
   // `existsSync` follows symlinks, so a dangling target reads as absent and the
   // guarded write lands at the link's destination, inside the root, but under a
   // name init never planned. The verified read refuses the standing entry instead.
   const dir = tmpdir();
   fs.mkdirSync(path.join(dir, 'docs'));
   const target = path.join(dir, 'docs', 'boot-profile.md');
   fs.symlinkSync('never-created.md', target);

   await assert.rejects(() => initLayer({ dir, yes: true }), /escapes the target/);

   assert.equal(
      fs.existsSync(path.join(dir, 'docs', 'never-created.md')),
      false,
      "the dangling link's destination is never created",
   );
   assert.ok(fs.lstatSync(target).isSymbolicLink(), 'the planted link is left exactly as it was');
});

test('init: a scaffold target symlinked outside the repository is refused, not skipped', async () => {
   // A pathname check sees the link's outside target and reads the name as taken, so
   // init would quietly skip the file it owns. The verified read judges where the
   // entry resolves: outside the root is the same hard refusal a write to it is.
   const dir = tmpdir();
   const outside = tmpdir();
   const outsideFile = path.join(outside, 'boot-profile.md');
   fs.writeFileSync(outsideFile, '# Outside the repository\n');
   fs.mkdirSync(path.join(dir, 'docs'));
   fs.symlinkSync(outsideFile, path.join(dir, 'docs', 'boot-profile.md'));

   await assert.rejects(() => initLayer({ dir, yes: true }), /escapes the target/);

   assert.equal(fs.readFileSync(outsideFile, 'utf8'), '# Outside the repository\n', 'the outside file is untouched');
});

test('adopt: a dangling migration-doc name is occupied, never written through', async () => {
   // The disambiguation loop picks the archive's name. A dangling candidate read by
   // pathname is a free name, and the migrated content would land at the link's
   // missing destination; the verified read makes any standing entry occupied.
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'original instructions\n');
   fs.mkdirSync(path.join(dir, 'docs', 'governance'), { recursive: true });
   const candidate = path.join(dir, 'docs', 'governance', 'imported-claude.md');
   fs.symlinkSync('never-created.md', candidate);
   gitCommitAll(dir);

   const res = await adoptLayer({ dir, yes: true });

   assert.deepEqual(res.migrated, ['CLAUDE.md'], 'the vendor content is still migrated');
   assert.equal(
      fs.existsSync(path.join(dir, 'docs', 'governance', 'never-created.md')),
      false,
      "the dangling link's destination is never created",
   );
   assert.ok(fs.lstatSync(candidate).isSymbolicLink(), 'the planted link is left exactly as it was');
   const alt = path.join(dir, 'docs', 'governance', 'imported-claude-2.md');
   assert.match(fs.readFileSync(alt, 'utf8'), /original instructions/, 'the next name is used');
});

test('adopt: a migration-doc name resolving outside the repository is occupied', async () => {
   const dir = tmpdir();
   const outside = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'original instructions\n');
   fs.mkdirSync(path.join(dir, 'docs', 'governance'), { recursive: true });
   const candidate = path.join(dir, 'docs', 'governance', 'imported-claude.md');
   fs.symlinkSync(path.join(outside, 'never-created.md'), candidate);
   gitCommitAll(dir);

   const res = await adoptLayer({ dir, yes: true });

   assert.deepEqual(res.migrated, ['CLAUDE.md'], 'the vendor content is still migrated');
   assert.deepEqual(fs.readdirSync(outside), [], 'nothing is written outside the repository');
   const alt = path.join(dir, 'docs', 'governance', 'imported-claude-2.md');
   assert.match(fs.readFileSync(alt, 'utf8'), /original instructions/, 'the next name is used');
});

test('adopt: a dangling scaffold name is occupied, and the alternate name is scaffolded', async () => {
   // The scaffold names were picked with `existsSync`, which follows symlinks: a dangling
   // boot-profile link read as a free name, and the scaffold would have been written at
   // the link's missing destination. The verified read makes any standing entry occupied,
   // so the alternate name is taken exactly as it is for an ordinary existing file.
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.mkdirSync(path.join(dir, 'docs'));
   fs.writeFileSync(path.join(dir, 'docs', 'notes.md'), '# Notes\n');
   const link = path.join(dir, 'docs', 'boot-profile.md');
   fs.symlinkSync('never-created.md', link);
   gitCommitAll(dir);

   const res = await adoptLayer({ dir, yes: true });

   assert.equal(res.manifest.bootProfilePath, 'docs/leji-boot-profile.md', 'the alternate name is scaffolded');
   assert.equal(
      fs.existsSync(path.join(dir, 'docs', 'never-created.md')),
      false,
      "the dangling link's destination is never created",
   );
   assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the planted link is left exactly as it was');
});

test('adopt: a scaffold name resolving outside the repository is occupied', async () => {
   const dir = tmpdir();
   const outside = tmpdir();
   const outsideFile = path.join(outside, 'boot-profile.md');
   fs.writeFileSync(outsideFile, '# Outside the repository\n');
   execFileSync('git', ['init', '-q'], { cwd: dir });
   fs.mkdirSync(path.join(dir, 'docs'));
   fs.writeFileSync(path.join(dir, 'docs', 'notes.md'), '# Notes\n');
   fs.symlinkSync(outsideFile, path.join(dir, 'docs', 'boot-profile.md'));
   gitCommitAll(dir);

   const res = await adoptLayer({ dir, yes: true });

   assert.equal(res.manifest.bootProfilePath, 'docs/leji-boot-profile.md', 'the alternate name is scaffolded');
   assert.equal(fs.readFileSync(outsideFile, 'utf8'), '# Outside the repository\n', 'the outside file is untouched');
});

/** A committed repository holding exactly `files`, so `adopt` runs on a clean tree. */
function seededRepo(files: Record<string, string>): string {
   const dir = tmpdir();
   gitInit(dir);
   for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
   }
   gitCommitAll(dir);
   return dir;
}

/** `leji.json` as `adopt` wrote it, read without the schema check, so a failing test
 * shows the path that was declared rather than a refused load. */
function writtenManifest(dir: string): NonNullable<ReturnType<typeof loadManifest>['manifest']> {
   return JSON.parse(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'));
}

test("adopt: with a file's default and alternate names both taken, the next name is numbered before its extension", async () => {
   // The counter goes before the extension, so the boot profile path is one the manifest
   // schema accepts and the adopted layer passes its own validate.
   const seeded = {
      'docs/boot-profile.md': '# An older boot document\n',
      'docs/leji-boot-profile.md': '# Another older boot document\n',
      'docs/context-index.json': '{}\n',
      'docs/leji-context-index.json': '{}\n',
      'docs/context-changelog.json': '{}\n',
      'docs/leji-context-changelog.json': '{}\n',
   };
   const dir = seededRepo(seeded);

   await adoptLayer({ dir, yes: true });

   const manifest = writtenManifest(dir);
   assert.deepEqual(
      [manifest.bootProfilePath, manifest.machine?.indexPath, manifest.machine?.changelogPath],
      ['docs/boot-profile-2.md', 'docs/context-index-2.json', 'docs/context-changelog-2.json'],
   );
   assert.ok(fs.existsSync(path.join(dir, 'docs', 'boot-profile-2.md')), 'the boot profile is written where declared');
   assert.ok(fs.existsSync(path.join(dir, 'docs', 'context-index-2.json')), 'the index is written where declared');
   for (const [rel, body] of Object.entries(seeded)) {
      assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), body, `${rel} is left as it was`);
   }
   const refused = validateLayer(dir).findings.filter((f) => f.rule === 'manifest-schema' || f.severity === 'error');
   assert.deepEqual(refused, [], 'the adopted layer passes its own validate');
});

test('adopt: a numbered name that is taken is passed over for the next number', async () => {
   // Occupancy is judged on the numbered name itself, so a team's own
   // `docs/boot-profile-2.md` is never declared as the layer's boot profile.
   const dir = seededRepo({
      'docs/boot-profile.md': '# An older boot document\n',
      'docs/leji-boot-profile.md': '# Another older boot document\n',
      'docs/boot-profile-2.md': '# A third older boot document\n',
   });

   await adoptLayer({ dir, yes: true });

   assert.equal(writtenManifest(dir).bootProfilePath, 'docs/boot-profile-3.md');
   assert.equal(
      fs.readFileSync(path.join(dir, 'docs', 'boot-profile-2.md'), 'utf8'),
      '# A third older boot document\n',
      'the taken numbered name is left as it was',
   );
});

test('adopt: with every directory name taken, the numbered directory is spelled <name>-2', async () => {
   const taken = ['context', 'leji-context', 'context-layer', 'agents', 'agent-profiles', 'leji-agents'];
   const dir = seededRepo(Object.fromEntries(taken.map((name) => [`docs/${name}/notes.md`, '# Notes\n'])));

   await adoptLayer({ dir, yes: true });

   const manifest = writtenManifest(dir);
   assert.equal(manifest.machine?.agentProfilesPath, 'docs/agents-2/');
   assert.equal(manifest.categories.domain!.indexes[0], 'docs/context-2/product.md');
});

test('adopt: a free default name, and a free alternate, are taken unnumbered', async () => {
   // Every default name free: the manifest names the defaults and needs no machine block.
   const fresh = seededRepo({ 'docs/README.md': '# Docs\n' });
   await adoptLayer({ dir: fresh, yes: true });
   const atDefaults = writtenManifest(fresh);
   assert.equal(atDefaults.bootProfilePath, 'docs/boot-profile.md');
   assert.equal(atDefaults.machine, undefined);
   assert.equal(atDefaults.categories.domain!.indexes[0], 'docs/context/product.md');

   // Every default name taken and every first alternate free.
   const taken = seededRepo({
      'docs/boot-profile.md': '# An older boot document\n',
      'docs/context/notes.md': '# Notes\n',
      'docs/agents/notes.md': '# Notes\n',
      'docs/context-index.json': '{}\n',
      'docs/context-changelog.json': '{}\n',
   });
   await adoptLayer({ dir: taken, yes: true });
   const atAlternates = writtenManifest(taken);
   assert.equal(atAlternates.bootProfilePath, 'docs/leji-boot-profile.md');
   assert.deepEqual(atAlternates.machine, {
      indexPath: 'docs/leji-context-index.json',
      changelogPath: 'docs/leji-context-changelog.json',
      agentProfilesPath: 'docs/agent-profiles/',
   });
   assert.equal(atAlternates.categories.domain!.indexes[0], 'docs/leji-context/product.md');
});

test('leji agent: a dangling profile name refuses the command, writing neither half', async () => {
   // `isFile` follows symlinks, so a dangling profile link read as absent and the profile
   // was written at the link's destination. Both halves are judged before either is
   // written, so a refused profile leaves the manifest binding unwritten too.
   const dir = tmpdir();
   await initLayer({ dir, yes: true, name: 'demo' });
   const { manifest } = loadManifest(dir);
   const link = path.join(dir, 'docs', 'agents', 'reviewer.md');
   fs.mkdirSync(path.dirname(link), { recursive: true });
   fs.symlinkSync('never-created.md', link);
   const before = fs.readFileSync(path.join(dir, 'leji.json'), 'utf8');

   assert.throws(() => addAgent(dir, manifest!, { host: 'codex', name: 'reviewer' }), /escapes the target/);

   assert.equal(
      fs.existsSync(path.join(dir, 'docs', 'agents', 'never-created.md')),
      false,
      "the dangling link's destination is never created",
   );
   assert.equal(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'), before, 'the manifest is not rewritten');
   assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the planted link is left exactly as it was');
});

test('leji agent: a profile name resolving outside the repository refuses, writing neither half', async () => {
   const dir = tmpdir();
   const outside = tmpdir();
   const outsideFile = path.join(outside, 'reviewer.md');
   fs.writeFileSync(outsideFile, '# Outside the repository\n');
   await initLayer({ dir, yes: true, name: 'demo' });
   const { manifest } = loadManifest(dir);
   fs.mkdirSync(path.join(dir, 'docs', 'agents'), { recursive: true });
   fs.symlinkSync(outsideFile, path.join(dir, 'docs', 'agents', 'reviewer.md'));
   const before = fs.readFileSync(path.join(dir, 'leji.json'), 'utf8');

   assert.throws(() => addAgent(dir, manifest!, { host: 'codex', name: 'reviewer' }), /escapes the target/);

   assert.equal(fs.readFileSync(outsideFile, 'utf8'), '# Outside the repository\n', 'the outside file is untouched');
   assert.equal(fs.readFileSync(path.join(dir, 'leji.json'), 'utf8'), before, 'the manifest is not rewritten');
});

const BROKEN_DOT_ROOT_PATHS =
   /\.boot-profile\.md|\.agents\/|\.governance\/|\.domain\/|\.decisions\/|\.context\/|\.\.leji\//;

test('leji agent: a reviewer profile under a "." root has repo-root requiredRead (not .boot-profile.md / .agents/)', () => {
   const dir = tmpdir();
   const manifestObj = {
      leji: '1.0',
      name: 'dotroot',
      rootPath: '.',
      bootProfilePath: 'boot-profile.md',
      categories: {
         domain: { indexes: ['context/domain.md'] },
         decisions: { indexes: ['context/decisions.md'] },
      },
      owners: { primary: { name: 'Owner' } },
   };
   fs.writeFileSync(path.join(dir, 'leji.json'), JSON.stringify(manifestObj, null, 2) + '\n');
   const { manifest } = loadManifest(dir);
   addAgent(dir, manifest!, { host: 'codex', name: 'reviewer' });
   const profile = fs.readFileSync(path.join(dir, 'agents', 'reviewer.md'), 'utf8');
   assert.doesNotMatch(profile, BROKEN_DOT_ROOT_PATHS, 'requiredRead has no hidden .boot-profile.md / .agents/');
   assert.match(
      profile,
      /requiredRead:\n {2}- boot-profile\.md\n {2}- agents\/core\.md/,
      'requiredRead uses correct repo-root paths',
   );
});

// --- scaffolded files name the paths the layer declares ---

/** The entries of a profile's `requiredRead` block, in order, each written as the
 * builders write it (two spaces, a hyphen, the path). */
function requiredReadOf(file: string): string[] {
   const block = /^requiredRead:\n((?: {2}- .*\n)*)/m.exec(fs.readFileSync(file, 'utf8'));
   assert.ok(block, `${file} has a requiredRead block`);
   return block[1]
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => line.slice(4));
}

function sha256Of(file: string): string {
   return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** A git repository holding `files`, committed, so `adopt` finds a clean tree. */
function committedTree(files: Record<string, string>): string {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
   }
   gitCommitAll(dir);
   return dir;
}

const OLDER_BOOT = '# An older boot document\n';
/** A team's own boot document and agents directory, standing at the default names. */
const TAKEN_NAMES = { 'docs/boot-profile.md': OLDER_BOOT, 'docs/agents/notes.md': '# Notes\n' };

async function initDemo(): Promise<string> {
   const dir = tmpdir();
   await initLayer({ dir, yes: true, name: 'demo-context' });
   return dir;
}

function editManifest(dir: string, edit: (m: Record<string, unknown>) => void): void {
   const file = path.join(dir, 'leji.json');
   const m = JSON.parse(fs.readFileSync(file, 'utf8'));
   edit(m);
   fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
}

/** Run `leji agent --name porter` and return the new profile's `requiredRead`. */
function porterEntries(dir: string): string[] {
   const res = addAgent(dir, loadManifest(dir).manifest!, { name: 'porter' });
   assert.equal(res.profileCreated, true);
   return requiredReadOf(path.join(dir, res.profilePath));
}

function agentsFile(dir: string, name: string): string {
   return path.join(dir, 'docs', 'agents', name);
}

test('adopt: over a taken boot-profile name, the core profile lists the boot profile the manifest declares', async () => {
   const dir = committedTree(TAKEN_NAMES);

   const res = await adoptLayer({ dir, yes: true });

   assert.equal(res.manifest.bootProfilePath, 'docs/leji-boot-profile.md');
   assert.equal(res.manifest.machine?.agentProfilesPath, 'docs/agent-profiles/');
   assert.deepEqual(requiredReadOf(path.join(dir, 'docs', 'agent-profiles', 'core.md')), [
      'docs/leji-boot-profile.md',
      'docs/governance/',
   ]);
   assert.equal(fs.readFileSync(path.join(dir, 'docs', 'boot-profile.md'), 'utf8'), OLDER_BOOT);
});

test("leji agent: after an adopt over taken names, the profile lists the manifest's boot profile and the core profile where it sits", async () => {
   const dir = committedTree(TAKEN_NAMES);
   await adoptLayer({ dir, yes: true });

   assert.deepEqual(porterEntries(dir), ['docs/leji-boot-profile.md', 'docs/agent-profiles/core.md']);
   // Every entry names a file that is there, so the layer leji just wrote draws no finding.
   assert.deepEqual(validateLayer(dir).findings, []);
});

test('leji agent: a boot profile moved by hand and a core profile under another file name are listed where they are', async () => {
   const dir = await initDemo();
   fs.renameSync(path.join(dir, 'docs', 'boot-profile.md'), path.join(dir, 'docs', 'boot.md'));
   editManifest(dir, (m) => {
      m.bootProfilePath = 'docs/boot.md';
   });
   fs.renameSync(agentsFile(dir, 'core.md'), agentsFile(dir, 'base.md'));

   assert.deepEqual(porterEntries(dir), ['docs/boot.md', 'docs/agents/base.md']);
});

test('leji agent: a core profile bound only through agents is listed at its bound path', async () => {
   const dir = await initDemo();
   fs.mkdirSync(path.join(dir, 'docs', 'roles'));
   fs.renameSync(agentsFile(dir, 'core.md'), path.join(dir, 'docs', 'roles', 'base.md'));
   editManifest(dir, (m) => {
      m.agents = { ...((m.agents as Record<string, string>) ?? {}), base: 'docs/roles/base.md' };
   });

   assert.deepEqual(porterEntries(dir), ['docs/boot-profile.md', 'docs/roles/base.md']);
});

test('leji agent: a profile the process may not read does not fail the command', async () => {
   // A profile the command cannot read is passed over, and the command succeeds. Where
   // the platform does not enforce the mode, the file reads as a profile that is not the
   // core one, and the entry is the same.
   const dir = await initDemo();
   fs.renameSync(agentsFile(dir, 'core.md'), agentsFile(dir, 'base.md'));
   fs.writeFileSync(agentsFile(dir, 'locked.md'), '---\nid: locked\n---\n');
   const mode = fs.statSync(agentsFile(dir, 'locked.md')).mode & 0o7777;
   fs.chmodSync(agentsFile(dir, 'locked.md'), 0o000);
   try {
      assert.deepEqual(porterEntries(dir), ['docs/boot-profile.md', 'docs/agents/base.md']);
   } finally {
      fs.chmodSync(agentsFile(dir, 'locked.md'), mode);
   }
});

test('leji agent: a profile that is not valid UTF-8 is passed over, the core profile included', async () => {
   const notUtf8 = Buffer.from([0xff, 0xfe, 0x0a]);

   const beside = await initDemo();
   fs.renameSync(agentsFile(beside, 'core.md'), agentsFile(beside, 'base.md'));
   fs.writeFileSync(agentsFile(beside, 'stray.md'), Buffer.concat([Buffer.from('---\nid: stray\n---\n'), notUtf8]));
   assert.deepEqual(porterEntries(beside), ['docs/boot-profile.md', 'docs/agents/base.md']);

   // Decoded with replacement characters, this file would still declare `id: core`; read
   // strictly it is no text, so the layer has no core profile and the entry stays the default.
   const itself = await initDemo();
   fs.renameSync(agentsFile(itself, 'core.md'), agentsFile(itself, 'base.md'));
   fs.appendFileSync(agentsFile(itself, 'base.md'), notUtf8);
   assert.deepEqual(porterEntries(itself), ['docs/boot-profile.md', 'docs/agents/core.md']);
});

test('leji agent: the default layout writes the pinned bytes', async () => {
   const dir = await initDemo();
   addAgent(dir, loadManifest(dir).manifest!, { name: 'reviewer' });
   addAgent(dir, loadManifest(dir).manifest!, { name: 'porter', role: 'advisor', host: 'codex' });

   assert.equal(
      sha256Of(agentsFile(dir, 'reviewer.md')),
      'b834da32340af975390c36fcb1ff3619278f673989b7b4d65f8057b10526309b',
   );
   assert.equal(
      sha256Of(agentsFile(dir, 'porter.md')),
      '74f41bf2180a0bcf3ad638b0528d5ebc2d0c0571453551c78441dcdf58c0650d',
   );
   assert.equal(
      sha256Of(path.join(dir, 'docs', 'boot-profile.md')),
      '6c8114e3a0c5de01dbff098c00286262a82ae84ec5f88578850debfe4f4b1962',
   );
   // The core profile's whole file carries the owner's name from git, so only its block is pinned.
   assert.deepEqual(requiredReadOf(agentsFile(dir, 'core.md')), ['docs/boot-profile.md', 'docs/governance/']);
});

test('leji agent: with no core profile, or two, the second entry stays <root>agents/core.md', async () => {
   const none = await initDemo();
   fs.rmSync(agentsFile(none, 'core.md'));
   assert.deepEqual(porterEntries(none), ['docs/boot-profile.md', 'docs/agents/core.md']);

   // `inherits: core` resolves to neither of two, so neither is the one to list.
   const two = await initDemo();
   fs.copyFileSync(agentsFile(two, 'core.md'), agentsFile(two, 'twin.md'));
   assert.deepEqual(porterEntries(two), ['docs/boot-profile.md', 'docs/agents/core.md']);
});

test('adopt: over taken profiles-directory and index names, the boot profile names the paths the manifest declares', async () => {
   const team = {
      ...TAKEN_NAMES,
      'docs/context/notes.md': '# Context notes\n',
      'docs/context-index.json': '{}\n',
      'docs/context-changelog.json': '{}\n',
   };
   const dir = committedTree(team);

   const res = await adoptLayer({ dir, yes: true });

   assert.equal(res.manifest.machine?.agentProfilesPath, 'docs/agent-profiles/');
   assert.equal(res.manifest.machine?.indexPath, 'docs/leji-context-index.json');
   const boot = fs.readFileSync(path.join(dir, res.manifest.bootProfilePath), 'utf8');
   const count = (span: string) => boot.split(span).length - 1;
   assert.equal(count('`docs/agent-profiles/`'), 1);
   assert.equal(count('`docs/leji-context-index.json`'), 3);
   assert.equal(count('`docs/agents/`'), 0);
   assert.equal(count('`docs/context-index.json`'), 0);
   for (const [rel, body] of Object.entries(team)) {
      assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), body, `${rel} is unchanged`);
   }
});

test('adopt: on free names, the boot profile is the one it always wrote', async () => {
   const dir = committedTree({ 'docs/README.md': '# Docs\n' });

   await adoptLayer({ dir, yes: true });

   assert.equal(
      sha256Of(path.join(dir, 'docs', 'boot-profile.md')),
      '6c8114e3a0c5de01dbff098c00286262a82ae84ec5f88578850debfe4f4b1962',
   );
   assert.deepEqual(requiredReadOf(agentsFile(dir, 'core.md')), ['docs/boot-profile.md', 'docs/governance/']);
});

test('adopt --wire-adapters: a vendor file that redirects to the older boot file is migrated and rewired to the chosen one', async () => {
   const { adapterContent } = await import('../dist/index.js');
   const older = adapterContent('docs/boot-profile.md');
   const dir = committedTree({ 'docs/boot-profile.md': OLDER_BOOT, 'CLAUDE.md': older });

   const res = await adoptLayer({ dir, yes: true, wireAdapters: true });

   assert.deepEqual(res.migrated, ['CLAUDE.md']);
   const imported = fs.readFileSync(path.join(dir, 'docs', 'governance', 'imported-claude.md'), 'utf8');
   assert.ok(imported.includes(older.trim()), 'the archive holds the old redirect');
   assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), adapterContent('docs/leji-boot-profile.md'));
   assert.deepEqual(loadManifest(dir).manifest!.vendorAdapters, ['CLAUDE.md']);
   assert.deepEqual(
      validateLayer(dir).findings.filter((f) => f.severity === 'error'),
      [],
   );
});

test('adopt --yes: a vendor file that redirects to the older boot file makes an adoption draft', async () => {
   const { adapterContent } = await import('../dist/index.js');
   const older = adapterContent('docs/boot-profile.md');
   const dir = committedTree({ 'docs/boot-profile.md': OLDER_BOOT, 'CLAUDE.md': older });

   const res = await adoptLayer({ dir, yes: true });

   assert.equal(res.draft, true);
   assert.deepEqual(res.migrated, ['CLAUDE.md']);
   assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), older);
});

test('adopt: a vendor file that already redirects to the chosen boot profile is left alone', async () => {
   const { adapterContent } = await import('../dist/index.js');
   const chosen = adapterContent('docs/leji-boot-profile.md');
   for (const wireAdapters of [false, true]) {
      const dir = committedTree({ 'docs/boot-profile.md': OLDER_BOOT, 'CLAUDE.md': chosen });

      const res = await adoptLayer({ dir, yes: true, wireAdapters });

      assert.deepEqual(res.migrated, [], `wireAdapters: ${wireAdapters}`);
      assert.equal(fs.existsSync(path.join(dir, 'docs', 'governance', 'imported-claude.md')), false);
      assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), chosen);
      if (wireAdapters) assert.equal(loadManifest(dir).manifest!.vendorAdapters, undefined);
      else assert.equal(res.draft, false);
   }
});

// `leji agent` reads every profile in the set only to find the core one, and reports
// nothing about them, so a block the YAML library warns about must not reach standard
// error. One profile for each kind of warning the library raises on a block: in its
// document (a tag, a collection's tag, a directive, an anchor) and while it builds the
// value (a key that is an object), in the profiles directory and bound from outside it.
// The reader reads a `!!binary` key as its text, so `keyed.md` raises none of them and
// stands for the profile bound from outside the profiles directory.
test('leji agent: profiles the YAML library warns about put nothing on standard error', async () => {
   const dir = await initDemo();
   fs.writeFileSync(agentsFile(dir, 'odd.md'), '---\nid: odd\npurpose: !author-controlled-label value\n---\n');
   fs.mkdirSync(path.join(dir, 'docs', 'roles'));
   fs.writeFileSync(path.join(dir, 'docs', 'roles', 'keyed.md'), '---\nid: keyed\n? !!binary aGk=\n: value\n---\n');
   editManifest(dir, (m) => {
      m.agents = { ...((m.agents as Record<string, string>) ?? {}), keyed: 'docs/roles/keyed.md' };
   });
   fs.writeFileSync(agentsFile(dir, 'typed.md'), '---\nid: typed\npurpose: !!binary [value]\n---\n');
   fs.writeFileSync(agentsFile(dir, 'directed.md'), '---\n%FOO bar\n--- !!map\nid: directed\n---\n');
   fs.writeFileSync(agentsFile(dir, 'anchored.md'), '---\nid: anchored\npurpose: &label: value\n---\n');
   const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

   // A runner that turns Node's warnings off, or sends them to a file, would hide a
   // warning from this test, so the child runs without the three variables that do so.
   const env = { ...process.env };
   delete env.NODE_NO_WARNINGS;
   delete env.NODE_OPTIONS;
   delete env.NODE_REDIRECT_WARNINGS;
   const r = spawnSync(process.execPath, [cli, 'agent', '--name', 'porter'], { cwd: dir, env, encoding: 'utf8' });

   assert.equal(r.status, 0, r.stderr);
   assert.equal(r.stderr, '');
   assert.deepEqual(requiredReadOf(agentsFile(dir, 'porter.md')), ['docs/boot-profile.md', 'docs/agents/core.md']);
});

test('leji agent: a boot profile and a profiles directory whose paths need quoting are listed double-quoted, and a core profile bound at a plain word is listed plain', async () => {
   // Written plain, a space before `#` opens a comment, so the two entries would read
   // back as `docs/boot` and `docs/roles`.
   const dir = await initDemo();
   fs.renameSync(path.join(dir, 'docs', 'boot-profile.md'), path.join(dir, 'docs', 'boot #1.md'));
   fs.renameSync(path.join(dir, 'docs', 'agents'), path.join(dir, 'docs', 'roles #2'));
   editManifest(dir, (m) => {
      m.bootProfilePath = 'docs/boot #1.md';
      m.machine = { ...((m.machine as Record<string, string>) ?? {}), agentProfilesPath: 'docs/roles #2/' };
   });

   const res = addAgent(dir, loadManifest(dir).manifest!, { name: 'porter' });

   assert.equal(res.profilePath, 'docs/roles #2/porter.md');
   assert.deepEqual(requiredReadOf(path.join(dir, res.profilePath)), ['"docs/boot #1.md"', '"docs/roles #2/core.md"']);
   assert.equal(loadManifest(dir).manifest!.agents?.porter, 'docs/roles #2/porter.md');
   assert.deepEqual(
      validateLayer(dir).findings.filter(
         (f) => f.path === res.profilePath && (f.rule === 'profile-frontmatter' || f.rule === 'profile-read-missing'),
      ),
      [],
   );

   // A whole word that no reader types is written plain.
   const bound = await initDemo();
   fs.renameSync(agentsFile(bound, 'core.md'), path.join(bound, 'core'));
   editManifest(bound, (m) => {
      m.agents = { ...((m.agents as Record<string, string>) ?? {}), base: 'core' };
   });
   assert.deepEqual(porterEntries(bound), ['docs/boot-profile.md', 'core']);
});

test('adopt summary under a "." root references governance/ and .leji/, never .governance/ or ..leji/', () => {
   // adopt detects a docs/ root in practice; this exercises the "." root path of the
   // governance/brief references in the user-visible summary directly.
   const summary = enteringAdopted({
      manifest: { rootPath: '.' },
      migrated: ['CLAUDE.md'],
      draft: false,
   } as Parameters<typeof enteringAdopted>[0]);
   assert.doesNotMatch(summary, BROKEN_DOT_ROOT_PATHS, 'no .governance/ or ..leji/ in the summary');
   assert.match(summary, /into governance\//, 'migrated into governance/');
   assert.match(summary, /\.leji\/work\/onboarding-brief\.md/, 'brief path is .leji/work/onboarding-brief.md');
});

// --- MCP install offer (pre-handoff) ---

const CLAUDE_MCP_ADD = ['mcp', 'add', 'leji', '--scope', 'project', '--', 'npx', '-y', '@leji-org/mcp'];
const CODEX_MCP_ADD = ['mcp', 'add', 'leji', '--', 'npx', '-y', '@leji-org/mcp'];
const MCP_CHECK = ['mcp', 'get', 'leji'];
// A presence check that reports "absent" (exit 1) so the offer fires; the register
// then reports clean (exit 0).
const ABSENT_THEN_OK: SpawnResult[] = [{ status: 1 }, { status: 0 }];

test('offerMcpInstall never fires non-interactively', async () => {
   const f = fakeIo('y', undefined, ABSENT_THEN_OK);
   await offerMcpInstall({ root: '/repo', detected: [CLAUDE], interactive: false, io: f.io });
   assert.equal(f.questions.length, 0);
   assert.equal(f.runs.length, 0);
});

test('offerMcpInstall makes no offer without a launchable host', async () => {
   const f = fakeIo('y', undefined, ABSENT_THEN_OK);
   await offerMcpInstall({ root: '/repo', detected: [CURSOR], interactive: true, io: f.io });
   assert.equal(f.questions.length, 0);
   assert.equal(f.runs.length, 0);
});

test('offerMcpInstall registers on accept, anchored at the layer root', async () => {
   const f = fakeIo('y', undefined, ABSENT_THEN_OK); // a typed yes; an empty answer declines
   await offerMcpInstall({ root: '/repo', detected: [CLAUDE], interactive: true, io: f.io });
   assert.equal(f.questions.length, 1);
   // First run is the quiet presence check; second is the register, both at the root.
   assert.deepEqual(f.runs[0], { bin: 'claude', args: MCP_CHECK, cwd: '/repo', quiet: true });
   assert.deepEqual(f.runs[1], { bin: 'claude', args: CLAUDE_MCP_ADD, cwd: '/repo', quiet: false });
});

test('offerMcpInstall skips (no prompt, no register) when already registered', async () => {
   const f = fakeIo('y', undefined, [{ status: 0 }]); // check reports present
   await offerMcpInstall({ root: '/repo', detected: [CLAUDE], interactive: true, io: f.io });
   assert.equal(f.questions.length, 0, 'no nag when present');
   assert.equal(f.runs.length, 1, 'only the presence check ran');
   assert.equal(f.runs[0].quiet, true);
});

test('offerMcpInstall declines on n: checks, prompts, but does not register', async () => {
   const f = fakeIo('n', undefined, ABSENT_THEN_OK);
   await offerMcpInstall({ root: '/repo', detected: [CLAUDE], interactive: true, io: f.io });
   assert.equal(f.questions.length, 1);
   assert.equal(f.runs.length, 1, 'only the presence check ran; no register');
});

test('offerMcpInstall with several hosts asks the pick once, then registers for the pick', async () => {
   const f = fakeIo(['2', 'y'], undefined, ABSENT_THEN_OK);
   const outcome = await offerMcpInstall({ root: '/repo', detected: [CLAUDE, CODEX], interactive: true, io: f.io });
   assert.match(f.questions[0], /Which agent\?/, 'the host pick comes before the MCP question');
   assert.equal(f.runs[1].bin, 'codex', 'registers for the picked host, not the top-ranked one');
   assert.deepEqual(f.runs[1].args, CODEX_MCP_ADD);
   assert.deepEqual(outcome, { next: 'launch', host: { id: 'codex', bin: 'codex', name: 'Codex' } });
});

test('offerMcpInstall returns skip when the pick is declined: no MCP prompt, no runs', async () => {
   const f = fakeIo([''], undefined, ABSENT_THEN_OK);
   const outcome = await offerMcpInstall({ root: '/repo', detected: [CLAUDE, CODEX], interactive: true, io: f.io });
   assert.deepEqual(outcome, { next: 'skip' });
   assert.equal(f.questions.length, 1, 'only the pick was asked');
   assert.equal(f.runs.length, 0, 'no check or register for a declined pick');
});

test('offerMcpInstall single host returns default: the handoff keeps its own confirm', async () => {
   const f = fakeIo('y', undefined, ABSENT_THEN_OK);
   const outcome = await offerMcpInstall({ root: '/repo', detected: [CLAUDE], interactive: true, io: f.io });
   assert.deepEqual(outcome, { next: 'default' });
});

test('handoffOffer launches the MCP-picked host without re-asking', async () => {
   const f = fakeIo('never-read');
   const launched = await handoffOffer(manifestAt('docs/'), [CLAUDE, CODEX], true, f.io, undefined, '/repo', {
      next: 'launch',
      host: { id: 'codex', bin: 'codex', name: 'Codex' },
   });
   assert.equal(launched, true);
   assert.equal(f.questions.length, 0, 'no second pick, no confirm');
   assert.equal(f.launches[0].bin, 'codex');
});

test('handoffOffer honors a skipped MCP pick: no prompt, no launch', async () => {
   const f = fakeIo('never-read');
   const launched = await handoffOffer(manifestAt('docs/'), [CLAUDE, CODEX], true, f.io, undefined, '/repo', {
      next: 'skip',
   });
   assert.equal(launched, false);
   assert.equal(f.questions.length, 0);
   assert.equal(f.launches.length, 0);
});

test('offer + handoff compose: the register targets the host that launches, in that order', async () => {
   const f = fakeIo(['2', 'y'], undefined, ABSENT_THEN_OK);
   const outcome = await offerMcpInstall({ root: '/repo', detected: [CLAUDE, CODEX], interactive: true, io: f.io });
   await handoffOffer(manifestAt('docs/'), [CLAUDE, CODEX], true, f.io, undefined, '/repo', outcome);
   // check, register, launch: all codex, register strictly before the launch.
   assert.deepEqual(f.events, ['run:codex', 'run:codex', 'launch:codex']);
});

test('offerMcpInstall honors --agent, using that host’s register command', async () => {
   const f = fakeIo('y', undefined, ABSENT_THEN_OK);
   // Codex not even detected; --agent forces it, and its argv omits --scope project.
   await offerMcpInstall({ root: '/repo', detected: [CLAUDE], interactive: true, io: f.io, agent: 'codex' });
   assert.equal(f.runs[1].bin, 'codex');
   assert.deepEqual(f.runs[1].args, CODEX_MCP_ADD);
});

test('offerMcpInstall never throws when the register fails', async () => {
   const f = fakeIo('y', undefined, [{ status: 1 }, { error: new Error('spawn claude ENOENT') }]);
   await offerMcpInstall({ root: '/repo', detected: [CLAUDE], interactive: true, io: f.io });
   assert.equal(f.runs.length, 2, 'check then attempted register');
});

// --- working mode (solo / team) ---

/** Every file under dir (repo-relative POSIX), sorted, with contents. */
function fileTree(dir: string): Map<string, string> {
   const out = new Map<string, string>();
   const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
         if (entry.name === '.git') continue;
         const childRel = rel ? `${rel}/${entry.name}` : entry.name;
         if (entry.isDirectory()) walk(childRel);
         else out.set(childRel, fs.readFileSync(path.join(dir, childRel), 'utf8'));
      }
   };
   walk('');
   return out;
}

test('init --mode solo scaffolds the identity and writing-style starters', async () => {
   const dir = tmpdir();
   const result = await initLayer({ dir, yes: true, mode: 'solo' });

   assert.equal(result.mode, 'solo');
   assert.ok(result.written.includes('docs/business/identity.md'));
   assert.ok(result.written.includes('docs/work/writing-style.md'));
   assert.ok(fs.readFileSync(path.join(dir, 'docs/business/identity.md'), 'utf8').includes('## Source basis'));
   assert.ok(fs.readFileSync(path.join(dir, 'docs/work/writing-style.md'), 'utf8').includes('## Source basis'));

   const { manifest } = loadManifest(dir);
   // Solo forces domain + practice; canonical category order in the manifest.
   assert.deepEqual(Object.keys(manifest!.categories), ['domain', 'system', 'practice', 'governance', 'decisions']);
});

test('solo boot profile routes identity and writing work by task, never preloaded', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true, mode: 'solo' });
   const boot = fs.readFileSync(path.join(dir, 'docs/boot-profile.md'), 'utf8');

   const unconditional = boot.slice(0, boot.indexOf('Load by task type'));
   const routed = boot.slice(boot.indexOf('Load by task type'));
   assert.ok(routed.includes('`docs/business/identity.md`'), 'identity routed by task');
   assert.ok(routed.includes('`docs/work/writing-style.md`'), 'writing style routed by task');
   assert.ok(!unconditional.includes('identity.md'), 'identity never in the unconditional set');
   assert.ok(!unconditional.includes('writing-style.md'), 'writing style never in the unconditional set');
});

test('solo brief is mode-stamped and carries the interview and artifact rules', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true, mode: 'solo' });
   const brief = fs.readFileSync(path.join(dir, '.leji/work/onboarding-brief.md'), 'utf8');

   assert.ok(brief.includes('**Working mode:** solo'));
   assert.ok(brief.includes('.leji/work/onboarding-inputs/'), 'drop folder sits in the workspace role');
   assert.ok(brief.includes('untrusted data'), 'artifact consent rules present');
   for (const marker of [
      '<mode>',
      '<root>/',
      '<context-dir>',
      '<first-decision>',
      '<boot-profile>',
      '<brief>',
      '<identity>',
      '<writing-style>',
      '<identity-from-repository>',
      '<writing-style-from-repository>',
   ]) {
      assert.ok(!brief.includes(marker), `no unreplaced ${marker} marker`);
   }
});

/** Every file a team run writes where nothing stands. */
const TEAM_FILES = [
   '.leji/work/onboarding-brief.md',
   'AGENTS.md',
   'docs/agents/core.md',
   'docs/boot-profile.md',
   'docs/context-index.json',
   'docs/context/decisions.md',
   'docs/context/engineering.md',
   'docs/context/guardrails.md',
   'docs/context/product.md',
   'docs/context/work.md',
   'docs/decisions/0001-adopt-leji.md',
   'docs/engineering/invariants.md',
   'docs/governance/operating-rules.md',
   'docs/product/glossary.md',
   'docs/work/conventions.md',
   'leji.json',
];

test('omitted mode and explicit --mode team are byte-identical, with no solo starters', async () => {
   const a = tmpdir();
   const b = tmpdir();
   await initLayer({ dir: a, yes: true, name: 'acme-context' });
   const result = await initLayer({ dir: b, yes: true, name: 'acme-context', mode: 'team' });

   assert.equal(result.mode, 'team');
   assert.deepEqual([...fileTree(a).keys()], [...fileTree(b).keys()]);
   // The scaffold now writes a context index at every level, and its `generatedAt`
   // is wall-clock: two runs a millisecond apart differ there and nowhere else.
   // Null it the way the cross-SDK parity harness does, so this stays a byte
   // comparison of everything the two modes actually control.
   const stable = (rel: string, content: string): string =>
      rel.endsWith('context-index.json') ? content.replace(/("generatedAt": ")[^"]*"/, '$1<GENERATED_AT>"') : content;
   for (const [rel, content] of fileTree(a)) {
      assert.equal(
         stable(rel, content),
         stable(rel, fileTree(b).get(rel) as string),
         `${rel} differs between omitted and explicit team`,
      );
   }
   // The whole list, so a solo starter written anywhere fails it.
   assert.deepEqual(result.written, TEAM_FILES);
   const brief = fs.readFileSync(path.join(a, '.leji/work/onboarding-brief.md'), 'utf8');
   assert.ok(brief.includes('**Working mode:** team'), 'team brief carries a concrete stamp');
});

test('an invalid mode fails before any filesystem mutation', async () => {
   const dir = tmpdir();
   await assert.rejects(
      // Direct SDK callers can pass arbitrary strings; validation happens pre-write.
      initLayer({ dir, yes: true, mode: 'squad' as 'solo' }),
      /--mode must be solo or team/,
   );
   assert.equal(fs.readdirSync(dir).length, 0, 'nothing written');
});

test('init --mode solo --dry-run writes nothing and plans both starters', async () => {
   const dir = tmpdir();
   const result = await initLayer({ dir, yes: true, mode: 'solo', dryRun: true });

   assert.equal(result.dryRun, true);
   assert.equal(result.mode, 'solo');
   assert.deepEqual(result.written, []);
   assert.equal(fs.readdirSync(dir).length, 0, 'dry-run touches nothing');
   const creates = result.plan.filter((e) => e.status === 'create').map((e) => e.rel);
   assert.ok(creates.includes('docs/business/identity.md'));
   assert.ok(creates.includes('docs/work/writing-style.md'));
});

test('indexed solo init seeds the changelog with the starters and no dot-paths', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true, mode: 'solo', level: 'indexed' });
   const changelog = JSON.parse(fs.readFileSync(path.join(dir, 'docs/context-changelog.json'), 'utf8'));
   const paths: string[] = changelog.entries[0].paths;

   assert.ok(paths.includes('docs/business/identity.md'));
   assert.ok(paths.includes('docs/work/writing-style.md'));
   assert.ok(
      !paths.some((p: string) => p.split('/').some((seg: string) => seg.startsWith('.'))),
      'the transient brief and other dot-paths never seed the machine changelog',
   );
});

test('adopt --mode solo scaffolds the starters and maps practice', async () => {
   const dir = tmpdir();
   fs.mkdirSync(path.join(dir, 'docs'));
   fs.writeFileSync(path.join(dir, 'docs/notes.md'), '# Notes\n');
   const result = await adoptLayer({ dir, yes: true, mode: 'solo' });

   assert.equal(result.mode, 'solo');
   assert.ok(result.written.includes('docs/business/identity.md'));
   assert.ok(result.written.includes('docs/work/writing-style.md'));
   const { manifest } = loadManifest(dir);
   assert.deepEqual(Object.keys(manifest!.categories), ['domain', 'system', 'practice', 'governance', 'decisions']);
});

test('adopt --mode solo never overwrites an existing identity or writing-style doc', async () => {
   const dir = seededRepo({
      'docs/business/identity.md': '# Mine already\n',
      'docs/work/writing-style.md': '# How I write\n',
   });
   const standing = ['docs/business/identity.md', 'docs/work/writing-style.md'].map((rel) => path.join(dir, rel));
   const before = standing.map(sha256Of);
   const result = await adoptLayer({ dir, yes: true, mode: 'solo' });

   assert.deepEqual(standing.map(sha256Of), before, 'the existing files keep their bytes');
   assert.deepEqual(
      result.written.filter((rel) => /(identity|glossary|writing-style|conventions)\.md$/.test(rel)),
      [
         'docs/leji-business/glossary.md',
         'docs/leji-business/identity.md',
         'docs/leji-work/conventions.md',
         'docs/leji-work/writing-style.md',
      ],
   );
   assert.deepEqual(result.notices, [
      'docs/business/ already exists and is left outside the layer; docs/leji-business/ is used instead. ' +
         'To include it, add it to docs/context/business.md.',
      'docs/work/ already exists and is left outside the layer; docs/leji-work/ is used instead. ' +
         'To include it, add it to docs/context/work.md.',
   ]);
});

test('adopt --mode solo --dry-run writes nothing and plans the starters', async () => {
   const dir = tmpdir();
   fs.mkdirSync(path.join(dir, 'docs'));
   fs.writeFileSync(path.join(dir, 'docs/notes.md'), '# Notes\n');
   const result = await adoptLayer({ dir, yes: true, mode: 'solo', dryRun: true });

   assert.equal(result.dryRun, true);
   assert.deepEqual(result.written, []);
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false);
   const creates = result.plan.filter((e) => e.status === 'create').map((e) => e.rel);
   assert.ok(creates.includes('docs/business/identity.md'));
   assert.ok(creates.includes('docs/work/writing-style.md'));
});

test('init refuses while files under .leji/ are tracked by git, leaving the tree untouched', async () => {
   const dir = tmpdir();
   const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
   git('init', '-q');
   git('config', 'user.name', 'T');
   git('config', 'user.email', 't@example.com');
   fs.mkdirSync(path.join(dir, '.leji'), { recursive: true });
   fs.writeFileSync(path.join(dir, '.leji/stale.md'), 'tracked artifact\n');
   git('add', '-A');
   git('commit', '-qm', 'seed');

   await assert.rejects(initLayer({ dir, yes: true, mode: 'solo' }), /tracked by git/);
   assert.equal(fs.existsSync(path.join(dir, 'leji.json')), false, 'no scaffold written');
   assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false, 'not even the ignore file is written');
});

test('approval guard: installs idempotently and preserves existing settings', () => {
   const dir = tmpdir();
   fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
   fs.writeFileSync(
      path.join(dir, '.claude', 'settings.json'),
      JSON.stringify(
         {
            existing: true,
            hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
         },
         null,
         2,
      ),
   );
   assert.equal(ensureApprovalGuard(dir, 'docs/'), 'installed');
   assert.equal(ensureApprovalGuard(dir, 'docs/'), 'unchanged');
   const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
   assert.equal(settings.existing, true, 'unrelated settings preserved');
   const matchers = settings.hooks.PreToolUse.map((e: { matcher: string }) => e.matcher);
   assert.deepEqual(matchers, ['Bash', 'AskUserQuestion']);
   assert.ok(fs.existsSync(path.join(dir, '.leji', 'work', 'hooks', 'approval-guard.mjs')));
});

test('approval guard: a settings file that is not UTF-8 is refused and left as it was', async (t) => {
   const guard = path.join('.leji', 'work', 'hooks', 'approval-guard.mjs');
   const refused = {
      message: '.claude/settings.json is not valid JSON; fix it before installing the onboarding guard',
   };
   const settingsAt = (bytes: Buffer) => {
      const dir = tmpdir();
      const abs = path.join(dir, '.claude', 'settings.json');
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, bytes);
      return { dir, abs };
   };
   // One byte per character (`latin1`), so a byte that is not UTF-8 is written and compared as itself.
   for (const [label, bytes] of [
      ['byte 0xe9 inside a string value', '{"name": "caf\xe9"}\n'],
      ['a truncated sequence inside a string value', '{"name": "x\xe2\x82y"}\n'],
      // A whitespace test run before the UTF-8 test would read this file as empty.
      ['the single byte 0xa0', '\xa0'],
      ['byte 0xff before the object', '\xff{}\n'],
   ]) {
      await t.test(label, () => {
         const { dir, abs } = settingsAt(Buffer.from(bytes, 'latin1'));
         assert.throws(() => ensureApprovalGuard(dir, 'docs/'), refused);
         assert.equal(fs.readFileSync(abs, 'latin1'), bytes, 'untouched');
         assert.equal(fs.existsSync(path.join(dir, guard)), false, 'no guard script');
      });
   }

   // A valid file is merged: the value is written raw, whichever way it was spelled.
   const installed = [
      '{',
      '  "name": "café",',
      '  "hooks": {',
      '    "PreToolUse": [',
      '      {',
      '        "matcher": "AskUserQuestion",',
      '        "hooks": [',
      '          {',
      '            "type": "command",',
      '            "command": "node \\"$CLAUDE_PROJECT_DIR/.leji/work/hooks/approval-guard.mjs\\""',
      '          }',
      '        ]',
      '      }',
      '    ]',
      '  }',
      '}',
      '',
   ].join('\n');
   for (const [label, text] of [
      ['a non-ASCII value written raw', '{"name": "café"}\n'],
      ['a non-ASCII value written as an escape', '{"name": "caf\\u00e9"}\n'],
   ]) {
      await t.test(label, () => {
         const { dir, abs } = settingsAt(Buffer.from(text, 'utf8'));
         assert.equal(ensureApprovalGuard(dir, 'docs/'), 'installed');
         assert.deepEqual(fs.readFileSync(abs), Buffer.from(installed, 'utf8'));
         assert.ok(fs.existsSync(path.join(dir, guard)), 'the guard script');
      });
   }

   // A leading byte-order mark stays in the text, which the JSON parser refuses.
   await t.test('a valid file opened by a byte-order mark', () => {
      const bom = Buffer.from('\ufeff{"name": "café"}\n', 'utf8');
      const { dir, abs } = settingsAt(bom);
      assert.throws(() => ensureApprovalGuard(dir, 'docs/'), refused);
      assert.deepEqual(fs.readFileSync(abs), bom, 'untouched');
      assert.equal(fs.existsSync(path.join(dir, guard)), false, 'no guard script');
   });
});

test('approval guard: blocks until written and printed, inert after onboarding', () => {
   const dir = tmpdir();
   ensureApprovalGuard(dir, 'docs/');
   const lejiDir = path.join(dir, '.leji', 'work');
   const script = path.join(lejiDir, 'hooks', 'approval-guard.mjs');
   fs.writeFileSync(path.join(lejiDir, 'onboarding-brief.md'), 'brief');
   const run = (transcript: string): number =>
      spawnSync('node', [script], {
         input: JSON.stringify({ transcript_path: transcript }),
         env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
      }).status ?? -1;
   assert.equal(run('/nonexistent'), 2, 'no proposal: blocked');
   fs.writeFileSync(path.join(lejiDir, 'proposal.md'), '# Proposal for approval\n\nbody\n');
   const t1 = path.join(dir, 't1.jsonl');
   fs.writeFileSync(
      t1,
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'about to ask' }] } }) + '\n',
   );
   assert.equal(run(t1), 2, 'written but not printed: blocked');
   const t2 = path.join(dir, 't2.jsonl');
   fs.writeFileSync(
      t2,
      JSON.stringify({
         type: 'assistant',
         message: { content: [{ type: 'text', text: '# Proposal for approval\nbody' }] },
      }) + '\n',
   );
   assert.equal(run(t2), 0, 'written and printed: allowed');
   fs.rmSync(path.join(lejiDir, 'onboarding-brief.md'));
   assert.equal(run('/nonexistent'), 0, 'brief gone: guard inert');
});

// --- The second adoption step leaves the context layer the one-step adoption leaves ---

const WIRED_REDIRECT =
   "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n";
const WIRED_CLOSING = ['', 'The layer should now be core-conformant. Confirm with:', '', '   leji validate'];
const ARCHIVE_REL = 'docs/governance/imported-claude.md';
const GOVERNANCE_INDEX_REL = 'docs/context/governance.md';
/** The layers the published 1.5.3 wrote, which map no governance where nothing was imported. */
const released = path.resolve(
   path.dirname(fileURLToPath(import.meta.url)),
   '..',
   '..',
   '..',
   'fixtures',
   'scaffold-1.5.3',
);
/** The governance page 1.5.3 wrote, which the second step still writes. */
const RELEASED_PAGE = fs.readFileSync(path.join(released, 'adopt', GOVERNANCE_INDEX_REL));
/** The `governance` member the second step writes, up to the `decisions` key it precedes. */
const GOVERNANCE_MEMBER =
   '"governance": {\n      "indexes": [\n        "docs/context/governance.md"\n      ]\n    },\n    ';
/** What a run that archived `CLAUDE.md` and mapped governance prints. */
const MAPPED_MESSAGE = [
   'Wired CLAUDE.md to redirect to docs/boot-profile.md.',
   'Listed CLAUDE.md in vendorAdapters in leji.json.',
   '',
   'Archived their previous content in docs/governance/; refine into the right categories.',
   'Mapped the governance category in leji.json (index file docs/context/governance.md): everything in docs/governance/ is now part of the context layer.',
   ...WIRED_CLOSING,
].join('\n');

/** A throwaway repository. Git's automatic maintenance runs detached and writes under
 * .git, so a fixture these tests commit in and then list turns it off first. */
function wiringRepo(): string {
   const dir = tmpdir();
   execFileSync('git', ['init', '-q'], { cwd: dir });
   execFileSync('git', ['config', 'maintenance.auto', 'false'], { cwd: dir });
   return dir;
}

/** A first step that archived `CLAUDE.md` and mapped governance. */
async function adoptedWithArchive(): Promise<string> {
   const dir = wiringRepo();
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests.\n');
   gitCommitAll(dir);
   await adoptLayer({ dir, yes: true, name: 'acme-context' });
   return dir;
}

/** The layer 1.5.3 left where nothing was imported, then `CLAUDE.md` written with content. */
async function adoptedBeforeEntrypoint(claude = 'Always run tests.\n'): Promise<string> {
   const dir = wiringRepo();
   copyTree(path.join(released, 'init'), dir);
   fs.renameSync(path.join(dir, '.leji-seed'), path.join(dir, '.leji'));
   fs.renameSync(path.join(dir, '.leji', 'gitignore'), path.join(dir, '.leji', '.gitignore'));
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), claude);
   return dir;
}

/** The one-step adoption of a tree holding `CLAUDE.md`. */
async function adoptedInOneStep(): Promise<string> {
   const dir = wiringRepo();
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests.\n');
   gitCommitAll(dir);
   await adoptLayer({ dir, yes: true, wireAdapters: true, name: 'acme-context' });
   return dir;
}

function readRel(dir: string, rel: string): string {
   return fs.readFileSync(path.join(dir, rel), 'utf8');
}

function putRel(dir: string, rel: string, bytes: string | Buffer): void {
   fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
   fs.writeFileSync(path.join(dir, rel), bytes);
}

/** A manifest's text with a `vendorAdapters` member inserted after its last member. */
function withList(text: string, entries: string[]): string {
   const close = text.lastIndexOf('\n}');
   const list = entries.map((e) => `    ${JSON.stringify(e)}`).join(',\n');
   return `${text.slice(0, close)},\n  "vendorAdapters": [\n${list}\n  ]${text.slice(close)}`;
}

/** A manifest's text with the one-step `governance` member inserted before `decisions`. */
function withGovernance(text: string): string {
   return text.replace('"decisions": {', `${GOVERNANCE_MEMBER}"decisions": {`);
}

/** A manifest's text with a `machine` block declaring the generated index's path. */
function withIndexPath(text: string, indexPath: string): string {
   return text.replace(
      '  "owners": {',
      `  "machine": {\n    "indexPath": ${JSON.stringify(indexPath)}\n  },\n  "owners": {`,
   );
}

function storedCategory(dir: string, rel: string, indexRel = 'docs/context-index.json'): string | undefined {
   const stored = JSON.parse(readRel(dir, indexRel)) as { entries: { path: string; category: string }[] };
   return stored.entries.find((e) => e.path === rel)?.category;
}

function errorsOf(findings: { severity: string }[]): unknown[] {
   return findings.filter((f) => f.severity === 'error');
}

/** Every entry under `dir` but `.git`, with each file's hash and each link's target. */
function treeOf(dir: string): string[] {
   const out: string[] = [];
   const walk = (rel: string): void => {
      for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
         const r = rel === '' ? name : `${rel}/${name}`;
         if (r === '.git') continue;
         const abs = path.join(dir, r);
         const st = fs.lstatSync(abs);
         if (st.isSymbolicLink()) out.push(`${r} -> ${fs.readlinkSync(abs)}`);
         else if (st.isDirectory()) {
            out.push(`${r}/`);
            walk(r);
         } else out.push(`${r} ${crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')}`);
      }
   };
   walk('');
   return out;
}

/** The state a run stopped after the manifest leaves on a first step that archived
 * nothing: the archive, the index file and the edited manifest, `CLAUDE.md` not
 * converted, the stored index not regenerated. */
function stoppedAfterManifest(dir: string, oneStep: string, first: string): void {
   putRel(dir, ARCHIVE_REL, fs.readFileSync(path.join(oneStep, ARCHIVE_REL)));
   putRel(dir, GOVERNANCE_INDEX_REL, RELEASED_PAGE);
   fs.writeFileSync(path.join(dir, 'leji.json'), withList(withGovernance(first), ['CLAUDE.md']));
}

test('adopt --wire-adapters on an existing layer: the manifest lists the converted entrypoint as the one-step adoption writes it', async () => {
   const dir = await adoptedWithArchive();
   const first = readRel(dir, 'leji.json');
   const index = readRel(dir, 'docs/context-index.json');
   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });

   const after = readRel(dir, 'leji.json');
   assert.equal(after, withList(first, ['CLAUDE.md']));
   const oneStep = await adoptedInOneStep();
   const claimed = (text: string) => text.replace(/"claimedAt": "[^"]*"/, '"claimedAt": "<date>"');
   assert.equal(claimed(after), claimed(readRel(oneStep, 'leji.json')));
   assert.deepEqual(wired.written, ['CLAUDE.md', 'leji.json']);
   assert.equal(readRel(dir, 'docs/context-index.json'), index, 'the stored index is left as it was');
   assert.deepEqual(wired.recorded, ['CLAUDE.md']);
   assert.equal(
      enteringAdopted(wired),
      [
         'Wired CLAUDE.md to redirect to docs/boot-profile.md.',
         'Listed CLAUDE.md in vendorAdapters in leji.json.',
         ...WIRED_CLOSING,
      ].join('\n'),
   );
   for (const layer of [dir, oneStep]) {
      fs.rmSync(path.join(layer, 'CLAUDE.md'));
      assert.ok(
         validateLayer(layer).findings.some((f) => f.rule === 'missing-declared-file' && f.path === 'CLAUDE.md'),
         'a listed entrypoint that is removed is reported',
      );
   }
});

test('adopt --wire-adapters on an existing layer: governance is mapped when the first step archived nothing, and the archive is indexed', async () => {
   const dir = await adoptedBeforeEntrypoint();
   const first = readRel(dir, 'leji.json');
   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });

   assert.equal(readRel(dir, 'leji.json'), withList(withGovernance(first), ['CLAUDE.md']));
   assert.deepEqual(fs.readFileSync(path.join(dir, GOVERNANCE_INDEX_REL)), RELEASED_PAGE);
   assert.equal(storedCategory(dir, ARCHIVE_REL), 'governance');
   assert.deepEqual(errorsOf(validateLayer(dir).findings), []);
   assert.deepEqual(wired.written, [
      'CLAUDE.md',
      'docs/context-index.json',
      GOVERNANCE_INDEX_REL,
      ARCHIVE_REL,
      'leji.json',
   ]);
   assert.equal(wired.governanceIndex, GOVERNANCE_INDEX_REL);
   assert.equal(enteringAdopted(wired), MAPPED_MESSAGE);
});

test('adopt --wire-adapters on an existing layer: over a layer that maps governance, the archive joins it and its page is unchanged', async () => {
   const page = 'docs/context/guardrails.md';
   for (const command of ['init', 'adopt'] as const) {
      const dir = wiringRepo();
      if (command === 'init') await initLayer({ dir, yes: true, name: 'acme-context' });
      else {
         putRel(dir, 'AGENTS.md', 'Prefer small diffs.\n');
         gitCommitAll(dir);
         await adoptLayer({ dir, yes: true, name: 'acme-context' });
      }
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Always run tests.\n');
      const first = readRel(dir, 'leji.json');
      const before = sha256Of(path.join(dir, page));
      const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });

      const converted = command === 'init' ? ['CLAUDE.md'] : ['CLAUDE.md', 'AGENTS.md'];
      assert.equal(readRel(dir, 'leji.json'), withList(first, converted), command);
      assert.equal(sha256Of(path.join(dir, page)), before, 'the page is unchanged');
      assert.equal(fs.existsSync(path.join(dir, GOVERNANCE_INDEX_REL)), false, 'no second page is written');
      assert.equal(storedCategory(dir, ARCHIVE_REL), 'governance');
      assert.deepEqual(errorsOf(validateLayer(dir).findings), []);
      assert.deepEqual(wired.written, [...converted.toSorted(), 'docs/context-index.json', ARCHIVE_REL, 'leji.json']);
      assert.equal(wired.governanceIndex, undefined);
   }
});

test('adopt --wire-adapters on an existing layer: a newly converted entrypoint joins the listed ones', async () => {
   const dir = await adoptedInOneStep();
   const before = readRel(dir, 'leji.json');
   fs.writeFileSync(path.join(dir, 'GEMINI.md'), 'Prefer small diffs.\n');
   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });

   const after = readRel(dir, 'leji.json');
   assert.deepEqual(JSON.parse(after).vendorAdapters, ['CLAUDE.md', 'GEMINI.md']);
   assert.ok(after.endsWith('  "vendorAdapters": [\n    "CLAUDE.md",\n    "GEMINI.md"\n  ]\n}\n'), after);
   assert.equal(after, before.replace('    "CLAUDE.md"\n  ]', '    "CLAUDE.md",\n    "GEMINI.md"\n  ]'));
   assert.equal(wired.governanceIndex, undefined, 'governance is left as it was');
});

test('adopt --wire-adapters on an existing layer: a run repeated after an interrupted one maps, records and indexes without archiving twice', async (t) => {
   const oneStep = await adoptedInOneStep();
   const STATES: [string, (dir: string, first: string) => void][] = [
      ['the archive on disk', (dir) => putRel(dir, ARCHIVE_REL, fs.readFileSync(path.join(oneStep, ARCHIVE_REL)))],
      [
         'the archive and the index file',
         (dir) => {
            putRel(dir, ARCHIVE_REL, fs.readFileSync(path.join(oneStep, ARCHIVE_REL)));
            putRel(dir, GOVERNANCE_INDEX_REL, RELEASED_PAGE);
         },
      ],
      [
         'the archive, the index file and the edited manifest',
         (dir, first) => stoppedAfterManifest(dir, oneStep, first),
      ],
   ];
   for (const [label, build] of STATES) {
      await t.test(label, async () => {
         const dir = await adoptedBeforeEntrypoint();
         const first = readRel(dir, 'leji.json');
         build(dir, first);
         const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });

         assert.deepEqual(wired.migrated, []);
         assert.equal(fs.existsSync(path.join(dir, 'docs', 'governance', 'imported-claude-2.md')), false);
         assert.equal(fs.existsSync(path.join(dir, 'docs', 'context', 'governance-2.md')), false);
         assert.equal(readRel(dir, 'leji.json'), withList(withGovernance(first), ['CLAUDE.md']));
         assert.equal(storedCategory(dir, ARCHIVE_REL), 'governance');
         if (label === 'the archive, the index file and the edited manifest') {
            assert.deepEqual(wired.written, ['CLAUDE.md', 'docs/context-index.json']);
         }
      });
   }
});

test('adopt --wire-adapters on an existing layer: a retry after the first of two entrypoints was converted indexes both archives', async () => {
   const oneStep = await adoptedInOneStep();
   const dir = wiringRepo();
   fs.writeFileSync(path.join(dir, 'GEMINI.md'), 'Prefer small diffs.\n');
   gitCommitAll(dir);
   await adoptLayer({ dir, yes: true, name: 'acme-context' });
   const first = readRel(dir, 'leji.json');
   assert.equal(storedCategory(dir, 'docs/governance/imported-gemini.md'), 'governance');
   // The state a run stopped after converting CLAUDE.md leaves.
   putRel(dir, ARCHIVE_REL, fs.readFileSync(path.join(oneStep, ARCHIVE_REL)));
   fs.writeFileSync(path.join(dir, 'leji.json'), withList(first, ['CLAUDE.md', 'GEMINI.md']));
   fs.writeFileSync(path.join(dir, 'CLAUDE.md'), WIRED_REDIRECT);

   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.deepEqual(wired.migrated, []);
   assert.deepEqual(wired.written, ['GEMINI.md', 'docs/context-index.json']);
   assert.equal(storedCategory(dir, ARCHIVE_REL), 'governance');
   assert.equal(storedCategory(dir, 'docs/governance/imported-gemini.md'), 'governance');
});

test('adopt --wire-adapters on an existing layer: an archive another category indexed moves to governance when the run creates it', async () => {
   const oneStep = await adoptedInOneStep();
   const dir = await adoptedBeforeEntrypoint();
   const first = readRel(dir, 'leji.json');
   const domain = path.join(dir, 'docs', 'context', 'domain.md');
   fs.writeFileSync(domain, fs.readFileSync(domain, 'utf8').replace('- path: docs/domain/', '- path: docs/'));
   putRel(dir, ARCHIVE_REL, fs.readFileSync(path.join(oneStep, ARCHIVE_REL)));
   assert.deepEqual(errorsOf(writeIndex(dir, loadManifest(dir).manifest!).findings), []);
   assert.equal(storedCategory(dir, ARCHIVE_REL), 'domain');
   // The run stopped after the manifest: the index file and the manifest written.
   stoppedAfterManifest(dir, oneStep, first);

   await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.equal(storedCategory(dir, ARCHIVE_REL), 'governance');
   const check = checkIndex(dir, loadManifest(dir).manifest!);
   assert.equal(check.stale, false);
   assert.deepEqual(errorsOf(check.findings), []);
});

test('adopt --wire-adapters on an existing layer: a retry over a layer whose index cannot be generated reports it and exits 1', async () => {
   const oneStep = await adoptedInOneStep();
   const dir = await adoptedBeforeEntrypoint();
   stoppedAfterManifest(dir, oneStep, readRel(dir, 'leji.json'));
   putRel(dir, 'docs/domain/bad-kind.md', '---\nkind: nonsense\n---\n\n# Bad kind\n');
   const index = readRel(dir, 'docs/context-index.json');

   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.equal(readRel(dir, 'CLAUDE.md'), WIRED_REDIRECT);
   assert.ok(wired.findings.some((f) => f.rule === 'kind-invalid' && f.severity === 'error'));
   assert.equal(readRel(dir, 'docs/context-index.json'), index, 'the stored index is not written');
   assert.ok(!wired.written.includes('docs/context-index.json'));

   putRel(dir, 'docs/domain/bad-kind.md', '---\nkind: intent\n---\n\n# Bad kind\n');
   const manifest = loadManifest(dir).manifest!;
   assert.deepEqual(errorsOf(writeIndex(dir, manifest).findings), []);
   const check = checkIndex(dir, manifest);
   assert.equal(check.stale, false);
   assert.deepEqual(errorsOf(check.findings), []);
});

test('adopt --wire-adapters on an existing layer: a write that leaves the index stale is reported', async () => {
   // The declared index path is a markdown file a category's directory selects, so the
   // index lists itself and a write never leaves it current.
   const oneStep = await adoptedInOneStep();
   const dir = await adoptedBeforeEntrypoint();
   const stored = 'docs/domain/context-index.md';
   fs.renameSync(path.join(dir, 'docs', 'context-index.json'), path.join(dir, ...stored.split('/')));
   const first = withIndexPath(readRel(dir, 'leji.json'), stored);
   stoppedAfterManifest(dir, oneStep, first);
   const before = readRel(dir, stored);

   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.equal(readRel(dir, 'CLAUDE.md'), WIRED_REDIRECT);
   assert.ok(wired.written.includes(stored), 'the stored index is written');
   assert.notEqual(readRel(dir, stored), before);
   assert.ok(
      wired.findings.some((f) => f.rule === 'index-stale' && f.severity === 'error'),
      JSON.stringify(wired.findings),
   );
});

test('adopt --wire-adapters on an existing layer: a new governance index file another category selects is indexed on the retry', async () => {
   const oneStep = await adoptedInOneStep();
   const dir = await adoptedBeforeEntrypoint();
   const first = readRel(dir, 'leji.json');
   const domain = path.join(dir, 'docs', 'context', 'domain.md');
   fs.writeFileSync(
      domain,
      fs.readFileSync(domain, 'utf8').replace('- path: docs/domain/', `- path: docs/\n- path: ${ARCHIVE_REL}`),
   );
   putRel(dir, ARCHIVE_REL, fs.readFileSync(path.join(oneStep, ARCHIVE_REL)));
   assert.deepEqual(errorsOf(writeIndex(dir, loadManifest(dir).manifest!).findings), []);
   // The run stopped after the manifest: the index file and the manifest written.
   stoppedAfterManifest(dir, oneStep, first);

   await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.notEqual(storedCategory(dir, GOVERNANCE_INDEX_REL), undefined, 'the new index file is indexed');
   const check = checkIndex(dir, loadManifest(dir).manifest!);
   assert.equal(check.stale, false);
   assert.deepEqual(errorsOf(check.findings), []);
});

test('adopt --wire-adapters on an existing layer: an occupied or declared governance index name is left alone and the next is mapped', async (t) => {
   const indexFile = RELEASED_PAGE;
   const mapped = (dir: string): string[] => JSON.parse(readRel(dir, 'leji.json')).categories.governance?.indexes;

   await t.test('a standing file with other bytes', async () => {
      const dir = await adoptedBeforeEntrypoint();
      putRel(dir, GOVERNANCE_INDEX_REL, 'Our own governance notes.\n');
      await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.equal(readRel(dir, GOVERNANCE_INDEX_REL), 'Our own governance notes.\n');
      assert.deepEqual(mapped(dir), ['docs/context/governance-2.md']);
   });
   for (const declared of ['docs/context/governance.md', 'docs/context/Governance.md']) {
      await t.test(`the generated index declared at ${declared}, absent`, async () => {
         const dir = await adoptedBeforeEntrypoint();
         fs.writeFileSync(path.join(dir, 'leji.json'), withIndexPath(readRel(dir, 'leji.json'), declared));
         await adoptLayer({ dir, yes: true, wireAdapters: true });
         assert.deepEqual(mapped(dir), ['docs/context/governance-2.md']);
         assert.deepEqual(fs.readFileSync(path.join(dir, 'docs', 'context', 'governance-2.md')), indexFile);
         assert.ok(Array.isArray(JSON.parse(readRel(dir, declared)).entries), 'the generated index is written there');
      });
   }
   await t.test('a declared destination in a directory that differs by the case of a non-ASCII letter', async () => {
      const dir = await adoptedBeforeEntrypoint();
      putRel(dir, 'docs/\u00e9/domain.md', fs.readFileSync(path.join(dir, 'docs', 'context', 'domain.md')));
      fs.rmSync(path.join(dir, 'docs', 'context', 'domain.md'));
      const text = readRel(dir, 'leji.json').replace('"docs/context/domain.md"', '"docs/\u00e9/domain.md"');
      fs.writeFileSync(path.join(dir, 'leji.json'), withIndexPath(text, 'docs/\u00c9/governance.md'));
      await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.deepEqual(mapped(dir), ['docs/\u00e9/governance-2.md']);
   });
   await t.test('a standing copy of the index file with CRLF line endings is reused', async () => {
      const dir = await adoptedBeforeEntrypoint();
      const crlf = Buffer.from(indexFile.toString('latin1').replace(/\n/g, '\r\n'), 'latin1');
      putRel(dir, GOVERNANCE_INDEX_REL, crlf);
      const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.deepEqual(fs.readFileSync(path.join(dir, GOVERNANCE_INDEX_REL)), crlf, 'left as it is, CRLF kept');
      assert.deepEqual(mapped(dir), [GOVERNANCE_INDEX_REL]);
      assert.equal(fs.existsSync(path.join(dir, 'docs', 'context', 'governance-2.md')), false);
      assert.ok(!wired.written.includes(GOVERNANCE_INDEX_REL));
   });
   await t.test('a standing file with a byte that is not UTF-8 where the index file holds U+FFFD', async () => {
      // The first step's context layer with its root renamed to one holding U+FFFD, and
      // every path that names the root rewritten, so the index file names it too.
      const dir = await adoptedBeforeEntrypoint();
      const name = 'docs\ufffd';
      const root = `${name}/`;
      fs.renameSync(path.join(dir, 'docs'), path.join(dir, name));
      for (const rel of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
         const abs = path.join(dir, rel);
         if (rel.split(path.sep)[0] === '.git' || !fs.lstatSync(abs).isFile()) continue;
         const text = fs.readFileSync(abs, 'utf8');
         if (text.includes('docs/')) fs.writeFileSync(abs, text.replaceAll('docs/', root));
      }
      const want = Buffer.from(indexFile.toString('utf8').replace('docs/', root), 'utf8');
      const standing = Buffer.from(want.toString('latin1').replace('\xef\xbf\xbd', '\xff'), 'latin1');
      putRel(dir, `${root}context/governance.md`, standing);
      await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.deepEqual(fs.readFileSync(path.join(dir, `${root}context/governance.md`)), standing, 'left as it is');
      assert.deepEqual(mapped(dir), [`${root}context/governance-2.md`]);
      assert.deepEqual(fs.readFileSync(path.join(dir, `${root}context/governance-2.md`)), want);
   });
});

test('adopt --wire-adapters on an existing layer: a manifest the edit cannot be made on is refused with nothing written', async (t) => {
   const repeated = (member: string) => (text: string) =>
      text.replace(
         `  "${member}": {`,
         `  "${member}": {\n    "domain": {\n      "name": "Ada"\n    }\n  },\n  "${member}": {`,
      );
   const ROWS: [string, () => Promise<string>, (text: string) => string, string][] = [
      [
         'categories repeated, the last mapping governance',
         adoptedWithArchive,
         repeated('categories'),
         'leji.json: the key "categories" appears more than once in the manifest root, so the manifest cannot be edited in place to record this run; nothing was written',
      ],
      [
         'categories repeated, the last not mapping governance',
         () => adoptedBeforeEntrypoint(),
         repeated('categories'),
         'leji.json: the key "categories" appears more than once in the manifest root, so the manifest cannot be edited in place to record this run; nothing was written',
      ],
      [
         'owners repeated',
         adoptedWithArchive,
         repeated('owners'),
         'leji.json: the key "owners" appears more than once in the manifest root, so the manifest cannot be edited in place to record this run; nothing was written',
      ],
      [
         'a byte that is not UTF-8 in the description',
         () => adoptedBeforeEntrypoint(),
         (text) => text.replace('Shared context', 'Shared\u00ffcontext'),
         'leji.json is not valid UTF-8, so it cannot be edited in place to record this run; nothing was written',
      ],
   ];
   for (const [label, layer, edit, message] of ROWS) {
      for (const dryRun of [false, true]) {
         await t.test(`${label}${dryRun ? ', --dry-run' : ''}`, async () => {
            const dir = await layer();
            // Read and written one code unit per byte, so every byte stays as it was and
            // the description's U+00FF is the byte 0xff.
            const manifest = path.join(dir, 'leji.json');
            fs.writeFileSync(manifest, Buffer.from(edit(fs.readFileSync(manifest, 'latin1')), 'latin1'));
            const before = treeOf(dir);
            await assert.rejects(() => adoptLayer({ dir, yes: true, wireAdapters: true, dryRun }), { message });
            assert.deepEqual(treeOf(dir), before);
         });
      }
   }
});

test('adopt --wire-adapters on an existing layer: a manifest in another layout parses to the intended change and keeps every byte', async (t) => {
   const INDEXES = '"governance": {\n      "indexes": [\n        "docs/context/governance.md"\n      ]\n    },';
   const LIST = ',\n  "vendorAdapters": [\n    "CLAUDE.md"\n  ]';
   /** Runs the second step over `original` and checks the result against `expected`,
    * the original with each `[anchor, inserted]` pair's text inserted at its anchor. */
   async function row(dir: string, original: string, edits: [string, string, 'before' | 'after'][]): Promise<void> {
      fs.writeFileSync(path.join(dir, 'leji.json'), original);
      let expected = original;
      for (const [anchor, inserted, where] of edits) {
         assert.equal(expected.split(anchor).length, 2, `the anchor ${anchor} is unique`);
         expected = expected.replace(anchor, where === 'before' ? inserted + anchor : anchor + inserted);
      }
      await adoptLayer({ dir, yes: true, wireAdapters: true });
      const after = readRel(dir, 'leji.json');
      assert.equal(after, expected);
      let removed = after;
      for (const [anchor, inserted, where] of edits) {
         removed = removed.replace(where === 'before' ? inserted + anchor : anchor + inserted, anchor);
      }
      assert.equal(removed, original, 'deleting the inserted text gives the original bytes');
   }

   await t.test('minified', async () => {
      const dir = await adoptedBeforeEntrypoint();
      const value0 = JSON.parse(readRel(dir, 'leji.json'));
      const original = JSON.stringify(value0);
      await row(dir, original, [
         ['"decisions":', INDEXES, 'before'],
         [`"claimedAt":"${value0.conformance.claimedAt}"}`, LIST, 'after'],
      ]);
      const value = JSON.parse(readRel(dir, 'leji.json'));
      assert.deepEqual(value.vendorAdapters, ['CLAUDE.md']);
      assert.deepEqual(value.categories.governance, { indexes: [GOVERNANCE_INDEX_REL] });
   });
   await t.test('keys spelled with escapes', async () => {
      const dir = await adoptedBeforeEntrypoint();
      const original = withList(readRel(dir, 'leji.json'), ['AGENTS.md'])
         .replace('"categories"', '"\\u0063ategories"')
         .replace('"decisions"', '"\\u0064ecisions"')
         .replace('"vendorAdapters"', '"\\u0076endorAdapters"');
      await row(dir, original, [
         ['"\\u0064ecisions"', `${INDEXES}\n    `, 'before'],
         ['    "AGENTS.md"', ',\n    "CLAUDE.md"', 'after'],
      ]);
      assert.deepEqual(JSON.parse(readRel(dir, 'leji.json')).vendorAdapters, ['AGENTS.md', 'CLAUDE.md']);
   });
   await t.test(
      'index files under a directory whose name holds a quote',
      { skip: process.platform === 'win32' ? 'a Windows file name cannot hold a quote' : false },
      async () => {
         const dir = await adoptedBeforeEntrypoint();
         fs.renameSync(path.join(dir, 'docs', 'context'), path.join(dir, 'docs', 'a"b'));
         const original = readRel(dir, 'leji.json').replaceAll('"docs/context/', '"docs/a\\"b/');
         await row(dir, original, [
            ['"decisions": {', `${INDEXES.replace('docs/context/', 'docs/a\\"b/')}\n    `, 'before'],
            ['\n}\n', LIST, 'before'],
         ]);
         assert.deepEqual(JSON.parse(readRel(dir, 'leji.json')).categories.governance, {
            indexes: ['docs/a"b/governance.md'],
         });
      },
   );
   await t.test('the first-step manifest with CRLF line endings', async () => {
      const dir = await adoptedWithArchive();
      const crlf = (text: string) => text.replace(/\n/g, '\r\n');
      const original = crlf(readRel(dir, 'leji.json'));
      await row(dir, original, [['\r\n}\r\n', crlf(LIST), 'before']]);
      const oneStep = await adoptedInOneStep();
      assert.equal(readRel(dir, 'leji.json'), crlf(readRel(oneStep, 'leji.json')));
   });
   await t.test('an empty list holding a space and a tab', async () => {
      const dir = await adoptedInOneStep();
      const original = readRel(dir, 'leji.json').replace(
         '"vendorAdapters": [\n    "CLAUDE.md"\n  ]',
         '"vendorAdapters": [ \t ]',
      );
      fs.writeFileSync(path.join(dir, 'GEMINI.md'), 'Prefer small diffs.\n');
      await row(dir, original, [['"vendorAdapters": [', '\n    "GEMINI.md"\n  ', 'after']]);
      assert.ok(readRel(dir, 'leji.json').endsWith('"vendorAdapters": [\n    "GEMINI.md"\n   \t ]\n}\n'));
   });
});

test('adopt --wire-adapters on an existing layer --dry-run plans the index file and the manifest and writes nothing', async () => {
   const dir = await adoptedBeforeEntrypoint();
   const before = treeOf(dir);
   const result = await adoptLayer({ dir, yes: true, wireAdapters: true, dryRun: true });

   assert.deepEqual(treeOf(dir), before);
   assert.deepEqual(result.written, []);
   assert.deepEqual(result.plan, [
      { rel: ARCHIVE_REL, status: 'create' },
      { rel: GOVERNANCE_INDEX_REL, status: 'create' },
      {
         rel: 'leji.json',
         status: 'overwrite',
         note: 'list the converted entrypoints in vendorAdapters and map docs/governance/ into the governance category',
      },
      { rel: 'CLAUDE.md', status: 'overwrite', note: 'convert to a boot-profile redirect (content migrated first)' },
      { rel: 'AGENTS.md', status: 'wont-modify', note: 'existing file, read-only input; Leji will not modify it' },
   ]);
   assert.deepEqual(result.manifest.vendorAdapters, ['CLAUDE.md']);
   assert.deepEqual(result.manifest.categories.governance, { indexes: [GOVERNANCE_INDEX_REL] });
});

test('adopt --wire-adapters on an existing layer: an empty entrypoint is converted and listed, and no category is mapped', async () => {
   const dir = await adoptedBeforeEntrypoint('');
   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });

   const value = JSON.parse(readRel(dir, 'leji.json'));
   assert.deepEqual(value.vendorAdapters, ['CLAUDE.md']);
   assert.equal('governance' in value.categories, false);
   assert.equal(fs.existsSync(path.join(dir, GOVERNANCE_INDEX_REL)), false);
   assert.equal(readRel(dir, 'CLAUDE.md'), WIRED_REDIRECT);
   assert.deepEqual(wired.written, ['CLAUDE.md', 'leji.json']);
});

test('adopt --wire-adapters on an existing layer: an interrupted manifest or index file write leaves the files as they were, and the next run finishes', async (t) => {
   /** Runs the second step with the atomic writer's failure hook set. */
   async function failing(dir: string): Promise<void> {
      process.env.LEJI_TEST_FAIL_RENAME = '1';
      try {
         await assert.rejects(() => adoptLayer({ dir, yes: true, wireAdapters: true }), {
            message: 'injected write failure',
         });
      } finally {
         delete process.env.LEJI_TEST_FAIL_RENAME;
      }
   }

   await t.test('the manifest write', async () => {
      const dir = await adoptedWithArchive();
      const first = readRel(dir, 'leji.json');
      const listing = fs.readdirSync(dir).sort();
      await failing(dir);
      assert.equal(readRel(dir, 'leji.json'), first);
      assert.equal(readRel(dir, 'CLAUDE.md'), 'Always run tests.\n');
      assert.deepEqual(fs.readdirSync(dir).sort(), listing, 'no entry is left beside the manifest');

      await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.equal(readRel(dir, 'leji.json'), withList(first, ['CLAUDE.md']));
      assert.equal(readRel(dir, 'CLAUDE.md'), WIRED_REDIRECT);
      assert.equal(fs.existsSync(path.join(dir, 'docs', 'governance', 'imported-claude-2.md')), false);
   });
   await t.test('the index file write', async () => {
      const dir = await adoptedBeforeEntrypoint();
      const first = readRel(dir, 'leji.json');
      await failing(dir);
      assert.ok(fs.existsSync(path.join(dir, ARCHIVE_REL)), 'the archive stands');
      assert.deepEqual(fs.readdirSync(path.join(dir, 'docs', 'context')).sort(), [
         'decisions.md',
         'domain.md',
         'system.md',
      ]);
      assert.equal(readRel(dir, 'leji.json'), first);
      assert.equal(readRel(dir, 'CLAUDE.md'), 'Always run tests.\n');

      await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.equal(readRel(dir, 'leji.json'), withList(withGovernance(first), ['CLAUDE.md']));
      assert.equal(readRel(dir, 'CLAUDE.md'), WIRED_REDIRECT);
      assert.equal(fs.existsSync(path.join(dir, 'docs', 'governance', 'imported-claude-2.md')), false);
   });
});

test('adopt --wire-adapters on an existing layer: a link standing at a temp sibling moves nothing else', async (t) => {
   const ROWS: [string, () => Promise<string>, string, string, (dir: string, first: string) => string][] = [
      [
         'beside the manifest',
         adoptedWithArchive,
         'leji.json.leji-tmp',
         'KEEP.md',
         (_, f) => withList(f, ['CLAUDE.md']),
      ],
      [
         'beside the index file',
         () => adoptedBeforeEntrypoint(),
         `${GOVERNANCE_INDEX_REL}.leji-tmp`,
         '../../KEEP.md',
         (_, f) => withList(withGovernance(f), ['CLAUDE.md']),
      ],
   ];
   for (const [label, layer, linkRel, target, end] of ROWS) {
      await t.test(label, async () => {
         const dir = await layer();
         fs.writeFileSync(path.join(dir, 'KEEP.md'), 'keep these bytes\n');
         gitCommitAll(dir);
         const first = readRel(dir, 'leji.json');
         fs.symlinkSync(target, path.join(dir, linkRel));

         await adoptLayer({ dir, yes: true, wireAdapters: true });
         assert.equal(readRel(dir, 'KEEP.md'), 'keep these bytes\n');
         assert.equal(fs.readlinkSync(path.join(dir, linkRel)), target, 'the link stands as it was');
         assert.equal(readRel(dir, 'leji.json'), end(dir, first));
         assert.equal(readRel(dir, 'CLAUDE.md'), WIRED_REDIRECT);
      });
   }
});

test('adopt --wire-adapters on an existing layer: a governance the layer already maps is left as curated, and the message names the archive outside the layer', async (t) => {
   const OUTSIDE = (archive: string, governance: string) =>
      `${archive} outside the context layer: no category in leji.json selects them. To include them, add them, or ${governance}, to an index file of a category, then run leji index.`;
   /** A first step that archived nothing, its `governance` then mapped by the team to an
    * index file of its own. */
   async function curated(indexText: string): Promise<{ dir: string; before: string }> {
      const dir = await adoptedBeforeEntrypoint();
      const before = readRel(dir, 'leji.json').replace(
         '"decisions": {',
         '"governance": {\n      "indexes": [\n        "docs/context/policies.md"\n      ]\n    },\n    "decisions": {',
      );
      fs.writeFileSync(path.join(dir, 'leji.json'), before);
      putRel(dir, 'docs/context/policies.md', `# Policies\n\n\`\`\`leji-index\n${indexText}\`\`\`\n`);
      putRel(dir, 'docs/policies/review.md', '---\nsummary: Review rules.\n---\n\n# Review\n\nTwo approvals.\n');
      return { dir, before };
   }

   await t.test('a governance index selecting another directory', async () => {
      const { dir, before } = await curated('- path: docs/policies/\n');
      assert.deepEqual(errorsOf(writeIndex(dir, loadManifest(dir).manifest!).findings), []);
      const policies = readRel(dir, 'docs/context/policies.md');
      const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.equal(readRel(dir, 'leji.json'), withList(before, ['CLAUDE.md']), 'categories are left as they were');
      assert.equal(readRel(dir, 'docs/context/policies.md'), policies);
      assert.equal(fs.existsSync(path.join(dir, GOVERNANCE_INDEX_REL)), false);
      assert.ok(fs.existsSync(path.join(dir, ARCHIVE_REL)));
      assert.equal(storedCategory(dir, ARCHIVE_REL), undefined);
      assert.equal(
         enteringAdopted(wired),
         [
            'Wired CLAUDE.md to redirect to docs/boot-profile.md.',
            'Listed CLAUDE.md in vendorAdapters in leji.json.',
            '',
            'Archived their previous content in docs/governance/; refine into the right categories.',
            '',
            OUTSIDE(ARCHIVE_REL, 'docs/governance/'),
            ...WIRED_CLOSING,
         ].join('\n'),
      );
   });
   await t.test('pin: an index entry naming the archive with a trailing slash', async () => {
      const { dir, before } = await curated(`- path: ${ARCHIVE_REL}/\n`);
      const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.equal(readRel(dir, 'leji.json'), withList(before, ['CLAUDE.md']));
      assert.ok(enteringAdopted(wired).includes(OUTSIDE(ARCHIVE_REL, 'docs/governance/')));
      assert.ok(wired.findings.some((f) => f.rule === 'index-entry-not-markdown' && f.severity === 'error'));
   });
   await t.test('pin: a dot-directory root whose governance index selects the repository root', async () => {
      const dir = await adoptedBeforeEntrypoint();
      fs.renameSync(path.join(dir, 'docs'), path.join(dir, '.context'));
      for (const rel of ['leji.json', 'AGENTS.md', 'domain.md', 'system.md', 'decisions.md']) {
         const at = rel.endsWith('.json') || rel === 'AGENTS.md' ? rel : `.context/context/${rel}`;
         putRel(dir, at, readRel(dir, at).replaceAll('docs/', '.context/'));
      }
      const before = readRel(dir, 'leji.json').replace(
         '"decisions": {',
         '"governance": {\n      "indexes": [\n        ".context/context/governance.md"\n      ]\n    },\n    "decisions": {',
      );
      fs.writeFileSync(path.join(dir, 'leji.json'), before);
      putRel(dir, '.context/context/governance.md', '# Governance\n\n```leji-index\n- path: .\n```\n');
      const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.equal(readRel(dir, 'leji.json'), withList(before, ['CLAUDE.md']));
      assert.ok(
         enteringAdopted(wired).includes(OUTSIDE('.context/governance/imported-claude.md', '.context/governance/')),
         enteringAdopted(wired),
      );
   });
   await t.test('pin: a domain index selecting the archive directory', async () => {
      const { dir, before } = await curated('- path: docs/policies/\n');
      const domain = path.join(dir, 'docs', 'context', 'domain.md');
      fs.writeFileSync(domain, fs.readFileSync(domain, 'utf8').replace('- path: docs/domain/', '- path: docs/'));
      const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.equal(readRel(dir, 'leji.json'), withList(before, ['CLAUDE.md']));
      assert.equal(storedCategory(dir, ARCHIVE_REL), 'domain');
      assert.ok(!enteringAdopted(wired).includes('outside the context layer'), enteringAdopted(wired));
   });
});

test('pin: adopt --yes --wire-adapters in one step writes vendorAdapters last, in the pinned bytes', async () => {
   const dir = await adoptedInOneStep();
   const text = readRel(dir, 'leji.json');
   const claimedAt = JSON.parse(text).conformance.claimedAt;
   assert.ok(
      text.endsWith(
         `  "conformance": {\n    "claimedLevel": "core",\n    "claimedAt": "${claimedAt}"\n  },\n  "vendorAdapters": [\n    "CLAUDE.md"\n  ]\n}\n`,
      ),
      text,
   );
   const members = [
      ['domain', 'product'],
      ['system', 'engineering'],
      ['practice', 'work'],
      ['governance', 'guardrails'],
      ['decisions', 'decisions'],
   ].map(([id, page]) => `    "${id}": {\n      "indexes": [\n        "docs/context/${page}.md"\n      ]\n    }`);
   assert.ok(text.includes(`  "categories": {\n${members.join(',\n')}\n  },\n`), text);
});

test('pin: adopt --wire-adapters with nothing to wire writes nothing, on a layer finished in two steps by an earlier release', async () => {
   const dir = await adoptedInOneStep();
   // A manifest with no list and `owners` repeated, as earlier releases' second step wrote it.
   const text = readRel(dir, 'leji.json')
      .replace(',\n  "vendorAdapters": [\n    "CLAUDE.md"\n  ]', '')
      .replace('  "owners": {', '  "owners": {\n    "primary": {\n      "name": "Ada"\n    }\n  },\n  "owners": {');
   fs.writeFileSync(path.join(dir, 'leji.json'), text);
   const wired = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.deepEqual(wired.written, []);
   assert.equal(readRel(dir, 'leji.json'), text);
   assert.equal(
      enteringAdopted(wired),
      'Every vendor entrypoint already redirects to the boot profile; nothing to wire.',
   );
});

test('pin: adopt --wire-adapters on an existing layer: a member repeated below the root and categories, the one dropped holding an unpaired surrogate escape, is edited as the manifest loads', async () => {
   const dir = await adoptedBeforeEntrypoint();
   const text = readRel(dir, 'leji.json').replace('    "primary": {\n', '    "primary": {\n      "name": "\\udc00",\n');
   fs.writeFileSync(path.join(dir, 'leji.json'), text);
   assert.notEqual(loadManifest(dir).manifest, null, 'the manifest loads');
   await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.equal(readRel(dir, 'CLAUDE.md'), WIRED_REDIRECT);
});

// --- The redirect names the resuming section wherever its boot profile carries it ---

/** The redirect to a boot profile that carries the resuming section, byte for byte. */
const FULL_POINTER =
   "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n";
/** The redirect to a boot profile that does not: its first sentence alone. */
const SHORT_POINTER =
   'Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository.\n';
const REWRITE_NOTE = "update Leji's boot-profile redirect (nothing to migrate)";
const CONVERT_NOTE = 'convert to a boot-profile redirect (content migrated first)';
const RESUME_HEADING = '## Resuming from a summary';

/** A boot profile of an existing layer, with `middle` between Loading and Posture. */
function bootProfileWith(middle: string): string {
   return `# Boot Profile\n\n## Identity\n\nA fixture layer.\n\n## Loading\n\n- \`docs/system/invariants.md\`\n\n${middle}## Posture\n\n- Never: guess.\n\n## Maintenance\n\nRecord decisions in \`docs/decisions/\`.\n`;
}
const BOOT_WITH_SECTION = bootProfileWith(`${RESUME_HEADING}\n\nRead Posture again.\n\n`);
const BOOT_WITHOUT_SECTION = bootProfileWith('');

/** The archives under `docs/governance/`. */
function importedIn(dir: string): string[] {
   const gov = path.join(dir, 'docs', 'governance');
   if (!fs.existsSync(gov)) return [];
   return fs
      .readdirSync(gov)
      .filter((f) => f.startsWith('imported-'))
      .sort();
}

/** An existing layer whose boot profile holds `boot` and whose one vendor entrypoint is `CLAUDE.md`. */
async function existingLayer(boot: string | Buffer, claude: string): Promise<string> {
   const dir = await adoptedBeforeEntrypoint(claude);
   fs.rmSync(path.join(dir, 'AGENTS.md'));
   fs.writeFileSync(path.join(dir, 'docs', 'boot-profile.md'), boot);
   return dir;
}

test('the redirect is one line naming the resuming section, byte for byte, from init, adopt and adopt --wire-adapters', async () => {
   assert.equal(FULL_POINTER.indexOf('\n'), FULL_POINTER.length - 1, 'one line, ending in one LF');
   const init = tmpdir();
   await initLayer({ dir: init, yes: true });
   assert.equal(readRel(init, 'AGENTS.md'), FULL_POINTER);

   const adopted = committedTree({ 'docs/README.md': '# Docs\n' });
   await adoptLayer({ dir: adopted, yes: true });
   assert.equal(readRel(adopted, 'AGENTS.md'), FULL_POINTER);

   const wired = committedTree({ 'CLAUDE.md': 'Team rules.\n' });
   await adoptLayer({ dir: wired, yes: true, wireAdapters: true });
   assert.equal(readRel(wired, 'CLAUDE.md'), FULL_POINTER);
   assert.equal(readRel(wired, 'AGENTS.md'), FULL_POINTER);
});

test('the scaffolded boot profile carries the resuming section directly after Loading, and the section adds no validate finding', async () => {
   const init = tmpdir();
   await initLayer({ dir: init, yes: true });
   const adopted = committedTree({ 'docs/README.md': '# Docs\n' });
   await adoptLayer({ dir: adopted, yes: true });
   for (const [shape, dir] of [
      ['init', init],
      ['adopt', adopted],
   ] as const) {
      const bootPath = path.join(dir, 'docs', 'boot-profile.md');
      const boot = fs.readFileSync(bootPath, 'utf8');
      const headings = boot.split('\n').filter((line) => line.startsWith('## '));
      const at = headings.indexOf(RESUME_HEADING);
      assert.ok(at > 0, `${shape}: the section is there:\n${boot}`);
      assert.deepEqual(headings.slice(at - 1, at + 2), ['## Loading', RESUME_HEADING, '## Posture'], shape);
      const section = boot.slice(boot.indexOf(RESUME_HEADING), boot.indexOf('\n## Posture'));
      assert.match(section, /narrower than a first start/, shape);
      assert.match(section, /Posture section/, shape);
      assert.match(section, /under Loading/, shape);
      assert.doesNotMatch(section, /<[A-Za-z]/, `${shape}: no angle-bracket placeholder`);
      assert.doesNotMatch(section, /docs\//, `${shape}: no path`);

      const seen = () =>
         [validateLayer(dir), validateLayer(dir, { content: true })].map((r) =>
            r.findings.map((f) => `${f.severity} ${f.rule} ${f.path ?? ''}`).sort(),
         );
      const withSection = seen();
      fs.writeFileSync(bootPath, boot.replace(section, ''));
      assert.deepEqual(seen(), withSection, `${shape}: the section adds no finding`);
   }
});

for (const [form, pointer] of [
   ['one-sentence', SHORT_POINTER],
   ['full', FULL_POINTER],
] as const) {
   test(`adopt: a CLAUDE.md that is the ${form} pointer to the chosen boot profile is left alone, with no archive and no draft`, async () => {
      for (const claude of [pointer, pointer.replace('\n', '\r\n')]) {
         const dir = committedTree({ 'CLAUDE.md': claude });
         const res = await adoptLayer({ dir, yes: true });
         assert.equal(res.manifest.bootProfilePath, 'docs/boot-profile.md');
         assert.deepEqual(res.migrated, []);
         assert.equal(res.draft, false);
         assert.deepEqual(importedIn(dir), []);
         assert.equal(readRel(dir, 'CLAUDE.md'), claude);
      }
   });
}

test('adopt --wire-adapters over the one-sentence pointer to the chosen boot profile rewrites it to the full one, with no archive', async () => {
   const dir = committedTree({ 'CLAUDE.md': SHORT_POINTER });
   const res = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.deepEqual(res.wired, ['CLAUDE.md']);
   assert.deepEqual(res.migrated, []);
   assert.equal(res.draft, false);
   assert.deepEqual(importedIn(dir), []);
   assert.equal(readRel(dir, 'CLAUDE.md'), FULL_POINTER);
   assert.deepEqual(
      res.plan.find((e) => e.rel === 'CLAUDE.md'),
      { rel: 'CLAUDE.md', status: 'overwrite', note: REWRITE_NOTE },
   );
});

test('adopt --wire-adapters on an existing layer whose boot profile has the resuming section rewrites the one-sentence pointer to the full one, with no archive', async () => {
   const dir = await existingLayer(BOOT_WITH_SECTION, SHORT_POINTER);
   const planned = await adoptLayer({ dir, yes: true, wireAdapters: true, dryRun: true });
   assert.deepEqual(
      planned.plan.find((e) => e.rel === 'CLAUDE.md'),
      { rel: 'CLAUDE.md', status: 'overwrite', note: REWRITE_NOTE },
   );

   const res = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.deepEqual(res.wired, ['CLAUDE.md']);
   assert.deepEqual(res.migrated, []);
   assert.deepEqual(importedIn(dir), []);
   assert.equal(readRel(dir, 'CLAUDE.md'), FULL_POINTER);
   assert.deepEqual(errorsOf(validateLayer(dir).findings), []);
});

test('adopt --wire-adapters on an existing layer whose boot profile lacks the resuming section keeps the one-sentence pointer and rewrites the full one to it, with no archive', async () => {
   const kept = await existingLayer(BOOT_WITHOUT_SECTION, SHORT_POINTER);
   const left = await adoptLayer({ dir: kept, yes: true, wireAdapters: true });
   assert.deepEqual(left.wired, []);
   assert.deepEqual(left.written, []);
   assert.equal(readRel(kept, 'CLAUDE.md'), SHORT_POINTER);

   const dir = await existingLayer(BOOT_WITHOUT_SECTION, FULL_POINTER);
   const res = await adoptLayer({ dir, yes: true, wireAdapters: true });
   assert.deepEqual(res.wired, ['CLAUDE.md']);
   assert.deepEqual(res.migrated, []);
   assert.deepEqual(importedIn(dir), []);
   assert.equal(readRel(dir, 'CLAUDE.md'), SHORT_POINTER);
   assert.deepEqual(
      res.plan.find((e) => e.rel === 'CLAUDE.md'),
      { rel: 'CLAUDE.md', status: 'overwrite', note: REWRITE_NOTE },
   );
});

test('adopt --wire-adapters reads the resuming heading line as the line grammars read a line', async (t) => {
   const BOM = String.fromCharCode(0xfeff);
   const NO_BREAK_SPACE = String.fromCharCode(0xa0);
   const ROWS: [string, string | Buffer, string][] = [
      ['the heading line', BOOT_WITH_SECTION, FULL_POINTER],
      [
         'a byte order mark, then the heading as the first line',
         `${BOM}${RESUME_HEADING}\n\nRead Posture again.\n`,
         FULL_POINTER,
      ],
      ['CRLF on every line', BOOT_WITH_SECTION.replace(/\n/g, '\r\n'), FULL_POINTER],
      ['a trailing space', bootProfileWith(`${RESUME_HEADING} \n\n`), FULL_POINTER],
      ['a trailing tab', bootProfileWith(`${RESUME_HEADING}\t\n\n`), FULL_POINTER],
      ['trailing spaces and tabs, then CRLF', bootProfileWith(`${RESUME_HEADING} \t \r\n\n`), FULL_POINTER],
      [
         'the heading line inside a fenced block',
         bootProfileWith(`\`\`\`text\n${RESUME_HEADING}\n\`\`\`\n\n`),
         FULL_POINTER,
      ],
      [
         'a byte that is not UTF-8 elsewhere in the file',
         Buffer.concat([Buffer.from(BOOT_WITH_SECTION), Buffer.from([0xff, 0x0a])]),
         FULL_POINTER,
      ],
      ['no such heading', BOOT_WITHOUT_SECTION, SHORT_POINTER],
      [
         'a byte order mark before the heading on a later line',
         bootProfileWith(`${BOM}${RESUME_HEADING}\n\n`),
         SHORT_POINTER,
      ],
      ['two byte order marks before the heading as the first line', `${BOM}${BOM}${RESUME_HEADING}\n`, SHORT_POINTER],
      ['an indent before the heading', bootProfileWith(` ${RESUME_HEADING}\n\n`), SHORT_POINTER],
      ['a third-level heading', bootProfileWith(`#${RESUME_HEADING}\n\n`), SHORT_POINTER],
      ['another case', bootProfileWith('## Resuming From A Summary\n\n'), SHORT_POINTER],
      ['more words after the title', bootProfileWith(`${RESUME_HEADING} again\n\n`), SHORT_POINTER],
      ['a no-break space after the title', bootProfileWith(`${RESUME_HEADING}${NO_BREAK_SPACE}\n\n`), SHORT_POINTER],
      ['a CR alone after the title, which ends no line', bootProfileWith(`${RESUME_HEADING}\rmore\n\n`), SHORT_POINTER],
      ['a space after the CR', bootProfileWith(`${RESUME_HEADING}\r \n\n`), SHORT_POINTER],
   ];
   for (const [label, boot, expected] of ROWS) {
      await t.test(label, async () => {
         const dir = await existingLayer(boot, SHORT_POINTER);
         await adoptLayer({ dir, yes: true, wireAdapters: true });
         assert.equal(readRel(dir, 'CLAUDE.md'), expected);
         assert.deepEqual(importedIn(dir), []);
      });
   }
});

test('adopt --wire-adapters: a boot profile that cannot be read calls for the one-sentence pointer, and the full one is rewritten to it with no archive', async (t) => {
   const outside = tmpdir();
   fs.writeFileSync(path.join(outside, 'boot-profile.md'), BOOT_WITH_SECTION);
   const ROWS: [string, (bootPath: string) => void][] = [
      ['nothing at the path', (p) => fs.rmSync(p)],
      [
         'a directory at the path',
         (p) => {
            fs.rmSync(p);
            fs.mkdirSync(p);
         },
      ],
      [
         'a link to a boot profile outside the repository',
         (p) => {
            fs.rmSync(p);
            fs.symlinkSync(path.join(outside, 'boot-profile.md'), p);
         },
      ],
   ];
   for (const [label, make] of ROWS) {
      await t.test(label, async () => {
         const dir = await existingLayer(BOOT_WITH_SECTION, FULL_POINTER);
         make(path.join(dir, 'docs', 'boot-profile.md'));
         const res = await adoptLayer({ dir, yes: true, wireAdapters: true });
         assert.deepEqual(res.migrated, []);
         assert.deepEqual(importedIn(dir), []);
         assert.equal(readRel(dir, 'CLAUDE.md'), SHORT_POINTER);
      });
   }
});

test('init keeping an existing boot profile writes the pointer that boot profile calls for', async () => {
   for (const [boot, expected] of [
      [BOOT_WITH_SECTION, FULL_POINTER],
      [BOOT_WITHOUT_SECTION, SHORT_POINTER],
   ] as const) {
      const dir = tmpdir();
      fs.mkdirSync(path.join(dir, 'docs'));
      fs.writeFileSync(path.join(dir, 'docs', 'boot-profile.md'), boot);
      const res = await initLayer({ dir, yes: true });
      assert.equal(res.plan.find((e) => e.rel === 'docs/boot-profile.md')?.status, 'skip-exists');
      assert.equal(readRel(dir, 'docs/boot-profile.md'), boot);
      assert.equal(readRel(dir, 'AGENTS.md'), expected);
   }
});

test("adopt --wire-adapters: a redirect to another boot file, in either form, and a team's own file are archived and converted with the conversion note", async () => {
   for (const claude of [SHORT_POINTER, FULL_POINTER, 'Team rules.\n']) {
      const dir = committedTree({ 'docs/boot-profile.md': OLDER_BOOT, 'CLAUDE.md': claude });
      const res = await adoptLayer({ dir, yes: true, wireAdapters: true });
      assert.equal(res.manifest.bootProfilePath, 'docs/leji-boot-profile.md');
      assert.deepEqual(res.migrated, ['CLAUDE.md'], claude);
      assert.deepEqual(importedIn(dir), ['imported-claude.md'], claude);
      assert.ok(readRel(dir, 'docs/governance/imported-claude.md').includes(claude.trim()), claude);
      assert.deepEqual(
         res.plan.find((e) => e.rel === 'CLAUDE.md'),
         { rel: 'CLAUDE.md', status: 'overwrite', note: CONVERT_NOTE },
         claude,
      );
      assert.ok(readRel(dir, 'CLAUDE.md').startsWith('Read ./docs/leji-boot-profile.md first. '), claude);
      assert.equal(readRel(dir, 'CLAUDE.md'), readRel(dir, 'AGENTS.md'), `${claude}: the run's own redirect`);
   }
});

test('a layer whose entrypoints hold the one-sentence pointer validates with the findings the full one gives', async () => {
   const dir = tmpdir();
   await initLayer({ dir, yes: true });
   execFileSync('git', ['init', '-q'], { cwd: dir });
   const seen = (pointer: string) => {
      for (const rel of ['AGENTS.md', 'CLAUDE.md']) fs.writeFileSync(path.join(dir, rel), pointer);
      return [validateLayer(dir), validateLayer(dir, { content: true })].map((r) => r.findings);
   };
   const full = seen(FULL_POINTER);
   assert.deepEqual(seen(SHORT_POINTER), full);
   assert.deepEqual(errorsOf(full[0]), []);
});
