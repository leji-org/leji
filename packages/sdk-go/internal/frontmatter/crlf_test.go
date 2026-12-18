// CRLF line endings. Mirrors the CRLF block in packages/sdk/test/frontmatter.test.ts:
// a Windows contributor or core.autocrlf=true authors every line with \r\n, and the
// block's last line must keep its whole terminator. Go already read these files
// correctly; these tests pin that, so the three SDKs cannot drift apart again.
package frontmatter_test

import (
	"reflect"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/frontmatter"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/schemas"
)

// crlf joins lines with CRLF terminators, the way a Windows editor writes a file.
func crlf(lines ...string) string {
	var b strings.Builder
	for _, line := range lines {
		b.WriteString(line)
		b.WriteString("\r\n")
	}
	return b.String()
}

// scanned is the scan result a profile's bytes produce, as scanFrontmatterArtifact builds it.
func scanned(relPath, text string) layer.ScannedProfile {
	fm := frontmatter.Parse(text)
	return layer.ScannedProfile{RelPath: relPath, Frontmatter: fm.Data, Keys: fm.Keys, Body: fm.Body}
}

func TestCRLFLastFieldKeepsNoTrailingCarriageReturn(t *testing.T) {
	fm := frontmatter.Parse(crlf("---", "id: reviewer", "role: reviewer", "---", "", "Body."))
	if fm.Error != "" {
		t.Fatalf("unexpected error: %q", fm.Error)
	}
	if role, ok := fm.Data["role"].(string); !ok || role != "reviewer" {
		t.Fatalf("role should be %q, got %#v", "reviewer", fm.Data["role"])
	}
	if fm.Body != "\r\nBody.\r\n" {
		t.Fatalf("body not preserved: %q", fm.Body)
	}
}

func TestCRLFInheritsLastKeyPassesSchemaAndResolves(t *testing.T) {
	base := scanned("docs/agents/core.md", crlf(
		"---", "id: core", "name: Core", "role: core",
		"requiredRead:", "  - docs/boot-profile.md",
		"mustAskWhen:", "  - always",
		"---", "", "# Core"))
	derived := scanned("docs/agents/reviewer.md", crlf(
		"---", "id: reviewer", "name: Reviewer", "role: reviewer", "inherits: core",
		"---", "", "# Reviewer"))
	if errs := schemas.SchemaErrors("agent-profile", derived.Frontmatter); len(errs) != 0 {
		t.Fatalf("a CRLF profile must carry no schema errors; got %v", errs)
	}
	resolved := layer.ResolveAgentProfile(derived, []layer.ScannedProfile{base, derived})
	if len(resolved.Findings) != 0 {
		t.Fatalf("expected the profile to resolve, got findings %v", resolved.Findings)
	}
	if got := strings.Join(resolved.SourceIDs, ","); got != "core,reviewer" {
		t.Fatalf("sourceIds should be [core reviewer], got %v", resolved.SourceIDs)
	}
}

func TestCRLFBlankLineBeforeClosingFenceParses(t *testing.T) {
	fm := frontmatter.Parse(crlf("---", "id: reviewer", "role: reviewer", "", "---", "", "Body."))
	if fm.Error != "" {
		t.Fatalf("unexpected error: %q", fm.Error)
	}
	if role, ok := fm.Data["role"].(string); !ok || role != "reviewer" {
		t.Fatalf("role should be %q, got %#v", "reviewer", fm.Data["role"])
	}
}

func TestCRLFDecisionRecordReportsSchemaDefectNotYAMLError(t *testing.T) {
	fm := frontmatter.Parse(crlf(
		"---", "id: crlf-record", "title: CRLF record", "date: 2026-07-28", "status: maybe",
		"", "---", "", "Body."))
	if fm.Error != "" {
		t.Fatalf("the YAML error must not mask the schema defect; got %q", fm.Error)
	}
	errs := schemas.SchemaErrors("decision-record", fm.Data)
	if len(errs) != 1 || !strings.HasPrefix(errs[0], "/status ") {
		t.Fatalf("expected the /status schema defect, got %v", errs)
	}
}

func TestLFDocumentsParseIdenticallyWithLFTerminators(t *testing.T) {
	fm := frontmatter.Parse("---\nid: reviewer\nrole: reviewer\n---\n\nBody.\n")
	if fm.Error != "" {
		t.Fatalf("unexpected error: %q", fm.Error)
	}
	if role, ok := fm.Data["role"].(string); !ok || role != "reviewer" {
		t.Fatalf("role should be %q, got %#v", "reviewer", fm.Data["role"])
	}
	if fm.Body != "\nBody.\n" {
		t.Fatalf("body not preserved: %q", fm.Body)
	}
}

// A carriage return with no line feed after it. The same table is in the TypeScript and
// Python suites. A line that ends in a carriage return alone ends no fence. The last
// row's title is each SDK's own: inside a double-quoted value, yaml.v3 reads a carriage
// return as a line break and folds it into a space, where the TypeScript SDK's library
// keeps it as a character.

// declared is six lines with no blank line between them, so no terminator pairs with a
// neighbour.
var declared = []string{"---", "id: declared", "title: Declared title", "---", "# Heading", "Text."}

// ended ends each of lines with ending, except the lines (counted from 1) that at names.
func ended(ending string, at map[int]string, lines []string) string {
	var b strings.Builder
	for i, line := range lines {
		b.WriteString(line)
		if end, ok := at[i+1]; ok {
			b.WriteString(end)
		} else {
			b.WriteString(ending)
		}
	}
	return b.String()
}

func TestALineEndingInACarriageReturnAloneEndsNoFence(t *testing.T) {
	loneCR := ended("\r", nil, declared)
	read := map[string]any{"id": "declared", "title": "Declared title"}
	const unterminated = "unterminated frontmatter block"
	quoted := []string{"---", "id: declared", "title: \"one\r  two\"", "---", "# Heading", "Text."}
	cases := []struct {
		name  string
		text  string
		data  map[string]any
		err   string
		body  string
		whole bool
	}{
		{name: "LF on every line", text: ended("\n", nil, declared), data: read},
		{name: "CRLF on every line", text: ended("\r\n", nil, declared), data: read},
		{name: "a carriage return alone on every line", text: loneCR, body: loneCR, whole: true},
		{name: "a carriage return alone on line 1, LF on the rest", text: ended("\n", map[int]string{1: "\r"}, declared)},
		{name: "a carriage return alone on line 4, LF on the rest", text: ended("\n", map[int]string{4: "\r"}, declared), err: unterminated},
		{name: "a carriage return alone on line 3, LF on the rest", text: ended("\n", map[int]string{3: "\r"}, declared), err: unterminated},
		{name: "CR CR LF on every line", text: ended("\r\r\n", nil, declared)},
		{
			name: "LF on every line, a carriage return alone inside a double-quoted value",
			text: ended("\n", nil, quoted),
			data: map[string]any{"id": "declared", "title": "one two"},
		},
	}
	for _, c := range cases {
		fm := frontmatter.Parse(c.text)
		if !reflect.DeepEqual(fm.Data, c.data) || fm.Error != c.err || (c.whole && fm.Body != c.body) {
			t.Errorf("%s: got data %#v, error %q, body %q", c.name, fm.Data, fm.Error, fm.Body)
		}
	}
}
