"""Mirrors repeated-member.test.ts. JSON lets an object name a member twice. ``json.loads``
keeps the name at the position where it first appears, with the value of its last
appearance, and every reader of a manifest reads that object. The other two SDKs carry
these cases as the same literals, so the three read one manifest from the same bytes."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import NamedTuple

import pytest
from helpers.copytree import copy_tree

from leji import load_manifest, validate_layer
from leji.manifest import bind_agent_in_manifest_text

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURE = REPO_ROOT / "fixtures" / "valid-minimal-core"


class Case(NamedTuple):
    """A manifest that names one member twice, and the same text with the earlier member
    taken out."""

    id: str
    what: str
    repeat: str
    last: str


# Every depth the typed Go manifest has, and its surrogate check's: the earlier member an
# object, a list of objects, a scalar, a list of strings, a map key, a value of another
# type, or a value holding an unpaired surrogate, which the text carries as its escape.
CASES = [
    Case(
        id="01",
        what="top-level `categories`, the last a subset",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "system": {"indexes": ["docs/context/system.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "categories": {"domain": {"indexes": ["docs/context/domain.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="02",
        what="a category named twice inside `categories`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/a.md", "docs/b.md"]}, "domain": {"indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="03",
        what="`indexes` twice inside one category",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/a.md", "docs/b.md"], "indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="04",
        what="top-level `machine`, the last a subset",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json", "changelogPath": "docs/context-changelog.json"}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="05",
        what="`indexPath` twice inside `machine`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/a.json", "indexPath": "docs/b.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/b.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="06",
        what="top-level `agents`, the last a subset",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md", "reviewer": "docs/agents/reviewer.md"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="07",
        what="one agent binding twice inside `agents`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/old.md", "core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="08",
        what="top-level `actors`, the last a subset",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}, "codex": {"roles": ["reviewer"], "commands": {"reviewer": "codex <prompt>"}}}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="09",
        what="one actor twice inside `actors`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer", "planner"], "commands": {"reviewer": "a <prompt>", "planner": "b <prompt>"}}, "claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="10",
        what="`commands` twice inside one actor",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "a <prompt>", "planner": "b <prompt>"}, "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="11",
        what="`roles` twice inside one actor",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer", "planner"], "roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="12",
        what="top-level `owners`, the last without `continuity`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}, "continuity": {"name": "Sam"}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="13",
        what="`primary` twice inside `owners`, the last without `contact`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Old", "contact": "old@example.com"}, "primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="14",
        what="`continuity` twice inside `owners`, the last without `contact`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}, "continuity": {"name": "Old", "contact": "old@example.com"}, "continuity": {"name": "Sam"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}, "continuity": {"name": "Sam"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="15",
        what="top-level `conformance`, the last without `claimedAt`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "governed", "claimedAt": "2026-06-10"}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="16",
        what="top-level `federation`, the last empty",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "federation": {}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="17",
        what="`mounts` twice inside `federation`, the last mount without `role` and `topics`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "role": "old role", "topics": ["billing"]}], "mounts": [{"name": "two", "source": "https://example.com/two", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "two", "source": "https://example.com/two", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="18",
        what="`mounts` twice inside `federation`, two mounts then one",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "role": "r1"}, {"name": "two", "source": "https://example.com/two", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "role": "r2"}], "mounts": [{"name": "three", "source": "https://example.com/three", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "three", "source": "https://example.com/three", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="19",
        what="`owner` twice inside one mount, the last without `contact`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Old", "contact": "old@example.com"}, "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="20",
        what="`pin` and `categories` twice inside one mount",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "0000000000000000000000000000000000000000", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "categories": ["domain", "system"], "categories": ["decisions"]}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "categories": ["decisions"]}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="21",
        what="top-level `vendorAdapters`, two entries then one",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md", "AGENTS.md"], "vendorAdapters": ["GEMINI.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["GEMINI.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="22",
        what="top-level `viewer`, the last a subset",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23901, "title": "Old", "mermaid": true}, "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="23",
        what="`theme` twice inside `viewer`, the last without `link`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "theme": {"primary": "#112233", "link": "#445566"}, "theme": {"primary": "#778899"}}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "theme": {"primary": "#778899"}}}',
    ),
    Case(
        id="24",
        what="`categoryEmojis` twice inside `viewer`, the last a subset",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "categoryEmojis": {"domain": "D", "system": "S"}, "categoryEmojis": {"domain": "X"}}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "categoryEmojis": {"domain": "X"}}}',
    ),
    Case(
        id="25",
        what="`pins` twice inside `viewer`, a labelled pin then a bare path",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": [{"path": "docs/a.md", "label": "A"}, "docs/b.md"], "pins": ["docs/c.md"]}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": ["docs/c.md"]}}',
    ),
    Case(
        id="26",
        what="`title` and `mermaid` twice inside `viewer`",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "title": "Old", "title": "New", "mermaid": true, "mermaid": false}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "title": "New", "mermaid": false}}',
    ),
    Case(
        id="27",
        what="top-level `name`",
        repeat='{"leji": "1.0", "name": "old-name", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="28",
        what="top-level `name`, the earlier one a number",
        repeat='{"leji": "1.0", "name": 5, "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="29",
        what="top-level `categories`, the earlier one an array",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": ["x"], "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="30",
        what="`label` twice inside one pin object",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": [{"path": "docs/a.md", "label": "Old", "label": "New"}]}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": [{"path": "docs/a.md", "label": "New"}]}}',
    ),
    Case(
        id="31",
        what="top-level `name`, the earlier one an unpaired surrogate",
        repeat='{"leji": "1.0", "name": "\\ud800", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="32",
        what="top-level `owners`, the earlier primary name an unpaired surrogate",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "\\ud800"}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="33",
        what="top-level `agents`, the earlier one binding a name that holds an unpaired surrogate",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"x\\ud800": "docs/agents/x.md"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
    Case(
        id="34",
        what="a category named twice inside `categories`, the earlier index an unpaired low surrogate",
        repeat='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["\\udc00"]}, "domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
        last='{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}',
    ),
]


def _layer_with(tmp_path: Path, name: str, text: str) -> str:
    layer = tmp_path / name
    layer.mkdir()
    (layer / "leji.json").write_text(text, encoding="utf-8")
    return str(layer)


def _before_owners(text: str, block: str) -> str:
    """The manifest text with ``block`` inserted before its ``owners`` member, written as
    text because a parsed object cannot hold one name twice."""
    edited = text.replace('  "owners"', block + '  "owners"', 1)
    assert edited != text, "the manifest has no owners member to insert before"
    return edited


def _fixture_copy(tmp_path: Path, name: str, block: str) -> Path:
    layer = tmp_path / name
    copy_tree(FIXTURE, layer)
    p = layer / "leji.json"
    p.write_text(_before_owners(p.read_text(encoding="utf-8"), block), encoding="utf-8")
    return layer


def test_a_manifest_that_repeats_a_member_name_loads_as_the_manifest_that_holds_the_last_member_alone(
    tmp_path: Path,
) -> None:
    for case in CASES:
        repeat = load_manifest(_layer_with(tmp_path, f"{case.id}-repeat", case.repeat))
        last = load_manifest(_layer_with(tmp_path, f"{case.id}-last", case.last))
        label = f"case {case.id}, {case.what}"
        assert repeat.findings == [], label
        assert repeat.manifest is not None, label
        assert repeat.manifest == last.manifest, label


def test_the_surrogate_check_still_refuses_what_the_parser_keeps(tmp_path: Path) -> None:
    blocks = [
        # The last of the two members holds the unpaired surrogate, so it is the one kept.
        '  "description": "ok",\n  "description": "\\ud800",\n',
        # Two names that a decoder replacing an unpaired surrogate with U+FFFD reads alike
        # are still two members, and the one holding the surrogate is kept.
        '  "x\\ud800": 1,\n  "x\\ufffd": 2,\n',
    ]
    for n, block in enumerate(blocks):
        load = load_manifest(str(_fixture_copy(tmp_path, f"layer-{n}", block)))
        assert load.manifest is None, block
        assert [f.rule for f in load.findings] == ["manifest-not-scalar"], block


def test_validate_reads_the_last_categories_member(tmp_path: Path) -> None:
    # The earlier member maps domain and decisions; the last maps domain alone, which is
    # not enough to claim any conformance level.
    layer = _fixture_copy(
        tmp_path,
        "layer",
        '  "categories": {\n    "domain": {\n      "indexes": [\n'
        '        "docs/context/domain.md"\n      ]\n    }\n  },\n',
    )
    # A layer outside a git repository also gets the git-required warning, so the copy is
    # made a repository of its own and the one finding left is the one this test is about.
    subprocess.run(["git", "init", "-q"], cwd=layer, check=True)
    findings = validate_layer(str(layer)).findings
    assert [(f.rule, f.severity, f.path, f.message) for f in findings] == [
        (
            "categories-minimum",
            "error",
            "leji.json",
            (
                "a layer must map at least domain or system, plus decisions, to claim any "
                "conformance level"
            ),
        )
    ]


def test_the_agent_binding_refuses_a_repeated_agents_member() -> None:
    fixture = (FIXTURE / "leji.json").read_text(encoding="utf-8")
    reviewer = '"reviewer": "docs/agents/reviewer.md"'
    core = '"core": "docs/agents/core.md"'

    def agents_twice(first: str, last: str) -> str:
        block = f'  "agents": {{\n    {first}\n  }},\n  "agents": {{\n    {last}\n  }},\n'
        return _before_owners(fixture, block)

    # Refused wherever the name is bound: in the earlier member, which no parser reads, or
    # in the last.
    for text in (agents_twice(reviewer, core), agents_twice(core, reviewer)):
        with pytest.raises(RuntimeError) as refusal:
            bind_agent_in_manifest_text(text, "reviewer", "docs/agents/reviewer.md")
        assert str(refusal.value) == (
            'leji.json: "agents" appears more than once; keep one and run leji agent again'
        )
