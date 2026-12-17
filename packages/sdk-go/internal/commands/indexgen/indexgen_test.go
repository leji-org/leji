package indexgen

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Join(wd, "..", "..", "..", "..", "..")
}

func copyExample(t *testing.T) string {
	t.Helper()
	src := filepath.Join(repoRoot(t), "examples", "monorepo")
	dir := t.TempDir()
	if err := os.CopyFS(dir, withoutLeji{os.DirFS(src)}); err != nil {
		t.Fatalf("copy example: %v", err)
	}
	return dir
}

// withoutLeji hides every entry named .leji. A local `leji view` leaves its
// gitignored viewer build in the working tree, and a test copy that carried it would
// change what the export, viewer, and conformance tests see.
type withoutLeji struct{ fs.FS }

func (f withoutLeji) ReadDir(name string) ([]fs.DirEntry, error) {
	entries, err := fs.ReadDir(f.FS, name)
	return slices.DeleteFunc(entries, func(e fs.DirEntry) bool { return e.Name() == ".leji" }), err
}

// ReadLink and Lstat pass through, so a symlink in the source copies as a symlink.
func (f withoutLeji) ReadLink(name string) (string, error)   { return fs.ReadLink(f.FS, name) }
func (f withoutLeji) Lstat(name string) (fs.FileInfo, error) { return fs.Lstat(f.FS, name) }

func loadManifest(t *testing.T, dir string) *manifest.Manifest {
	t.Helper()
	res := manifest.LoadManifest(dir)
	if res.Manifest == nil {
		t.Fatalf("load manifest: %v", res.Findings)
	}
	return res.Manifest
}

func TestGenerateIndexStableIDs(t *testing.T) {
	dir := copyExample(t)
	m := loadManifest(t, dir)
	res := generateIndex(t, dir, m)
	if res.Index == nil {
		t.Fatalf("generate produced no index: %v", res.Findings)
	}
	for _, f := range res.Findings {
		if f.Severity == "error" {
			t.Fatalf("unexpected error finding: %+v", f)
		}
	}
	if len(res.Index.Entries) == 0 {
		t.Fatal("expected category entries")
	}
	// IDs are lowercase-hyphen and unique; regenerating yields the same ids.
	seen := map[string]bool{}
	for _, e := range res.Index.Entries {
		if seen[e.ID] {
			t.Fatalf("duplicate id %q", e.ID)
		}
		seen[e.ID] = true
		if e.ID == "" || strings.ToLower(e.ID) != e.ID {
			t.Fatalf("id not lowercase-hyphen: %q", e.ID)
		}
	}
	// generatedAt is intentionally not stable, so compare entries only.
	second := generateIndex(t, dir, m)
	if len(second.Index.Entries) != len(res.Index.Entries) {
		t.Fatal("entry count changed across regenerations")
	}
	for i := range res.Index.Entries {
		a, b := res.Index.Entries[i], second.Index.Entries[i]
		if a.ID != b.ID || a.Path != b.Path || a.ContentHash != b.ContentHash {
			t.Fatalf("entry %d not stable: %+v vs %+v", i, a, b)
		}
	}
}

func TestCheckIndexFreshThenStale(t *testing.T) {
	dir := copyExample(t)
	m := loadManifest(t, dir)

	// The committed example ships a current index: CheckIndex is fresh.
	res := checkIndex(t, dir, m)
	if res.Stale == nil || *res.Stale {
		t.Fatalf("committed example should be fresh: stale=%v findings=%v", res.Stale, res.Findings)
	}
	for _, f := range res.Findings {
		if f.Severity == "error" {
			t.Fatalf("fresh check should have no error findings: %+v", f)
		}
	}

	// Add a new category doc without regenerating the index: now stale.
	newDoc := filepath.Join(dir, "docs", "domain", "newterm.md")
	if err := os.WriteFile(newDoc, []byte("---\nsummary: A new term.\n---\n\n# New Term\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res = checkIndex(t, dir, m)
	if res.Stale == nil || !*res.Stale {
		t.Fatalf("adding an unindexed doc should be stale: %+v", res)
	}
	found := false
	for _, f := range res.Findings {
		if f.Rule == "index-stale" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected index-stale finding, got %+v", res.Findings)
	}
}

// Line endings and the stored index. Every document below is written and read as
// bytes, so a carriage return, or a byte that is not UTF-8, is written and compared as
// itself.
const (
	glossaryRel = "docs/domain/glossary.md"
	// glossaryHash is the hash the example's committed index holds for its glossary,
	// written from LF.
	glossaryHash    = "sha256:22d9bcc4fe0ce860"
	glossarySummary = "What invoice, credit note, and settlement mean at Acme."
	storedIndexRel  = "docs/context-index.json"
)

// storedHashOf is a stored content hash's form: sha256: and the first sixteen hex
// digits of SHA-256 over b.
func storedHashOf(b []byte) string {
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])[:16]
}

func exampleDir(t *testing.T) string {
	return filepath.Join(repoRoot(t), "examples", "monorepo")
}

func readDoc(t *testing.T, dir, rel string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func writeDoc(t *testing.T, dir, rel string, b []byte) {
	t.Helper()
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func withCRLF(b []byte) []byte { return bytes.ReplaceAll(b, []byte("\n"), []byte("\r\n")) }

func readStoredIndex(t *testing.T, dir string) map[string]any {
	t.Helper()
	var index map[string]any
	if err := json.Unmarshal(readDoc(t, dir, storedIndexRel), &index); err != nil {
		t.Fatal(err)
	}
	return index
}

func writeStoredIndex(t *testing.T, dir string, index map[string]any) {
	t.Helper()
	b, err := json.MarshalIndent(index, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	writeDoc(t, dir, storedIndexRel, append(b, '\n'))
}

// governedWithCRLF rewrites every governed document with CRLF, as a checkout that
// converts line endings hands it back, while the stored index stays as it was written.
func governedWithCRLF(t *testing.T, dir string) {
	t.Helper()
	for _, e := range storedEntries(readStoredIndex(t, dir)) {
		rel := e["path"].(string)
		writeDoc(t, dir, rel, withCRLF(readDoc(t, dir, rel)))
	}
}

// asEarlierReleaseWrote writes a stored index with each entry's hash taken over its
// document's bytes exactly as they now stand, every other field as stored, as earlier
// releases wrote it.
func asEarlierReleaseWrote(t *testing.T, dir string) {
	t.Helper()
	index := readStoredIndex(t, dir)
	for _, e := range storedEntries(index) {
		e["contentHash"] = storedHashOf(readDoc(t, dir, e["path"].(string)))
	}
	writeStoredIndex(t, dir, index)
}

// errorLines gives each error finding as "rule path: message".
func errorLines(list []findings.Finding) []string {
	out := []string{}
	for _, f := range list {
		if f.Severity == findings.Error {
			out = append(out, fmt.Sprintf("%s %s: %s", f.Rule, f.Path, f.Message))
		}
	}
	return out
}

// storedFields is each stored entry's id, path, hash and summary, sorted by path.
func storedFields(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	for _, e := range storedEntries(readStoredIndex(t, dir)) {
		out = append(out, fmt.Sprintf("%v %v %v %v", e["path"], e["id"], e["contentHash"], e["summary"]))
	}
	sort.Strings(out)
	return out
}

func TestIndexADocumentsContentHashReadsEachCRLFAsLFAndNoOtherByte(t *testing.T) {
	g := readDoc(t, exampleDir(t), glossaryRel)
	// The phrase is in one body line, once, so the carriage return put into it lands
	// inside a line and nowhere else.
	if n := bytes.Count(g, []byte("Immutable once sent")); n != 1 {
		t.Fatalf("the phrase occurs %d times", n)
	}
	firstLF := bytes.IndexByte(g, '\n')
	lastLF := bytes.LastIndexByte(g, '\n')
	cat := func(parts ...[]byte) []byte { return bytes.Join(parts, nil) }
	loneCR := bytes.Replace(g, []byte("Immutable once sent"), []byte("Immutable\r once sent"), 1)
	trailingCR := cat(g[:lastLF], []byte("\r"), g[lastLF+1:])
	rows := []struct {
		label        string
		data         []byte
		want         string
		notTheLFHash bool
	}{
		{"an LF document", g, glossaryHash, false},
		{"every LF as CRLF", withCRLF(g), glossaryHash, false},
		{"only the first LF as CRLF", cat(g[:firstLF], []byte("\r"), g[firstLF:]), glossaryHash, false},
		{"every LF but the first as CRLF", cat(g[:firstLF+1], withCRLF(g[firstLF+1:])), glossaryHash, false},
		{"a carriage return inside a line is hashed as it is", loneCR, storedHashOf(loneCR), true},
		{"a carriage return in place of the last LF is hashed as it is", trailingCR, storedHashOf(trailingCR), true},
		{
			"CR CR LF loses only the carriage return before the LF",
			bytes.ReplaceAll(g, []byte("\n"), []byte("\r\r\n")), storedHashOf(withCRLF(g)), true,
		},
		{
			"bytes that are not UTF-8 are read by the same rule",
			cat(withCRLF(g), []byte("\xff\xfe\r\n")), storedHashOf(cat(g, []byte("\xff\xfe\n"))), false,
		},
	}
	for _, row := range rows {
		t.Run(row.label, func(t *testing.T) {
			dir := copyExample(t)
			writeDoc(t, dir, glossaryRel, row.data)
			res := generateIndex(t, dir, loadManifest(t, dir))
			got := ""
			for _, e := range res.Index.Entries {
				if e.Path == glossaryRel {
					got = e.ContentHash
				}
			}
			if got != row.want {
				t.Fatalf("content hash %q, want %q", got, row.want)
			}
			if row.notTheLFHash && got == glossaryHash {
				t.Fatalf("content hash %q is the LF document's", got)
			}
		})
	}
}

func TestIndexCheckAndValidateGovernedDocumentsWithCRLFAreCurrentAgainstAnIndexWrittenFromLF(t *testing.T) {
	committed := storedFields(t, exampleDir(t))

	// The validate half of this row is in the validate package, which imports this one.
	t.Run("every governed document with CRLF, the committed index", func(t *testing.T) {
		dir := copyExample(t)
		governedWithCRLF(t, dir)
		res := checkIndex(t, dir, loadManifest(t, dir))
		if res.Stale == nil || *res.Stale {
			t.Fatalf("stale=%v findings=%v", res.Stale, res.Findings)
		}
		if errs := errorLines(res.Findings); len(errs) > 0 {
			t.Fatalf("error findings: %v", errs)
		}
	})

	t.Run("the same documents, the stored index as an earlier release wrote it", func(t *testing.T) {
		dir := copyExample(t)
		governedWithCRLF(t, dir)
		asEarlierReleaseWrote(t, dir)
		res := checkIndex(t, dir, loadManifest(t, dir))
		if res.Stale == nil || !*res.Stale {
			t.Fatalf("stale=%v, want stale", res.Stale)
		}
		var stale []string
		for _, f := range res.Findings {
			if f.Rule == "index-stale" {
				stale = append(stale, f.Message)
			}
		}
		if len(stale) != 1 || !strings.HasSuffix(stale[0], "(entry content drifted); run `leji index`") {
			t.Fatalf("index-stale findings: %q", stale)
		}
	})

	t.Run("then the index written again", func(t *testing.T) {
		dir := copyExample(t)
		governedWithCRLF(t, dir)
		asEarlierReleaseWrote(t, dir)
		m := loadManifest(t, dir)
		written, err := WriteIndex(dir, m)
		if err != nil {
			t.Fatal(err)
		}
		if errs := errorLines(written.Findings); len(errs) > 0 {
			t.Fatalf("error findings: %v", errs)
		}
		if res := checkIndex(t, dir, m); res.Stale == nil || *res.Stale {
			t.Fatalf("stale=%v findings=%v", res.Stale, res.Findings)
		}
		if got := storedFields(t, dir); !slices.Equal(got, committed) {
			t.Fatalf("stored entries\n%q\nwant the committed index's\n%q", got, committed)
		}
	})

	t.Run("one document with CRLF in an earlier release's index, then CR CR LF in place of each CR LF", func(t *testing.T) {
		dir := copyExample(t)
		writeDoc(t, dir, glossaryRel, withCRLF(readDoc(t, dir, glossaryRel)))
		asEarlierReleaseWrote(t, dir)
		before := storedFields(t, dir)
		writeDoc(t, dir, glossaryRel, bytes.ReplaceAll(readDoc(t, dir, glossaryRel), []byte("\r\n"), []byte("\r\r\n")))
		m := loadManifest(t, dir)
		if res := checkIndex(t, dir, m); res.Stale == nil || *res.Stale {
			t.Fatalf("stale=%v findings=%v", res.Stale, res.Findings)
		}
		if _, err := WriteIndex(dir, m); err != nil {
			t.Fatal(err)
		}
		if got := storedFields(t, dir); !slices.Equal(got, before) {
			t.Fatalf("stored entries\n%q\nwant\n%q", got, before)
		}
	})
}

func TestIndexAMovedDocumentKeepsItsIDWhenItsContentIsUnchangedLineEndingsAsideAndTheMoveIsUnambiguous(t *testing.T) {
	type step func(t *testing.T, dir string)
	steps := func(all ...step) step {
		return func(t *testing.T, dir string) {
			for _, s := range all {
				s(t, dir)
			}
		}
	}
	domain := func(name string) string { return "docs/domain/" + name }
	system := func(name string) string { return "docs/system/" + name }
	add := func(rel string, data []byte) step {
		return func(t *testing.T, dir string) { writeDoc(t, dir, rel, data) }
	}
	rewrite := func(rel string, edit func([]byte) []byte) step {
		return func(t *testing.T, dir string) { writeDoc(t, dir, rel, edit(readDoc(t, dir, rel))) }
	}
	mv := func(from, to string) step {
		return func(t *testing.T, dir string) {
			dst := filepath.Join(dir, filepath.FromSlash(to))
			if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(filepath.Join(dir, filepath.FromSlash(from)), dst); err != nil {
				t.Fatal(err)
			}
		}
	}
	cp := func(from, to string) step {
		return func(t *testing.T, dir string) { writeDoc(t, dir, to, readDoc(t, dir, from)) }
	}
	rm := func(rel string) step {
		return func(t *testing.T, dir string) {
			if err := os.Remove(filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
				t.Fatal(err)
			}
		}
	}
	indexed := func(t *testing.T, dir string) {
		res, err := WriteIndex(dir, loadManifest(t, dir))
		if err != nil {
			t.Fatal(err)
		}
		if errs := errorLines(res.Findings); len(errs) > 0 {
			t.Fatalf("indexing before the change: %v", errs)
		}
	}
	storedSummary := func(rel, summary string) step {
		return func(t *testing.T, dir string) {
			index := readStoredIndex(t, dir)
			for _, e := range storedEntries(index) {
				if e["path"] == rel {
					e["summary"] = summary
				}
			}
			writeStoredIndex(t, dir, index)
		}
	}
	governedWithLF := func(t *testing.T, dir string) {
		for _, e := range storedEntries(readStoredIndex(t, dir)) {
			rel := e["path"].(string)
			writeDoc(t, dir, rel, bytes.ReplaceAll(readDoc(t, dir, rel), []byte("\r\n"), []byte("\n")))
		}
	}
	// The glossary's frontmatter holds only its summary, so the stored entry is left the
	// one place that summary is kept.
	summaryBlock := regexp.MustCompile(`^---\nsummary: [^\n]*\n---\n\n`)
	glossaryWithoutSummary := func(frontmatterID bool) step {
		return func(t *testing.T, dir string) {
			data := readDoc(t, dir, glossaryRel)
			repl := []byte{}
			if frontmatterID {
				repl = []byte("---\nid: glossary\n---\n\n")
			}
			out := summaryBlock.ReplaceAll(data, repl)
			if bytes.Equal(out, data) {
				t.Fatal("the glossary's frontmatter is not its summary alone")
			}
			writeDoc(t, dir, glossaryRel, out)
		}
	}
	text := []byte("# Same text\n\nOne line.\n")
	textCRLF := withCRLF(text)
	textCRCRLF := bytes.ReplaceAll(text, []byte("\n"), []byte("\r\r\n"))
	textMixed := bytes.Replace(text, []byte("\n"), []byte("\r\n"), 1)
	other := []byte("# Other text\n")
	kept := []byte("# Kept text\n\nA document kept at its own path.\n")
	const held = "Held in the index only."
	terms := domain("terms.md")
	alpha, beta, gamma, delta := domain("alpha.md"), domain("beta.md"), domain("gamma.md"), domain("delta.md")
	twins := steps(add(alpha, text), add(beta, text), indexed)
	crlfTwinEarlier := steps(add(alpha, text), add(beta, textCRLF), indexed, asEarlierReleaseWrote)
	crlfTwinIndexed := steps(add(alpha, text), add(beta, textCRLF), indexed)
	anyLineEnding := regexp.MustCompile(`\r?\n`)
	none := []string{}

	// A nil vanished or errors is not asserted; an empty one asserts there are none.
	rows := []struct {
		label     string
		before    step
		change    step
		ids       map[string]string
		summaries map[string]string
		// vanished is the ids the id-vanished warnings name, sorted.
		vanished []string
		// errors is each error finding as "rule path: message".
		errors []string
	}{
		{
			label:    "an LF document renamed, the committed index",
			change:   mv(glossaryRel, terms),
			ids:      map[string]string{terms: "glossary"},
			vanished: none,
		},
		{
			label:    "a CRLF document renamed, the committed index written from LF",
			before:   governedWithCRLF,
			change:   mv(glossaryRel, terms),
			ids:      map[string]string{terms: "glossary"},
			vanished: none,
		},
		{
			label:     "a CRLF document renamed, an earlier release's index of it",
			before:    steps(governedWithCRLF, asEarlierReleaseWrote),
			change:    mv(glossaryRel, terms),
			ids:       map[string]string{terms: "glossary"},
			summaries: map[string]string{terms: glossarySummary},
			vanished:  none,
		},
		{
			label:    "an earlier release's index of CRLF documents met on an LF checkout",
			before:   steps(governedWithCRLF, asEarlierReleaseWrote, governedWithLF),
			change:   mv(glossaryRel, terms),
			ids:      map[string]string{terms: "terms"},
			vanished: []string{"glossary"},
		},
		{
			label:     "a summary held only in the stored index is carried",
			before:    steps(glossaryWithoutSummary(false), governedWithCRLF, asEarlierReleaseWrote),
			change:    mv(glossaryRel, terms),
			ids:       map[string]string{terms: "glossary"},
			summaries: map[string]string{terms: glossarySummary},
		},
		{
			label:     "a summary held only in the stored index is carried beside a frontmatter id",
			before:    steps(glossaryWithoutSummary(true), governedWithCRLF, asEarlierReleaseWrote),
			change:    mv(glossaryRel, terms),
			ids:       map[string]string{terms: "glossary"},
			summaries: map[string]string{terms: glossarySummary},
		},
		{
			label:    "a CRLF document renamed while its LF twin stays, an earlier release's index",
			before:   crlfTwinEarlier,
			change:   mv(beta, gamma),
			ids:      map[string]string{gamma: "beta", alpha: "alpha"},
			vanished: none,
			errors:   none,
		},
		{
			label:    "a CRLF document renamed and its LF twin removed, an earlier release's index",
			before:   crlfTwinEarlier,
			change:   steps(rm(alpha), mv(beta, gamma)),
			ids:      map[string]string{gamma: "gamma"},
			vanished: []string{"alpha", "beta"},
		},
		{
			label:    "an LF document and its CRLF twin both renamed, an earlier release's index",
			before:   crlfTwinEarlier,
			change:   steps(mv(alpha, gamma), mv(beta, delta)),
			ids:      map[string]string{gamma: "alpha", delta: "delta"},
			vanished: []string{"beta"},
		},
		{
			label:  "a mixed document a checkout rewrote all in CRLF, renamed, its LF twin removed",
			before: steps(add(alpha, text), add(beta, textMixed), indexed, asEarlierReleaseWrote, storedSummary(alpha, held)),
			change: steps(
				rewrite(beta, func(b []byte) []byte { return anyLineEnding.ReplaceAll(b, []byte("\r\n")) }),
				rm(alpha),
				mv(beta, gamma),
			),
			ids:       map[string]string{gamma: "alpha"},
			summaries: map[string]string{gamma: held},
			vanished:  []string{"beta"},
		},
		{
			label:    "an LF document renamed while its CRLF twin stays, indexed by this release",
			before:   crlfTwinIndexed,
			change:   mv(alpha, gamma),
			ids:      map[string]string{gamma: "alpha"},
			vanished: none,
		},
		{
			label:    "an LF document removed and its CRLF twin renamed, indexed by this release",
			before:   crlfTwinIndexed,
			change:   steps(rm(alpha), mv(beta, gamma)),
			ids:      map[string]string{gamma: "gamma"},
			vanished: []string{"alpha", "beta"},
		},
		{
			label:    "a CR CR LF document removed and its CRLF twin renamed, indexed by this release",
			before:   steps(add(alpha, textCRLF), add(beta, textCRCRLF), indexed),
			change:   steps(rm(beta), mv(alpha, gamma)),
			ids:      map[string]string{gamma: "gamma"},
			vanished: []string{"alpha", "beta"},
		},
		{
			label:    "a CRLF document renamed, its CRLF and LF twins removed, an earlier release's index",
			before:   steps(add(alpha, text), add(beta, textCRLF), add(domain("beta-two.md"), textCRLF), indexed, asEarlierReleaseWrote),
			change:   steps(rm(alpha), rm(domain("beta-two.md")), mv(beta, gamma)),
			ids:      map[string]string{gamma: "gamma"},
			vanished: []string{"alpha", "beta", "beta-two"},
		},
		{
			label:  "CR CR LF in place of the CR LF an earlier release hashed, and a rename",
			before: steps(glossaryWithoutSummary(false), rewrite(glossaryRel, withCRLF), asEarlierReleaseWrote),
			change: steps(
				rewrite(glossaryRel, func(b []byte) []byte { return bytes.ReplaceAll(b, []byte("\r\n"), []byte("\r\r\n")) }),
				mv(glossaryRel, terms),
			),
			ids:       map[string]string{terms: "glossary"},
			summaries: map[string]string{terms: glossarySummary},
			vanished:  none,
		},
		{
			label:  "CR LF in place of the CR CR LF this release hashed, and a rename",
			before: steps(add(delta, textCRCRLF), indexed, storedSummary(delta, held)),
			change: steps(
				rewrite(delta, func(b []byte) []byte { return bytes.ReplaceAll(b, []byte("\r\r\n"), []byte("\r\n")) }),
				mv(delta, gamma),
			),
			ids:       map[string]string{gamma: "delta"},
			summaries: map[string]string{gamma: held},
			vanished:  none,
		},
		{
			label:    "a renamed document not carried falls back to a file name with no letter or digit",
			before:   steps(add(alpha, text), indexed),
			change:   steps(mv(alpha, domain("中文.md")), add(domain("copy.md"), textCRLF)),
			ids:      map[string]string{domain("copy.md"): "copy"},
			vanished: []string{"alpha"},
			errors:   []string{"id-pattern " + domain("中文.md") + `: derived id "" is not lowercase-hyphen`},
		},
		{
			label:    "a copy beside its original gets its own id",
			change:   cp(glossaryRel, terms),
			ids:      map[string]string{glossaryRel: "glossary", terms: "terms"},
			vanished: none,
			errors:   none,
		},
		{
			label:    "a document moved and copied gives both new paths fresh ids",
			change:   steps(mv(glossaryRel, terms), cp(terms, domain("terms-copy.md"))),
			ids:      map[string]string{terms: "terms", domain("terms-copy.md"): "terms-copy"},
			vanished: []string{"glossary"},
			errors:   none,
		},
		{
			label:     "a new document of the moved one's old file name, visited first, steps around the carried id",
			change:    steps(mv(glossaryRel, system("zeta.md")), add(system("glossary.md"), other)),
			ids:       map[string]string{system("zeta.md"): "glossary", system("glossary.md"): "system-glossary"},
			summaries: map[string]string{system("zeta.md"): glossarySummary},
			errors:    none,
		},
		{
			label:  "a new document of the moved one's old file name, visited after it, gets the same id",
			change: steps(mv(glossaryRel, domain("a.md")), add(system("glossary.md"), other)),
			ids:    map[string]string{domain("a.md"): "glossary", system("glossary.md"): "system-glossary"},
			errors: none,
		},
		{
			label:    "byte-identical twins, one renamed while the other stays",
			before:   twins,
			change:   mv(beta, gamma),
			ids:      map[string]string{gamma: "beta", alpha: "alpha"},
			vanished: none,
		},
		{
			label:    "byte-identical twins, both renamed",
			before:   twins,
			change:   steps(mv(alpha, gamma), mv(beta, delta)),
			ids:      map[string]string{gamma: "gamma", delta: "delta"},
			vanished: []string{"alpha", "beta"},
		},
		{
			label:    "byte-identical twins, one removed and the other renamed",
			before:   twins,
			change:   steps(rm(alpha), mv(beta, gamma)),
			ids:      map[string]string{gamma: "gamma"},
			vanished: []string{"alpha", "beta"},
		},
		{
			label:    "a twin renamed and copied, the copy visited first",
			before:   twins,
			change:   steps(mv(beta, gamma), cp(gamma, delta)),
			ids:      map[string]string{alpha: "alpha", gamma: "gamma", delta: "delta"},
			vanished: []string{"beta"},
			errors:   none,
		},
		{
			label:    "a twin renamed and copied, the copy visited after",
			before:   twins,
			change:   steps(mv(beta, gamma), cp(gamma, domain("zeta.md"))),
			ids:      map[string]string{alpha: "alpha", gamma: "gamma", domain("zeta.md"): "zeta"},
			vanished: []string{"beta"},
			errors:   none,
		},
		{
			label:    "a twin renamed beside a new document of its old file name, visited first",
			before:   twins,
			change:   steps(mv(beta, system("zeta.md")), add(system("beta.md"), other)),
			ids:      map[string]string{system("zeta.md"): "beta", system("beta.md"): "system-beta"},
			vanished: none,
			errors:   none,
		},
		{
			label:    "a twin renamed beside a new document of its old file name, visited after it",
			before:   twins,
			change:   steps(mv(beta, domain("a.md")), add(system("beta.md"), other)),
			ids:      map[string]string{domain("a.md"): "beta", system("beta.md"): "system-beta"},
			vanished: none,
			errors:   none,
		},
		{
			label:  "a carried id that another document declares in its frontmatter still stops the run",
			before: twins,
			change: steps(mv(beta, gamma), add(system("new.md"), []byte("---\nid: beta\n---\n\n# New\n"))),
			errors: []string{"id-duplicate " + system("new.md") + `: index id "beta" already used by ` + gamma},
		},
		{
			label: "a twin renamed beside a new document of its old file name, the prefixed id kept by a document visited later",
			before: steps(
				add(alpha, text),
				add(beta, text),
				add(system("beta.md"), kept),
				indexed,
				mv(system("beta.md"), system("zeta.md")),
				indexed,
			),
			change:   steps(mv(beta, gamma), add(system("beta.md"), other)),
			ids:      map[string]string{gamma: "beta", system("beta.md"): "system-beta-2", system("zeta.md"): "system-beta"},
			vanished: none,
			errors:   none,
		},
		{
			label:  "a twin moved beside a new document of its old file name, visited first, the prefixed id kept by a document visited later",
			before: steps(add(alpha, text), add(beta, text), add(system("system-beta.md"), kept), indexed),
			change: steps(mv(beta, system("zeta.md")), add(system("beta.md"), other)),
			ids: map[string]string{
				system("zeta.md"):        "beta",
				system("beta.md"):        "system-beta-2",
				system("system-beta.md"): "system-beta",
			},
			errors: none,
		},
		{
			label:  "a twin moved beside a new document of its old file name, visited first, the prefixed id declared by a document visited later",
			before: twins,
			change: steps(
				mv(beta, system("zeta.md")),
				add(system("system-beta.md"), append([]byte("---\nid: system-beta\n---\n\n"), kept...)),
				add(system("beta.md"), other),
			),
			ids: map[string]string{
				system("zeta.md"):        "beta",
				system("beta.md"):        "system-beta-2",
				system("system-beta.md"): "system-beta",
			},
			errors: none,
		},
		{
			label:     "a new document whose file-name id another document keeps at its stored path, visited first",
			before:    steps(mv(glossaryRel, system("zeta.md")), indexed),
			change:    add(system("glossary.md"), other),
			ids:       map[string]string{system("glossary.md"): "system-glossary", system("zeta.md"): "glossary"},
			summaries: map[string]string{system("zeta.md"): glossarySummary},
			errors:    none,
		},
		{
			label:  "a new document whose file-name id another document keeps at its stored path, visited after it",
			before: steps(mv(glossaryRel, domain("a.md")), indexed),
			change: add(system("glossary.md"), other),
			ids:    map[string]string{domain("a.md"): "glossary", system("glossary.md"): "system-glossary"},
		},
		{
			label: "a new document whose file-name id another document declares in its frontmatter, visited first",
			change: steps(
				add(system("alpha.md"), other),
				add(system("zeta.md"), append([]byte("---\nid: alpha\n---\n\n"), kept...)),
			),
			ids:    map[string]string{system("alpha.md"): "system-alpha", system("zeta.md"): "alpha"},
			errors: none,
		},
		{
			label: "a new document whose file-name id another document declares in its frontmatter, visited after it",
			change: steps(
				add(domain("zeta.md"), append([]byte("---\nid: alpha\n---\n\n"), kept...)),
				add(system("alpha.md"), other),
			),
			ids: map[string]string{domain("zeta.md"): "alpha", system("alpha.md"): "system-alpha"},
		},
	}

	vanishedID := regexp.MustCompile(`^stored id "([^"]*)"`)
	for _, row := range rows {
		t.Run(row.label, func(t *testing.T) {
			dir := copyExample(t)
			if row.before != nil {
				row.before(t, dir)
			}
			row.change(t, dir)
			res := generateIndex(t, dir, loadManifest(t, dir))
			ids, summaries := map[string]string{}, map[string]string{}
			for _, e := range res.Index.Entries {
				if _, ok := row.ids[e.Path]; ok {
					ids[e.Path] = e.ID
				}
				if _, ok := row.summaries[e.Path]; ok {
					summaries[e.Path] = e.Summary
				}
			}
			if row.ids != nil && !maps.Equal(ids, row.ids) {
				t.Fatalf("ids %v, want %v", ids, row.ids)
			}
			if row.summaries != nil && !maps.Equal(summaries, row.summaries) {
				t.Fatalf("summaries %v, want %v", summaries, row.summaries)
			}
			if row.vanished != nil {
				named := []string{}
				for _, f := range res.Findings {
					if m := vanishedID.FindStringSubmatch(f.Message); f.Rule == "id-vanished" && m != nil {
						named = append(named, m[1])
					}
				}
				sort.Strings(named)
				if !slices.Equal(named, row.vanished) {
					t.Fatalf("id-vanished names %q, want %q", named, row.vanished)
				}
			}
			if row.errors != nil {
				if got := errorLines(res.Findings); !slices.Equal(got, row.errors) {
					t.Fatalf("errors %q, want %q", got, row.errors)
				}
			}
		})
	}
}

func TestCheckIndexMissingIsRequired(t *testing.T) {
	dir := copyExample(t)
	m := loadManifest(t, dir)
	rel := manifest.EffectiveIndexPath(m)
	if err := os.Remove(filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
		t.Fatal(err)
	}
	res := checkIndex(t, dir, m)
	if res.Stale == nil || !*res.Stale {
		t.Fatalf("missing index should be stale: %+v", res)
	}
	found := false
	for _, f := range res.Findings {
		if f.Rule == "index-required" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected index-required, got %+v", res.Findings)
	}
}

func TestWriteIndexRoundTrips(t *testing.T) {
	dir := copyExample(t)
	m := loadManifest(t, dir)
	rel := manifest.EffectiveIndexPath(m)
	// Remove then write: the file is recreated and a follow-up check is fresh.
	if err := os.Remove(filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
		t.Fatal(err)
	}
	res, err := WriteIndex(dir, m)
	if err != nil {
		t.Fatalf("write index: %v", err)
	}
	if res.Index == nil {
		t.Fatalf("write produced no index: %v", res.Findings)
	}
	if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
		t.Fatalf("index not written: %v", err)
	}
	check := checkIndex(t, dir, m)
	if check.Stale == nil || *check.Stale {
		t.Fatalf("freshly written index should be fresh: %+v", check)
	}
}

func TestWriteIndexRefusesSymlinkEscape(t *testing.T) {
	dir := copyExample(t)
	outside := t.TempDir()
	// Point machine.indexPath under docs/evil, a symlink escaping the layer root.
	if err := os.Symlink(outside, filepath.Join(dir, "docs", "evil")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	m := loadManifest(t, dir)
	m.Machine = &manifest.Machine{IndexPath: "docs/evil/context-index.json"}

	res, err := WriteIndex(dir, m)
	if err != nil {
		t.Fatalf("write index returned error: %v", err)
	}
	found := false
	for _, f := range res.Findings {
		if strings.Contains(f.Message, "resolves outside the layer root") {
			found = true
		}
	}
	if !found {
		t.Fatalf("escape should be reported: %+v", res.Findings)
	}
	if _, err := os.Stat(filepath.Join(outside, "context-index.json")); !os.IsNotExist(err) {
		t.Fatal("nothing should be written outside the root")
	}
}

// --- gate helpers -------------------------------------------------------------
// These commands now carry an error channel, because an operational read failure on
// an allowed path propagates instead of being swallowed (the reference throws it).
// A test that does not construct such a failure asserts there is none.

func checkIndex(t *testing.T, root string, m *manifest.Manifest) Result {
	t.Helper()
	res, err := CheckIndex(root, m)
	if err != nil {
		t.Fatalf("CheckIndex(%s): %v", root, err)
	}
	return res
}

func generateIndex(t *testing.T, root string, m *manifest.Manifest) Result {
	t.Helper()
	res, err := GenerateIndex(root, m)
	if err != nil {
		t.Fatalf("GenerateIndex(%s): %v", root, err)
	}
	return res
}

func TestStoredIndexPropagatesAnOperationalReadFailure(t *testing.T) {
	// The stored index is read through the verified read, and generation carries ids
	// out of those bytes. A refusal (absent, unverifiable, outside the layer) means
	// "no stored index"; an operational failure on an allowed path is the filesystem
	// failing, and the reference lets it throw, so every caller that reads it
	// propagates rather than generating an index that silently carries nothing.
	// Mutation that reddens: swallow the error in LoadStoredIndex.
	if os.Geteuid() == 0 {
		t.Skip("running as root bypasses permission bits; the read cannot be made to fail")
	}
	dir := copyExample(t)
	m := loadManifest(t, dir)
	abs := filepath.Join(dir, filepath.FromSlash(manifest.EffectiveIndexPath(m)))
	if err := os.Chmod(abs, 0o000); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(abs, 0o644) }()
	if f, oerr := os.Open(abs); oerr == nil {
		_ = f.Close()
		t.Skip("this platform ignores the mode; the read cannot be made to fail")
	}

	if _, err := LoadStoredIndex(dir, m); err == nil {
		t.Fatal("LoadStoredIndex must propagate an operational read failure")
	}
	if _, err := GenerateIndex(dir, m); err == nil {
		t.Fatal("GenerateIndex must propagate an operational read failure")
	}
	if _, err := CheckIndex(dir, m); err == nil {
		t.Fatal("CheckIndex must propagate an operational read failure")
	}
	if _, err := WriteIndex(dir, m); err == nil {
		t.Fatal("WriteIndex must propagate an operational read failure")
	}
}

func TestFirstHeadingIsHashWhitespaceThenTextOnOneLine(t *testing.T) {
	src := filepath.Join(repoRoot(t), "fixtures", "valid-sidebar-profile-label")
	charter := "docs/roles/charter.md"
	rewrite := func(t *testing.T, dir, rel string, f func(string) string) {
		t.Helper()
		target := filepath.Join(dir, filepath.FromSlash(rel))
		text, err := os.ReadFile(target)
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		if err := os.WriteFile(target, []byte(f(string(text))), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	heading := func(line string) func(*testing.T, string) {
		return func(t *testing.T, dir string) {
			rewrite(t, dir, charter, func(s string) string { return strings.Replace(s, "# Charter\n", line, 1) })
		}
	}
	rows := []struct {
		input, rel string
		edit       func(*testing.T, string)
		want       string
	}{
		{"#\u00a0Charter", charter, heading("#\u00a0Charter\n"), "Charter"},
		{"# \ufeffCharter", charter, heading("# \ufeffCharter\n"), "Charter"},
		{"# \u0085Charter", charter, heading("# \u0085Charter\n"), "\u0085Charter"},
		{`x\r# Charter`, charter, heading("x\r# Charter\n"), "Charter"},
		{"#   , then prose", charter, heading("#   \n"), "charter"},
		{`#   \n# Charter`, charter, heading("#   \n# Charter\n"), "Charter"},
		{`#\nCharter`, charter, heading("#\nCharter\n"), "charter"},
		{"the whole body is #   ", charter, func(t *testing.T, dir string) {
			rewrite(t, dir, charter, func(string) string { return "#   " })
		}, "charter"},
		{"docs/roles/.md whose whole body is #   ", "docs/roles/.md", func(t *testing.T, dir string) {
			if err := os.WriteFile(filepath.Join(dir, "docs", "roles", ".md"), []byte("#   "), 0o644); err != nil {
				t.Fatal(err)
			}
			rewrite(t, dir, "docs/context/governance.md", func(s string) string {
				return strings.Replace(s, "- path: docs/roles/charter.md\n", "- path: docs/roles/charter.md\n- path: docs/roles/.md\n", 1)
			})
		}, ".md"},
	}
	for _, row := range rows {
		dir := t.TempDir()
		if err := os.CopyFS(dir, withoutLeji{os.DirFS(src)}); err != nil {
			t.Fatalf("copy fixture: %v", err)
		}
		row.edit(t, dir)
		res := generateIndex(t, dir, loadManifest(t, dir))
		if res.Index == nil {
			t.Fatalf("%q: no index", row.input)
		}
		var titles []string
		for _, e := range res.Index.Entries {
			if e.Path == row.rel {
				titles = append(titles, e.Title)
			}
		}
		if !slices.Equal(titles, []string{row.want}) {
			t.Errorf("%q: the index title of %s is %q, want %q", row.input, row.rel, titles, row.want)
		}
	}
}
