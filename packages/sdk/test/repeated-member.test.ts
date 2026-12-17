import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadManifest, validateLayer } from '../dist/index.js';
import { bindAgentInManifestText } from '../dist/lib/manifest.js';
import { copyTree } from './helpers/copytree.ts';

// JSON lets an object name a member twice. JSON.parse keeps the name at the position where
// it first appears, with the value of its last appearance, and every reader of a manifest
// reads that object. The other two SDKs carry these cases as the same literals, so the
// three read one manifest from the same bytes.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const temps: string[] = [];

function tmpdir(): string {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-repeated-member-'));
   temps.push(dir);
   return dir;
}

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** A manifest that names one member twice, and the same text with the earlier member taken out. */
interface Case {
   id: string;
   what: string;
   repeat: string;
   last: string;
}

// Every depth the typed Go manifest has, and its surrogate check's: the earlier member an
// object, a list of objects, a scalar, a list of strings, a map key, a value of another
// type, or a value holding an unpaired surrogate, which the text carries as its escape.
const CASES: Case[] = [
   {
      id: '01',
      what: 'top-level `categories`, the last a subset',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "system": {"indexes": ["docs/context/system.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "categories": {"domain": {"indexes": ["docs/context/domain.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '02',
      what: 'a category named twice inside `categories`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/a.md", "docs/b.md"]}, "domain": {"indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '03',
      what: '`indexes` twice inside one category',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/a.md", "docs/b.md"], "indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '04',
      what: 'top-level `machine`, the last a subset',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json", "changelogPath": "docs/context-changelog.json"}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '05',
      what: '`indexPath` twice inside `machine`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/a.json", "indexPath": "docs/b.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/b.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '06',
      what: 'top-level `agents`, the last a subset',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md", "reviewer": "docs/agents/reviewer.md"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '07',
      what: 'one agent binding twice inside `agents`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/old.md", "core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '08',
      what: 'top-level `actors`, the last a subset',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}, "codex": {"roles": ["reviewer"], "commands": {"reviewer": "codex <prompt>"}}}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '09',
      what: 'one actor twice inside `actors`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer", "planner"], "commands": {"reviewer": "a <prompt>", "planner": "b <prompt>"}}, "claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '10',
      what: '`commands` twice inside one actor',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "a <prompt>", "planner": "b <prompt>"}, "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '11',
      what: '`roles` twice inside one actor',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer", "planner"], "roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '12',
      what: 'top-level `owners`, the last without `continuity`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}, "continuity": {"name": "Sam"}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '13',
      what: '`primary` twice inside `owners`, the last without `contact`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Old", "contact": "old@example.com"}, "primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '14',
      what: '`continuity` twice inside `owners`, the last without `contact`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}, "continuity": {"name": "Old", "contact": "old@example.com"}, "continuity": {"name": "Sam"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}, "continuity": {"name": "Sam"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '15',
      what: 'top-level `conformance`, the last without `claimedAt`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "governed", "claimedAt": "2026-06-10"}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '16',
      what: 'top-level `federation`, the last empty',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "federation": {}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '17',
      what: '`mounts` twice inside `federation`, the last mount without `role` and `topics`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "role": "old role", "topics": ["billing"]}], "mounts": [{"name": "two", "source": "https://example.com/two", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "two", "source": "https://example.com/two", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '18',
      what: '`mounts` twice inside `federation`, two mounts then one',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "role": "r1"}, {"name": "two", "source": "https://example.com/two", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "role": "r2"}], "mounts": [{"name": "three", "source": "https://example.com/three", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "three", "source": "https://example.com/three", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '19',
      what: '`owner` twice inside one mount, the last without `contact`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Old", "contact": "old@example.com"}, "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '20',
      what: '`pin` and `categories` twice inside one mount',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "0000000000000000000000000000000000000000", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "categories": ["domain", "system"], "categories": ["decisions"]}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "categories": ["decisions"]}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '21',
      what: 'top-level `vendorAdapters`, two entries then one',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md", "AGENTS.md"], "vendorAdapters": ["GEMINI.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["GEMINI.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '22',
      what: 'top-level `viewer`, the last a subset',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23901, "title": "Old", "mermaid": true}, "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '23',
      what: '`theme` twice inside `viewer`, the last without `link`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "theme": {"primary": "#112233", "link": "#445566"}, "theme": {"primary": "#778899"}}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "theme": {"primary": "#778899"}}}',
   },
   {
      id: '24',
      what: '`categoryEmojis` twice inside `viewer`, the last a subset',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "categoryEmojis": {"domain": "D", "system": "S"}, "categoryEmojis": {"domain": "X"}}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "categoryEmojis": {"domain": "X"}}}',
   },
   {
      id: '25',
      what: '`pins` twice inside `viewer`, a labelled pin then a bare path',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": [{"path": "docs/a.md", "label": "A"}, "docs/b.md"], "pins": ["docs/c.md"]}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": ["docs/c.md"]}}',
   },
   {
      id: '26',
      what: '`title` and `mermaid` twice inside `viewer`',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "title": "Old", "title": "New", "mermaid": true, "mermaid": false}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "title": "New", "mermaid": false}}',
   },
   {
      id: '27',
      what: 'top-level `name`',
      repeat:
         '{"leji": "1.0", "name": "old-name", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '28',
      what: 'top-level `name`, the earlier one a number',
      repeat:
         '{"leji": "1.0", "name": 5, "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '29',
      what: 'top-level `categories`, the earlier one an array',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": ["x"], "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '30',
      what: '`label` twice inside one pin object',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": [{"path": "docs/a.md", "label": "Old", "label": "New"}]}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": [{"path": "docs/a.md", "label": "New"}]}}',
   },
   {
      id: '31',
      what: 'top-level `name`, the earlier one an unpaired surrogate',
      repeat:
         '{"leji": "1.0", "name": "\\ud800", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '32',
      what: 'top-level `owners`, the earlier primary name an unpaired surrogate',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "\\ud800"}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '33',
      what: 'top-level `agents`, the earlier one binding a name that holds an unpaired surrogate',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"x\\ud800": "docs/agents/x.md"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
   {
      id: '34',
      what: 'a category named twice inside `categories`, the earlier index an unpaired low surrogate',
      repeat:
         '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["\\udc00"]}, "domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
      last: '{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
   },
];

function layerWith(text: string): string {
   const dir = tmpdir();
   fs.writeFileSync(path.join(dir, 'leji.json'), text);
   return dir;
}

function fixtureCopy(): string {
   const dir = tmpdir();
   copyTree(path.join(repoRoot, 'fixtures', 'valid-minimal-core'), dir);
   return dir;
}

/** The manifest text with `block` inserted before its `owners` member, written as text
 * because a parsed object cannot hold one name twice. */
function beforeOwners(text: string, block: string): string {
   const edited = text.replace('  "owners"', block + '  "owners"');
   assert.notEqual(edited, text, 'the manifest has no owners member to insert before');
   return edited;
}

function editManifest(dir: string, block: string): void {
   const p = path.join(dir, 'leji.json');
   fs.writeFileSync(p, beforeOwners(fs.readFileSync(p, 'utf8'), block));
}

test('a manifest that repeats a member name loads as the manifest that holds the last member alone', () => {
   for (const c of CASES) {
      const repeat = loadManifest(layerWith(c.repeat));
      const last = loadManifest(layerWith(c.last));
      assert.deepEqual(repeat.findings, [], `case ${c.id}, ${c.what}`);
      assert.notEqual(repeat.manifest, null, `case ${c.id}, ${c.what}`);
      assert.deepEqual(repeat.manifest, last.manifest, `case ${c.id}, ${c.what}`);
   }
});

test('the surrogate check still refuses what the parser keeps', () => {
   const blocks = [
      // The last of the two members holds the unpaired surrogate, so it is the one kept.
      '  "description": "ok",\n  "description": "\\ud800",\n',
      // Two names that a decoder replacing an unpaired surrogate with U+FFFD reads alike are
      // still two members, and the one holding the surrogate is kept.
      '  "x\\ud800": 1,\n  "x\\ufffd": 2,\n',
   ];
   for (const block of blocks) {
      const dir = fixtureCopy();
      editManifest(dir, block);
      const load = loadManifest(dir);
      assert.equal(load.manifest, null, block);
      assert.deepEqual(
         load.findings.map((f) => f.rule),
         ['manifest-not-scalar'],
         block,
      );
   }
});

test('validate reads the last categories member', () => {
   const dir = fixtureCopy();
   // A layer outside a git repository also gets the git-required warning, so the copy is
   // made a repository of its own and the one finding left is the one this test is about.
   execFileSync('git', ['init', '-q'], { cwd: dir });
   // The earlier member maps domain and decisions; the last maps domain alone, which is
   // not enough to claim any conformance level.
   editManifest(
      dir,
      '  "categories": {\n    "domain": {\n      "indexes": [\n        "docs/context/domain.md"\n      ]\n    }\n  },\n',
   );
   assert.deepEqual(validateLayer(dir).findings, [
      {
         rule: 'categories-minimum',
         severity: 'error',
         path: 'leji.json',
         message: 'a layer must map at least domain or system, plus decisions, to claim any conformance level',
      },
   ]);
});

test('the agent binding reads the last agents member', () => {
   const fixture = fs.readFileSync(path.join(repoRoot, 'fixtures', 'valid-minimal-core', 'leji.json'), 'utf8');
   const reviewer = '"reviewer": "docs/agents/reviewer.md"';
   const core = '"core": "docs/agents/core.md"';
   const agentsTwice = (first: string, last: string): string =>
      beforeOwners(fixture, `  "agents": {\n    ${first}\n  },\n  "agents": {\n    ${last}\n  },\n`);
   // Bound in the earlier member alone: the manifest a parser reads binds no reviewer.
   const earlier = agentsTwice(reviewer, core);
   assert.equal(bindAgentInManifestText(earlier, 'reviewer', 'docs/agents/reviewer.md').changed, true);
   // Bound in the last member: already bound, and the text comes back as given.
   const later = agentsTwice(core, reviewer);
   assert.deepEqual(bindAgentInManifestText(later, 'reviewer', 'docs/agents/reviewer.md'), {
      text: later,
      changed: false,
   });
});
