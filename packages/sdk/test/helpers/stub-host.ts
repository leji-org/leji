import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** The real `git`, linked into the stub PATH: the hook check asks it where hooks live. */
function gitBin(): string {
   return execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
}

/** Run `fn` with a PATH that holds these stubs and the real git, and nothing else, and an
 * empty HOME, so nothing it starts reaches a coding agent installed on this machine. The
 * default stub is a `claude` that answers at once that nothing is registered. */
export async function withStubHosts<T>(
   fn: (stubDir: string) => T | Promise<T>,
   stubs: Record<string, string> = { claude: 'exit 1' },
): Promise<T> {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-stub-hosts-'));
   const bin = path.join(dir, 'bin');
   const home = path.join(dir, 'home');
   fs.mkdirSync(bin);
   fs.mkdirSync(home);
   for (const [name, body] of Object.entries(stubs)) {
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
   }
   fs.symlinkSync(gitBin(), path.join(bin, 'git'));
   const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
   Object.assign(process.env, { PATH: bin, HOME: home });
   try {
      return await fn(bin);
   } finally {
      for (const [name, value] of Object.entries(saved)) {
         if (value === undefined) delete process.env[name];
         else process.env[name] = value;
      }
      fs.rmSync(dir, { recursive: true, force: true });
   }
}
