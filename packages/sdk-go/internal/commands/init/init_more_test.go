package initcmd

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/conformance"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/frontmatter"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// The "<named owner>" placeholder must serialize literally in leji.json to stay
// byte-identical across SDKs (Node JSON.stringify / Python json.dumps); the
// ordered encoder disables Go's default HTML-escaping of <, >, &.
func TestSerializeManifestDoesNotHTMLEscapeOwner(t *testing.T) {
	a := defaultAnswers(t.TempDir(), Options{})
	a.ownerName = "<named owner>"
	a.ownerContact = ""
	_, ord := buildManifest(a, nil)
	out := serializeManifest(ord)
	if !bytes.Contains(out, []byte("<named owner>")) {
		t.Fatalf("leji.json should contain the literal owner placeholder; got:\n%s", out)
	}
	// No legitimate \u escapes exist, so any \u proves <, >, or & was HTML-escaped.
	if bytes.Contains(out, []byte{'\\', 'u'}) {
		t.Fatalf("leji.json must not contain \\u escapes (HTML escaping of <, >, &); got:\n%s", out)
	}
}

func TestValidateRelPathRejectsUnsafePaths(t *testing.T) {
	for _, p := range []string{"", "/abs/x", "./leading", ".", "a\\b", "../escape", "docs/../../etc"} {
		if err := validateRelPath(p); err == nil {
			t.Fatalf("validateRelPath(%q) should have errored", p)
		}
	}
	for _, p := range []string{"docs/boot-profile.md", "a/b/c.md", "leji.json"} {
		if err := validateRelPath(p); err != nil {
			t.Fatalf("validateRelPath(%q) unexpected error: %v", p, err)
		}
	}
}

func TestResolveUnderRoot(t *testing.T) {
	root := t.TempDir()
	if _, err := resolveUnderRoot(root, "docs/x.md"); err != nil {
		t.Fatalf("valid path errored: %v", err)
	}
	if _, err := resolveUnderRoot(root, "../escape"); err == nil {
		t.Fatal("traversal should be rejected")
	}
}

// All-blank interactive input: every prompt falls back to default (core layer).
func TestInitLayerInteractiveDefaults(t *testing.T) {
	res, err := InitLayer(Options{Dir: t.TempDir(), In: strings.NewReader(strings.Repeat("\n", 12)), Out: io.Discard})
	if err != nil {
		t.Fatalf("interactive init (defaults): %v", err)
	}
	if !contains(res.Written, "leji.json") {
		t.Fatalf("leji.json not written: %v", res.Written)
	}
	if got := manifest.ClaimedLevel(res.Manifest); got != "core" {
		t.Fatalf("default level = %q, want core", got)
	}
	for _, c := range []string{"domain", "system", "practice", "governance", "decisions"} {
		if _, ok := res.Manifest.Categories[c]; !ok {
			t.Fatalf("default categories should include %q, got %v", c, res.Manifest.Categories)
		}
	}
}

// Explicit answers are honored (name, root, practice category, indexed level);
// indexed writes the index + changelog.
func TestInitLayerInteractiveAnswers(t *testing.T) {
	answers := "acme\nA layer.\nctx\nJo\njo@example.com\ny\ny\ny\nn\ny\n"
	res, err := InitLayer(Options{Dir: t.TempDir(), In: strings.NewReader(answers), Out: io.Discard})
	if err != nil {
		t.Fatalf("interactive init (answers): %v", err)
	}
	if res.Manifest.Name != "acme" {
		t.Fatalf("name = %q, want acme", res.Manifest.Name)
	}
	if res.Manifest.RootPath != "ctx/" {
		t.Fatalf("rootPath = %q, want ctx/", res.Manifest.RootPath)
	}
	if got := manifest.ClaimedLevel(res.Manifest); got != "indexed" {
		t.Fatalf("level = %q, want indexed", got)
	}
	if _, ok := res.Manifest.Categories["practice"]; !ok {
		t.Fatalf("practice should be mapped (answered y), got %v", res.Manifest.Categories)
	}
	var gotIndex, gotChangelog bool
	for _, w := range res.Written {
		if strings.Contains(w, "context-index.json") {
			gotIndex = true
		}
		if strings.Contains(w, "context-changelog.json") {
			gotChangelog = true
		}
	}
	if !gotIndex || !gotChangelog {
		t.Fatalf("indexed init should write the index + changelog, got %v", res.Written)
	}
}

// --- --level as the default answer to the level question ---

// initLevel runs `leji init --name pin` with opts, every answer empty but last, the
// level question's, and returns the new directory, the claimed level and what the run
// showed.
func initLevel(t *testing.T, opts Options, last string) (string, string, string) {
	t.Helper()
	blanks := 9
	if opts.StdinTTY {
		blanks = 10 // the mode question, asked on a terminal
	}
	var out bytes.Buffer
	opts.Dir, opts.Name, opts.Out = t.TempDir(), "pin", &out
	opts.In = strings.NewReader(strings.Repeat("\n", blanks) + last + "\n")
	res, err := InitLayer(opts)
	if err != nil {
		t.Fatalf("init %+v: %v", opts, err)
	}
	return opts.Dir, manifest.ClaimedLevel(res.Manifest), out.String()
}

// levelQuestions is the questions the run shows in dir, in order, the level question
// ending in marker. The owner's two defaults come from the git configuration there.
func levelQuestions(dir string, tty bool, marker string) string {
	d := defaultAnswers(dir, Options{Name: "pin"})
	contact := "Primary owner (contact): "
	if d.ownerContact != "" {
		contact = "Primary owner (contact) (" + d.ownerContact + "): "
	}
	mode := ""
	if tty {
		mode = "Working mode (team/solo) (team): "
	}
	return "Layer name (pin): One-line description (Shared context layer for this repository.): " +
		"Context root (docs/): Primary owner (name) (" + d.ownerName + "): " + contact + mode +
		"Map domain (business language, product semantics)? [Y/n]: Map system (architecture, invariants)? [Y/n]: " +
		"Map practice (conventions, proven patterns)? [Y/n]: " +
		"Map governance (agent guardrails, operating rules)? [Y/n]: " +
		"Claim the indexed level (adds the machine changelog)? [" + marker + "]: "
}

// The level question's marker is checked where marker is set; a typed answer decides.
func TestInitLevelSetsTheDefaultAnswerToTheLevelQuestion(t *testing.T) {
	for _, c := range []struct {
		name, level, last, marker, claimed string
		tty                                bool
	}{
		{"indexed makes indexed the default", "indexed", "", "Y/n", "indexed", false},
		{"indexed, an answer of n claims core", "indexed", "n", "", "core", false},
		{"core keeps no as the default", "core", "", "y/N", "core", false},
		{"indexed makes indexed the default on a terminal", "indexed", "", "Y/n", "indexed", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir, claimed, out := initLevel(t, Options{Level: c.level, StdinTTY: c.tty}, c.last)
			if claimed != c.claimed {
				t.Fatalf("claimed level = %q, want %q", claimed, c.claimed)
			}
			_, err := os.Stat(filepath.Join(dir, "docs", "context-changelog.json"))
			if (err == nil) != (c.claimed == "indexed") {
				t.Fatalf("the machine changelog is written only at indexed: %v", err)
			}
			if want := levelQuestions(dir, c.tty, c.marker); c.marker != "" && !strings.HasPrefix(out, want) {
				t.Fatalf("the run showed\n%q\nwant it to begin\n%q", out, want)
			}
		})
	}
}

// --- the context root given at the prompt, as the core profile lists it ---

// initWithRoot runs `leji init` in a new directory, the context root answered at the
// prompt: domain and system mapped, practice not, governance as asked, the core level.
func initWithRoot(t *testing.T, root string, governance bool) string {
	t.Helper()
	dir := t.TempDir()
	mapGovernance := "n"
	if governance {
		mapGovernance = "y"
	}
	answers := []string{"demo-context", "A demo layer.", root, "Jo", "jo@acme.example", "y", "y", "n", mapGovernance, "n"}
	in := strings.NewReader(strings.Join(answers, "\n") + "\n")
	if _, err := InitLayer(Options{Dir: dir, In: in, Out: io.Discard}); err != nil {
		t.Fatalf("init with the root %q: %v", root, err)
	}
	return dir
}

// coreProfileReads is the core profile's `requiredRead` block, as written.
func coreProfileReads(t *testing.T, dir, root string) string {
	t.Helper()
	block := requiredReadBlockRe.FindStringSubmatch(readText(t, filepath.Join(dir, root, "agents", "core.md")))
	if block == nil {
		t.Fatalf("the core profile under %q has no requiredRead block", root)
	}
	return block[1]
}

// teamTopics is the page and the folder of each category in team mode.
var teamTopics = map[string][2]string{
	"domain":     {"product", "product"},
	"system":     {"engineering", "engineering"},
	"practice":   {"work", "work"},
	"governance": {"guardrails", "governance"},
	"decisions":  {"decisions", "decisions"},
}

// assertPlainIndexLines checks that each topic page names its directory plain: the index
// grammar has no quoted form.
func assertPlainIndexLines(t *testing.T, dir, root string) {
	t.Helper()
	for category, mapping := range manifest.LoadManifest(dir).Manifest.Categories {
		page, folder := teamTopics[category][0], teamTopics[category][1]
		if want := []string{root + "/context/" + page + ".md"}; !slices.Equal(mapping.Indexes, want) {
			t.Fatalf("the %s indexes = %q, want %q", category, mapping.Indexes, want)
		}
		text := readText(t, filepath.Join(dir, filepath.FromSlash(mapping.Indexes[0])))
		if line := "- path: " + root + "/" + folder + "/"; !slices.Contains(strings.Split(text, "\n"), line) {
			t.Fatalf("no line %q in:\n%s", line, text)
		}
	}
}

// Mirrors cli.test.ts "init: a context root YAML cannot carry plain is written
// double-quoted in the core profile, and the layer validates".
func TestInitARootYAMLCannotCarryPlainIsDoubleQuotedAndTheLayerValidates(t *testing.T) {
	// Written plain, `&ctx/...` opens an anchor, and the profile's frontmatter fails.
	for _, c := range []struct {
		governance bool
		second     string
	}{{true, "governance/"}, {false, "decisions/"}} {
		dir := initWithRoot(t, "&ctx", c.governance)
		if got, want := coreProfileReads(t, dir, "&ctx"), "  - \"&ctx/boot-profile.md\"\n  - \"&ctx/"+c.second+"\"\n"; got != want {
			t.Fatalf("requiredRead block = %q, want %q", got, want)
		}
		assertPlainIndexLines(t, dir, "&ctx")
		for _, f := range validateLayer(t, dir, false).Findings {
			if f.Severity == findings.Error {
				t.Fatalf("validate error: %+v", f)
			}
		}
	}
}

// Mirrors cli.test.ts "init: the core profile's entries are the root as given, whatever
// replacement patterns it holds".
func TestInitTheCoreProfileEntriesAreTheRootAsGivenWhateverPatternsItHolds(t *testing.T) {
	for _, root := range []string{"my$docs", "a$$b"} {
		dir := initWithRoot(t, root, false)
		if got, want := coreProfileReads(t, dir, root), "  - "+root+"/boot-profile.md\n  - "+root+"/decisions/\n"; got != want {
			t.Fatalf("requiredRead block = %q, want %q", got, want)
		}
	}
}

// Mirrors cli.test.ts "init: a root that reads back plain and holds no $ is written plain".
func TestInitARootThatReadsBackPlainAndHoldsNoDollarIsWrittenPlain(t *testing.T) {
	for _, root := range []string{"my docs", "it's ctx"} {
		dir := initWithRoot(t, root, true)
		if got, want := coreProfileReads(t, dir, root), "  - "+root+"/boot-profile.md\n  - "+root+"/governance/\n"; got != want {
			t.Fatalf("requiredRead block = %q, want %q", got, want)
		}
		assertPlainIndexLines(t, dir, root)
	}
}

// --- the owner's name given at the prompt, as the first decision record lists it ---

// initWithOwner runs `leji init` in a new directory, the owner's name answered at the
// prompt: domain and system mapped, practice and governance not, the core level.
func initWithOwner(t *testing.T, owner string) string {
	t.Helper()
	dir := t.TempDir()
	answers := []string{"demo-context", "A demo layer.", "docs", owner, "jane@example.invalid", "y", "y", "n", "n", "n"}
	in := strings.NewReader(strings.Join(answers, "\n") + "\n")
	if _, err := InitLayer(Options{Dir: dir, In: in, Out: io.Discard}); err != nil {
		t.Fatalf("init with the owner %q: %v", owner, err)
	}
	return dir
}

func firstDecision(t *testing.T, dir string) string {
	t.Helper()
	return readText(t, filepath.Join(dir, "docs", "decisions", "0001-adopt-leji.md"))
}

func assertValidates(t *testing.T, dir string) {
	t.Helper()
	for _, f := range validateLayer(t, dir, false).Findings {
		if f.Severity == findings.Error {
			t.Fatalf("validate error: %+v", f)
		}
	}
}

// Mirrors cli.test.ts "init: an owner name YAML cannot carry plain is written
// double-quoted in the first decision record, and the layer validates".
func TestInitAnOwnerNameYAMLCannotCarryPlainIsDoubleQuotedAndTheLayerValidates(t *testing.T) {
	// Written plain, `@jane` cannot start a scalar, so the record does not parse, and
	// `Jane Doe #1` reads back as `Jane Doe`, since a space before `#` opens a comment.
	for _, owner := range []string{"@jane", "Jane Doe #1"} {
		dir := initWithOwner(t, owner)
		record := firstDecision(t, dir)
		if !strings.Contains(record, "\ndeciders:\n  - \""+owner+"\"\n---\n") {
			t.Fatalf("the first decision record for %q:\n%s", owner, record)
		}
		fm := frontmatter.Parse(record)
		if deciders, _ := fm.Data["deciders"].([]any); fm.Error != "" || len(deciders) != 1 || deciders[0] != owner {
			t.Fatalf("the record's deciders read back as %#v (%s)", fm.Data["deciders"], fm.Error)
		}
		if !strings.Contains(record, "and "+owner+" owns the layer") {
			t.Fatalf("the record's body does not name %q:\n%s", owner, record)
		}
		if got := manifest.LoadManifest(dir).Manifest.Owners.Primary.Name; got != owner {
			t.Fatalf("leji.json owner name = %q, want %q", got, owner)
		}
		assertValidates(t, dir)
	}
}

// Mirrors cli.test.ts "a name that reads back plain is written plain".
func TestANameThatReadsBackPlainIsWrittenPlain(t *testing.T) {
	var layers []string
	for _, owner := range []string{"Jane Doe", "yes", "O'Brien"} {
		dir := initWithOwner(t, owner)
		if record := firstDecision(t, dir); !strings.Contains(record, "\ndeciders:\n  - "+owner+"\n---\n") {
			t.Fatalf("the first decision record for %q:\n%s", owner, record)
		}
		assertValidates(t, dir)
		layers = append(layers, dir)
	}
	dir := layers[0]
	for _, c := range []struct{ name, role, head string }{
		{"yes", "", "id: yes\nname: yes\nrole: reviewer\n"},
		{"porter", "advisor", "id: porter\nname: porter\nrole: advisor\n"},
	} {
		if _, err := AddAgent(dir, manifest.LoadManifest(dir).Manifest, AgentOptions{Name: c.name, Role: c.role}); err != nil {
			t.Fatalf("AddAgent %s: %v", c.name, err)
		}
		if profile := readText(t, filepath.Join(dir, "docs", "agents", c.name+".md")); !strings.HasPrefix(profile, "---\n"+c.head+"inherits: core\n") {
			t.Fatalf("the profile for %q opens:\n%s", c.name, profile)
		}
	}
	assertValidates(t, dir)
}

func hasMachineKey(t *testing.T, dir string) bool {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "leji.json"))
	if err != nil {
		t.Fatalf("read leji.json: %v", err)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(b, &obj); err != nil {
		t.Fatalf("parse leji.json: %v", err)
	}
	_, ok := obj["machine"]
	return ok
}

// Core init emits no machine block; decisions and agents still resolve to their
// defaults under rootPath.
func TestInitEmitsNoMachineBlockCore(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("init: %v", err)
	}
	if res.Manifest.Machine != nil {
		t.Fatalf("in-memory manifest should carry no machine block, got %#v", res.Manifest.Machine)
	}
	if hasMachineKey(t, dir) {
		t.Fatal("leji.json on disk should have no machine key")
	}
	for _, rel := range []string{"docs/decisions/0001-adopt-leji.md", "docs/agents/core.md"} {
		if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
			t.Fatalf("%s should exist at its default location: %v", rel, err)
		}
	}
}

// Indexed init: no machine key, yet index and changelog are written at the
// defaults and the resolvers find them.
func TestIndexedInitNoMachineKeyButFilesAtDefaults(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true, Level: "indexed", Name: "acme-context"})
	if err != nil {
		t.Fatalf("init: %v", err)
	}
	if res.Manifest.Machine != nil {
		t.Fatalf("no machine block even at indexed level, got %#v", res.Manifest.Machine)
	}
	if hasMachineKey(t, dir) {
		t.Fatal("leji.json on disk should have no machine key")
	}
	for _, rel := range []string{"docs/context-index.json", "docs/context-changelog.json"} {
		if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
			t.Fatalf("%s should be written at its default location: %v", rel, err)
		}
	}
	if !contains(res.Written, "docs/context-index.json") {
		t.Fatalf("written should include docs/context-index.json, got %v", res.Written)
	}

	// Git baseline lets conformance verify indexed (changelog append-only +
	// git-required derive from it). A repository alone is not enough: append-only
	// compares against HEAD, so the tree has to be committed.
	gitInit(t, dir)
	gitCommitAll(t, dir)

	validation := validateLayer(t, dir, false)
	for _, f := range validation.Findings {
		if f.Severity == findings.Error {
			t.Fatalf("indexed init should validate without errors, got %v", validation.Findings)
		}
	}
	report, rerr := conformance.Report(dir, false)
	if rerr != nil {
		t.Fatalf("conformance: %v", rerr)
	}
	if got := report.VerifiedLevel; got != "indexed" {
		t.Fatalf("conformance verifiedLevel = %q, want indexed", got)
	}
}

// Mirrors units.test.ts "init: a .gitignore that is not UTF-8 keeps its bytes".
func TestInitKeepsTheBytesOfAGitignoreThatIsNotUTF8(t *testing.T) {
	for _, row := range []struct{ name, before, after string }{
		{"a trailing line feed", "node_modules/\n# caf\xe9 \xff\n", "node_modules/\n# caf\xe9 \xff\n.leji/\n"},
		{"no trailing line feed", "node_modules/\n# caf\xe9", "node_modules/\n# caf\xe9\n.leji/\n"},
		{"already ignoring .leji/", "node_modules/\n# caf\xe9\n.leji/\n", "node_modules/\n# caf\xe9\n.leji/\n"},
	} {
		t.Run(row.name, func(t *testing.T) {
			dir := t.TempDir()
			gitignore := filepath.Join(dir, ".gitignore")
			if err := os.WriteFile(gitignore, []byte(row.before), 0o644); err != nil {
				t.Fatal(err)
			}
			if _, err := InitLayer(Options{Dir: dir, Yes: true, Name: "demo-context"}); err != nil {
				t.Fatalf("InitLayer: %v", err)
			}
			data, err := os.ReadFile(gitignore)
			if err != nil {
				t.Fatal(err)
			}
			if string(data) != row.after {
				t.Fatalf("bytes %q, want %q", data, row.after)
			}
		})
	}
}

// Mirrors units.test.ts "init: a .gitignore whose .leji/ line ends in CRLF gets no
// second line". A checkout that converts line endings hands the line back as `.leji/`
// then CRLF, and it is still the line. Only a CR directly before a line feed is read
// that way: a lone CR, or CR CR LF, leaves a line that is not `.leji/`, so one is
// appended.
func TestInitAGitignoreWhoseLejiLineEndsInCRLFGetsNoSecondLine(t *testing.T) {
	for _, row := range []struct{ name, before, after string }{
		{"CRLF on every line", "node_modules/\r\n.leji/\r\n", "node_modules/\r\n.leji/\r\n"},
		{"CRLF on the .leji/ line only", "node_modules/\n.leji/\r\n", "node_modules/\n.leji/\r\n"},
		{".leji/ first, then a comment, CRLF", ".leji/\r\n# mine\r\n", ".leji/\r\n# mine\r\n"},
		{"LF on every line", "node_modules/\n.leji/\n", "node_modules/\n.leji/\n"},
		{"CRLF, then .leji/ with no final line break", "node_modules/\r\n.leji/", "node_modules/\r\n.leji/"},
		{"a lone CR after .leji/ at the end", "node_modules/\n.leji/\r", "node_modules/\n.leji/\r\n.leji/\n"},
		{"a lone CR inside the line", "node_modules/\n.l\reji/\n", "node_modules/\n.l\reji/\n.leji/\n"},
		{"CR CR LF on every line", "node_modules/\r\r\n.leji/\r\r\n", "node_modules/\r\r\n.leji/\r\r\n.leji/\n"},
		{"CRLF, and only docs/.leji/", "node_modules/\r\ndocs/.leji/\r\n", "node_modules/\r\ndocs/.leji/\r\n.leji/\n"},
	} {
		t.Run(row.name, func(t *testing.T) {
			dir := t.TempDir()
			gitignore := filepath.Join(dir, ".gitignore")
			if err := os.WriteFile(gitignore, []byte(row.before), 0o644); err != nil {
				t.Fatal(err)
			}
			if _, err := InitLayer(Options{Dir: dir, Yes: true, Name: "demo-context"}); err != nil {
				t.Fatalf("InitLayer: %v", err)
			}
			data, err := os.ReadFile(gitignore)
			if err != nil {
				t.Fatal(err)
			}
			if string(data) != row.after {
				t.Fatalf("bytes %q, want %q", data, row.after)
			}
		})
	}
}

// init writes `.leji/` to a repo-root .gitignore, idempotently and without
// adding it to the written list.
func TestInitWritesGitignore(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("InitLayer: %v", err)
	}
	gitignore := filepath.Join(dir, ".gitignore")
	data, err := os.ReadFile(gitignore)
	if err != nil {
		t.Fatalf("expected .gitignore at the repo root: %v", err)
	}
	lines := strings.Split(string(data), "\n")
	count := 0
	for _, l := range lines {
		if l == ".leji/" {
			count++
		}
	}
	if count != 1 {
		t.Fatalf(".leji/ should appear exactly once, got %d in %q", count, data)
	}
	if contains(res.Written, ".gitignore") {
		t.Fatalf(".gitignore must not be in the written list, got %v", res.Written)
	}
}
