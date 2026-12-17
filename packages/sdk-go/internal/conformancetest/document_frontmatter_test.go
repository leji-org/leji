package conformancetest

// Go equivalents of document-frontmatter.test.ts: a governed document whose
// frontmatter block the reader refuses is an error at the document, with the reader's
// own message. A file another frontmatter rule already reads (a bound profile, a
// decision record) keeps that rule's one finding. Each case edits a temp copy of the
// minimal layer, whose domain and decisions indexes each hold one directory entry.

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/frontmatter"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
)

const (
	dfmCase           = "docs/domain/case.md"
	dfmDomainIndex    = "docs/context/domain.md"
	dfmDecisionsIndex = "docs/context/decisions.md"
	dfmUnterminated   = "unterminated frontmatter block"
	dfmNotAMapping    = "frontmatter is not a YAML mapping"
)

func dfmLayer(t *testing.T) string {
	t.Helper()
	return copyTree(t, filepath.Join(repoRoot(t), "fixtures", "valid-minimal-core"))
}

// dfmAddEntry adds entry as the last entry of the index file at indexRel.
func dfmAddEntry(t *testing.T, dir, indexRel, entry string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(indexRel)))
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	if !strings.HasSuffix(text, "\n```\n") {
		t.Fatalf("the index block of %s does not end the file", indexRel)
	}
	writeFixtureFile(t, dir, indexRel, strings.TrimSuffix(text, "```\n")+"- path: "+entry+"\n```\n")
}

func dfmBind(t *testing.T, dir, rel string) {
	t.Helper()
	patchManifest(t, dir, func(m map[string]any) {
		m["agents"] = map[string]any{"reviewer": rel}
	})
}

type dfmFinding struct{ Rule, Severity, Message string }

// dfmAt is each finding at rel as its rule, severity and message.
func dfmAt(fs []findings.Finding, rel string) []dfmFinding {
	out := []dfmFinding{}
	for _, f := range fs {
		if f.Path == rel {
			out = append(out, dfmFinding{f.Rule, string(f.Severity), f.Message})
		}
	}
	return out
}

// dfmDoc is a block holding lines, followed by a heading and a line of prose.
func dfmDoc(lines ...string) string {
	all := append([]string{"---"}, lines...)
	return strings.Join(append(all, "---", "", "# Case", "", "Text.", ""), "\n")
}

// dfmCopies is a flow sequence of count copies of item.
func dfmCopies(count int, item string) string {
	return "[" + strings.Join(slices.Repeat([]string{item}, count), ", ") + "]"
}

// dfmOpen is a file with an `id`, a second key and no closing fence.
func dfmOpen(id string) string {
	return "---\nid: " + id + "\nname: " + id + "\n\n# " + id + "\n"
}

var dfmOpenBlock = strings.Join([]string{"---", "id: case", "summary: An open block.", "", "# Case", "", "Text.", ""}, "\n")

// Each shape counted as not parsing, and its message. library marks a message that is
// the YAML library's own, which differs by SDK as it does on a profile.
var dfmRefused = []struct {
	label, text, message string
	library              bool
}{
	{"an opening fence with no closing one", dfmOpenBlock, dfmUnterminated, false},
	{"an opening fence with no closing one, CRLF", strings.ReplaceAll(dfmOpenBlock, "\n", "\r\n"), dfmUnterminated, false},
	{"a horizontal rule, a heading and prose, and no second rule", "---\n# Case\n\nProse.\n", dfmUnterminated, false},
	{"a block holding plain words", dfmDoc("just some words"), dfmNotAMapping, false},
	{"a block holding a sequence", dfmDoc("- one", "- two"), dfmNotAMapping, false},
	{"a block with nothing between the fences", dfmDoc(), dfmNotAMapping, false},
	{"a block holding a comment only", dfmDoc("# a comment"), dfmNotAMapping, false},
	{"a horizontal rule, a line of prose, a second rule", "---\nA line of prose.\n---\n\nText.\n", dfmNotAMapping, false},
	{"a horizontal rule, a heading, a second rule", "---\n# Case\n---\n\nText.\n", dfmNotAMapping, false},
	{"an unclosed flow sequence", dfmDoc("id: case", "summary: [unclosed"), "", true},
	{"a list item indented by a tab", dfmDoc("id: case", "owners:", "\t- Jo"), "", true},
	{"a colon in an unquoted title", dfmDoc("id: case", "title: Notes: part two"), "", true},
	{"an unclosed quote", dfmDoc("id: case", "summary: \"unclosed"), "", true},
	{"a key given twice", dfmDoc("id: case", "id: again"), "invalid YAML: duplicate key: id", false},
	{
		"a character YAML does not allow",
		dfmDoc("id: case", "summary: a\u0001b"),
		"invalid YAML: the frontmatter holds U+0001, a character YAML does not allow", false,
	},
	{"a sequence used as a key", dfmDoc("[a, b]: c"), "invalid YAML: a sequence or a mapping is used as a mapping key", false},
	{"a mapping used as a key", dfmDoc("? {a: b}", ": c"), "invalid YAML: a sequence or a mapping is used as a mapping key", false},
	{"an alias to a node containing it", dfmDoc("kind: &a [*a]"), "invalid YAML: an alias refers to a node that contains it", false},
	{
		"a block nested 101 levels",
		dfmDoc("kind: " + strings.Repeat("[", 100) + "x" + strings.Repeat("]", 100)),
		"invalid YAML: the frontmatter nests more than 100 levels", false,
	},
	{
		"aliases that bring in 1,000,001 values",
		dfmDoc("a0: &a0 x", "a: &a "+dfmCopies(9999, "x"), "b: ["+strings.Join(slices.Repeat([]string{"*a"}, 100), ", ")+", *a0]"),
		"invalid YAML: the aliases bring in more than 1000000 values", false,
	},
}

func TestDocumentFrontmatterABlockThatDoesNotParseIsAnError(t *testing.T) {
	for _, row := range dfmRefused {
		t.Run(row.label, func(t *testing.T) {
			dir := dfmLayer(t)
			writeFixtureFile(t, dir, dfmCase, row.text)
			message := row.message
			if row.library {
				message = frontmatter.Parse(row.text).Error
				if !strings.HasPrefix(message, "invalid YAML: ") {
					t.Fatalf("the reader's own error is not a YAML error: %q", message)
				}
			}
			got := dfmAt(validateLayer(t, dir, false).Findings, dfmCase)
			want := []dfmFinding{{"document-frontmatter", "error", message}}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("findings at %s: got %v, want %v", dfmCase, got, want)
			}
		})
	}
}

// Shapes the reader reads, or sees no block in.
var dfmRead = []struct{ label, text string }{
	{"a block that parses", dfmDoc("id: case", "summary: A parsed block.")},
	{"a block that parses, CRLF", strings.ReplaceAll(dfmDoc("id: case", "summary: A parsed block."), "\n", "\r\n")},
	{"no block", "# Case\n\nText.\n"},
	{"an opening fence followed by a space", "--- \nid: case\n---\n\n# Case\n"},
	{"a byte order mark before the fence", "\ufeff---\nid: case\n---\n\n# Case\n"},
	{"a blank first line", "\n---\nid: case\n---\n\n# Case\n"},
}

func TestDocumentFrontmatterABlockThatParsesOrNoBlockIsReportedAsBefore(t *testing.T) {
	untouched := validateLayer(t, dfmLayer(t), false).Findings
	for _, row := range dfmRead {
		t.Run(row.label, func(t *testing.T) {
			dir := dfmLayer(t)
			writeFixtureFile(t, dir, dfmCase, row.text)
			fs := validateLayer(t, dir, false).Findings
			if got := dfmAt(fs, dfmCase); len(got) != 0 {
				t.Fatalf("findings at %s: got %v, want none", dfmCase, got)
			}
			for _, f := range fs {
				if f.Rule == "document-frontmatter" {
					t.Fatalf("unexpected document-frontmatter finding: %+v", f)
				}
			}
			if !reflect.DeepEqual(fs, untouched) {
				t.Fatalf("findings: got %+v, want the untouched copy's %+v", fs, untouched)
			}
		})
	}
}

// Each setup, and the rules of the findings at each path it names.
var dfmOneFinding = []struct {
	label    string
	setup    func(t *testing.T, dir string)
	expected map[string][]string
}{
	{
		"(i) a decision record the decisions directory entry selects",
		func(t *testing.T, dir string) {
			writeFixtureFile(t, dir, "docs/decisions/0002-broken.md", dfmOpen("0002-broken"))
		},
		map[string][]string{"docs/decisions/0002-broken.md": {"decision-frontmatter"}},
	},
	{
		"(ii) a file in the records directory that the domain category wins",
		func(t *testing.T, dir string) {
			writeFixtureFile(t, dir, "docs/decisions/0002-broken.md", dfmOpen("0002-broken"))
			dfmAddEntry(t, dir, dfmDomainIndex, "docs/decisions/0002-broken.md")
		},
		map[string][]string{"docs/decisions/0002-broken.md": {"decision-frontmatter"}},
	},
	{
		"(iii) a README the decisions index names by a file entry",
		func(t *testing.T, dir string) {
			writeFixtureFile(t, dir, "docs/decisions/README.md", dfmOpen("decisions-readme"))
			dfmAddEntry(t, dir, dfmDecisionsIndex, "docs/decisions/README.md")
		},
		map[string][]string{"docs/decisions/README.md": {"document-frontmatter"}},
	},
	{
		"(iv) a bound profile in a governed directory",
		func(t *testing.T, dir string) {
			writeFixtureFile(t, dir, "docs/domain/reviewer.md", dfmOpen("reviewer"))
			dfmBind(t, dir, "docs/domain/reviewer.md")
		},
		map[string][]string{"docs/domain/reviewer.md": {"profile-frontmatter"}},
	},
	{
		"(v) a bound profile in a governed directory, bound under another spelling",
		func(t *testing.T, dir string) {
			writeFixtureFile(t, dir, "docs/domain/reviewer.md", dfmOpen("reviewer"))
			dfmBind(t, dir, "docs/./domain/reviewer.md")
		},
		map[string][]string{"docs/./domain/reviewer.md": {"profile-frontmatter"}, "docs/domain/reviewer.md": {}},
	},
	{
		"(vi) a document an index names under two spellings, reported at the one that sorts first",
		func(t *testing.T, dir string) {
			writeFixtureFile(t, dir, dfmCase, dfmOpen("case"))
			dfmAddEntry(t, dir, dfmDomainIndex, "docs/./domain/case.md")
		},
		map[string][]string{"docs/./domain/case.md": {"document-frontmatter"}, dfmCase: {}},
	},
}

func TestDocumentFrontmatterAFileAnotherFrontmatterRuleReadsKeepsItsOwnFinding(t *testing.T) {
	for _, row := range dfmOneFinding {
		t.Run(row.label, func(t *testing.T) {
			dir := dfmLayer(t)
			row.setup(t, dir)
			fs := validateLayer(t, dir, false).Findings
			for rel, rules := range row.expected {
				got := []string{}
				for _, f := range dfmAt(fs, rel) {
					got = append(got, f.Rule)
				}
				if !reflect.DeepEqual(got, rules) {
					t.Errorf("%s: got %v, want %v", rel, got, rules)
				}
			}
			for _, f := range fs {
				if _, named := row.expected[f.Path]; f.Rule == "document-frontmatter" && !named {
					t.Errorf("unexpected document-frontmatter finding: %+v", f)
				}
			}
		})
	}
}

func TestDocumentFrontmatterTheScanCarriesTheReadersErrorAndTheIndexIsWrittenAsBefore(t *testing.T) {
	dir := dfmLayer(t)
	writeFixtureFile(t, dir, "docs/domain/open.md", dfmOpen("declared-open"))
	writeFixtureFile(t, dir, "docs/domain/parsed.md", dfmDoc("id: parsed", "summary: A parsed block."))
	writeFixtureFile(t, dir, "docs/domain/plain.md", "# Plain\n\nText.\n")
	m := loadM(t, dir)

	t.Run("the scan's document carries the reader's error, and the scan reports nothing more", func(t *testing.T) {
		scan := layer.ScanCategories(dir, m)
		carried := map[string]string{}
		for _, d := range scan.Docs {
			if strings.HasPrefix(d.RelPath, "docs/domain/") && d.RelPath != "docs/domain/overview.md" {
				carried[d.RelPath] = d.FrontmatterError
			}
		}
		want := map[string]string{
			"docs/domain/open.md":   dfmUnterminated,
			"docs/domain/parsed.md": "",
			"docs/domain/plain.md":  "",
		}
		if !reflect.DeepEqual(carried, want) {
			t.Fatalf("carried errors: got %q, want %q", carried, want)
		}
		if len(scan.Findings) != 0 {
			t.Fatalf("scan findings: got %+v, want none", scan.Findings)
		}
	})

	t.Run("the index is written, and the document keeps its file name as its id", func(t *testing.T) {
		result := mustWriteIndex(t, dir, m)
		for _, f := range result.Findings {
			if f.Severity == findings.Error {
				t.Fatalf("unexpected error finding: %+v", f)
			}
		}
		if result.Index == nil {
			t.Fatal("no index was generated")
		}
		id := ""
		for _, e := range result.Index.Entries {
			if e.Path == "docs/domain/open.md" {
				id = e.ID
			}
		}
		if id != "open" {
			t.Fatalf("the entry's id: got %q, want %q", id, "open")
		}
		if _, err := os.Stat(filepath.Join(dir, "docs", "context-index.json")); err != nil {
			t.Fatalf("the index was not written: %v", err)
		}
	})
}
