package cli

// A layer exactly as `leji init` or `leji adopt` writes it is leji's own output, so it
// has to pass leji's own strict gate, while `leji validate --content` still says it is
// unfilled. The scaffold's angle-bracket placeholders are written with a backslash before
// their `<`: CommonMark then reads them as text, which the rendering lint accepts and a
// viewer shows, and the placeholder pattern still matches them in the raw file.
//
// The scaffold reads the owner from `git config user.name` in the process's working
// directory, so a machine with a git identity never sees the fallback owner. Each case
// sets the identity it needs through git's environment configuration. Mirrors
// scaffold-strict.test.ts.

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/frontmatter"
)

// scaffoldFallbackOwner is the owner the scaffold writes when git has no `user.name`.
const scaffoldFallbackOwner = "<named owner>"

// forceOwner sets git's `user.name` to name for the rest of the test; an empty name is
// no identity.
func forceOwner(t *testing.T, name string) {
	t.Helper()
	t.Setenv("GIT_CONFIG_COUNT", "1")
	t.Setenv("GIT_CONFIG_KEY_0", "user.name")
	t.Setenv("GIT_CONFIG_VALUE_0", name)
}

// scaffold runs one CLI command that writes a layer, and fails the test on a non-zero exit.
func scaffold(t *testing.T, argv ...string) {
	t.Helper()
	if code, _, errs := captureRun(t, argv); code != 0 {
		t.Fatalf("%v: exit %d: %s", argv, code, errs)
	}
}

// vendorRepo is a committed repository holding a vendor entrypoint with content, for
// `leji adopt`.
func vendorRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("# Project notes\n\nUse pnpm for every install.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"init", "-q"},
		{"add", "-A"},
		{"-c", "user.name=T", "-c", "user.email=t@e.com", "commit", "-q", "-m", "seed"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	return dir
}

var scaffoldShapes = []struct {
	name string
	make func(t *testing.T) string
}{
	{"init", func(t *testing.T) string {
		dir := t.TempDir()
		scaffold(t, "init", "--yes", "--dir", dir)
		return dir
	}},
	{"init --level indexed", func(t *testing.T) string {
		dir := t.TempDir()
		scaffold(t, "init", "--yes", "--level", "indexed", "--dir", dir)
		return dir
	}},
	{"init --mode solo", func(t *testing.T) string {
		dir := t.TempDir()
		scaffold(t, "init", "--yes", "--mode", "solo", "--dir", dir)
		return dir
	}},
	{"adopt", func(t *testing.T) string {
		dir := vendorRepo(t)
		scaffold(t, "adopt", "--yes", "--dir", dir)
		return dir
	}},
}

func readScaffold(t *testing.T, dir, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// The five placeholders the boot profile template carries.
const scaffoldStubs = `task type|paths or category|defaults|escalation triggers|hard lines`

// Go's RE2 has no lookbehind, so an unescaped stub is one at the start of the text or
// after any character but a backslash.
var (
	unescapedStub = regexp.MustCompile(`(?:^|[^\\])<(?:` + scaffoldStubs + `)>`)
	anyStub       = regexp.MustCompile(`\\?<(?:` + scaffoldStubs + `)>`)
)

const routeStub = "- \\<task type> \u2192 \\<paths or category>"

var postureLines = []string{
	`- Proceed without asking when: \<defaults>`,
	`- Stop and ask when: \<escalation triggers>`,
	`- Never: \<hard lines>`,
}

// Mirrors scaffold-strict.test.ts "a fresh scaffold passes the strict export, in every
// shape, with and without a git user.name".
func TestScaffoldPassesTheStrictExportInEveryShape(t *testing.T) {
	for _, owner := range []string{"", "Ada Example"} {
		for _, shape := range scaffoldShapes {
			label := shape.name + ", a git user.name"
			if owner == "" {
				label = shape.name + ", no git user.name"
			}
			t.Run(label, func(t *testing.T) {
				forceOwner(t, owner)
				dir := shape.make(t)
				code, payload, _ := runJSON(t, []string{"export", "--root", dir, "--strict", "--json"})
				for _, f := range findingsOf(payload) {
					if f["rule"] == "render-unsupported" {
						t.Errorf("the scaffold holds a construct the rendering lint reports: %v", f)
					}
				}
				if code != 0 {
					t.Fatalf("the strict export exits %d, want 0", code)
				}
				if _, err := os.Stat(filepath.Join(dir, ".leji", "dist", "index.html")); err != nil {
					t.Fatalf("the export is written: %v", err)
				}
			})
		}
	}
}

// Mirrors scaffold-strict.test.ts "the scaffolded boot profile writes each placeholder
// with a backslash before its <".
func TestScaffoldBootProfileEscapesEachPlaceholder(t *testing.T) {
	for _, solo := range []bool{false, true} {
		dir := t.TempDir()
		argv := []string{"init", "--yes", "--dir", dir}
		routes := []string{routeStub, routeStub}
		if solo {
			argv = append(argv, "--mode", "solo")
			routes = []string{
				"- identity, positioning, or public claims \u2192 `docs/domain/identity.md`",
				"- writing or outward-facing communication \u2192 `docs/practice/writing-style.md`",
				routeStub,
			}
		}
		scaffold(t, argv...)
		boot := readScaffold(t, dir, "docs/boot-profile.md")
		lines := strings.Split(boot, "\n")
		for _, want := range [][]string{routes, postureLines} {
			at := slices.Index(lines, want[0])
			if at < 0 {
				t.Fatalf("solo %v: %q is not in the boot profile:\n%s", solo, want[0], boot)
			}
			end := min(at+len(want)+1, len(lines))
			if got := lines[at:end]; !slices.Equal(got, append(slices.Clone(want), "")) {
				t.Fatalf("solo %v: lines %q, want %q", solo, got, want)
			}
		}
		if m := unescapedStub.FindString(boot); m != "" {
			t.Fatalf("solo %v: a placeholder is left unescaped: %q", solo, m)
		}
	}
}

// Mirrors scaffold-strict.test.ts "the fallback owner name is escaped in prose and kept
// as data everywhere else".
func TestScaffoldFallbackOwnerEscapedInProseOnly(t *testing.T) {
	forceOwner(t, "")
	dir := t.TempDir()
	scaffold(t, "init", "--yes", "--level", "indexed", "--dir", dir)
	core := readScaffold(t, dir, "docs/agents/core.md")
	if !strings.Contains(core, "\nAsk the primary owner (\\<named owner>) whenever mustAskWhen applies; ") {
		t.Fatalf("the core profile's escalation line:\n%s", core)
	}
	record := readScaffold(t, dir, "docs/decisions/0001-adopt-leji.md")
	if !strings.Contains(record, ", and \\<named owner> owns the layer. ") {
		t.Fatalf("the first decision record's consequences:\n%s", record)
	}
	// The name is data in the manifest, the record's deciders and the changelog, and a
	// backslash there would become part of it.
	var m struct {
		Owners struct {
			Primary struct {
				Name string `json:"name"`
			} `json:"primary"`
		} `json:"owners"`
	}
	if err := json.Unmarshal([]byte(readScaffold(t, dir, "leji.json")), &m); err != nil {
		t.Fatal(err)
	}
	if m.Owners.Primary.Name != scaffoldFallbackOwner {
		t.Fatalf("manifest owner %q", m.Owners.Primary.Name)
	}
	if got := frontmatter.Parse(record).Data["deciders"]; !slices.Equal(toStrings(got), []string{scaffoldFallbackOwner}) {
		t.Fatalf("deciders %v", got)
	}
	var log struct {
		Entries []struct {
			ApprovedBy string `json:"approvedBy"`
		} `json:"entries"`
	}
	if err := json.Unmarshal([]byte(readScaffold(t, dir, "docs/context-changelog.json")), &log); err != nil {
		t.Fatal(err)
	}
	if len(log.Entries) == 0 || log.Entries[0].ApprovedBy != scaffoldFallbackOwner {
		t.Fatalf("changelog entries %+v", log.Entries)
	}
}

func toStrings(v any) []string {
	items, _ := v.([]any)
	out := make([]string, 0, len(items))
	for _, item := range items {
		s, _ := item.(string)
		out = append(out, s)
	}
	return out
}

// Mirrors scaffold-strict.test.ts "an owner name from git is written into prose as given".
func TestScaffoldOwnerFromGitWrittenAsGiven(t *testing.T) {
	forceOwner(t, "Ada Example")
	dir := t.TempDir()
	scaffold(t, "init", "--yes", "--dir", dir)
	core := readScaffold(t, dir, "docs/agents/core.md")
	if !strings.Contains(core, "\nAsk the primary owner (Ada Example) whenever mustAskWhen applies; ") {
		t.Fatal(core)
	}
	record := readScaffold(t, dir, "docs/decisions/0001-adopt-leji.md")
	if !strings.Contains(record, ", and Ada Example owns the layer. ") {
		t.Fatal(record)
	}
	if strings.Contains(core, `\`) || strings.Contains(record, `\`) {
		t.Fatal("no backslash in the core profile or the first decision record")
	}
}

// Mirrors scaffold-strict.test.ts "validate --content still flags the boot profile
// placeholders, and nothing else in it".
func TestScaffoldValidateContentStillFlagsThePlaceholders(t *testing.T) {
	dir := t.TempDir()
	scaffold(t, "init", "--yes", "--dir", dir)
	bootPath := filepath.Join(dir, "docs", "boot-profile.md")
	scaffolded := readScaffold(t, dir, "docs/boot-profile.md")
	write := func(text string) {
		t.Helper()
		if err := os.WriteFile(bootPath, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// The severities of the content-placeholder findings at the boot profile, and the
	// count of error findings anywhere.
	validate := func() ([]string, int) {
		t.Helper()
		_, payload, _ := runJSON(t, []string{"validate", "--content", "--root", dir, "--json"})
		var atBoot []string
		errs := 0
		for _, f := range findingsOf(payload) {
			if f["rule"] == "content-placeholder" && f["path"] == "docs/boot-profile.md" {
				atBoot = append(atBoot, f["severity"].(string))
			}
			if f["severity"] == "error" {
				errs++
			}
		}
		return atBoot, errs
	}

	// The Federated siblings comment is removed first, so the warning below can only
	// come from the placeholders themselves.
	comment := regexp.MustCompile(`<!-- Federated siblings\.[\s\S]*?-->\n\n`)
	loc := comment.FindStringIndex(scaffolded)
	if loc == nil {
		t.Fatal("the scaffold carries the Federated siblings comment")
	}
	withoutComment := scaffolded[:loc[0]] + scaffolded[loc[1]:]
	write(withoutComment)
	if atBoot, errs := validate(); !slices.Equal(atBoot, []string{"warning"}) || errs != 0 {
		t.Fatalf("the placeholders are still placeholders: %v, %d errors", atBoot, errs)
	}

	write(anyStub.ReplaceAllLiteralString(withoutComment, "filled in"))
	if atBoot, _ := validate(); len(atBoot) != 0 {
		t.Fatalf("filled in, the boot profile has no placeholder: %v", atBoot)
	}

	// The comment is the template's own text, not a placeholder: a boot profile with
	// every placeholder filled in and the comment kept is not reported.
	write(anyStub.ReplaceAllLiteralString(scaffolded, "filled in"))
	if atBoot, _ := validate(); len(atBoot) != 0 {
		t.Fatalf("the comment kept, the filled boot profile has no placeholder: %v", atBoot)
	}
}
