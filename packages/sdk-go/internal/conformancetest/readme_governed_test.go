package conformancetest

// Go equivalents of readme-governed.test.ts: a directory entry whose directory holds
// only a README is not empty when the same index lists a README file under it, since
// that README's own file selector governs it. Each case edits a temp copy of a fixture
// layer; links are planted after the copy, so no copy helper ever meets a symlink.

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	statuscmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/status"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
)

const readmeDomainIndex = "docs/context/domain.md"

func readmeFixture(t *testing.T, name string) string {
	t.Helper()
	return copyTree(t, filepath.Join(repoRoot(t), "fixtures", name))
}

// readmeWriteIndex writes an index file holding one leji-index block that lists
// entries in order.
func readmeWriteIndex(t *testing.T, dir, rel, title string, entries []string) {
	t.Helper()
	var b strings.Builder
	b.WriteString("# " + title + "\n\n```leji-index\n")
	for _, e := range entries {
		b.WriteString("- path: " + e + "\n")
	}
	b.WriteString("```\n")
	writeFixtureFile(t, dir, rel, b.String())
}

func readmeFindingsOf(t *testing.T, dir, rule string) []findings.Finding {
	t.Helper()
	out := []findings.Finding{}
	for _, f := range validateLayer(t, dir, false).Findings {
		if f.Rule == rule {
			out = append(out, f)
		}
	}
	return out
}

func readmePaths(fs []findings.Finding) []string {
	out := []string{}
	for _, f := range fs {
		out = append(out, f.Path)
	}
	return out
}

func readmeSymlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func TestIndexEntryEmptyAReadmeGovernedByAnotherIndexDoesNotCount(t *testing.T) {
	dir := readmeFixture(t, "valid-minimal-core")
	containmentSetManifest(t, dir, func(m map[string]any) {
		m["categories"].(map[string]any)["domain"].(map[string]any)["indexes"] = []any{readmeDomainIndex, "docs/context/domain-2.md"}
	})
	writeFixtureFile(t, dir, "docs/domain/journeys/README.md", "# Journeys\n")
	readmeWriteIndex(t, dir, readmeDomainIndex, "Domain context", []string{"docs/domain/overview.md", "docs/domain/journeys/"})
	readmeWriteIndex(t, dir, "docs/context/domain-2.md", "Domain 2", []string{"docs/domain/journeys/README.md"})
	if got := readmePaths(readmeFindingsOf(t, dir, "index-entry-empty")); !reflect.DeepEqual(got, []string{readmeDomainIndex}) {
		t.Fatalf("index-entry-empty at %v, want [%s]", got, readmeDomainIndex)
	}
	// Governed by the other index, so it leaves the skipped report: the two rules differ in scope.
	if got := statusReport(t, dir, loadM(t, dir)).SkippedReadmes; len(got) != 0 {
		t.Fatalf("SkippedReadmes = %v, want none", got)
	}
}

func TestIndexEntryEmptyANestedReadmeListedBeforeItsDirectoryCounts(t *testing.T) {
	dir := readmeFixture(t, "valid-minimal-core")
	writeFixtureFile(t, dir, "docs/domain/lifecycle/a/README.md", "# A\n")
	readmeWriteIndex(t, dir, readmeDomainIndex, "Domain context", []string{"docs/domain/lifecycle/a/README.md", "docs/domain/lifecycle/"})
	if got := readmeFindingsOf(t, dir, "index-entry-empty"); len(got) != 0 {
		t.Fatalf("index-entry-empty = %v, want none", got)
	}
	a, ok := layer.ResolveCategoryAssignments(dir, loadM(t, dir), false).Assignments["docs/domain/lifecycle/a/README.md"]
	if !ok || a.Category != "domain" || a.Order != 0 {
		t.Fatalf("assignment = %+v (governed %v), want domain at order 0", a, ok)
	}
}

func TestIndexEntryEmptyTheReadmeGovernedFixtureKeepsAssignmentsShadowingAndSkippedReadmes(t *testing.T) {
	dir := readmeFixture(t, "valid-directory-entry-readme-governed")
	got := readmeFindingsOf(t, dir, "index-entry-empty")
	if len(got) != 1 || got[0].Severity != findings.Warning || got[0].Path != readmeDomainIndex {
		t.Fatalf("index-entry-empty = %v, want one warning at %s", got, readmeDomainIndex)
	}
	m := loadM(t, dir)
	report := statusReport(t, dir, m)
	if len(report.Shadowed) != 0 {
		t.Fatalf("Shadowed = %v, want none", report.Shadowed)
	}
	want := []statuscmd.ShadowedSelector{{IndexFile: readmeDomainIndex, Path: "docs/domain/specs/README.md"}}
	if !reflect.DeepEqual(report.SkippedReadmes, want) {
		t.Fatalf("SkippedReadmes = %v, want %v", report.SkippedReadmes, want)
	}
	if a, ok := layer.ResolveCategoryAssignments(dir, m, false).Assignments["docs/domain/journeys/README.md"]; !ok || a.Category != "domain" {
		t.Fatalf("docs/domain/journeys/README.md assignment = %+v (governed %v), want domain", a, ok)
	}
}

func TestIndexEntryEmptyAReadmeListedWithADotSegmentCountsAndIsNotReportedSkipped(t *testing.T) {
	dir := readmeFixture(t, "valid-minimal-core")
	writeFixtureFile(t, dir, "docs/domain/journeys/README.md", "# Journeys\n")
	readmeWriteIndex(t, dir, readmeDomainIndex, "Domain context", []string{
		"docs/domain/overview.md",
		"docs/domain/journeys/",
		"docs/domain/journeys/./README.md",
	})
	if got := readmeFindingsOf(t, dir, "index-entry-empty"); len(got) != 0 {
		t.Fatalf("index-entry-empty = %v, want none", got)
	}
	if got := readmeFindingsOf(t, dir, "index-file-parse"); len(got) != 0 {
		t.Fatalf("index-file-parse = %v, want none: the parser keeps the spelling", got)
	}
	m := loadM(t, dir)
	// The file entry governs the README under its authored spelling.
	if a, ok := layer.ResolveCategoryAssignments(dir, m, false).Assignments["docs/domain/journeys/./README.md"]; !ok || a.Category != "domain" {
		t.Fatalf("assignment = %+v (governed %v), want domain", a, ok)
	}
	// The walk reports the canonical spelling as skipped; the folded key meets it.
	if got := statusReport(t, dir, m).SkippedReadmes; len(got) != 0 {
		t.Fatalf("SkippedReadmes = %v, want none", got)
	}
}

func TestIndexEntryEmptyASymlinkedReadmeListedExplicitlyCounts(t *testing.T) {
	dir := readmeFixture(t, "valid-minimal-core")
	readmeSymlink(t, "../overview.md", filepath.Join(dir, "docs", "domain", "journeys", "README.md"))
	readmeWriteIndex(t, dir, readmeDomainIndex, "Domain context", []string{
		"docs/domain/overview.md",
		"docs/domain/journeys/",
		"docs/domain/journeys/README.md",
	})
	// The stat follows the contained link to a regular file.
	if got := readmeFindingsOf(t, dir, "index-entry-empty"); len(got) != 0 {
		t.Fatalf("index-entry-empty = %v, want none", got)
	}
	if got := readmeFindingsOf(t, dir, "index-entry-missing"); len(got) != 0 {
		t.Fatalf("index-entry-missing = %v, want none", got)
	}
	m := loadM(t, dir)
	// The file entry follows the link too.
	if a, ok := layer.ResolveCategoryAssignments(dir, m, false).Assignments["docs/domain/journeys/README.md"]; !ok || a.Category != "domain" {
		t.Fatalf("assignment = %+v (governed %v), want domain", a, ok)
	}
	// The walk never sees the link, which is why the decision cannot read the walk.
	if got := statusReport(t, dir, m).SkippedReadmes; len(got) != 0 {
		t.Fatalf("SkippedReadmes = %v, want none", got)
	}
}

func TestIndexEntryEmptyADirectoryNamedReadmeMdListedUnderTheEntryDoesNotCount(t *testing.T) {
	dir := readmeFixture(t, "valid-minimal-core")
	writeFixtureFile(t, dir, "docs/domain/journeys/README.md/.gitkeep", "")
	readmeWriteIndex(t, dir, readmeDomainIndex, "Domain context", []string{
		"docs/domain/overview.md",
		"docs/domain/journeys/",
		"docs/domain/journeys/README.md",
	})
	n := 0
	for _, f := range readmeFindingsOf(t, dir, "index-entry-empty") {
		if f.Path == readmeDomainIndex && f.Message == `directory entry "docs/domain/journeys/" contains no markdown` {
			n++
		}
	}
	// The listed path is a directory, so nothing is governed under the parent.
	if n != 1 {
		t.Fatalf("parent index-entry-empty count = %d, want 1", n)
	}
}

func TestIndexEntryEmptyAListedReadmeWhoseLinkEscapesTheRootDoesNotCount(t *testing.T) {
	dir := readmeFixture(t, "valid-minimal-core")
	outside := filepath.Join(filepath.Dir(dir), "outside-readme.md")
	if err := os.WriteFile(outside, []byte("# Outside\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "docs", "domain", "journeys", "README.md")
	rel, err := filepath.Rel(filepath.Dir(link), outside)
	if err != nil {
		t.Fatal(err)
	}
	readmeSymlink(t, rel, link)
	readmeWriteIndex(t, dir, readmeDomainIndex, "Domain context", []string{"docs/domain/journeys/", "docs/domain/journeys/README.md"})
	if got := readmePaths(readmeFindingsOf(t, dir, "index-entry-empty")); !reflect.DeepEqual(got, []string{readmeDomainIndex}) {
		t.Fatalf("index-entry-empty at %v, want [%s]", got, readmeDomainIndex)
	}
	n := 0
	for _, f := range readmeFindingsOf(t, dir, "index-entry-missing") {
		if f.Path == readmeDomainIndex && strings.Contains(f.Message, "escapes the layer root") {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("escape findings at %s = %d, want 1", readmeDomainIndex, n)
	}
}

func TestIndexEntryEmptyAListedReadmeItsOwnEntryDoesNotAcceptDoesNotCount(t *testing.T) {
	// Each spelling folds to an existing README, but its own file entry tests the authored
	// path for the case-sensitive `.md` suffix and refuses it, so nothing governs the README.
	// The file is created under the listed name, which a case-insensitive volume needs.
	for _, c := range []struct{ file, listed string }{
		{"docs/domain/journeys/README.md", "docs/domain/journeys/README.md/."},
		{"docs/domain/journeys/README.MD", "docs/domain/journeys/README.MD"},
	} {
		dir := readmeFixture(t, "valid-minimal-core")
		writeFixtureFile(t, dir, c.file, "# Journeys\n")
		readmeWriteIndex(t, dir, readmeDomainIndex, "Domain context", []string{"docs/domain/overview.md", "docs/domain/journeys/", c.listed})
		empty := readmeFindingsOf(t, dir, "index-entry-empty")
		if len(empty) != 1 || empty[0].Path != readmeDomainIndex || empty[0].Message != `directory entry "docs/domain/journeys/" contains no markdown` {
			t.Fatalf("%s: index-entry-empty = %v, want one at %s for docs/domain/journeys/", c.listed, empty, readmeDomainIndex)
		}
		notMd := readmeFindingsOf(t, dir, "index-entry-not-markdown")
		if len(notMd) != 1 || notMd[0].Path != readmeDomainIndex || notMd[0].Message != "entry \""+c.listed+"\" is not a markdown file" {
			t.Fatalf("%s: index-entry-not-markdown = %v, want one at %s for the README entry", c.listed, notMd, readmeDomainIndex)
		}
	}
}
