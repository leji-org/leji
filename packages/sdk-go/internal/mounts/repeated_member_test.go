package mounts_test

// A sibling's pinned leji.json that names a member twice is read as JSON.parse and
// json.loads read it: the scalar check judges the members a parser keeps, and the
// categories and agents the closure walks are the last member's, each name at the
// position where it first appears.

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// productContextSibling is the multi-repo example's sibling: its manifest text, and every
// other file it holds.
func productContextSibling(t *testing.T) (string, map[string]string) {
	t.Helper()
	root := filepath.Join(repoRoot(t), "examples", "multi-repo", "product-context")
	files := map[string]string{}
	var manifestText string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		if rel == "leji.json" {
			manifestText = string(raw)
		} else {
			files[filepath.ToSlash(rel)] = string(raw)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return manifestText, files
}

func TestMountsPinnedManifestReadsTheKeptMembers(t *testing.T) {
	const boot = "  \"bootProfilePath\": \"boot-profile.md\",\n"
	const categories = "  \"categories\": {\n    \"domain\": {\n      \"indexes\": [\n        \"context/domain.md\"\n      ]\n    },\n" +
		"    \"decisions\": {\n      \"indexes\": [\n        \"context/decisions.md\"\n      ]\n    }\n  },\n"
	afterBoot := func(block string) func(string) string {
		return func(text string) string { return strings.Replace(text, boot, boot+block, 1) }
	}
	cases := []struct {
		name   string
		edit   func(string) string
		status string
		detail string
	}{
		{
			name: "an earlier description holds an unpaired surrogate",
			edit: func(text string) string {
				return strings.Replace(text, `  "description": "Product-team`, "  \"description\": \"\\ud800\",\n  \"description\": \"Product-team", 1)
			},
			status: "hydrated",
		},
		{
			name:   "the last description holds an unpaired surrogate",
			edit:   afterBoot("  \"description\": \"\\ud800\",\n"),
			status: "error",
			detail: "the pinned leji.json contains a malformed string",
		},
		{
			name:   "categories twice, system only in the earlier object",
			edit:   afterBoot(`  "categories": {"domain": {"indexes": ["context/domain.md"]}, "system": {"indexes": ["context/domain.md"]}, "decisions": {"indexes": ["context/decisions.md"]}},` + "\n"),
			status: "hydrated",
		},
		{
			name:   "agents twice, reviewer only in the earlier object",
			edit:   afterBoot("  \"agents\": {\"reviewer\": \"agents/reviewer.md\"},\n  \"agents\": {},\n"),
			status: "hydrated",
		},
		{
			// decisions keeps its first position, before domain, so the closure reaches it first.
			name: "decisions twice around domain, each naming one missing file",
			edit: func(text string) string {
				return strings.Replace(text, categories, `  "categories": {"decisions": {"indexes": ["context/missing.md"]}, "domain": {"indexes": ["context/missing.md"]}, "decisions": {"indexes": ["context/missing.md"]}},`+"\n", 1)
			},
			detail: "closure-critical path missing at the pin: categories.decisions index context/missing.md",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			text, files := productContextSibling(t)
			edited := c.edit(text)
			if edited == text {
				t.Fatal("the edit changed nothing")
			}
			host, _, pin := customSibling(t, edited, files)
			outcome, _ := hydrateOne(t, host, pin)
			if c.status != "" && outcome.Status != c.status {
				t.Errorf("status %q (%s); want %q", outcome.Status, outcome.Detail, c.status)
			}
			if c.detail != "" && outcome.Detail != c.detail {
				t.Errorf("detail %q; want %q", outcome.Detail, c.detail)
			}
		})
	}
}
