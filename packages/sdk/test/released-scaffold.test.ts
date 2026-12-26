import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { copyTree } from './helpers/copytree.ts';
import { initRepository } from './helpers/seeds.ts';

// A layer scaffolded by a released CLI keeps reading as it did for that release. The
// layers under fixtures/scaffold-1.5.3/ were written by the published 1.5.3, and
// recorded.json holds what that same CLI printed over each of them.

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(pkgRoot, 'dist', 'cli.js');
const family = path.resolve(pkgRoot, '..', '..', 'fixtures', 'scaffold-1.5.3');

interface Recorded {
   exit: number;
   stdout: string;
   stderr: string;
}
const record = fs.readFileSync(path.join(family, 'recorded.json'));
const recorded = JSON.parse(record.toString('utf8')) as {
   layers: Record<string, { output: Record<string, Recorded> }>;
   files: [string, string][];
};
const LAYERS = ['init', 'init-solo', 'adopt'];

const sha256 = (bytes: Buffer): string => 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');

/** Every file at or under `rel`, with its hash. Nothing is left out: git holds no empty
 * directory and these layers have no link, so either one is a change and fails here. */
function filesAt(rel: string): [string, string][] {
   const abs = path.join(family, rel);
   const stat = fs.lstatSync(abs);
   if (stat.isDirectory()) {
      const names = fs.readdirSync(abs).sort();
      assert.ok(names.length > 0, `${rel} is an empty directory`);
      return names.flatMap((name) => filesAt(`${rel}/${name}`));
   }
   assert.ok(stat.isFile(), `${rel} is not a regular file`);
   return [[rel, sha256(fs.readFileSync(abs))]];
}

// The three SDKs read the same files, so this suite alone checks them.
test('the layers written by 1.5.3 are the recorded files, byte for byte', () => {
   assert.deepEqual(LAYERS.flatMap(filesAt), recorded.files);
});

test('the record made with 1.5.3 is unchanged', () => {
   assert.equal(sha256(record), 'sha256:9ee82ab2145ae0b699196b0c3761b528038bf7d6ab4eed2c6e388ec7ad0a30f7');
});

for (const layer of LAYERS) {
   test(`a layer written by 1.5.3 (${layer}) validates and checks as 1.5.3 printed`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-released-scaffold-'));
      try {
         copyTree(path.join(family, layer), dir);
         fs.renameSync(path.join(dir, '.leji-seed'), path.join(dir, '.leji'));
         fs.renameSync(path.join(dir, '.leji', 'gitignore'), path.join(dir, '.leji', '.gitignore'));
         initRepository(dir);
         for (const command of ['validate --json', 'index --check']) {
            const res = spawnSync(process.execPath, [cli, ...command.split(' '), '--root', dir], { encoding: 'utf8' });
            assert.deepEqual(
               { exit: res.status, stdout: res.stdout, stderr: res.stderr },
               recorded.layers[layer].output[command],
               `leji ${command}`,
            );
         }
      } finally {
         fs.rmSync(dir, { recursive: true, force: true });
      }
   });
}
