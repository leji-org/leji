package conformancetest

// Go equivalents of profile-read.test.ts: a requiredRead entry that names nothing in
// the layer is a warning at the profile that lists it. An entry resolves the way an
// index entry does, so several cases here put one spelling in both places and compare
// the verdicts. Each case edits a temp copy of the minimal layer; links are planted
// after the copy, so no copy helper ever meets a symlink.

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	initcmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/init"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

const (
	profileReadCore        = "docs/agents/core.md"
	profileReadDomainIndex = "docs/context/domain.md"
)

type profileRead struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

func profileReadAt(rel, entry, tail string) profileRead {
	return profileRead{Path: rel, Message: "requiredRead entry \"" + entry + "\" " + tail}
}

func profileReadLayer(t *testing.T) string {
	t.Helper()
	return copyTree(t, filepath.Join(repoRoot(t), "fixtures", "valid-minimal-core"))
}

// profileReadOutside is a directory outside every layer, holding a file and a
// directory a link can name.
func profileReadOutside(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	writeFixtureFile(t, dir, "file.md", "# Outside\n")
	writeFixtureFile(t, dir, "dir/y.md", "# Outside\n")
	return dir
}

type profileSpec struct {
	id       string
	role     string
	inherits string
	reads    []string
	// noAsk leaves out mustAskWhen on a profile that would otherwise carry it; a
	// profile that inherits never writes it.
	noAsk bool
}

// writeProfile writes each entry as a JSON string, which YAML reads as a
// double-quoted scalar, so an escape (`\u0000`) reaches the frontmatter parser as
// authored.
func writeProfile(t *testing.T, dir, rel string, p profileSpec) {
	t.Helper()
	role := p.role
	if role == "" {
		role = "core"
		if p.inherits != "" {
			role = "reviewer"
		}
	}
	lines := []string{"---", "id: " + p.id, "name: " + p.id, "role: " + role}
	if p.inherits != "" {
		lines = append(lines, "inherits: "+p.inherits)
	}
	if p.reads != nil {
		lines = append(lines, "requiredRead:")
		for _, r := range p.reads {
			quoted, err := json.Marshal(r)
			if err != nil {
				t.Fatal(err)
			}
			lines = append(lines, "  - "+string(quoted))
		}
	}
	if p.inherits == "" && !p.noAsk {
		lines = append(lines, "mustAskWhen:", "  - the change is destructive or hard to reverse")
	}
	lines = append(lines, "---", "", "# "+p.id, "")
	writeFixtureFile(t, dir, rel, strings.Join(lines, "\n"))
}

// writeProfileReadIndex writes the domain index listing entries alone. A NUL in an
// entry is a 0x00 byte in the file, as an author's editor would leave it.
func writeProfileReadIndex(t *testing.T, dir string, entries []string) {
	t.Helper()
	readmeWriteIndex(t, dir, profileReadDomainIndex, "Domain context", entries)
}

func profileReadsIn(fs []findings.Finding) []profileRead {
	out := []profileRead{}
	for _, f := range fs {
		if f.Rule == "profile-read-missing" {
			out = append(out, profileRead{Path: f.Path, Message: f.Message})
		}
	}
	return out
}

func profileReadsOf(t *testing.T, dir string) []profileRead {
	t.Helper()
	return profileReadsIn(validateLayer(t, dir, false).Findings)
}

func wantProfileReads(t *testing.T, got, want []profileRead) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("profile-read-missing findings:\n got=%q\nwant=%q", got, want)
	}
}

// tailAfter is the tail of the one finding whose message opens with prefix, or ""
// when there is none.
func tailAfter(t *testing.T, found []findings.Finding, prefix string) string {
	t.Helper()
	if len(found) > 1 {
		t.Fatalf("at most one finding: %+v", found)
	}
	if len(found) == 0 {
		return ""
	}
	tail, ok := strings.CutPrefix(found[0].Message, prefix)
	if !ok {
		t.Fatalf("message %q does not open with %q", found[0].Message, prefix)
	}
	return tail
}

// indexTail is the verdict the domain index gives entry, in the words a requiredRead
// entry would get: an empty directory still resolved, and the index's markdown test
// is its own, so a file is a finding only where the authored `/` says it should be a
// directory. "" stands for no finding.
func indexTail(t *testing.T, fs []findings.Finding, entry string) string {
	t.Helper()
	var found []findings.Finding
	for _, f := range fs {
		if f.Path == profileReadDomainIndex && strings.HasPrefix(f.Rule, "index-entry-") {
			found = append(found, f)
		}
	}
	if len(found) == 1 && found[0].Rule == "index-entry-empty" {
		return ""
	}
	if len(found) == 1 && found[0].Rule == "index-entry-not-markdown" {
		if want := "entry \"" + entry + "\" is not a markdown file"; found[0].Message != want {
			t.Fatalf("got %q, want %q", found[0].Message, want)
		}
		if strings.HasSuffix(entry, "/") {
			return "is not a directory"
		}
		return ""
	}
	return tailAfter(t, found, "entry \""+entry+"\" ")
}

func readTail(t *testing.T, fs []findings.Finding, entry string) string {
	t.Helper()
	var found []findings.Finding
	for _, f := range fs {
		if f.Path == profileReadCore && f.Rule == "profile-read-missing" {
			found = append(found, f)
		}
	}
	return tailAfter(t, found, "requiredRead entry \""+entry+"\" ")
}

func TestProfileReadAnEntryThatLeavesTheRootThroughALinkIsTheEscape(t *testing.T) {
	dir := profileReadLayer(t)
	out := profileReadOutside(t)
	containmentLink(t, dir, "docs/out-file.md", filepath.Join(out, "file.md"))
	containmentLink(t, dir, "docs/out-dir", filepath.Join(out, "dir"))
	containmentLink(t, dir, "docs/dangle-out.md", filepath.Join(out, "missing.md"))
	containmentLink(t, dir, "docs/dangle-in.md", "never-created.md")
	writeProfile(t, dir, profileReadCore, profileSpec{
		id:    "core",
		reads: []string{"docs/out-file.md", "docs/out-dir/", "docs/dangle-out.md", "docs/dangle-in.md"},
	})
	wantProfileReads(t, profileReadsOf(t, dir), []profileRead{
		profileReadAt(profileReadCore, "docs/dangle-in.md", "does not exist"),
		profileReadAt(profileReadCore, "docs/dangle-out.md", "escapes the layer root"),
		profileReadAt(profileReadCore, "docs/out-dir/", "escapes the layer root"),
		profileReadAt(profileReadCore, "docs/out-file.md", "escapes the layer root"),
	})
}

func TestProfileReadAProfileBoundOnlyThroughTheAgentsMapIsJudgedAtItsDeclaredPath(t *testing.T) {
	dir := profileReadLayer(t)
	containmentSetManifest(t, dir, func(m map[string]any) {
		m["agents"] = map[string]any{"reviewer": "roles/reviewer.md", "core": profileReadCore}
	})
	writeProfile(t, dir, "roles/reviewer.md", profileSpec{
		id:    "reviewer",
		role:  "reviewer",
		reads: []string{"docs/boot-profile.md", "docs/missing-review.md"},
	})
	writeProfile(t, dir, profileReadCore, profileSpec{id: "core", reads: []string{"docs/missing-core.md"}})
	wantProfileReads(t, profileReadsOf(t, dir), []profileRead{
		profileReadAt(profileReadCore, "docs/missing-core.md", "does not exist"),
		profileReadAt("roles/reviewer.md", "docs/missing-review.md", "does not exist"),
	})
}

func TestProfileReadAProfileTheSchemaRefusesIsNotJudged(t *testing.T) {
	dir := profileReadLayer(t)
	writeProfile(t, dir, "docs/agents/no-ask.md", profileSpec{
		id: "no-ask", role: "reviewer", reads: []string{"docs/missing-a.md"}, noAsk: true,
	})
	writeProfile(t, dir, "docs/agents/climbs.md", profileSpec{
		id: "climbs", role: "reviewer", reads: []string{"../outside.md", "docs/missing-b.md"},
	})
	writeProfile(t, dir, profileReadCore, profileSpec{id: "core", reads: []string{"docs/missing-c.md"}})
	fs := validateLayer(t, dir, false).Findings
	wantProfileReads(t, profileReadsIn(fs), []profileRead{
		profileReadAt(profileReadCore, "docs/missing-c.md", "does not exist"),
	})
	// How many errors one violation raises is the schema engine's own business, so only
	// their presence is pinned.
	for _, rel := range []string{"docs/agents/no-ask.md", "docs/agents/climbs.md"} {
		if !containsStr(containmentRulesAt(fs, rel), "profile-frontmatter") {
			t.Fatalf("%s keeps its profile-frontmatter error: %v", rel, containmentRulesAt(fs, rel))
		}
	}
}

func TestProfileReadEachProfileAnswersForTheEntriesItLists(t *testing.T) {
	dir := profileReadLayer(t)
	writeProfile(t, dir, profileReadCore, profileSpec{id: "core", reads: []string{"docs/missing-shared.md"}})
	writeProfile(t, dir, "docs/agents/adds.md", profileSpec{
		id: "adds", inherits: "core", reads: []string{"docs/missing-shared.md", "docs/missing-own.md"},
	})
	writeProfile(t, dir, "docs/agents/omits.md", profileSpec{id: "omits", inherits: "core"})
	fs := validateLayer(t, dir, false).Findings
	wantProfileReads(t, profileReadsIn(fs), []profileRead{
		profileReadAt("docs/agents/adds.md", "docs/missing-own.md", "does not exist"),
		profileReadAt("docs/agents/adds.md", "docs/missing-shared.md", "does not exist"),
		profileReadAt(profileReadCore, "docs/missing-shared.md", "does not exist"),
	})
	for _, f := range fs {
		if f.Rule != "profile-read-missing" {
			continue
		}
		// The rule, the severity, the path and the message, and nothing else.
		bare := findings.New(f.Rule, findings.Warning, f.Message, f.Path)
		if !reflect.DeepEqual(f, bare) {
			t.Fatalf("finding carries more than its four fields: %+v", f)
		}
	}
	if findings.HasErrors(fs) {
		t.Fatalf("the layer has an error: %+v", fs)
	}
}

func TestProfileReadTwoProfilesWithOneIDAndAnEntryListedTwice(t *testing.T) {
	dir := profileReadLayer(t)
	writeProfile(t, dir, "docs/agents/first.md", profileSpec{
		id: "twin", role: "reviewer", reads: []string{"docs/missing-first.md"},
	})
	writeProfile(t, dir, "docs/agents/second.md", profileSpec{
		id: "twin", role: "reviewer", reads: []string{"docs/missing-second.md"},
	})
	writeProfile(t, dir, "docs/agents/twice.md", profileSpec{
		id: "twice", role: "reviewer", reads: []string{"docs/missing-twice.md", "docs/missing-twice.md"},
	})
	fs := validateLayer(t, dir, false).Findings
	if !containsStr(containmentRules(fs), "id-duplicate") {
		t.Fatalf("the shared id is still reported: %v", containmentRules(fs))
	}
	// The count of warnings is the count of lines to edit.
	wantProfileReads(t, profileReadsIn(fs), []profileRead{
		profileReadAt("docs/agents/first.md", "docs/missing-first.md", "does not exist"),
		profileReadAt("docs/agents/second.md", "docs/missing-second.md", "does not exist"),
		profileReadAt("docs/agents/twice.md", "docs/missing-twice.md", "does not exist"),
		profileReadAt("docs/agents/twice.md", "docs/missing-twice.md", "does not exist"),
	})
}

// plantProfileReadShapes plants every shape the spelling table names, once per run.
func plantProfileReadShapes(t *testing.T, dir, out string) {
	t.Helper()
	writeFixtureFile(t, dir, "docs/domain/sub/inner.md", "# Inner\n")
	writeFixtureFile(t, dir, "docs/domain/notes.txt", "notes\n")
	containmentLink(t, dir, "docs/domain/out-file.md", filepath.Join(out, "file.md"))
	containmentLink(t, dir, "docs/domain/dangle-out.md", filepath.Join(out, "missing.md"))
	containmentLink(t, dir, "docs/domain/dangle-in.md", "never-created.md")
	containmentLink(t, dir, "docs/domain/alias-out", filepath.Join(out, "dir"))
	containmentLink(t, dir, "docs/domain/in-link.md", "overview.md")
	containmentLink(t, dir, "docs/domain/dir-link", "sub")
}

func TestProfileReadAnEntryGetsTheVerdictTheSameSpellingGetsAsAnIndexEntry(t *testing.T) {
	// No self-referential link and no loop here: their resolution is the one that needs
	// a deadline, and the test of the three link shapes below runs it in a child.
	spellings := []string{
		"docs/domain/overview.md",
		"docs/domain/sub/",
		"docs/domain/sub",
		"docs/domain/missing.md",
		"docs/domain/missing-dir/",
		"docs/domain/overview.md/",
		"docs//domain///sub//inner.md",
		"docs/./domain/sub/./inner.md",
		"docs/domain/out-file.md",
		"docs/domain/dangle-out.md",
		"docs/domain/dangle-out.md/",
		"docs/domain/dangle-in.md",
		"docs/domain/dangle-in.md/",
		"docs/domain/alias-out/y.md",
		"docs/domain/in-link.md",
		"docs/domain/dir-link/",
		"docs/domain/dir-link",
		"docs/domain/overview.md/x.md",
		"docs/domain/notes.txt",
		"docs/domain/notes.txt/",
		"docs/domain/fifo",
		"docs/domain/fifo/",
	}
	for _, entry := range spellings {
		t.Run(entry, func(t *testing.T) {
			dir := profileReadLayer(t)
			if strings.Contains(entry, "fifo") {
				mkfifo, err := exec.LookPath("mkfifo")
				if err != nil {
					t.Skip("no mkfifo here")
				}
				// Made and listed, never opened: a write to it would block.
				if out, err := exec.Command(mkfifo, filepath.Join(dir, "docs", "domain", "fifo")).CombinedOutput(); err != nil {
					t.Fatalf("mkfifo: %v %s", err, out)
				}
			} else {
				plantProfileReadShapes(t, dir, profileReadOutside(t))
			}
			writeProfileReadIndex(t, dir, []string{entry})
			writeProfile(t, dir, profileReadCore, profileSpec{id: "core", reads: []string{entry}})
			fs := validateLayer(t, dir, false).Findings
			if got, want := readTail(t, fs, entry), indexTail(t, fs, entry); got != want {
				t.Fatalf("requiredRead %q, index entry %q", got, want)
			}
		})
	}
	// A row that never produced a finding would compare "" with ""; this pins that the
	// rule reports what the table compares.
	dir := profileReadLayer(t)
	plantProfileReadShapes(t, dir, profileReadOutside(t))
	writeProfile(t, dir, profileReadCore, profileSpec{
		id: "core", reads: []string{"docs/domain/missing.md", "docs/domain/out-file.md"},
	})
	wantProfileReads(t, profileReadsOf(t, dir), []profileRead{
		profileReadAt(profileReadCore, "docs/domain/missing.md", "does not exist"),
		profileReadAt(profileReadCore, "docs/domain/out-file.md", "escapes the layer root"),
	})
}

func TestProfileReadAFreshScaffoldNamesOnlyWhatItWritesAndTheRuleReadsIt(t *testing.T) {
	for _, level := range []string{"core", "indexed"} {
		t.Run(level, func(t *testing.T) {
			dir := t.TempDir()
			if _, err := initcmd.InitLayer(initcmd.Options{Dir: dir, Yes: true, Level: level}); err != nil {
				t.Fatal(err)
			}
			load := manifest.LoadManifest(dir)
			if load.Manifest == nil {
				t.Fatalf("the scaffold's manifest loads: %+v", load.Findings)
			}
			if _, err := initcmd.AddAgent(dir, load.Manifest, initcmd.AgentOptions{Name: "porter"}); err != nil {
				t.Fatal(err)
			}
			wantProfileReads(t, profileReadsOf(t, dir), []profileRead{})
			// Without this half, an empty list could mean the scaffolded profiles were
			// never read.
			if err := os.Rename(filepath.Join(dir, "docs", "boot-profile.md"), filepath.Join(dir, "docs", "boot.md")); err != nil {
				t.Fatal(err)
			}
			wantProfileReads(t, profileReadsOf(t, dir), []profileRead{
				profileReadAt(profileReadCore, "docs/boot-profile.md", "does not exist"),
				profileReadAt("docs/agents/porter.md", "docs/boot-profile.md", "does not exist"),
			})
		})
	}
}

func TestProfileReadAnEntryNoFilesystemCallCanTakeDoesNotExistAndNoEntryEndsTheCommand(t *testing.T) {
	// Each row: the entry in a profile and, where an index file can carry it, alone in
	// the domain index. ValidateLayer returning at all is part of what each row pins.
	// A plant may return what undoes it, run once the layer has been judged.
	row := func(t *testing.T, entry string, plant func(dir string) func(), read, index string) {
		t.Helper()
		dir := profileReadLayer(t)
		writeProfile(t, dir, profileReadCore, profileSpec{id: "core", reads: []string{entry}})
		writeProfileReadIndex(t, dir, []string{entry})
		if undo := plant(dir); undo != nil {
			defer undo()
		}
		fs := validateLayer(t, dir, false).Findings
		if got := readTail(t, fs, entry); got != read {
			t.Fatalf("requiredRead: got %q, want %q", got, read)
		}
		if got := indexTail(t, fs, entry); got != index {
			t.Fatalf("index entry: got %q, want %q", got, index)
		}
	}
	none := func(string) func() { return nil }

	// Decided on the spelling, before anything is read; the index entry keeps the
	// escape it reports today.
	t.Run("a NUL inside a name", func(t *testing.T) {
		row(t, "docs/a\x00b.md", none, "does not exist", "escapes the layer root")
	})
	t.Run("a NUL under a directory linked out of the root", func(t *testing.T) {
		out := profileReadOutside(t)
		row(t, "docs/domain/alias-out/\x00.md", func(dir string) func() {
			containmentLink(t, dir, "docs/domain/alias-out", filepath.Join(out, "dir"))
			return nil
		}, "does not exist", "escapes the layer root")
	})

	t.Run("an unpaired surrogate", func(t *testing.T) {
		// Go's YAML parser refuses the escape, so the profile is a frontmatter error and
		// its entries are never judged.
		dir := profileReadLayer(t)
		writeFixtureFile(t, dir, "docs/domain/\ufffd.md", "# Replacement\n")
		writeFixtureFile(t, dir, profileReadCore, strings.Join([]string{
			"---", "id: core", "name: core", "role: core",
			"requiredRead:", `  - "docs/domain/\ud800.md"`,
			"mustAskWhen:", "  - the change is destructive or hard to reverse",
			"---", "", "# core", "",
		}, "\n"))
		fs := validateLayer(t, dir, false).Findings
		wantProfileReads(t, profileReadsIn(fs), []profileRead{})
		if !containsStr(containmentRulesAt(fs, profileReadCore), "profile-frontmatter") {
			t.Fatalf("the escape is refused at the frontmatter: %v", containmentRulesAt(fs, profileReadCore))
		}
	})

	// The filesystem answers these, and this SDK's resolver fails closed on the answer.
	t.Run("a name longer than the filesystem holds", func(t *testing.T) {
		row(t, "docs/domain/"+strings.Repeat("a", 300), none, "escapes the layer root", "escapes the layer root")
	})
	t.Run("an entry under a directory the run cannot search", func(t *testing.T) {
		// Windows has no such mode, and the superuser reads through any mode.
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("this run reads through any directory mode")
		}
		row(t, "docs/domain/locked/x.md", func(dir string) func() {
			writeFixtureFile(t, dir, "docs/domain/locked/x.md", "# Locked\n")
			locked := filepath.Join(dir, "docs", "domain", "locked")
			if err := os.Chmod(locked, 0o000); err != nil {
				t.Fatal(err)
			}
			// Restored so the temp tree can be removed.
			return func() { _ = os.Chmod(locked, 0o755) }
		}, "escapes the layer root", "escapes the layer root")
	})
}

const (
	profileReadChildDeadline = 30 * time.Second
	profileReadChildEnv      = "LEJI_PROFILE_READ_CHILD"
	profileReadChildMarker   = "leji-profile-read-child: "
)

// profileReadsInChild is the rule's findings for root, from a child process killed at
// a deadline. A resolution that ends on the resolver's own hop budget never yields, so
// a resolution that never returns would hang the run instead of failing it; the
// deadline turns that into a red test. The child is this test binary, running
// TestProfileReadChildHelper alone.
func profileReadsInChild(t *testing.T, root string) []profileRead {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), profileReadChildDeadline)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestProfileReadChildHelper$")
	cmd.Env = append(os.Environ(), profileReadChildEnv+"="+root)
	out, err := cmd.Output()
	if ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("the child was killed at the %v deadline: a resolution never returned", profileReadChildDeadline)
	}
	if err != nil {
		t.Fatalf("the child failed: %v\n%s", err, out)
	}
	reads := []profileRead{}
	for _, line := range strings.Split(string(out), "\n") {
		if body, ok := strings.CutPrefix(line, profileReadChildMarker); ok {
			var r profileRead
			if err := json.Unmarshal([]byte(body), &r); err != nil {
				t.Fatalf("the child's answer %q: %v", body, err)
			}
			reads = append(reads, r)
		}
	}
	return reads
}

// TestProfileReadChildHelper is the child profileReadsInChild runs; outside it, it skips.
func TestProfileReadChildHelper(t *testing.T) {
	root := os.Getenv(profileReadChildEnv)
	if root == "" {
		t.Skip("runs only as the child of profileReadsInChild")
	}
	for _, r := range profileReadsOf(t, root) {
		line, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Println(profileReadChildMarker + string(line))
	}
}

func TestProfileReadASelfReferentialLinkALoopAndAPathUnderAFileAreTheEscapeHere(t *testing.T) {
	// The resolver cannot settle any of the three, and this SDK fails closed. The Python
	// SDK reports them as not existing, the message its index entry gives them too.
	dir := profileReadLayer(t)
	containmentLink(t, dir, "docs/domain/self.md", "missing/../self.md")
	containmentLink(t, dir, "docs/domain/loop-a", "loop-b")
	containmentLink(t, dir, "docs/domain/loop-b", "loop-a")
	writeProfile(t, dir, profileReadCore, profileSpec{
		id:    "core",
		reads: []string{"docs/domain/self.md", "docs/domain/loop-a", "docs/domain/overview.md/x.md"},
	})
	wantProfileReads(t, profileReadsInChild(t, dir), []profileRead{
		profileReadAt(profileReadCore, "docs/domain/loop-a", "escapes the layer root"),
		profileReadAt(profileReadCore, "docs/domain/overview.md/x.md", "escapes the layer root"),
		profileReadAt(profileReadCore, "docs/domain/self.md", "escapes the layer root"),
	})
}
