package manifest

// Mirrors packages/sdk/test/repeated-member.test.ts. JSON lets an object name a member
// twice. JSON.parse and json.loads keep the name at the position where it first appears,
// with the value of its last appearance, and every reader of a manifest reads that
// object. The other two SDKs carry these cases as the same literals, so the three read
// one manifest from the same bytes.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
)

// repeatedMemberCase is a manifest that names one member twice, and the same text with
// the earlier member taken out.
type repeatedMemberCase struct {
	id, what, repeat, last string
}

// Every depth the typed manifest has, and its surrogate check's: the earlier member an
// object, a list of objects, a scalar, a list of strings, a map key, a value of another
// type, or a value holding an unpaired surrogate, which the text carries as its escape.
var repeatedMemberCases = []repeatedMemberCase{
	{
		id:     "01",
		what:   "top-level `categories`, the last a subset",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "system": {"indexes": ["docs/context/system.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "categories": {"domain": {"indexes": ["docs/context/domain.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "02",
		what:   "a category named twice inside `categories`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/a.md", "docs/b.md"]}, "domain": {"indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "03",
		what:   "`indexes` twice inside one category",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/a.md", "docs/b.md"], "indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/c.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "04",
		what:   "top-level `machine`, the last a subset",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json", "changelogPath": "docs/context-changelog.json"}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "05",
		what:   "`indexPath` twice inside `machine`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/a.json", "indexPath": "docs/b.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/b.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "06",
		what:   "top-level `agents`, the last a subset",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md", "reviewer": "docs/agents/reviewer.md"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "07",
		what:   "one agent binding twice inside `agents`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/old.md", "core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "08",
		what:   "top-level `actors`, the last a subset",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}, "codex": {"roles": ["reviewer"], "commands": {"reviewer": "codex <prompt>"}}}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "09",
		what:   "one actor twice inside `actors`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer", "planner"], "commands": {"reviewer": "a <prompt>", "planner": "b <prompt>"}}, "claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "10",
		what:   "`commands` twice inside one actor",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "a <prompt>", "planner": "b <prompt>"}, "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "11",
		what:   "`roles` twice inside one actor",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer", "planner"], "roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "c <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "12",
		what:   "top-level `owners`, the last without `continuity`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}, "continuity": {"name": "Sam"}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "13",
		what:   "`primary` twice inside `owners`, the last without `contact`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Old", "contact": "old@example.com"}, "primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "14",
		what:   "`continuity` twice inside `owners`, the last without `contact`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}, "continuity": {"name": "Old", "contact": "old@example.com"}, "continuity": {"name": "Sam"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}, "continuity": {"name": "Sam"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "15",
		what:   "top-level `conformance`, the last without `claimedAt`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "governed", "claimedAt": "2026-06-10"}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "16",
		what:   "top-level `federation`, the last empty",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "federation": {}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "17",
		what:   "`mounts` twice inside `federation`, the last mount without `role` and `topics`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "role": "old role", "topics": ["billing"]}], "mounts": [{"name": "two", "source": "https://example.com/two", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "two", "source": "https://example.com/two", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "18",
		what:   "`mounts` twice inside `federation`, two mounts then one",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "role": "r1"}, {"name": "two", "source": "https://example.com/two", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "role": "r2"}], "mounts": [{"name": "three", "source": "https://example.com/three", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "three", "source": "https://example.com/three", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "19",
		what:   "`owner` twice inside one mount, the last without `contact`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Old", "contact": "old@example.com"}, "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "20",
		what:   "`pin` and `categories` twice inside one mount",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "0000000000000000000000000000000000000000", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "categories": ["domain", "system"], "categories": ["decisions"]}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}, "categories": ["decisions"]}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "21",
		what:   "top-level `vendorAdapters`, two entries then one",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md", "AGENTS.md"], "vendorAdapters": ["GEMINI.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["GEMINI.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "22",
		what:   "top-level `viewer`, the last a subset",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23901, "title": "Old", "mermaid": true}, "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "23",
		what:   "`theme` twice inside `viewer`, the last without `link`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "theme": {"primary": "#112233", "link": "#445566"}, "theme": {"primary": "#778899"}}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "theme": {"primary": "#778899"}}}`,
	},
	{
		id:     "24",
		what:   "`categoryEmojis` twice inside `viewer`, the last a subset",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "categoryEmojis": {"domain": "D", "system": "S"}, "categoryEmojis": {"domain": "X"}}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "categoryEmojis": {"domain": "X"}}}`,
	},
	{
		id:     "25",
		what:   "`pins` twice inside `viewer`, a labelled pin then a bare path",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": [{"path": "docs/a.md", "label": "A"}, "docs/b.md"], "pins": ["docs/c.md"]}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": ["docs/c.md"]}}`,
	},
	{
		id:     "26",
		what:   "`title` and `mermaid` twice inside `viewer`",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "title": "Old", "title": "New", "mermaid": true, "mermaid": false}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "title": "New", "mermaid": false}}`,
	},
	{
		id:     "27",
		what:   "top-level `name`",
		repeat: `{"leji": "1.0", "name": "old-name", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "28",
		what:   "top-level `name`, the earlier one a number",
		repeat: `{"leji": "1.0", "name": 5, "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "29",
		what:   "top-level `categories`, the earlier one an array",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": ["x"], "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "30",
		what:   "`label` twice inside one pin object",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": [{"path": "docs/a.md", "label": "Old", "label": "New"}]}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900, "pins": [{"path": "docs/a.md", "label": "New"}]}}`,
	},
	{
		id:     "31",
		what:   "top-level `name`, the earlier one an unpaired surrogate",
		repeat: `{"leji": "1.0", "name": "\ud800", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "32",
		what:   "top-level `owners`, the earlier primary name an unpaired surrogate",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "\ud800"}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "33",
		what:   "top-level `agents`, the earlier one binding a name that holds an unpaired surrogate",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"x\ud800": "docs/agents/x.md"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
	{
		id:     "34",
		what:   "a category named twice inside `categories`, the earlier index an unpaired low surrogate",
		repeat: `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["\udc00"]}, "domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
		last:   `{"leji": "1.0", "name": "demo", "rootPath": "docs/", "bootProfilePath": "docs/boot-profile.md", "categories": {"domain": {"indexes": ["docs/context/domain.md"]}, "decisions": {"indexes": ["docs/context/decisions.md"]}}, "machine": {"indexPath": "docs/context-index.json"}, "agents": {"core": "docs/agents/core.md"}, "actors": {"claude": {"roles": ["reviewer"], "commands": {"reviewer": "claude <prompt>"}}}, "owners": {"primary": {"name": "Ada"}}, "conformance": {"claimedLevel": "core"}, "federation": {"mounts": [{"name": "one", "source": "https://example.com/one", "pin": "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1", "owner": {"name": "Team"}}]}, "vendorAdapters": ["CLAUDE.md"], "viewer": {"port": 23900}}`,
	},
}

// minimalCoreManifest is fixtures/valid-minimal-core's manifest text.
func minimalCoreManifest(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(wd, "..", "..", "..", "..", "fixtures", "valid-minimal-core", Filename))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// beforeOwners is the manifest text with block inserted before its owners member,
// written as text because a decoded object cannot hold one name twice.
func beforeOwners(t *testing.T, text, block string) string {
	t.Helper()
	edited := strings.Replace(text, `  "owners"`, block+`  "owners"`, 1)
	if edited == text {
		t.Fatal("the manifest has no owners member to insert before")
	}
	return edited
}

func TestRepeatedMemberLoadsAsItsLastMember(t *testing.T) {
	for _, c := range repeatedMemberCases {
		t.Run(c.id, func(t *testing.T) {
			repeat := LoadManifest(writeManifest(t, c.repeat))
			last := LoadManifest(writeManifest(t, c.last))
			if len(repeat.Findings) != 0 || repeat.Manifest == nil {
				t.Fatalf("%s: no manifest, findings %+v", c.what, repeat.Findings)
			}
			if last.Manifest == nil || !reflect.DeepEqual(*repeat.Manifest, *last.Manifest) {
				t.Errorf("%s: the repeat manifest reads\n%+v\nwhere the last-only manifest reads\n%+v", c.what, *repeat.Manifest, last.Manifest)
			}
		})
	}
}

func TestRepeatedMemberScalarCheckReadsTheKeptMembers(t *testing.T) {
	for _, block := range []string{
		// The last of the two members holds the unpaired surrogate, so it is the one kept.
		"  \"description\": \"ok\",\n  \"description\": \"\\ud800\",\n",
		// Two names that a decoder replacing an unpaired surrogate with U+FFFD reads alike
		// are still two members, and the one holding the surrogate is kept.
		"  \"x\\ud800\": 1,\n  \"x\\ufffd\": 2,\n",
	} {
		load := LoadManifest(writeManifest(t, beforeOwners(t, minimalCoreManifest(t), block)))
		var rules []string
		for _, f := range load.Findings {
			rules = append(rules, f.Rule)
		}
		if load.Manifest != nil || !reflect.DeepEqual(rules, []string{"manifest-not-scalar"}) {
			t.Errorf("%q: manifest %v, rules %v; want no manifest and [manifest-not-scalar]", block, load.Manifest != nil, rules)
		}
	}
}

func TestRepeatedMemberAgentBindingReadsTheLastAgents(t *testing.T) {
	fixture := minimalCoreManifest(t)
	reviewer := `"reviewer": "docs/agents/reviewer.md"`
	core := `"core": "docs/agents/core.md"`
	agentsTwice := func(first, last string) string {
		return beforeOwners(t, fixture, "  \"agents\": {\n    "+first+"\n  },\n  \"agents\": {\n    "+last+"\n  },\n")
	}
	// Bound in the earlier member alone: the manifest a parser reads binds no reviewer.
	if _, changed, err := BindAgentInManifestText(agentsTwice(reviewer, core), "reviewer", "docs/agents/reviewer.md"); err != nil || !changed {
		t.Errorf("bound only in the earlier member: changed %v, err %v; want a change", changed, err)
	}
	// Bound in the last member: already bound, and the text comes back as given.
	later := agentsTwice(core, reviewer)
	if out, changed, err := BindAgentInManifestText(later, "reviewer", "docs/agents/reviewer.md"); err != nil || changed || out != later {
		t.Errorf("bound in the last member: changed %v, err %v, text unchanged %v; want no change", changed, err, out == later)
	}
}

// A number literal the typed manifest cannot hold is refused: a text that names no
// member twice reaches every decode as written.
func TestRepeatedMemberDecodeKeepsANumberAsWritten(t *testing.T) {
	fixture := minimalCoreManifest(t)
	if load := LoadManifest(writeManifest(t, beforeOwners(t, fixture, "  \"viewer\": {\"port\": 23900},\n"))); load.Manifest == nil {
		t.Errorf("port 23900: no manifest, findings %+v", load.Findings)
	}
	for _, port := range []string{"23900.0", "2.39e4"} {
		text := beforeOwners(t, fixture, "  \"viewer\": {\"port\": "+port+"},\n")
		var direct Manifest
		err := json.Unmarshal([]byte(text), &direct)
		if err == nil {
			t.Fatalf("port %s: the typed decode accepts it", port)
		}
		load := LoadManifest(writeManifest(t, text))
		want := []findings.Finding{findings.New("manifest-schema", findings.Error, "invalid JSON: "+err.Error(), Filename)}
		if load.Manifest != nil || !reflect.DeepEqual(load.Findings, want) {
			t.Errorf("port %s: findings %+v; want %+v", port, load.Findings, want)
		}
	}
}

func TestLastMemberText(t *testing.T) {
	// A text that is not one JSON value, or that names no member twice, comes back as
	// itself, so a decode of it fails, or succeeds, exactly as a decode of the text did.
	type agents struct {
		Agents map[string]json.RawMessage `json:"agents"`
	}
	for _, text := range []string{
		`{"agents": `,
		`{"agents": {}} x`,
		`not json`,
		``,
		`{"agents": []}`,
		`[1, 2]`,
		`{"agents": {"a": 1e999}}`,
		`{"viewer": {"port": 23900.0}, "agents": 5}`,
		"\U0000FEFF{}",
		"{\"a\": \"\\ud800\"}",
	} {
		kept := LastMemberText(text)
		if kept != text {
			t.Errorf("%q came back as %q", text, kept)
		}
		var direct, via agents
		if d, v := fmt.Sprint(json.Unmarshal([]byte(text), &direct)), fmt.Sprint(json.Unmarshal([]byte(kept), &via)); d != v {
			t.Errorf("%q: a decode of the text gives %s, of the kept text %s", text, d, v)
		}
	}

	// Each name once, at the position where it first appears, with its last value; a value
	// with no repeat under it is copied as written. A JSON escape in these texts is
	// written in an interpreted string, its backslash doubled.
	const smile = "\U0001F600"
	keeps := []struct{ text, kept string }{
		{`{"a": 1, "b": 2, "a": 3}`, `{"a":3,"b":2}`},
		{`{"a": {"x": 1, "y": 2}, "a": {"x": 3}}`, `{"a":{"x": 3}}`},
		{`{"c": {"d": {"i": [1]}, "s": {"i": [2]}, "d": {"i": [3]}}}`, `{"c":{"d":{"i": [3]},"s":{"i": [2]}}}`},
		{`[{"a": 1, "a": 2}, {"b": 1}]`, `[{"a":2},{"b": 1}]`},
		{"{\"a\": 1, \"\\u0061\": 2}", `{"a":2}`},
		{"{\"k\": {\"\\ud83d\\ude00\": 1, \"" + smile + "\": 2}}", "{\"k\":{\"\\ud83d\\ude00\":2}}"},
		{"{\"k\": {\"\\ud83d\\ude00\": 1, \"\\uD83D\\uDE00\": 2}}", "{\"k\":{\"\\ud83d\\ude00\":2}}"},
		{"{\"k\": {\"" + smile + "\": 1, \"" + smile + "\": 2}}", "{\"k\":{\"" + smile + "\":2}}"},
		{"{\"a\": \"\\ud800\", \"a\": \"ok\"}", `{"a":"ok"}`},
		{"{ \"a\" : 1 ,\n \"a\" : [ 1.50 , 2e3 , true , null ] }", `{"a":[ 1.50 , 2e3 , true , null ]}`},
		{`{"a": 1, "b": {"c": 2}}`, `{"a": 1, "b": {"c": 2}}`},
		// A name holding an unpaired surrogate is compared by its text, so it is never
		// merged with a name the decoder would turn into the same string.
		{"{\"x\\ud800\": 1, \"x\\ufffd\": 2}", "{\"x\\ud800\": 1, \"x\\ufffd\": 2}"},
		{"{\"x\\ud800\": 1, \"x\U0000FFFD\": 2}", "{\"x\\ud800\": 1, \"x\U0000FFFD\": 2}"},
		{"{\"x\\ud800\": 1, \"x\\udc00\": 2, \"x\\ud800\": 3}", "{\"x\\ud800\":3,\"x\\udc00\":2}"},
	}
	for _, c := range keeps {
		kept := LastMemberText(c.text)
		if kept != c.kept {
			t.Errorf("%q: kept %q; want %q", c.text, kept, c.kept)
		}
		// Wherever the scalar check passes the kept text, the generic decode of the text
		// as written holds the same members, so the schema check and every later check
		// read one manifest.
		if AllStringsScalar([]byte(kept)) {
			var written, held any
			_ = json.Unmarshal([]byte(c.text), &written)
			_ = json.Unmarshal([]byte(kept), &held)
			if !reflect.DeepEqual(written, held) {
				t.Errorf("%q: the generic decodes differ: %v and %v", c.text, written, held)
			}
		}
	}

	// The text is read once and written once, so a deep nest with one repeat at the
	// bottom comes back whole.
	const depth = 9000
	nest := strings.Repeat(`{"a": `, depth) + `{"b": 1, "b": 2}` + strings.Repeat(`}`, depth)
	if want := strings.Repeat(`{"a":`, depth) + `{"b":2}` + strings.Repeat(`}`, depth); LastMemberText(nest) != want {
		t.Errorf("a nest %d deep did not keep its last member", depth)
	}
}
