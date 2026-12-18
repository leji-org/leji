// The fixture copy's promise: a `.leji` build left in the source tree stays out of
// every copy the runner prepares, and everything else in the tree arrives.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { copyLayer } from '../run.mjs';

test('copyLayer leaves out the .leji build and copies the rest of the tree', (t) => {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leji-e2e-copy-')));
   t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
   const src = path.join(dir, 'src');
   const dest = path.join(dir, 'dest');
   fs.mkdirSync(path.join(src, '.leji/viewer'), { recursive: true });
   fs.writeFileSync(path.join(src, '.leji/viewer/x'), 'stale build\n');
   fs.mkdirSync(path.join(src, 'docs'), { recursive: true });
   fs.writeFileSync(path.join(src, 'leji.json'), '{}\n');
   fs.writeFileSync(path.join(src, 'docs/overview.md'), '# Overview\n');

   copyLayer(src, dest);

   assert.equal(fs.existsSync(path.join(dest, '.leji')), false, "the copy carries the source tree's .leji");
   assert.equal(fs.readFileSync(path.join(dest, 'leji.json'), 'utf8'), '{}\n');
   assert.equal(fs.readFileSync(path.join(dest, 'docs/overview.md'), 'utf8'), '# Overview\n');
});
