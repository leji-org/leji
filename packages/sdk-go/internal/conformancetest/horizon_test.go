package conformancetest

// The review horizon rule: route, freshness and the index read a horizon by the
// schemas' pattern alone, and validate reports a declared value that is not one at the
// document (mirrors packages/sdk/test/horizon.test.ts).

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"

	"golang.org/x/text/unicode/norm"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/freshness"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/validate"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/frontmatter"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

const horizonMessage = "freshness.reviewAfter is not a date written YYYY-MM-DD (month 01-12, day 01-31), so the document has no review horizon; write the date that way or remove freshness.reviewAfter"

// Escapes, so no editor or tool can turn these into other characters.
const (
	horizonNonASCIIYear = "\U00000662\U00000660\U00000662\U00000660-01-01"
	horizonNFC          = "p-caf\U000000e9.md"
	horizonNFD          = "p-cafe\U00000301.md"
)

func horizonWrite(t *testing.T, root, rel, text string) {
	t.Helper()
	abs := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

// horizonReviewAfter is a `freshness.reviewAfter` line as authored: an empty value
// writes the key alone.
func horizonReviewAfter(value string) string {
	if value == "" {
		return "freshness:\n  reviewAfter:\n"
	}
	return "freshness:\n  reviewAfter: " + value + "\n"
}

func horizonDoc(title, fm string) string {
	return "---\ntitle: " + title + "\n" + fm + "---\n\n# " + title + "\n"
}

func horizonRecord(title, value string) string {
	return "---\ndate: 2026-07-01\n" + horizonReviewAfter(value) + "---\n\n# " + title + "\n"
}

func horizonProfile(id, value string) string {
	return "---\nid: " + id + "\nname: " + id + "\nrole: " + id +
		"\nrequiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - never\n" +
		horizonReviewAfter(value) + "---\n\n# " + id + "\n"
}

// horizonBaseLayer writes a core context layer: a boot profile, one decision record,
// and a domain index over `docs/domain/` followed by any further `leji-index` blocks.
func horizonBaseLayer(t *testing.T, root string, blocks []string, agents, machine map[string]string) string {
	t.Helper()
	m := map[string]any{
		"leji":            "1.0",
		"name":            "fixture",
		"rootPath":        "docs/",
		"bootProfilePath": "docs/boot-profile.md",
		"categories": map[string]any{
			"domain":    map[string]any{"indexes": []string{"docs/context/domain.md"}},
			"decisions": map[string]any{"indexes": []string{"docs/context/decisions.md"}},
		},
		"owners": map[string]any{"primary": map[string]any{"name": "Fixture Owner"}},
	}
	if len(agents) > 0 {
		m["agents"] = agents
	}
	if len(machine) > 0 {
		m["machine"] = machine
	}
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	horizonWrite(t, root, "leji.json", string(b)+"\n")
	horizonWrite(t, root, "docs/boot-profile.md",
		"# Boot Profile\n\n## Identity\n\nA fixture context layer.\n\n## Loading\n\n"+
			"Read `docs/domain/` before any task.\n\n## Posture\n\n"+
			"- Stop and ask before destructive changes.\n\n## Maintenance\n\n"+
			"Decisions are recorded in `docs/decisions/`.\n")
	horizonWrite(t, root, "docs/context/decisions.md",
		"# Decisions context\n\n```leji-index\n- path: docs/decisions/\n```\n")
	horizonWrite(t, root, "docs/decisions/0001-adopt-leji.md",
		"---\nid: adopt-leji\ntitle: Adopt the Leji context layer\nstatus: accepted\n"+
			"date: 2026-06-12\n---\n\n# Adopt the Leji context layer\n\n## Context\n\nc\n\n"+
			"## Decision\n\nd\n\n## Consequences\n\ne\n")
	all := append([]string{"```leji-index\n- path: docs/domain/\n```"}, blocks...)
	horizonWrite(t, root, "docs/context/domain.md", "# Domain context\n\n"+strings.Join(all, "\n\n")+"\n")
	return root
}

// horizonCase is one `reviewAfter` value as authored on an intent document in the
// domain category, and the horizon the rule gives it ("" for none).
type horizonCase struct {
	file, value, horizon string
}

// The twelve values first, then the rest.
var horizonCases = []horizonCase{
	{"year.md", `"2020"`, ""},
	{"year-month.md", "2026-06", ""},
	{"year-month-ahead.md", "2027-06", ""},
	{"unpadded.md", `"2020-1-5"`, ""},
	{"month-13.md", `"2020-13-45"`, ""},
	{"february-30.md", `"2026-02-30"`, "2026-02-30"},
	{"date-time.md", `"2020-01-01T00:00:00Z"`, ""},
	{"empty.md", `""`, ""},
	{"text.md", `"x"`, ""},
	{"number.md", "2020", ""},
	{"past.md", "2020-01-01", "2020-01-01"},
	{"future.md", "2999-01-01", "2999-01-01"},
	{"no-value.md", "", ""},
	{"boolean.md", "true", ""},
	{"list.md", "[2020-01-01]", ""},
	{"mapping.md", "{ date: 2020-01-01 }", ""},
	{"final-newline.md", `"2020-01-01\n"`, ""},
	{"non-ascii-year.md", `"` + horizonNonASCIIYear + `"`, ""},
}

// Documents that declare no `reviewAfter`: no horizon, and nothing to report.
var horizonUndeclared = []struct{ file, text string }{
	{"no-freshness.md", "# No freshness\n"},
	{"empty-freshness.md", horizonDoc("Empty freshness", "freshness: {}\n")},
	{"freshness-string.md", horizonDoc("Freshness string", "freshness: \"2020-01-01\"\n")},
}

func horizonDomain(file string) string { return "docs/domain/" + file }

func horizonInvalid() []string {
	var out []string
	for _, c := range horizonCases {
		if c.horizon == "" {
			out = append(out, horizonDomain(c.file))
		}
	}
	sort.Strings(out)
	return out
}

// horizonLayer holds the twelve values and the rest on intent documents, two records,
// two profiles under the profiles directory, and one domain document bound in the
// `agents` map.
func horizonLayer(t *testing.T) string {
	t.Helper()
	root := horizonBaseLayer(t, t.TempDir(),
		[]string{"```leji-index record\n- path: docs/records/\n```"},
		map[string]string{"bound-profile": "docs/domain/bound-profile.md"}, nil)
	for _, c := range horizonCases {
		horizonWrite(t, root, horizonDomain(c.file), horizonDoc(c.file, horizonReviewAfter(c.value)))
	}
	for _, u := range horizonUndeclared {
		horizonWrite(t, root, horizonDomain(u.file), u.text)
	}
	horizonWrite(t, root, "docs/records/year-record.md", horizonRecord("Year record", `"2020"`))
	horizonWrite(t, root, "docs/records/dated-record.md", horizonRecord("Dated record", "2020-01-01"))
	horizonWrite(t, root, "docs/agents/month-13-profile.md", horizonProfile("month-13-profile", `"2020-13-45"`))
	horizonWrite(t, root, "docs/agents/year-profile.md", horizonProfile("year-profile", `"2020"`))
	horizonWrite(t, root, "docs/domain/bound-profile.md", horizonProfile("bound-profile", `"2020"`))
	return root
}

func horizonManifest(t *testing.T, root string) *manifest.Manifest {
	t.Helper()
	m := manifest.LoadManifest(root).Manifest
	if m == nil {
		t.Fatal("the context layer has no manifest")
	}
	return m
}

func horizonValidate(t *testing.T, root string) []findings.Finding {
	t.Helper()
	res, err := validate.ValidateLayer(root, false)
	if err != nil {
		t.Fatal(err)
	}
	return res.Findings
}

func horizonAt(fs []findings.Finding, rule string) []string {
	out := []string{}
	for _, f := range fs {
		if f.Rule == rule {
			out = append(out, f.Path)
		}
	}
	sort.Strings(out)
	return out
}

func TestHorizonPatternIsThePublishedSchemasPattern(t *testing.T) {
	read := func(name string) map[string]any {
		b, err := os.ReadFile(filepath.Join(repoRoot(t), "schemas", name))
		if err != nil {
			t.Fatal(err)
		}
		var v map[string]any
		if err := json.Unmarshal(b, &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	dig := func(v any, keys ...string) any {
		for _, k := range keys {
			v = v.(map[string]any)[k]
		}
		return v
	}
	profile := dig(read("agent-profile.schema.json"), "properties", "freshness", "properties", "reviewAfter", "pattern")
	index := dig(read("context-index.schema.json"), "properties", "entries", "items", "properties", "freshness",
		"properties", "reviewAfter", "pattern")
	if profile != layer.ReviewAfterPattern || index != layer.ReviewAfterPattern {
		t.Fatalf("pattern %q, profile schema %q, index schema %q", layer.ReviewAfterPattern, profile, index)
	}
}

func TestHorizonFrontmatterParserGivesAMappingAnEmptyValueAndAnUnquotedYear(t *testing.T) {
	value := func(v string) any {
		data := frontmatter.Parse(horizonDoc("t", horizonReviewAfter(v))).Data
		fresh, ok := data["freshness"].(map[string]any)
		if !ok {
			t.Fatalf("freshness is %T", data["freshness"])
		}
		return fresh["reviewAfter"]
	}
	for _, c := range []struct {
		value string
		want  any
	}{
		{"2020-01-01", "2020-01-01"},
		{"2026-06", "2026-06"},
		{"2020", int64(2020)},
		{"", nil},
		{`"2020-01-01\n"`, "2020-01-01\n"},
	} {
		if got := value(c.value); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%q: got %#v, want %#v", c.value, got, c.want)
		}
	}
}

func TestHorizonIsAStringThePatternAcceptsWholeInASCIIDigits(t *testing.T) {
	for _, c := range horizonCases {
		fm := frontmatter.Parse(horizonDoc(c.file, horizonReviewAfter(c.value))).Data
		if got := layer.ReadReviewAfter(fm); got != (layer.ReviewAfter{Declared: true, Horizon: c.horizon}) {
			t.Errorf("%s: %+v", c.file, got)
		}
	}
	for _, u := range horizonUndeclared {
		if got := layer.ReadReviewAfter(frontmatter.Parse(u.text).Data); got != (layer.ReviewAfter{}) {
			t.Errorf("%s: %+v", u.file, got)
		}
	}
	if got := layer.ReadReviewAfter(nil); got != (layer.ReviewAfter{}) {
		t.Errorf("nil: %+v", got)
	}
	if got := layer.ReadReviewAfter(map[string]any{"freshness": []any{"2020-01-01"}}); got != (layer.ReviewAfter{}) {
		t.Errorf("a list under freshness: %+v", got)
	}
	// The two ways a reading of the pattern goes wrong: `$` before a final newline, and
	// `\d` taking a digit outside ASCII.
	for _, v := range []string{"2020-01-01\n", horizonNonASCIIYear} {
		got := layer.ReadReviewAfter(map[string]any{"freshness": map[string]any{"reviewAfter": v}})
		if got != (layer.ReviewAfter{Declared: true}) {
			t.Errorf("%q: %+v", v, got)
		}
	}
}

func TestHorizonRouteReadsAHorizonByTheRule(t *testing.T) {
	root := horizonLayer(t)
	m := horizonManifest(t, root)
	routed := func(asOf string) map[string]layer.RoutedDocument {
		r, err := layer.Route(root, m, layer.RouteInput{Categories: []string{"domain"}, AsOf: asOf})
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]layer.RoutedDocument{}
		for _, d := range r.Documents {
			out[d.Path] = d
		}
		return out
	}
	docs := routed("2026-06-27")
	for _, c := range horizonCases {
		d, ok := docs[horizonDomain(c.file)]
		if !ok {
			t.Fatalf("%s is not routed", c.file)
		}
		got := ""
		if d.ReviewAfter != nil {
			got = *d.ReviewAfter
		}
		wantExpired := c.horizon != "" && c.horizon < "2026-06-27"
		if (d.ReviewAfter != nil) != (c.horizon != "") || got != c.horizon || d.Expired != wantExpired {
			t.Errorf("%s: reviewAfter %v (%q), expired %v", c.file, d.ReviewAfter != nil, got, d.Expired)
		}
	}
	others := []string{"docs/domain/bound-profile.md"}
	for _, u := range horizonUndeclared {
		others = append(others, horizonDomain(u.file))
	}
	for _, rel := range others {
		if d := docs[rel]; d.ReviewAfter != nil || d.Expired {
			t.Errorf("%s: %+v", rel, d)
		}
	}
	// A horizon on the as-of date has not passed; one a day before it has.
	if routed("2020-01-01")["docs/domain/past.md"].Expired {
		t.Error("a horizon on the as-of date read as expired")
	}
	if !routed("2020-01-02")["docs/domain/past.md"].Expired {
		t.Error("a horizon a day before the as-of date read as current")
	}
}

func TestHorizonRouteThroughTheCLIPrintsNullAndNoSuffix(t *testing.T) {
	root := horizonLayer(t)
	args := []string{"route", "--categories", "domain", "--as-of", "2026-06-27", "--root", root}
	code, out := runCLI(t, append(slices.Clone(args), "--json"))
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	var payload struct {
		Documents []map[string]any `json:"documents"`
	}
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"path": "docs/domain/year.md", "category": "domain", "reviewAfter": nil, "expired": false}
	found := false
	for _, d := range payload.Documents {
		if d["path"] == "docs/domain/year.md" {
			found = true
			if !reflect.DeepEqual(d, want) {
				t.Errorf("got %#v", d)
			}
		}
	}
	if !found {
		t.Fatal("docs/domain/year.md is not routed")
	}
	code, out = runCLI(t, args)
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	lines := strings.Split(out, "\n")
	for _, line := range []string{
		"   docs/domain/empty.md [domain]",
		"   docs/domain/final-newline.md [domain]",
		"   docs/domain/past.md [domain] (review after 2020-01-01, EXPIRED)",
		"   docs/domain/future.md [domain] (review after 2999-01-01)",
	} {
		if !slices.Contains(lines, line) {
			t.Errorf("missing line %q in:\n%s", line, out)
		}
	}
}

func TestHorizonFreshnessCountsHorizonsOnlyOnDocumentsAndProfiles(t *testing.T) {
	root := horizonLayer(t)
	report := freshness.FreshnessReport(root, horizonManifest(t, root), false)
	if report.Declared != 3 {
		t.Errorf("declared %d", report.Declared)
	}
	want := []freshness.Item{
		{Path: "docs/domain/past.md", ReviewAfter: "2020-01-01"},
		{Path: "docs/domain/february-30.md", ReviewAfter: "2026-02-30"},
	}
	if !reflect.DeepEqual(report.Expired, want) {
		t.Errorf("expired %+v", report.Expired)
	}
	if len(report.Upcoming) != 0 {
		t.Errorf("upcoming %+v", report.Upcoming)
	}
}

func TestHorizonIndexCarriesAHorizonOnlyAndHasNoFindingAboutOne(t *testing.T) {
	root := horizonLayer(t)
	written, err := indexgen.WriteIndex(root, horizonManifest(t, root))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range written.Findings {
		if f.Severity == findings.Error {
			t.Fatalf("index error %+v", f)
		}
	}
	b, err := os.ReadFile(filepath.Join(root, "docs", "context-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	var index struct {
		Entries []struct {
			Path      string `json:"path"`
			Freshness *struct {
				ReviewAfter string `json:"reviewAfter"`
			} `json:"freshness"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(b, &index); err != nil {
		t.Fatal(err)
	}
	fresh := map[string]string{}
	for _, e := range index.Entries {
		if e.Freshness != nil {
			fresh[e.Path] = e.Freshness.ReviewAfter
		}
	}
	want := map[string]string{"docs/records/dated-record.md": "2020-01-01"}
	for _, c := range horizonCases {
		if c.horizon != "" {
			want[horizonDomain(c.file)] = c.horizon
		}
	}
	for path := range fresh {
		if !strings.HasPrefix(path, "docs/domain/") && !strings.HasPrefix(path, "docs/records/") {
			delete(fresh, path)
		}
	}
	if !reflect.DeepEqual(fresh, want) {
		t.Errorf("index freshness %v, want %v", fresh, want)
	}
	fs := horizonValidate(t, root)
	if got := horizonAt(fs, "artifact-schema"); len(got) != 0 {
		t.Errorf("artifact-schema at %v", got)
	}
	for _, f := range fs {
		if f.Path == "docs/context-index.json" {
			t.Errorf("finding on the index: %+v", f)
		}
	}
	// The document keeps its finding after the index is written.
	if got := horizonAt(fs, "freshness-invalid"); !reflect.DeepEqual(got, horizonInvalid()) {
		t.Errorf("freshness-invalid at %v", got)
	}
}

func TestHorizonValidateReportsEachDeclaredValueThatIsNotAHorizon(t *testing.T) {
	root := horizonLayer(t)
	var paths []string
	for _, f := range horizonValidate(t, root) {
		if f.Rule != "freshness-invalid" {
			continue
		}
		paths = append(paths, f.Path)
		if f.Severity != findings.Error || f.Message != horizonMessage {
			t.Errorf("%s: %s %q", f.Path, f.Severity, f.Message)
		}
	}
	sort.Strings(paths)
	if !reflect.DeepEqual(paths, horizonInvalid()) {
		t.Errorf("freshness-invalid at %v", paths)
	}
}

func TestHorizonRecordKeepsItsOwnFindingAndAProfileTheProfileCheck(t *testing.T) {
	root := horizonLayer(t)
	fs := horizonValidate(t, root)
	invalid := horizonAt(fs, "freshness-invalid")
	for _, rel := range []string{"docs/records/year-record.md", "docs/records/dated-record.md"} {
		if !slices.Contains(horizonAt(fs, "freshness-on-record"), rel) || slices.Contains(invalid, rel) {
			t.Errorf("%s", rel)
		}
	}
	for _, rel := range []string{
		"docs/agents/year-profile.md", "docs/agents/month-13-profile.md", "docs/domain/bound-profile.md",
	} {
		if !slices.Contains(horizonAt(fs, "profile-frontmatter"), rel) || slices.Contains(invalid, rel) {
			t.Errorf("%s", rel)
		}
	}
}

func TestHorizonProfileSetMatcherAnswersByFoldAndIdentity(t *testing.T) {
	root := horizonLayer(t)
	matcher := layer.ProfileFileMatcher(root, horizonManifest(t, root))
	// os.SameFile compares the whole identity the file system reports, so no width of
	// file number makes two files one.
	if matcher("docs/domain/year.md") {
		t.Error("a document that is not a profile matched")
	}
	if !matcher("docs/domain/bound-profile.md") || !matcher("docs/domain/./bound-profile.md") {
		t.Error("the bound profile did not match")
	}
}

// ---- One profile file reaching the category scan under another spelling.

type horizonCapabilities struct {
	caseFolds, caseKeeps, nfdOpensNFC, symlinks, hardLinks bool
}

var horizonSkip = map[string]string{
	"caseFolds":   "this file system does not open a letter-case variant of a name as the same file",
	"caseKeeps":   "this file system opens a letter-case variant of a name as the same file",
	"nfdOpensNFC": "this file system does not open a decomposed spelling of a composed name as the same file",
	"symlinks":    "the test cannot make a symbolic link here",
	"hardLinks":   "the test cannot make a hard link here",
}

func (c horizonCapabilities) has(name string) bool {
	switch name {
	case "caseFolds":
		return c.caseFolds
	case "caseKeeps":
		return c.caseKeeps
	case "nfdOpensNFC":
		return c.nfdOpensNFC
	case "symlinks":
		return c.symlinks
	case "hardLinks":
		return c.hardLinks
	}
	return true
}

// horizonMeasureCapabilities measures what this machine's file system does with a
// spelling, on files the test writes.
func horizonMeasureCapabilities(t *testing.T) horizonCapabilities {
	t.Helper()
	// Two spellings of one name: they differ as strings, and composing one gives the other.
	if horizonNFC == horizonNFD || norm.NFC.String(horizonNFD) != horizonNFC {
		t.Fatal("the composed and decomposed spellings are not two spellings of one name")
	}
	dir := t.TempDir()
	sameFile := func(a, b string) bool {
		x, err1 := os.Stat(filepath.Join(dir, a))
		y, err2 := os.Stat(filepath.Join(dir, b))
		return err1 == nil && err2 == nil && os.SameFile(x, y)
	}
	horizonWrite(t, dir, "case.md", "a")
	var c horizonCapabilities
	c.caseFolds = sameFile("case.md", "CASE.md")
	if !c.caseFolds {
		f, err := os.OpenFile(filepath.Join(dir, "CASE.md"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if err == nil {
			_ = f.Close()
			c.caseKeeps = !sameFile("case.md", "CASE.md")
		}
	}
	horizonWrite(t, dir, horizonNFC, "a")
	c.nfdOpensNFC = sameFile(horizonNFC, horizonNFD)
	c.symlinks = os.Symlink("case.md", filepath.Join(dir, "link.md")) == nil
	c.hardLinks = os.Link(filepath.Join(dir, "case.md"), filepath.Join(dir, "hard.md")) == nil
	return c
}

type horizonMeasured struct {
	findings []findings.Finding
	scanned  map[string]bool
	matcher  func(string) bool
}

func horizonMeasure(t *testing.T, root string) horizonMeasured {
	t.Helper()
	m := horizonManifest(t, root)
	scanned := map[string]bool{}
	for _, d := range layer.ScanCategories(root, m).Docs {
		if d.Kind == "intent" {
			scanned[d.RelPath] = true
		}
	}
	return horizonMeasured{horizonValidate(t, root), scanned, layer.ProfileFileMatcher(root, m)}
}

// horizonSpellingLayer holds one profile with `reviewAfter: "2020"` per spelling the
// file system here allows, each also a category document under another spelling; and
// intent documents that are not profiles, named by a second entry or through a link.
func horizonSpellingLayer(t *testing.T, can horizonCapabilities) horizonMeasured {
	t.Helper()
	agents := map[string]string{
		"r-dot":   "docs/domain/./p-dot.md",
		"r-slash": "docs/domain//p-slash.md",
		"r-fe":    "docs/extra/p-fe.md",
		"r-lead":  "docs/extra/p-lead.md",
	}
	entries := []string{"docs/extra/./p-fe.md", "./docs/extra/p-lead.md", "docs/./agents/p-in.md", "docs/domain/./dup.md"}
	if can.caseFolds {
		agents["r-case"] = "docs/domain/P-Case.md"
		entries = append(entries, "docs/Agents/p-in-case.md")
	}
	if can.caseKeeps {
		agents["r-case-two"] = "docs/domain/P-Case2.md"
	}
	if can.nfdOpensNFC {
		agents["r-nfd"] = "docs/domain/" + horizonNFD
	}
	if can.symlinks {
		agents["r-link"] = "docs/shelf/p-link.md"
		agents["r-rtarget"] = "docs/shelf/p-rtarget.md"
		entries = append(entries, "docs/links/p-rlink.md", "docs/links/n-link.md")
	}
	if can.hardLinks {
		agents["r-hard"] = "docs/shelf/p-hard-src.md"
	}
	block := "```leji-index\n- path: " + strings.Join(entries, "\n- path: ") + "\n```"
	root := horizonBaseLayer(t, t.TempDir(), []string{block}, agents, nil)
	year := `"2020"`
	horizonWrite(t, root, "docs/domain/p-dot.md", horizonProfile("p-dot", year))
	horizonWrite(t, root, "docs/domain/p-slash.md", horizonProfile("p-slash", year))
	horizonWrite(t, root, "docs/extra/p-fe.md", horizonProfile("p-fe", year))
	horizonWrite(t, root, "docs/extra/p-lead.md", horizonProfile("p-lead", year))
	horizonWrite(t, root, "docs/agents/p-in.md", horizonProfile("p-in", year))
	horizonWrite(t, root, "docs/domain/dup.md", horizonDoc("dup", horizonReviewAfter(year)))
	if can.caseFolds {
		horizonWrite(t, root, "docs/domain/p-case.md", horizonProfile("p-case", year))
		horizonWrite(t, root, "docs/agents/p-in-case.md", horizonProfile("p-in-case", year))
	}
	if can.caseKeeps {
		horizonWrite(t, root, "docs/domain/p-case2.md", horizonDoc("p-case2", horizonReviewAfter(year)))
		horizonWrite(t, root, "docs/domain/P-Case2.md", horizonProfile("p-case-two", year))
	}
	if can.nfdOpensNFC {
		horizonWrite(t, root, "docs/domain/"+horizonNFC, horizonProfile("p-cafe", year))
	}
	link := func(target, rel string) {
		abs := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, abs); err != nil {
			t.Fatal(err)
		}
	}
	if can.symlinks {
		horizonWrite(t, root, "docs/domain/p-linked.md", horizonProfile("p-linked", year))
		link("../domain/p-linked.md", "docs/shelf/p-link.md")
		horizonWrite(t, root, "docs/shelf/p-rtarget.md", horizonProfile("p-rtarget", year))
		link("../shelf/p-rtarget.md", "docs/links/p-rlink.md")
		horizonWrite(t, root, "docs/outside/n-target.md", horizonDoc("n-target", horizonReviewAfter(year)))
		link("../outside/n-target.md", "docs/links/n-link.md")
	}
	if can.hardLinks {
		horizonWrite(t, root, "docs/shelf/p-hard-src.md", horizonProfile("p-hard", year))
		if err := os.Link(filepath.Join(root, "docs", "shelf", "p-hard-src.md"),
			filepath.Join(root, "docs", "domain", "p-hard.md")); err != nil {
			t.Fatal(err)
		}
	}
	return horizonMeasure(t, root)
}

// horizonProfilesDirLayer declares the profiles directory with an inner `./`, and a
// category entry over it.
func horizonProfilesDirLayer(t *testing.T) horizonMeasured {
	t.Helper()
	root := horizonBaseLayer(t, t.TempDir(), []string{"```leji-index\n- path: docs/agents/\n```"}, nil,
		map[string]string{"agentProfilesPath": "docs/./agents/"})
	horizonWrite(t, root, "docs/domain/overview.md", "# Overview\n")
	horizonWrite(t, root, "docs/agents/p-x.md", horizonProfile("p-x", `"2020"`))
	return horizonMeasure(t, root)
}

func TestHorizonSpellings(t *testing.T) {
	can := horizonMeasureCapabilities(t)
	spell := horizonSpellingLayer(t, can)
	profdir := horizonProfilesDirLayer(t)
	for _, s := range []struct {
		name, profilePath, categoryPath string
		layer                           horizonMeasured
		needs                           string
	}{
		{"a binding spelled with an inner ./", "docs/domain/./p-dot.md", "docs/domain/p-dot.md", spell, ""},
		{"a binding spelled with a doubled /", "docs/domain//p-slash.md", "docs/domain/p-slash.md", spell, ""},
		{"a category file entry with an inner ./ naming a bound profile", "docs/extra/p-fe.md",
			"docs/extra/./p-fe.md", spell, ""},
		{"a category file entry with a leading ./ naming a bound profile", "docs/extra/p-lead.md",
			"./docs/extra/p-lead.md", spell, ""},
		{"a category file entry reaching the profiles directory through an inner ./", "docs/agents/p-in.md",
			"docs/./agents/p-in.md", spell, ""},
		{"the profiles directory declared with an inner ./ under a category entry", "docs/agents/p-x.md",
			"docs/agents/p-x.md", profdir, ""},
		{"a binding in another letter case", "docs/domain/P-Case.md", "docs/domain/p-case.md", spell, "caseFolds"},
		{"a category file entry reaching the profiles directory in another letter case",
			"docs/agents/p-in-case.md", "docs/Agents/p-in-case.md", spell, "caseFolds"},
		{"a binding in another Unicode normalization", "docs/domain/" + horizonNFD,
			"docs/domain/" + horizonNFC, spell, "nfdOpensNFC"},
		{"a binding that is a symbolic link to a category document", "docs/shelf/p-link.md",
			"docs/domain/p-linked.md", spell, "symlinks"},
		{"a category file entry that is a symbolic link to a bound profile", "docs/shelf/p-rtarget.md",
			"docs/links/p-rlink.md", spell, "symlinks"},
		{"a binding hard-linked to a category document", "docs/shelf/p-hard-src.md",
			"docs/domain/p-hard.md", spell, "hardLinks"},
	} {
		t.Run("a profile's horizon stays with the profile check under "+s.name, func(t *testing.T) {
			if s.needs != "" && !can.has(s.needs) {
				t.Skip(horizonSkip[s.needs])
			}
			// The spelling reaches both sets: the profile check reads one path, the
			// category scan lists the other.
			if !slices.Contains(horizonAt(s.layer.findings, "profile-frontmatter"), s.profilePath) {
				t.Errorf("no profile-frontmatter at %s", s.profilePath)
			}
			if !s.layer.scanned[s.categoryPath] {
				t.Errorf("the category scan does not list %s", s.categoryPath)
			}
			invalid := horizonAt(s.layer.findings, "freshness-invalid")
			if slices.Contains(invalid, s.categoryPath) || slices.Contains(invalid, s.profilePath) {
				t.Errorf("freshness-invalid at %v", invalid)
			}
			if !s.layer.matcher(s.categoryPath) {
				t.Errorf("the profile-set test does not match %s", s.categoryPath)
			}
		})
	}
	t.Run("on the spelling context layers only intent documents that are not profiles get the finding", func(t *testing.T) {
		want := []string{"docs/domain/./dup.md", "docs/domain/dup.md"}
		if can.symlinks {
			want = append(want, "docs/links/n-link.md")
		}
		if can.caseKeeps {
			want = append(want, "docs/domain/p-case2.md")
		}
		sort.Strings(want)
		if got := horizonAt(spell.findings, "freshness-invalid"); !reflect.DeepEqual(got, want) {
			t.Errorf("freshness-invalid at %v, want %v", got, want)
		}
		if got := horizonAt(profdir.findings, "freshness-invalid"); len(got) != 0 {
			t.Errorf("freshness-invalid at %v", got)
		}
	})
	t.Run("a link to an intent document that is not a profile is reported at the entry", func(t *testing.T) {
		if !can.symlinks {
			t.Skip(horizonSkip["symlinks"])
		}
		rel := "docs/links/n-link.md"
		if !spell.scanned[rel] || spell.matcher(rel) ||
			!slices.Contains(horizonAt(spell.findings, "freshness-invalid"), rel) {
			t.Errorf("%s: scanned %v, matched %v", rel, spell.scanned[rel], spell.matcher(rel))
		}
	})
	t.Run("beside a bound profile in another letter case a different file is reported on its own", func(t *testing.T) {
		if !can.caseKeeps {
			t.Skip(horizonSkip["caseKeeps"])
		}
		rel := "docs/domain/p-case2.md"
		if spell.matcher(rel) || !slices.Contains(horizonAt(spell.findings, "freshness-invalid"), rel) ||
			!slices.Contains(horizonAt(spell.findings, "profile-frontmatter"), "docs/domain/P-Case2.md") {
			t.Errorf("%s", rel)
		}
	})
}
