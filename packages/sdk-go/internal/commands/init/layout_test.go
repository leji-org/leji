package initcmd

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/detect"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/writeplan"
)

// `leji init` and `leji adopt` choose the folders and file names they place under the
// context root against what stands there: a name that is taken, letter case ignored, is
// left alone, the next one is used, and one line says so.
//
// Mirrors packages/sdk/test/scaffold-layout.test.ts.

const (
	layoutPlaceholderRead = "- \\<path>: \\<why every task needs it>\n"
	layoutKeptSentence    = "`docs/boot-profile.md` was here before this layer and is the team's own. This run scaffolded no boot profile, " +
		"so what this brief says about the scaffolded boot profile does not apply to it: never delete or replace it " +
		"without the owner's yes."
)

// layoutExisting is a team's own documents at the names a layer takes where nothing
// stands.
var layoutExisting = map[string]string{
	"docs/engineering/invariants.md":      "# Our invariants\n",
	"docs/business/identity.md":           "# Who we are\n",
	"docs/decisions/0001-use-postgres.md": "# Use Postgres\n",
	"docs/context/engineering.md":         "# Our engineering\n",
	"docs/context-index.json":             "{\"ours\": true}\n",
}

var layoutExistingNotices = []string{
	"docs/engineering/ already exists and is left outside the layer; docs/leji-engineering/ is used instead. " +
		"To include it, add it to docs/leji-context/engineering.md.",
	"docs/decisions/ already exists and is left outside the layer; docs/leji-decisions/ is used instead. " +
		"To include it, add it to docs/leji-context/decisions.md; its records need leji's frontmatter and numbers of " +
		"their own.",
}

// layoutExistingNoticesSolo: solo mode has a business folder, which team mode does not
// place.
var layoutExistingNoticesSolo = append([]string{
	"docs/business/ already exists and is left outside the layer; docs/leji-business/ is used instead. " +
		"To include it, add it to docs/leji-context/business.md.",
}, layoutExistingNotices...)

func layoutRepo(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for rel, text := range files {
		mustWrite(t, filepath.Join(dir, filepath.FromSlash(rel)), text)
	}
	return dir
}

func layoutRead(t *testing.T, dir, rel string) string {
	t.Helper()
	return readText(t, filepath.Join(dir, filepath.FromSlash(rel)))
}

func layoutStands(dir, rel string) bool {
	_, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(rel)))
	return err == nil
}

// layoutKept fails unless every file of before still has its bytes.
func layoutKept(t *testing.T, dir string, before map[string]string) {
	t.Helper()
	now := fileTree(t, dir)
	for rel, text := range before {
		if got, ok := now[rel]; !ok || got != text {
			t.Fatalf("%s does not keep its bytes: %q", rel, got)
		}
	}
}

func layoutEqual(t *testing.T, got, want any, what string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s:\ngot  %#v\nwant %#v", what, got, want)
	}
}

func layoutNoticesAre(t *testing.T, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("notices:\ngot  %q\nwant %q", got, want)
	}
}

func layoutHolds(t *testing.T, text, part string) {
	t.Helper()
	if !strings.Contains(text, part) {
		t.Fatalf("no %q in:\n%s", part, text)
	}
}

func layoutLacks(t *testing.T, text, part string) {
	t.Helper()
	if strings.Contains(text, part) {
		t.Fatalf("%q is in:\n%s", part, text)
	}
}

func layoutCount(t *testing.T, text, part string, want int) {
	t.Helper()
	if got := strings.Count(text, part); got != want {
		t.Fatalf("%q occurs %d times, want %d, in:\n%s", part, got, want, text)
	}
}

// layoutIndexed is the path of every document in the generated index at rel.
func layoutIndexed(t *testing.T, dir, rel string) []string {
	t.Helper()
	var index struct{ Entries []struct{ Path string } }
	if err := json.Unmarshal([]byte(layoutRead(t, dir, rel)), &index); err != nil {
		t.Fatal(err)
	}
	var paths []string
	for _, entry := range index.Entries {
		paths = append(paths, entry.Path)
	}
	return paths
}

// layoutValid checks that `leji validate` and `leji index --check` pass.
func layoutValid(t *testing.T, dir string) {
	t.Helper()
	assertValidates(t, dir)
	wlCheckPasses(t, dir)
}

var (
	layoutCommands = []string{"init", "adopt"}
	layoutModes    = []string{"team", "solo"}
)

// layoutScaffold runs the command over dir with every default accepted.
func layoutScaffold(t *testing.T, command, dir, mode string, dryRun bool) (Result, error) {
	t.Helper()
	if command == "init" {
		return InitLayer(Options{Dir: dir, Yes: true, Mode: mode, DryRun: dryRun})
	}
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, Mode: mode, DryRun: dryRun})
	return res.Result, err
}

func layoutMust(t *testing.T, command, dir, mode string, dryRun bool) Result {
	t.Helper()
	res, err := layoutScaffold(t, command, dir, mode, dryRun)
	if err != nil {
		t.Fatalf("%s: %v", command, err)
	}
	return res
}

// layoutBoth is one case for each command.
func layoutBoth(t *testing.T, run func(t *testing.T, command string)) {
	for _, command := range layoutCommands {
		t.Run(command, func(t *testing.T) { run(t, command) })
	}
}

// layoutAnswers are the answers to `leji init`'s questions, Enter where a member is empty,
// and the mode it runs in, team where that is empty.
type layoutAnswers struct{ description, root, system, practice, governance, mode string }

// typed is the lines a person types.
func (a layoutAnswers) typed() string {
	// Name, description, context root, owner, contact; then domain, system, practice,
	// governance and the indexed level. Solo mode asks neither domain nor practice.
	categories := []string{"", a.system, a.practice, a.governance}
	if a.mode == "solo" {
		categories = []string{a.system, a.governance}
	}
	lines := append([]string{"acme-context", a.description, a.root, "Ada", "ada@example.com"}, categories...)
	return strings.Join(append(lines, ""), "\n") + "\n"
}

// layoutAnswering is `leji init` with its questions answered.
func layoutAnswering(t *testing.T, dir string, answers layoutAnswers) Result {
	t.Helper()
	res, err := InitLayer(Options{Dir: dir, Mode: answers.mode, In: strings.NewReader(answers.typed()), Out: io.Discard})
	if err != nil {
		t.Fatalf("init: %v", err)
	}
	return res
}

// layoutCLI is the command, built: it imports this package, so a test of what it prints
// runs it as a binary. The function runs it and gives its status and its two streams.
func layoutCLI(t *testing.T) func(args ...string) (int, string, string) {
	t.Helper()
	leji := layoutCLIReading(t)
	return func(args ...string) (int, string, string) { return leji("", args...) }
}

// layoutCLIReading is the same command, given its standard input too.
func layoutCLIReading(t *testing.T) func(input string, args ...string) (int, string, string) {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "leji")
	if runtime.GOOS == "windows" {
		bin += ".exe"
	}
	build := exec.Command("go", "build", "-buildvcs=false", "-o", bin, "./cmd/leji")
	build.Dir = filepath.Join("..", "..", "..")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build ./cmd/leji: %v\n%s", err, out)
	}
	return func(input string, args ...string) (int, string, string) {
		cmd := exec.Command(bin, args...)
		cmd.Stdin = strings.NewReader(input)
		var stdout, stderr strings.Builder
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		_ = cmd.Run()
		return cmd.ProcessState.ExitCode(), stdout.String(), stderr.String()
	}
}

// layoutLink makes a link, or skips the test where the platform refuses one. A junction
// is a link to a directory on Windows and a symbolic link elsewhere.
func layoutLink(t *testing.T, target, at string, junction bool) {
	t.Helper()
	if junction && runtime.GOOS == "windows" {
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", at, target).CombinedOutput(); err != nil {
			t.Fatalf("mklink /J: %v\n%s", err, out)
		}
		return
	}
	if err := os.Symlink(target, at); err != nil {
		t.Skip("this platform cannot make the link")
	}
}

// layoutThroughALink is dir spelled through a link to the folder that holds it.
func layoutThroughALink(t *testing.T, dir string) string {
	t.Helper()
	above := filepath.Join(t.TempDir(), "above")
	layoutLink(t, filepath.Dir(dir), above, true)
	return filepath.Join(above, filepath.Base(dir))
}

func TestScaffoldLayoutExistingContentIsLeftAlone(t *testing.T) {
	leji := layoutCLI(t)
	run := func(t *testing.T, command, mode string, notices []string) {
		dir := layoutRepo(t, layoutExisting)
		lines := strings.Join(notices, "\n")

		code, out, errs := leji(command, "--dir", dir, "--yes", "--mode", mode, "--dry-run")
		if code != 0 {
			t.Fatalf("exit %d: %s", code, errs)
		}
		layoutHolds(t, out, "(left untouched).\n\n"+lines+"\n\nNo files written")
		layoutEqual(t, fileTree(t, dir), layoutExisting, "the tree after the preview")

		code, out, errs = leji(command, "--dir", dir, "--yes", "--mode", mode)
		if code != 0 {
			t.Fatalf("exit %d: %s", code, errs)
		}
		layoutHolds(t, out, "   leji.json\n\n"+lines+"\n\n")
		layoutKept(t, dir, layoutExisting)

		layoutEqual(t, machineOf(wlLoad(t, dir)), manifest.Machine{
			IndexPath:           "docs/leji-context-index.json",
			DecisionRecordsPath: "docs/leji-decisions/",
		}, "machine")
		for _, rel := range layoutIndexed(t, dir, "docs/leji-context-index.json") {
			if _, ok := layoutExisting[rel]; ok {
				t.Fatalf("a standing document is in the index: %s", rel)
			}
		}
		layoutValid(t, dir)

		for rel, text := range fileTree(t, dir) {
			if _, ok := layoutExisting[rel]; ok {
				continue
			}
			for _, name := range []string{"engineering/", "business/", "decisions/", "context/", "context-index.json"} {
				if strings.Contains(text, "docs/"+name) {
					t.Fatalf("%s names docs/%s", rel, name)
				}
			}
		}
	}
	layoutBoth(t, func(t *testing.T, command string) {
		t.Run("team", func(t *testing.T) { run(t, command, "team", layoutExistingNotices) })
		t.Run("solo", func(t *testing.T) { run(t, command, "solo", layoutExistingNoticesSolo) })
	})
}

func TestScaffoldLayoutAFolderInAnotherLetterCaseIsLeftAlone(t *testing.T) {
	layoutBoth(t, func(t *testing.T, command string) {
		standing := map[string]string{"docs/Engineering/invariants.md": "# Our invariants\n"}
		dir := layoutRepo(t, standing)
		res := layoutMust(t, command, dir, "", false)
		layoutNoticesAre(t, res.Notices, "docs/Engineering/ already exists and is left outside the layer; docs/leji-engineering/ is used instead. "+
			"To include it, add it to docs/context/engineering.md.")
		layoutKept(t, dir, standing)
		if !layoutStands(dir, "docs/leji-engineering/invariants.md") {
			t.Fatal("the next name holds the starter")
		}
		entries, err := os.ReadDir(filepath.Join(dir, "docs"))
		if err != nil {
			t.Fatal(err)
		}
		var spelled []string
		for _, e := range entries {
			if strings.EqualFold(e.Name(), "engineering") {
				spelled = append(spelled, e.Name())
			}
		}
		layoutEqual(t, spelled, []string{"Engineering"}, "the folders of that name")
		layoutValid(t, dir)
	})
}

func TestScaffoldLayoutAnAgentsFolderThatStandsIsLeftAlone(t *testing.T) {
	layoutBoth(t, func(t *testing.T, command string) {
		standing := map[string]string{"docs/agents/reviewer.md": "# How we review\n"}
		dir := layoutRepo(t, standing)
		res := layoutMust(t, command, dir, "", false)
		layoutNoticesAre(t, res.Notices)
		layoutKept(t, dir, standing)
		if !layoutStands(dir, "docs/agent-profiles/core.md") {
			t.Fatal("the core profile is in the next folder")
		}
		layoutEqual(t, machineOf(wlLoad(t, dir)), manifest.Machine{AgentProfilesPath: "docs/agent-profiles/"}, "machine")
		layoutHolds(t, layoutRead(t, dir, "docs/boot-profile.md"), "lives in `docs/agent-profiles/` (start")
		// The team's file has no profile frontmatter: read as a profile, it would be a finding.
		layoutValid(t, dir)
	})
}

func TestScaffoldLayoutARepositoryDirectoryThatDoesNotExistYetTakesTheDefaultNames(t *testing.T) {
	layoutBoth(t, func(t *testing.T, command string) {
		dir := filepath.Join(t.TempDir(), "new")
		res := layoutMust(t, command, dir, "", false)
		layoutNoticesAre(t, res.Notices)
		if hasMachineKey(t, dir) {
			t.Fatal("the default names need no machine block")
		}
		for _, rel := range []string{"docs/boot-profile.md", "docs/engineering/invariants.md", "docs/context/product.md"} {
			if !layoutStands(dir, rel) {
				t.Fatalf("no %s", rel)
			}
		}
	})
}

func TestScaffoldLayoutJSONKeepsItsKeysAndCarriesNoNotice(t *testing.T) {
	leji := layoutCLI(t)
	layoutBoth(t, func(t *testing.T, command string) {
		dir := layoutRepo(t, layoutExisting)
		for _, row := range []struct {
			flags []string
			keys  []string
		}{
			{[]string{"--dry-run"}, []string{"command", "ok", "findings", "summary", "dryRun", "written", "ecosystem"}},
			{nil, []string{"command", "ok", "findings", "summary", "written", "ecosystem"}},
		} {
			code, out, errs := leji(append([]string{command, "--dir", dir, "--yes", "--json"}, row.flags...)...)
			if code != 0 || errs != "" {
				t.Fatalf("exit %d, standard error %q", code, errs)
			}
			layoutEqual(t, jsonKeysInOrder(t, json.RawMessage(out)), row.keys, "keys")
			layoutLacks(t, out, "already exists")
		}
	})
}

func TestScaffoldLayoutARegularFileAtTheContextRootEndsTheCommandBeforeAnyWrite(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("what a lookup under a file answers differs on Windows")
	}
	layoutBoth(t, func(t *testing.T, command string) {
		standing := map[string]string{"docs": "not a folder\n"}
		dir := layoutRepo(t, standing)
		if _, err := layoutScaffold(t, command, dir, "", false); err == nil {
			t.Fatal("the command ends")
		}
		layoutEqual(t, fileTree(t, dir), standing, "the tree")
	})
}

func TestScaffoldLayoutAContextRootOutsideTheRepositoryTellsTheRunNothing(t *testing.T) {
	layoutBoth(t, func(t *testing.T, command string) {
		var outcomes [][]any
		for _, held := range [][]string{nil, {"engineering", "leji-engineering", "context", "governance", "work"}} {
			var files map[string]string
			if held != nil {
				files = map[string]string{"context-index.json": "{}\n", "boot-profile.md": "# Theirs\n"}
			}
			outside := layoutRepo(t, files)
			for _, name := range held {
				if err := os.Mkdir(filepath.Join(outside, name), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			dir := t.TempDir()
			layoutLink(t, outside, filepath.Join(dir, "docs"), true)
			res := layoutMust(t, command, dir, "", true)
			var rels []string
			for _, e := range res.Plan {
				rels = append(rels, e.Rel)
			}
			outcomes = append(outcomes, []any{res.Manifest.BootProfilePath, machineOf(res.Manifest), res.Manifest.Categories, rels, res.Notices})
		}
		layoutEqual(t, outcomes[1], outcomes[0], "the layout")
	})
}

func TestScaffoldLayoutABootProfileInAnotherLetterCaseIsFoundAsTheFilesystemFindsIt(t *testing.T) {
	standing := map[string]string{
		"docs/Boot-Profile.md": "# Ours\n",
		"AGENTS.md":            detect.AdapterContent("docs/boot-profile.md"),
	}
	dir := layoutRepo(t, standing)
	foldsCase := layoutStands(dir, "docs/boot-profile.md")
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err != nil {
		t.Fatal(err)
	}
	// Where the two names are different files, the redirect already points at this layer's
	// boot profile, so it is not archived as a document of the team's.
	boot, migrated, archives := "docs/boot-profile.md", []string(nil), []string{}
	if foldsCase {
		boot, migrated, archives = "docs/leji-boot-profile.md", []string{"AGENTS.md"}, []string{"imported-agents.md"}
	}
	layoutEqual(t, res.Manifest.BootProfilePath, boot, "the boot profile")
	layoutEqual(t, res.Migrated, migrated, "migrated")
	layoutEqual(t, rsImported(t, dir), archives, "the archives")
	layoutKept(t, dir, standing)
}

// --- a filesystem call that fails once ---

func TestScaffoldLayoutAFailureNeverBecomesADefaultName(t *testing.T) {
	for _, row := range []struct {
		name string
		fail func(t *testing.T)
	}{
		{"the walk to the context root", func(t *testing.T) {
			placeRoot = func(string, string) fsx.Placement {
				placeRoot = fsx.PlacedUnderRoot
				return fsx.Placement{Outcome: fsx.PlacedUnsettled}
			}
			t.Cleanup(func() { placeRoot = fsx.PlacedUnderRoot })
		}},
		{"the repository's own lookup", func(t *testing.T) {
			statRepository = func(string) (os.FileInfo, error) {
				statRepository = os.Stat
				return nil, syscall.EIO
			}
			t.Cleanup(func() { statRepository = os.Stat })
		}},
	} {
		t.Run(row.name, func(t *testing.T) {
			layoutBoth(t, func(t *testing.T, command string) {
				for _, dryRun := range []bool{false, true} {
					dir := layoutRepo(t, layoutExisting)
					row.fail(t)
					_, err := layoutScaffold(t, command, dir, "", dryRun)
					if err == nil || err.Error() != `cannot tell what stands at "docs/"; nothing was written` {
						t.Fatalf("dry run %v: err = %v", dryRun, err)
					}
					layoutEqual(t, fileTree(t, dir), layoutExisting, "the tree")
				}
			})
		})
	}
}

func TestScaffoldLayoutAFailureOfTheLookupOfAStandingBootProfileNeverReadsAsAbsent(t *testing.T) {
	pointing := map[string]string{
		"docs/boot-profile.md":                "# Ours\n",
		"docs/decisions/0001-use-postgres.md": "# Use Postgres\n",
		"AGENTS.md":                           detect.AdapterContent("docs/boot-profile.md"),
	}
	t.Cleanup(func() { lstatName = os.Lstat })
	for _, noAgents := range []bool{false, true} {
		for _, dryRun := range []bool{false, true} {
			dir := layoutRepo(t, pointing)
			boot := filepath.Join(dir, "docs", "boot-profile.md")
			lstatName = func(name string) (os.FileInfo, error) {
				if name == boot {
					lstatName = os.Lstat
					return nil, &os.PathError{Op: "lstat", Path: name, Err: syscall.EIO}
				}
				return os.Lstat(name)
			}
			_, err := InitLayer(Options{Dir: dir, Yes: true, NoAgents: noAgents, DryRun: dryRun})
			if err == nil || !strings.Contains(err.Error(), syscall.EIO.Error()) {
				t.Fatalf("the failure ends the command: err = %v", err)
			}
			layoutEqual(t, fileTree(t, dir), pointing, "the tree")
		}
	}
}

// --- a boot profile that stands ---

func TestScaffoldLayoutInitKeepsABootProfileThatStandsAndTheBriefSaysItIsTheTeams(t *testing.T) {
	standing := map[string]string{
		"docs/boot-profile.md": "# Ours\n\n## Identity\n\nAcme sends invoices.\n",
		"AGENTS.md":            detect.AdapterContent("docs/boot-profile.md"),
	}
	for _, noAgents := range []bool{false, true} {
		dir := layoutRepo(t, standing)
		res, err := InitLayer(Options{Dir: dir, Yes: true, NoAgents: noAgents})
		if err != nil {
			t.Fatal(err)
		}
		layoutNoticesAre(t, res.Notices)
		layoutEqual(t, res.Manifest.BootProfilePath, "docs/boot-profile.md", "the boot profile")
		layoutKept(t, dir, standing)
		brief := layoutRead(t, dir, BriefPath)
		layoutCount(t, brief, layoutKeptSentence, 1)
		layoutHolds(t, brief, "**Working mode:** team\n\n"+layoutKeptSentence+"\n\nIn `solo` mode")
		layoutValid(t, dir)
	}
	adopted := layoutRepo(t, standing)
	res := layoutMust(t, "adopt", adopted, "", false)
	layoutEqual(t, res.Manifest.BootProfilePath, "docs/leji-boot-profile.md", "the boot profile")
	brief := layoutRead(t, adopted, BriefPath)
	layoutLacks(t, brief, "was here before this layer")
	layoutHolds(t, brief, "- **leji-boot-profile.md**: the entrypoint")
	layoutHolds(t, brief, "the scaffolded `leji-boot-profile.md` are competing")
}

func TestScaffoldLayoutALastLineNamesWhatAKeptBootProfileMayStillPointTo(t *testing.T) {
	dir := layoutRepo(t, layoutExisting)
	mustWrite(t, filepath.Join(dir, "docs", "boot-profile.md"), "# Ours\n")
	res := layoutMust(t, "init", dir, "", false)
	layoutNoticesAre(t, res.Notices, append(slices.Clone(layoutExistingNotices),
		"docs/boot-profile.md already exists and is kept as the boot profile. It may point to files outside the "+
			"layer: docs/context/, docs/context-index.json, docs/engineering/, docs/decisions/.")...)
}

// --- answers given to init's questions ---

func TestScaffoldLayoutWithNoSystemCategoryTheBootProfileNamesNoInvariantsFile(t *testing.T) {
	dir := layoutRepo(t, map[string]string{"docs/work/notes.md": "# Notes\n"})
	res := layoutAnswering(t, dir, layoutAnswers{system: "n", practice: "n"})
	if layoutStands(dir, "docs/engineering") || layoutStands(dir, "docs/context/engineering.md") {
		t.Fatal("no engineering folder and no engineering page")
	}
	boot := layoutRead(t, dir, "docs/boot-profile.md")
	layoutHolds(t, boot, "every task):\n\n"+layoutPlaceholderRead+"\nLoad by task type")
	layoutLacks(t, boot, "invariants.md")
	// A folder of a category the run does not map gets no line.
	layoutNoticesAre(t, res.Notices)
	assertValidates(t, dir)
}

func TestScaffoldLayoutTheDescriptionIsWrittenAsTyped(t *testing.T) {
	description := "Our ADRs live in `docs/decisions/`, and $& costs $$5."
	dir := layoutRepo(t, map[string]string{"docs/decisions/0001-use-postgres.md": "# Use Postgres\n"})
	layoutAnswering(t, dir, layoutAnswers{description: description})
	boot := layoutRead(t, dir, "docs/boot-profile.md")
	layoutHolds(t, boot, "## Identity\n\n"+description+"\n")
	layoutCount(t, boot, "`docs/leji-decisions/`", 2)
	layoutCount(t, boot, "`docs/decisions/`", 1)

	moved := t.TempDir()
	layoutAnswering(t, moved, layoutAnswers{description: description, root: "ctx/"})
	layoutHolds(t, layoutRead(t, moved, "ctx/boot-profile.md"), "## Identity\n\n"+description+"\n")
}

func TestScaffoldLayoutAContextRootThatHoldsTwoDollarsIsWrittenAsItIs(t *testing.T) {
	dir := layoutRepo(t, map[string]string{"a$$b/decisions/0001-use-postgres.md": "# Use Postgres\n"})
	res := layoutAnswering(t, dir, layoutAnswers{root: "a$$b"})
	if len(res.Notices) != 1 {
		t.Fatalf("notices: %q", res.Notices)
	}
	layoutHolds(t, res.Notices[0], "a$$b/decisions/ already exists and is left outside the layer; a$$b/leji-decisions/ is")
	layoutCount(t, layoutRead(t, dir, "a$$b/boot-profile.md"), "`a$$b/leji-decisions/`", 2)
	layoutHolds(t, layoutRead(t, dir, "a$$b/agents/core.md"), "a$$b/boot-profile.md\n  - a$$b/governance/\n")
	brief := layoutRead(t, dir, BriefPath)
	layoutHolds(t, brief, "copy the shape of\n  `leji-decisions/0001-adopt-leji.md`, which")
	layoutHolds(t, brief, "by default one topic page each in `a$$b/context/`)")
}

func TestScaffoldLayoutAContextRootThatHoldsAPlaceholdersTextIsWrittenAsItIs(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no folder has such a name here")
	}
	roots := regexp.MustCompile("<[a-z-]+>").FindAllString(readTemplate("onboarding-brief.md"), -1)
	slices.Sort(roots)
	roots = slices.DeleteFunc(slices.Compact(roots), func(name string) bool { return name == "<id>" })
	layoutEqual(t, len(roots), 10, "the placeholders")
	// The last one is no placeholder: its backtick ends a code span the boot profile's
	// changelog line is found by, and a core layer keeps no such line.
	roots = append(roots, "a`b")
	for _, mode := range layoutModes {
		plain := t.TempDir()
		layoutAnswering(t, plain, layoutAnswers{root: "plain-root", mode: mode})
		for _, root := range roots {
			dir := t.TempDir()
			layoutAnswering(t, dir, layoutAnswers{root: root, mode: mode})
			for rel, of := range map[string]string{
				BriefPath:                 BriefPath,
				root + "/boot-profile.md": "plain-root/boot-profile.md",
				root + "/agents/core.md":  "plain-root/agents/core.md",
			} {
				layoutEqual(t, layoutRead(t, dir, rel), strings.ReplaceAll(layoutRead(t, plain, of), "plain-root/", root+"/"), mode+" "+rel)
			}
		}
	}
}

func TestScaffoldLayoutAContextRootOfDotIsTheRepositoryItself(t *testing.T) {
	dir := layoutRepo(t, map[string]string{"decisions/0001-use-postgres.md": "# Use Postgres\n"})
	res := layoutAnswering(t, dir, layoutAnswers{root: "."})
	layoutNoticesAre(t, res.Notices, "decisions/ already exists and is left outside the layer; leji-decisions/ is used instead. "+
		"To include it, add it to context/decisions.md; its records need leji's frontmatter and numbers of their own.")
	if !layoutStands(dir, "leji-decisions/0001-adopt-leji.md") {
		t.Fatal("the first record is in the next folder")
	}
}

// --- the other generated names ---

func TestScaffoldLayoutWhereNothingStandsTheBriefIsTheOne153WroteButForTheNamesOfThePages(t *testing.T) {
	type change struct {
		was, is string
		times   int
	}
	lines := []change{
		{"by default `docs/context/<id>.md`)", "by default one topic page each in `docs/context/`)", 1},
		{"- **context/<id>.md** (one per", "- **The topic pages in `context/`** (one per", 1},
		{"document to the right `context/<id>.md`:", "document to its category's index file:", 1},
		{
			"contribute documents to more than one category.\n",
			"contribute documents to more than one category.\n\n" +
				"Categories classify and topic pages organize: a category says what a document is for, and a\n" +
				"topic page is an index file that lists the documents of one topic. A new context layer\n" +
				"starts with one topic page per mapped category. Add pages as topics appear, and list each one\n" +
				"under its category's `indexes` in `leji.json`. A topic that spans categories takes one page per\n" +
				"category: for example, an engineering page for `system` beside an engineering-practice page for\n" +
				"`practice`. A topic page is not a mount's `topics`, which route a task to a sibling context\n" +
				"layer.\n",
			1,
		},
	}
	for _, row := range []struct {
		mode, layer string
		pages       []change
	}{
		{"team", "init", []change{
			{"`docs/domain/identity.md`", "the identity page", 1},
			{"`docs/practice/writing-style.md`", "the writing-style page", 1},
			{"`domain/identity.md`", "the identity page", 2},
			{"`practice/writing-style.md`", "the writing-style page", 2},
		}},
		{"solo", "init-solo", []change{
			{"`docs/domain/identity.md`", "`docs/business/identity.md`", 1},
			{"`docs/practice/writing-style.md`", "`docs/work/writing-style.md`", 1},
			{"`domain/identity.md`", "`business/identity.md`", 2},
			{"`practice/writing-style.md`", "`work/writing-style.md`", 2},
		}},
	} {
		dir := t.TempDir()
		layoutMust(t, "init", dir, row.mode, false)
		want := readText(t, filepath.Join(wlReleased, row.layer, ".leji-seed", "work", "onboarding-brief.md"))
		for _, c := range append(row.pages, lines...) {
			layoutCount(t, want, c.was, c.times)
			want = strings.ReplaceAll(want, c.was, c.is)
		}
		layoutEqual(t, layoutRead(t, dir, BriefPath), want, row.mode)
	}
}

func TestScaffoldLayoutAChangelogThatStandsIsLeftAloneAtTheIndexedLevel(t *testing.T) {
	standing := map[string]string{"docs/context-changelog.json": "{\"ours\": true}\n"}
	dir := layoutRepo(t, standing)
	res, err := InitLayer(Options{Dir: dir, Yes: true, Level: "indexed"})
	if err != nil {
		t.Fatal(err)
	}
	layoutKept(t, dir, standing)
	layoutEqual(t, machineOf(res.Manifest), manifest.Machine{ChangelogPath: "docs/leji-context-changelog.json"}, "machine")
	boot := layoutRead(t, dir, "docs/boot-profile.md")
	layoutHolds(t, boot, "- Append an entry to `docs/leji-context-changelog.json`:")
	layoutLacks(t, boot, "`docs/context-changelog.json`")
	layoutValid(t, dir)
}

func TestScaffoldLayoutSoloStartersGoInTheFoldersTheRunChose(t *testing.T) {
	layoutBoth(t, func(t *testing.T, command string) {
		standing := map[string]string{"docs/work/writing-style.md": "# How we write\n"}
		dir := layoutRepo(t, standing)
		layoutMust(t, command, dir, "solo", false)
		layoutKept(t, dir, standing)
		if !layoutStands(dir, "docs/leji-work/writing-style.md") {
			t.Fatal("the starter is in the next folder")
		}
		layoutHolds(t, layoutRead(t, dir, "docs/boot-profile.md"), "communication → `docs/leji-work/writing-style.md`\n")
		brief := layoutRead(t, dir, BriefPath)
		layoutHolds(t, brief, "(`docs/business/identity.md`, `docs/leji-work/writing-style.md`)")
		layoutCount(t, brief, "`leji-work/writing-style.md`", 2)
		layoutLacks(t, brief, "`work/")
	})
}

// --- what can stand at a name ---

func layoutShortLine(standing, used string) string {
	return standing + " already exists and is left outside the layer; " + used + " is used instead."
}

func TestScaffoldLayoutAnEntryThatIsNoRealDirectoryGetsTheShortLine(t *testing.T) {
	dir := layoutRepo(t, map[string]string{"docs/product": "a file\n", "docs/architecture/a.md": "# A\n"})
	layoutLink(t, "architecture", filepath.Join(dir, "docs", "engineering"), false)
	layoutLink(t, "nothing-here", filepath.Join(dir, "docs", "decisions"), false)
	res := layoutMust(t, "init", dir, "", false)
	layoutNoticesAre(t, res.Notices,
		layoutShortLine("docs/product", "docs/leji-product/"),
		layoutShortLine("docs/engineering", "docs/leji-engineering/"),
		layoutShortLine("docs/decisions", "docs/leji-decisions/"))
	layoutEqual(t, layoutRead(t, dir, "docs/product"), "a file\n", "the file")
	target, err := os.Readlink(filepath.Join(dir, "docs", "engineering"))
	if err != nil {
		t.Fatal(err)
	}
	layoutEqual(t, target, "architecture", "the link")
	if layoutStands(dir, "docs/nothing-here") || layoutStands(dir, "docs/architecture/invariants.md") {
		t.Fatal("nothing is written through a link")
	}
	layoutValid(t, dir)
}

func TestScaffoldLayoutAJunctionGetsTheShortLine(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("only Windows has junctions")
	}
	dir := layoutRepo(t, map[string]string{"docs/architecture/a.md": "# A\n"})
	layoutLink(t, filepath.Join(dir, "docs", "architecture"), filepath.Join(dir, "docs", "engineering"), true)
	res := layoutMust(t, "init", dir, "", false)
	layoutNoticesAre(t, res.Notices, layoutShortLine("docs/engineering", "docs/leji-engineering/"))
	if layoutStands(dir, "docs/architecture/invariants.md") {
		t.Fatal("nothing is written through the junction")
	}
}

func TestScaffoldLayoutEveryNamePassedOverGetsItsLineThenANumberIsUsed(t *testing.T) {
	standing := map[string]string{"docs/engineering/a.md": "# A\n", "docs/leji-engineering/b.md": "# B\n"}
	dir := layoutRepo(t, standing)
	res := layoutMust(t, "init", dir, "", false)
	layoutNoticesAre(t, res.Notices,
		layoutShortLine("docs/engineering/", "docs/engineering-2/")+" To include it, add it to docs/context/engineering.md.",
		layoutShortLine("docs/leji-engineering/", "docs/engineering-2/")+" To include it, add it to docs/context/engineering.md.")
	layoutKept(t, dir, standing)
	if !layoutStands(dir, "docs/engineering-2/invariants.md") {
		t.Fatal("the starter is in the numbered folder")
	}
	layoutHolds(t, layoutRead(t, dir, "docs/boot-profile.md"), "- `docs/engineering-2/invariants.md`: the constraints")
	layoutValid(t, dir)
}

func TestScaffoldLayoutANameOnlyTheLookupFindsIsTaken(t *testing.T) {
	// U+017F, which some filesystems hold as the same name as `s`. The listing shows it as
	// it is, and ASCII folding leaves it alone.
	standing := map[string]string{"docs/deci\u017fions/a.md": "# A\n"}
	dir := layoutRepo(t, standing)
	if !layoutStands(dir, "docs/decisions") {
		t.Skip("this filesystem has no such name")
	}
	res := layoutMust(t, "init", dir, "", false)
	layoutNoticesAre(t, res.Notices, layoutShortLine("docs/decisions", "docs/leji-decisions/"))
	layoutKept(t, dir, standing)
}

func TestScaffoldLayoutInAFolderThatCannotBeListedTheLookupAloneDecides(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("this account lists any folder")
	}
	layoutBoth(t, func(t *testing.T, command string) {
		dir := layoutRepo(t, map[string]string{"docs/engineering/a.md": "# A\n"})
		docs := filepath.Join(dir, "docs")
		if err := os.Chmod(docs, 0o311); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(docs, 0o755) })
		res := layoutMust(t, command, dir, "", true)
		layoutNoticesAre(t, res.Notices, layoutShortLine("docs/engineering", "docs/leji-engineering/"))
		if e := rsPlanEntry(res.Plan, "docs/leji-engineering/invariants.md"); e.Status != writeplan.Create {
			t.Fatalf("the plan creates the starter: %+v", e)
		}
	})
}

// --- the context root's own spelling ---

const layoutBoot = "docs/boot-profile.md"

// layoutReadsAll reports that no permission bits keep this account from a file or a folder.
func layoutReadsAll() bool { return runtime.GOOS == "windows" || os.Geteuid() == 0 }

// layoutNamesIn is what a folder holds, by name, sorted.
func layoutNamesIn(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func layoutRootsIn(t *testing.T, dir string) []string {
	t.Helper()
	return slices.DeleteFunc(layoutNamesIn(t, dir), func(name string) bool { return !strings.EqualFold(name, "docs") })
}

func TestScaffoldLayoutPickRootSpellingReadsTheListingAlone(t *testing.T) {
	folder := func(name string) listedName { return listedName{name, true} }
	other := func(name string) listedName { return listedName{name, false} }
	for _, row := range []struct {
		asked   string
		entries []listedName
		want    string
	}{
		{"docs", nil, ""},
		{"docs", []listedName{folder("src"), folder("docs-old")}, ""},
		{"docs", []listedName{folder("Docs")}, "Docs"},
		{"Docs", []listedName{folder("docs")}, "docs"},
		{"docs", []listedName{folder("Docs"), folder("docs")}, ""},
		{"docs", []listedName{folder("Docs"), other("docs")}, ""},
		{"docs", []listedName{folder("Docs"), folder("DOCS"), folder("dOCS")}, "DOCS"},
		{"docs", []listedName{folder("dOCS"), other("DOCS"), folder("Docs")}, "Docs"},
		{"docs", []listedName{other("Docs")}, ""},
		{"kb", []listedName{folder("\u212ab")}, ""},
		{"caf\u00e9", []listedName{folder("CAF\u00c9")}, ""},
		{"caf\u00e9", []listedName{folder("CAF\u00e9")}, "CAF\u00e9"},
		// Never leji's own folder, nor git's.
		{".LEJI", []listedName{folder(".leji")}, ""},
		{".leji", []listedName{folder(".LEJI")}, ""},
		{".Git", []listedName{folder(".git")}, ""},
	} {
		reversed := slices.Clone(row.entries)
		slices.Reverse(reversed)
		for _, entries := range [][]listedName{row.entries, reversed} {
			if got := pickRootSpelling(row.asked, entries); got != row.want {
				t.Errorf("%q among %+v = %q, want %q", row.asked, entries, got, row.want)
			}
		}
	}
}

func TestScaffoldLayoutTheContextRootTakesTheSpellingThatStands(t *testing.T) {
	for _, how := range []string{"--yes", "an answer"} {
		t.Run(how, func(t *testing.T) {
			standing := map[string]string{"Docs/handbook/notes.md": "# Notes\n"}
			dir := layoutRepo(t, standing)
			var res Result
			if how == "--yes" {
				res = layoutMust(t, "init", dir, "", false)
			} else {
				res = layoutAnswering(t, dir, layoutAnswers{root: "docs/"})
			}
			layoutNoticesAre(t, res.Notices)
			for _, rel := range res.Written {
				if strings.HasPrefix(rel, "docs/") {
					t.Fatalf("the written list names %s", rel)
				}
			}
			layoutKept(t, dir, standing)
			layoutEqual(t, layoutRootsIn(t, dir), []string{"Docs"}, "the roots")
			layoutEqual(t, wlLoad(t, dir).RootPath, "Docs/", "rootPath")
			tree := fileTree(t, dir)
			for _, rel := range []string{"Docs/boot-profile.md", "Docs/engineering/invariants.md", "Docs/context-index.json"} {
				if _, ok := tree[rel]; !ok {
					t.Fatalf("no %s", rel)
				}
			}
			for rel, text := range tree {
				if strings.HasPrefix(rel, "docs/") {
					t.Fatalf("a second root holds %s", rel)
				}
				// The brief's own examples name `docs/` whatever the root is.
				if rel != BriefPath && strings.Contains(text, "docs/") {
					t.Fatalf("%s names docs/", rel)
				}
			}
			layoutHolds(t, tree[BriefPath], "by default one topic page each in `Docs/context/`)")
			layoutLacks(t, tree[BriefPath], "docs/context")
			layoutValid(t, dir)
		})
	}
}

func TestScaffoldLayoutAnEntrypointThatNamesTheRootAskedForKeepsIt(t *testing.T) {
	standing := map[string]string{"Docs/handbook/notes.md": "# Notes\n", "AGENTS.md": detect.AdapterContent(layoutBoot)}
	dir := layoutRepo(t, standing)
	roots := []string{"Docs", "docs"}
	if layoutStands(dir, "docs") {
		roots = []string{"Docs"}
	}
	res := layoutMust(t, "init", dir, "", false)
	layoutEqual(t, res.Manifest.RootPath, "docs/", "rootPath")
	layoutEqual(t, res.Manifest.BootProfilePath, layoutBoot, "bootProfilePath")
	layoutKept(t, dir, standing)
	layoutEqual(t, layoutRootsIn(t, dir), roots, "the roots")
	layoutValid(t, dir)
}

func TestScaffoldLayoutWhichEntrypointsKeepTheRootAskedFor(t *testing.T) {
	names := "Read ./" + layoutBoot + " first.\n"
	outside := layoutRepo(t, map[string]string{"agents.md": names})
	holding := func(rel, text string) func(*testing.T, string) {
		return func(t *testing.T, dir string) { mustWrite(t, filepath.Join(dir, filepath.FromSlash(rel)), text) }
	}
	linkedAt := func(at, target string) func(*testing.T, string) {
		return func(t *testing.T, dir string) { layoutLink(t, target, filepath.Join(dir, at), false) }
	}
	linked := func(target string) func(*testing.T, string) { return linkedAt("AGENTS.md", target) }
	linkedTo := func(rel string) func(*testing.T, string) {
		return func(t *testing.T, dir string) {
			holding(rel, names)(t, dir)
			linked(rel)(t, dir)
		}
	}
	for _, row := range []struct {
		name, want string
		posix      bool
		setup      func(t *testing.T, dir string)
	}{
		{"none", "Docs/", false, func(*testing.T, string) {}},
		{"one in a folder", "docs/", false, holding(".github/copilot-instructions.md", names)},
		{"one that names both", "Docs/", false, holding("CLAUDE.md", names+"Then ./Docs/boot-profile.md.\n")},
		{"one that names another file", "Docs/", false, holding("CLAUDE.md", "Read ./docs/handbook/notes.md.\n")},
		{"a file that is no entrypoint", "Docs/", false, holding("README.md", names)},
		{"a folder at the name", "Docs/", false, holding("CLAUDE.md/notes.md", names)},
		{"one that is not UTF-8", "docs/", false, holding("CLAUDE.md", "caf\xe9: "+names)},
		{"one linked outside", "Docs/", true, linked(filepath.Join(outside, "agents.md"))},
		{"one that dangles", "Docs/", true, linkedAt("CLAUDE.md", "nothing-here.md")},
		{"one linked inside", "docs/", true, linkedTo("team/agents.md")},
		// A file in leji's own folder is not read here, whatever it names.
		{"one linked to a brief", "Docs/", true, linkedTo(BriefPath)},
		{"one linked to a file in mounts", "Docs/", true, linkedTo(".leji/mounts/agents.md")},
		{"one linked to the ignore file", "Docs/", true, linkedTo(".leji/.gitignore")},
		{"one that cannot be read", "Docs/", true, func(t *testing.T, dir string) {
			if layoutReadsAll() {
				t.Skip("this account reads any file")
			}
			holding("CLAUDE.md", names)(t, dir)
			if err := os.Chmod(filepath.Join(dir, "CLAUDE.md"), 0); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(row.name, func(t *testing.T) {
			if row.posix && runtime.GOOS == "windows" {
				t.Skip("a link needs a privilege here")
			}
			dir := layoutRepo(t, map[string]string{"Docs/handbook/notes.md": "# Notes\n"})
			row.setup(t, dir)
			layoutEqual(t, layoutMust(t, "init", dir, "", true).Manifest.RootPath, row.want, "rootPath")
			// Leji writes in its own folder, so the rows linked into it are run for real too.
			if strings.HasPrefix(row.name, "one linked to") {
				layoutEqual(t, layoutMust(t, "init", dir, "", false).Manifest.RootPath, row.want, "rootPath")
			}
		})
	}
}

func TestScaffoldLayoutARootOfDotOrOfSeveralNamesStaysAsAsked(t *testing.T) {
	for _, row := range []struct{ root, standing, want string }{
		{".", "Docs", "."},
		{"handbook/team", "Handbook", "handbook/team/"},
	} {
		dir := layoutRepo(t, map[string]string{row.standing + "/notes.md": "# Notes\n"})
		layoutEqual(t, layoutAnswering(t, dir, layoutAnswers{root: row.root}).Manifest.RootPath, row.want, "rootPath")
	}
}

func TestScaffoldLayoutTheRootAskedForIsNotRespelledToLejisOwnFolder(t *testing.T) {
	dir := layoutRepo(t, map[string]string{".leji/mounts/held.md": "Held.\n"})
	if layoutStands(dir, ".LEJI") {
		t.Skip("this filesystem folds letter case, so the two names are one folder")
	}
	layoutEqual(t, layoutAnswering(t, dir, layoutAnswers{root: ".LEJI/"}).Manifest.RootPath, ".LEJI/", "rootPath")
	if !layoutStands(dir, ".LEJI/boot-profile.md") {
		t.Fatal("no boot profile under the root asked for")
	}
	layoutEqual(t, layoutNamesIn(t, filepath.Join(dir, ".leji")), []string{".gitignore", "mounts", "work"}, "leji's own folder")
}

func TestScaffoldLayoutALinkOrAFileInAnotherLetterCaseIsNotTakenForTheRoot(t *testing.T) {
	t.Run("a link", func(t *testing.T) {
		dir := layoutRepo(t, map[string]string{"team/notes.md": "# Notes\n"})
		layoutLink(t, filepath.Join(dir, "team"), filepath.Join(dir, "Docs"), true)
		layoutEqual(t, layoutMust(t, "init", dir, "", true).Manifest.RootPath, "docs/", "rootPath")
	})
	t.Run("a file", func(t *testing.T) {
		dir := layoutRepo(t, map[string]string{"Docs": "a file\n"})
		if layoutStands(dir, "docs") {
			t.Skip("this filesystem folds letter case, so the file is at the root itself")
		}
		layoutEqual(t, layoutMust(t, "init", dir, "", true).Manifest.RootPath, "docs/", "rootPath")
	})
}

func TestScaffoldLayoutARepositoryFolderThatCannotBeListedKeepsTheRootAskedFor(t *testing.T) {
	if layoutReadsAll() {
		t.Skip("this account lists any folder")
	}
	dir := layoutRepo(t, map[string]string{"Docs/notes.md": "# Notes\n"})
	if err := os.Chmod(dir, 0o311); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
	res, err := layoutScaffold(t, "init", dir, "", true)
	// On a disk that folds letter case the later look at the root itself then ends the run.
	if err != nil {
		layoutEqual(t, err.Error(), `cannot tell what stands at "docs/"; nothing was written`, "the error")
		return
	}
	if e := rsPlanEntry(res.Plan, layoutBoot); e.Status != writeplan.Create {
		t.Fatalf("the plan creates %s: %+v", layoutBoot, e)
	}
}

func TestScaffoldLayoutTheRootIsReadThroughLinksSpelledByThePathThatWasTyped(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a link needs a privilege here")
	}
	named := layoutRepo(t, map[string]string{"Docs/notes.md": "# Notes\n", "team.md": "Read docs/boot-profile.md.\n"})
	typed := layoutThroughALink(t, named)
	layoutLink(t, filepath.Join(typed, "team.md"), filepath.Join(named, "CLAUDE.md"), false)
	for _, dryRun := range []bool{true, false} {
		layoutEqual(t, layoutMust(t, "init", typed, "", dryRun).Manifest.RootPath, "docs/", "the root")
	}

	// A context root that is such a link is looked in as well, though its write is refused.
	layoutBoth(t, func(t *testing.T, command string) {
		dir := layoutRepo(t, map[string]string{"handbook/engineering/a.md": "# A\n", "handbook/boot-profile.md": "# Ours\n"})
		typed := layoutThroughALink(t, dir)
		layoutLink(t, filepath.Join(typed, "handbook"), filepath.Join(dir, "docs"), false)
		boot := writeplan.PlanEntry{Rel: "docs/boot-profile.md", Status: writeplan.SkipExists}
		if command == "adopt" {
			boot = writeplan.PlanEntry{Rel: "docs/leji-boot-profile.md", Status: writeplan.Create}
		}
		plan := layoutMust(t, command, typed, "", true).Plan
		for _, want := range []writeplan.PlanEntry{boot, {Rel: "docs/leji-engineering/invariants.md", Status: writeplan.Create}} {
			if !slices.Contains(plan, want) {
				t.Fatalf("no %v in %v", want, plan)
			}
		}
	})
}

// --- a brief that stands from an earlier run ---

func layoutBriefAt(n int) string {
	return strings.Replace(BriefPath, ".md", fmt.Sprintf("-%d.md", n), 1)
}

func layoutEarlierLine(n int) string {
	return "The name " + BriefPath + " is taken; this run's brief is " + layoutBriefAt(n) + "."
}

func layoutEarlierBrief(t *testing.T) string {
	t.Helper()
	return readText(t, filepath.Join(wlReleased, "init", ".leji-seed", "work", "onboarding-brief.md")) +
		"\nA note of ours.\n"
}

// layoutOwnBrief fails unless the brief at rel is this run's, and names itself as the file
// to delete.
func layoutOwnBrief(t *testing.T, dir, rel string) {
	t.Helper()
	text := layoutRead(t, dir, rel)
	layoutHolds(t, text, "this brief (`"+rel+"`)")
	layoutCount(t, text, ".leji/work/onboarding-brief", 1)
}

func TestScaffoldLayoutAnEarlierBriefIsLeftAndThisRunsTakesTheNextName(t *testing.T) {
	leji := layoutCLI(t)
	earlier := layoutEarlierBrief(t)
	layoutBoth(t, func(t *testing.T, command string) {
		for n, standing := range map[int]map[string]string{
			2: {BriefPath: earlier},
			3: {BriefPath: earlier, layoutBriefAt(2): "Another.\n"},
		} {
			dir := layoutRepo(t, standing)

			code, out, errs := leji(command, "--dir", dir, "--yes", "--dry-run")
			if code != 0 {
				t.Fatalf("exit %d: %s", code, errs)
			}
			layoutHolds(t, out, "   create      "+layoutBriefAt(n)+"\n")
			layoutHolds(t, out, "\n\n"+layoutEarlierLine(n)+"\n\nNo files written")
			layoutEqual(t, fileTree(t, dir), standing, "the tree after the preview")

			code, out, errs = leji(command, "--dir", dir, "--yes")
			if code != 0 {
				t.Fatalf("exit %d: %s", code, errs)
			}
			layoutHolds(t, out, "   leji.json\n\n"+layoutEarlierLine(n)+"\n\n")
			layoutHolds(t, out, "   "+layoutBriefAt(n)+"\n")
			for _, host := range []string{"claude", "codex"} {
				layoutHolds(t, out, "   "+host+" \"Read ./"+layoutBriefAt(n)+" and follow it.\"\n")
			}
			// Only the line names the earlier brief.
			layoutCount(t, out, BriefPath, 1)
			layoutKept(t, dir, standing)
			layoutOwnBrief(t, dir, layoutBriefAt(n))
			layoutValid(t, dir)
		}
	})
}

func TestScaffoldLayoutTheLineAboutAnEarlierBriefIsTheLastAndJSONHasNone(t *testing.T) {
	leji := layoutCLI(t)
	layoutBoth(t, func(t *testing.T, command string) {
		dir := layoutRepo(t, map[string]string{BriefPath: layoutEarlierBrief(t), "docs/engineering/a.md": "# A\n"})
		preview := layoutMust(t, command, dir, "", true)
		code, out, errs := leji(command, "--dir", dir, "--yes", "--json")
		if code != 0 {
			t.Fatalf("exit %d: %s", code, errs)
		}
		layoutLacks(t, out, "is taken")
		var printed struct{ Written []string }
		if err := json.Unmarshal([]byte(out), &printed); err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(printed.Written, layoutBriefAt(2)) {
			t.Fatalf("written: %q", printed.Written)
		}
		if len(preview.Notices) != 2 || preview.Notices[1] != layoutEarlierLine(2) {
			t.Fatalf("notices: %q", preview.Notices)
		}
		layoutEqual(t, preview.BriefPath, layoutBriefAt(2), "BriefPath")
	})
}

// layoutPlansBrief fails unless the preview creates its brief at rel, and names no other.
func layoutPlansBrief(t *testing.T, preview Result, rel string) {
	t.Helper()
	layoutEqual(t, preview.BriefPath, rel, "the preview's BriefPath")
	var planned []writeplan.PlanEntry
	for _, e := range preview.Plan {
		if strings.HasPrefix(e.Rel, ".leji/") {
			planned = append(planned, e)
		}
	}
	layoutEqual(t, planned, []writeplan.PlanEntry{{Rel: rel, Status: writeplan.Create}}, "the brief in the plan")
}

func TestScaffoldLayoutWhateverStandsAtTheBriefsNameIsLeft(t *testing.T) {
	const team = "handbook/onboarding.md"
	text := func(t *testing.T, at, body string, mode os.FileMode) {
		t.Helper()
		if err := os.WriteFile(at, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
	}
	outside := layoutRepo(t, map[string]string{"theirs.md": "Theirs.\n"})
	linked := func(target string) func(*testing.T, string, string) {
		return func(t *testing.T, _, at string) { layoutLink(t, target, at, false) }
	}
	kinds := []struct {
		name  string
		posix bool
		setup func(t *testing.T, dir, at string)
	}{
		{"a folder", false, func(t *testing.T, _, at string) { mustWrite(t, filepath.Join(at, "notes.md"), "# Notes\n") }},
		{"a read-only file", false, func(t *testing.T, _, at string) { text(t, at, "Ours.\n", 0o444) }},
		{"a hard link", false, func(t *testing.T, dir, at string) {
			if err := os.Link(filepath.Join(dir, filepath.FromSlash(team)), at); err != nil {
				t.Fatal(err)
			}
		}},
		{"a junction", false, func(t *testing.T, dir, at string) { layoutLink(t, filepath.Join(dir, "handbook"), at, true) }},
		{"a link to a team file", true, linked("../../" + team)},
		{"a link into mounts", true, linked("../mounts/held.md")},
		{"a link to nothing in mounts", true, linked("../mounts/none.md")},
		{"a link outside", true, linked(filepath.Join(outside, "theirs.md"))},
		{"a dangling link", true, linked("../../nothing-here.md")},
		{"a link to itself", true, linked("onboarding-brief.md")},
		{"an unreadable file", true, func(t *testing.T, _, at string) {
			if layoutReadsAll() {
				t.Skip("this account reads any file")
			}
			text(t, at, "Ours.\n", 0)
		}},
	}
	layoutBoth(t, func(t *testing.T, command string) {
		for _, kind := range kinds {
			if kind.posix && runtime.GOOS == "windows" {
				continue // a link needs a privilege here
			}
			t.Run(kind.name, func(t *testing.T) {
				dir := layoutRepo(t, map[string]string{team: "# How we start\n", ".leji/mounts/held.md": "Held.\n"})
				work := filepath.Join(dir, ".leji", "work")
				if err := os.Mkdir(work, 0o755); err != nil {
					t.Fatal(err)
				}
				at := filepath.Join(work, "onboarding-brief.md")
				kind.setup(t, dir, at)

				held := []string{at, filepath.Join(dir, "handbook", "onboarding.md"), filepath.Join(dir, ".leji", "mounts", "held.md"), filepath.Join(outside, "theirs.md")}
				var before []os.FileInfo
				var targets []string
				for _, abs := range held {
					info, err := os.Lstat(abs)
					if err != nil {
						t.Fatal(err)
					}
					target, _ := os.Readlink(abs)
					before, targets = append(before, info), append(targets, target)
				}
				preview := layoutMust(t, command, dir, "", true)
				layoutPlansBrief(t, preview, layoutBriefAt(2))
				layoutNoticesAre(t, preview.Notices, layoutEarlierLine(2))
				res := layoutMust(t, command, dir, "", false)
				for i, abs := range held {
					info, err := os.Lstat(abs)
					if err != nil {
						t.Fatal(err)
					}
					target, _ := os.Readlink(abs)
					was := before[i]
					if !os.SameFile(info, was) || info.Mode() != was.Mode() || info.Size() != was.Size() || !info.ModTime().Equal(was.ModTime()) || target != targets[i] {
						t.Fatalf("%s changed", abs)
					}
				}
				if layoutStands(dir, "nothing-here.md") || layoutStands(dir, ".leji/mounts/none.md") {
					t.Fatal("the run wrote through the dangling link")
				}
				layoutEqual(t, layoutNamesIn(t, work), []string{"onboarding-brief-2.md", "onboarding-brief.md"}, "the workspace")
				layoutNoticesAre(t, res.Notices, layoutEarlierLine(2))
				layoutOwnBrief(t, dir, layoutBriefAt(2))
			})
		}
	})
}

func TestScaffoldLayoutANameABrokenEntrypointLeadsToIsNotUsed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a link needs a privilege here")
	}
	leji := layoutCLI(t)
	earlier := layoutEarlierBrief(t)
	outside := layoutRepo(t, nil)
	for _, row := range []struct {
		name     string
		standing map[string]string
		target   string
		n        int
		line     bool
	}{
		{"the first name", nil, BriefPath, 2, false},
		{"the first name in another letter case", nil, ".leji/work/Onboarding-Brief.md", 2, false},
		{"a numbered name", map[string]string{BriefPath: earlier}, layoutBriefAt(2), 3, true},
		{"a name past the free one", nil, layoutBriefAt(2), 1, false},
		{"the first name, the next one taken", map[string]string{layoutBriefAt(2): "Another.\n"}, BriefPath, 3, false},
		{"through a second link", nil, "team.md", 2, false},
		{"outside the repository", nil, filepath.Join(outside, BriefPath), 1, false},
	} {
		t.Run(row.name, func(t *testing.T) {
			layoutBoth(t, func(t *testing.T, command string) {
				dir := layoutRepo(t, row.standing)
				layoutLink(t, row.target, filepath.Join(dir, "CLAUDE.md"), false)
				if row.target == "team.md" {
					layoutLink(t, "./"+BriefPath, filepath.Join(dir, "team.md"), false)
				}
				rel, notices := BriefPath, []string(nil)
				if row.n > 1 {
					rel = layoutBriefAt(row.n)
				}
				if row.line {
					notices = []string{layoutEarlierLine(row.n)}
				}
				preview := layoutMust(t, command, dir, "", true)
				layoutPlansBrief(t, preview, rel)
				layoutNoticesAre(t, preview.Notices, notices...)
				code, out, errs := leji(command, "--dir", dir, "--yes")
				if code != 0 {
					t.Fatalf("exit %d: %s", code, errs)
				}
				layoutCount(t, out, "is taken", len(notices))
				layoutHolds(t, out, "   claude \"Read ./"+rel+" and follow it.\"\n")
				layoutOwnBrief(t, dir, rel)
				if _, err := os.Stat(filepath.Join(dir, "CLAUDE.md")); err == nil {
					t.Fatal("the entrypoint came to life")
				}
				// What validate says is what it says with no brief there at all.
				code, out, errs = leji("validate", "--root", dir)
				if err := os.Remove(filepath.Join(dir, rel)); err != nil {
					t.Fatal(err)
				}
				bare, bareOut, bareErrs := leji("validate", "--root", dir)
				if code != 0 || bare != 0 || out != bareOut || errs != bareErrs {
					t.Fatalf("validate: %d %s%s, with no brief %d %s%s", code, out, errs, bare, bareOut, bareErrs)
				}
			})
		})
	}
}

func TestScaffoldLayoutALinkSpelledByThePathThatWasTypedReachesABriefToo(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a link needs a privilege here")
	}
	const one = "\".gitignore\" and \"" + BriefPath + "\" are one file on disk, so adding the \".leji/\" line would change the brief " +
		"too; make them separate files and run again; nothing was written"
	layoutBoth(t, func(t *testing.T, command string) {
		waiting := layoutRepo(t, nil)
		typed := layoutThroughALink(t, waiting)
		layoutLink(t, filepath.Join(typed, BriefPath), filepath.Join(waiting, "CLAUDE.md"), false)
		layoutPlansBrief(t, layoutMust(t, command, typed, "", true), layoutBriefAt(2))
		layoutMust(t, command, typed, "", false)
		layoutOwnBrief(t, waiting, layoutBriefAt(2))
		if _, err := os.Stat(filepath.Join(waiting, "CLAUDE.md")); err == nil || layoutStands(waiting, BriefPath) {
			t.Fatal("the entrypoint came to life")
		}

		// The in-place check finds the workspace and `.gitignore` through such a link as well.
		for _, row := range []struct{ file, held, at, target, want string }{
			{".gitignore", "notes", ".leji/work", "notes", one},
			{"ignored", ".leji/work", ".gitignore", "ignored", "refusing to write through a symlink that escapes the target: \".gitignore\""},
		} {
			dir := layoutRepo(t, map[string]string{row.file: "node_modules/\n"})
			typed := layoutThroughALink(t, dir)
			work := filepath.Join(dir, row.held)
			for _, folder := range []string{filepath.Join(dir, ".leji"), work} {
				if err := os.Mkdir(folder, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Link(filepath.Join(dir, row.file), filepath.Join(work, "onboarding-brief.md")); err != nil {
				t.Fatal(err)
			}
			layoutLink(t, filepath.Join(typed, row.target), filepath.Join(dir, row.at), false)
			for _, dryRun := range []bool{true, false} {
				if _, err := layoutScaffold(t, command, typed, "", dryRun); err == nil || err.Error() != row.want {
					t.Fatalf("err = %v, want %s", err, row.want)
				}
				layoutEqual(t, layoutNamesIn(t, work), []string{"onboarding-brief.md"}, "the workspace")
				layoutEqual(t, layoutRead(t, dir, row.file), "node_modules/\n", row.file)
				if layoutStands(dir, "leji.json") || layoutStands(dir, "docs") {
					t.Fatal("the run wrote before it ended")
				}
			}
		}
	})
}

func TestScaffoldLayoutABriefThatIsOneFileWithGitignoreEndsTheRun(t *testing.T) {
	for _, row := range []struct {
		name, rel string
		mode      os.FileMode
	}{
		{"the first name", BriefPath, 0o755},
		{"a numbered name with the first one free", layoutBriefAt(2), 0o755},
		{"another letter case", ".leji/work/Onboarding-Brief.md", 0o755},
		{"a folder that cannot be listed", BriefPath, 0o311},
	} {
		t.Run(row.name, func(t *testing.T) {
			if row.mode != 0o755 && layoutReadsAll() {
				t.Skip("this account lists any folder")
			}
			layoutBoth(t, func(t *testing.T, command string) {
				for _, text := range []string{"node_modules/\n", "node_modules/\r\n.leji/\r\n"} {
					standing := map[string]string{".gitignore": text, "src/a.md": "# A\n"}
					dir := layoutRepo(t, standing)
					work := filepath.Join(dir, ".leji", "work")
					if err := os.MkdirAll(work, 0o755); err != nil {
						t.Fatal(err)
					}
					if err := os.Link(filepath.Join(dir, ".gitignore"), filepath.Join(dir, row.rel)); err != nil {
						t.Fatal(err)
					}
					standing[row.rel] = text
					if err := os.Chmod(work, row.mode); err != nil {
						t.Fatal(err)
					}
					_, previewErr := layoutScaffold(t, command, dir, "", true)
					_, runErr := layoutScaffold(t, command, dir, "", false)
					if err := os.Chmod(work, 0o755); err != nil {
						t.Fatal(err)
					}
					if strings.Contains(text, ".leji/") {
						if previewErr != nil || runErr != nil {
							t.Fatalf("preview: %v, run: %v", previewErr, runErr)
						}
						layoutKept(t, dir, standing)
						continue
					}
					want := "\".gitignore\" and \"" + row.rel + "\" are one file on disk, so adding the \".leji/\" line would change " +
						"the brief too; make them separate files and run again; nothing was written"
					for _, err := range []error{previewErr, runErr} {
						if err == nil || err.Error() != want {
							t.Fatalf("err = %v, want %s", err, want)
						}
					}
					layoutEqual(t, fileTree(t, dir), standing, "the tree")
				}
			})
		})
	}
}

func TestScaffoldLayoutABriefThatIsOneFileWithAnEntrypointBeingConvertedEndsTheRun(t *testing.T) {
	const guide = "team/guide.md"
	for _, row := range []struct {
		name, rel, text string
		wire, refused   bool
	}{
		{"an entrypoint being converted", "CLAUDE.md", "# Ours\n", true, true},
		{"a redirect in the shorter form", "CLAUDE.md", detect.ShortAdapterContent(layoutBoot), true, true},
		{"an entrypoint left alone", "CLAUDE.md", "# Ours\n", false, false},
		{"one that already redirects", "CLAUDE.md", detect.AdapterContent(layoutBoot), true, false},
		{"a document an entrypoint links to", guide, "# Ours\n", true, false},
	} {
		t.Run(row.name, func(t *testing.T) {
			dir := layoutRepo(t, map[string]string{row.rel: row.text})
			if row.rel == guide {
				if runtime.GOOS == "windows" {
					t.Skip("a link needs a privilege here")
				}
				layoutLink(t, guide, filepath.Join(dir, "CLAUDE.md"), false)
			}
			if err := os.MkdirAll(filepath.Join(dir, ".leji", "work"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(filepath.Join(dir, row.rel), filepath.Join(dir, BriefPath)); err != nil {
				t.Fatal(err)
			}
			before := fileTree(t, dir)
			_, previewErr := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: row.wire, DryRun: true})
			layoutEqual(t, fileTree(t, dir), before, "the tree after the preview")
			_, runErr := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: row.wire})
			if !row.refused {
				if previewErr != nil || runErr != nil {
					t.Fatalf("preview: %v, run: %v", previewErr, runErr)
				}
				layoutKept(t, dir, before)
				layoutOwnBrief(t, dir, layoutBriefAt(2))
				return
			}
			want := "\"CLAUDE.md\" and \"" + BriefPath + "\" are one file on disk, so writing the redirect would change " +
				"the brief too; make them separate files and run again; nothing was written"
			for _, err := range []error{previewErr, runErr} {
				if err == nil || err.Error() != want {
					t.Fatalf("err = %v, want %s", err, want)
				}
			}
			layoutEqual(t, fileTree(t, dir), before, "the tree")
		})
	}
}

func TestScaffoldLayoutAFileWithMoreNamesEndsTheRunWhereBriefsCannotBeSeen(t *testing.T) {
	if layoutReadsAll() {
		t.Skip("this account lists any folder")
	}
	const line, redirect, ours = "adding the \".leji/\" line", "writing the redirect", "# Ours\n"
	for _, row := range []struct {
		name         string
		mode         os.FileMode
		second, text string
		act          string
	}{
		{"a workspace that cannot be listed", 0o311, layoutBriefAt(2), "node_modules/\n", line},
		{"one whose files cannot be looked at", 0o444, layoutBriefAt(2), "node_modules/\n", line},
		{"another file of the team is the second name", 0o311, "copy", "node_modules/\n", line},
		{"one name", 0o311, "", "node_modules/\n", ""},
		{"the line is there", 0o311, layoutBriefAt(2), ".leji/\n", ""},
		{"no workspace", 0, "copy", "node_modules/\n", ""},
		{"an entrypoint", 0o311, layoutBriefAt(2), ours, redirect},
		{"an entrypoint with one name", 0o311, "", ours, ""},
	} {
		t.Run(row.name, func(t *testing.T) {
			layoutBoth(t, func(t *testing.T, command string) {
				file := ".gitignore"
				run := func(dir string, dryRun bool) error {
					_, err := layoutScaffold(t, command, dir, "", dryRun)
					return err
				}
				if row.text == ours {
					if command == "init" {
						t.Skip("init converts no entrypoint")
					}
					file = "CLAUDE.md"
					run = func(dir string, dryRun bool) error {
						_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: dryRun})
						return err
					}
				}
				dir := layoutRepo(t, map[string]string{file: row.text})
				work := filepath.Join(dir, ".leji", "work")
				if row.mode != 0 {
					if err := os.MkdirAll(work, 0o755); err != nil {
						t.Fatal(err)
					}
				}
				if row.second != "" {
					if err := os.Link(filepath.Join(dir, file), filepath.Join(dir, row.second)); err != nil {
						t.Fatal(err)
					}
				}
				before := fileTree(t, dir)
				if row.mode != 0 {
					if err := os.Chmod(work, row.mode); err != nil {
						t.Fatal(err)
					}
				}
				previewErr, runErr := run(dir, true), run(dir, false)
				if err := os.Chmod(work, 0o755); err != nil && row.act != "" {
					t.Fatal(err)
				}
				if row.act == "" {
					if previewErr != nil || runErr != nil {
						t.Fatalf("preview: %v, run: %v", previewErr, runErr)
					}
					layoutOwnBrief(t, dir, BriefPath)
					return
				}
				want := "\"" + file + "\" has more than one name on disk and not every file in \".leji/work\" can be looked at, so " +
					row.act + " could change an earlier brief; make that folder readable and run again; nothing was written"
				for _, err := range []error{previewErr, runErr} {
					if err == nil || err.Error() != want {
						t.Fatalf("err = %v, want %s", err, want)
					}
				}
				layoutEqual(t, fileTree(t, dir), before, "the tree")
			})
		})
	}

	// The folder above it is closed instead: whether the workspace can still be listed is the
	// system's to say, so either reason may be given.
	t.Run("the folder above it", func(t *testing.T) {
		layoutBoth(t, func(t *testing.T, command string) {
			dir := layoutRepo(t, map[string]string{".gitignore": "node_modules/\n"})
			private := filepath.Join(dir, ".leji")
			if err := os.MkdirAll(filepath.Join(private, "work"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(filepath.Join(dir, ".gitignore"), filepath.Join(dir, layoutBriefAt(2))); err != nil {
				t.Fatal(err)
			}
			before := fileTree(t, dir)
			if err := os.Chmod(private, 0o311); err != nil {
				t.Fatal(err)
			}
			_, previewErr := layoutScaffold(t, command, dir, "", true)
			_, runErr := layoutScaffold(t, command, dir, "", false)
			if err := os.Chmod(private, 0o755); err != nil {
				t.Fatal(err)
			}
			for _, err := range []error{previewErr, runErr} {
				if err == nil || !strings.HasPrefix(err.Error(), "\".gitignore\" ") || !strings.HasSuffix(err.Error(), " nothing was written") {
					t.Fatalf("err = %v", err)
				}
			}
			layoutEqual(t, fileTree(t, dir), before, "the tree")
		})
	})
}

func TestScaffoldLayoutNeitherFileOfTheGuardIsWrittenOverABrief(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a link needs a privilege here")
	}
	const guard, settings, ignore = ".leji/work/hooks/approval-guard.mjs", ".claude/settings.json", ".leji/.gitignore"
	earlier := layoutEarlierBrief(t)
	// Each link is made from its name to its target, in a repository that has `notes/`.
	for _, row := range []struct {
		name    string
		links   [][2]string
		refused string
	}{
		{"the earlier brief", [][2]string{{guard, "../onboarding-brief.md"}}, guard},
		{"a name nothing stands at", [][2]string{{guard, "../onboarding-brief-7.md"}}, guard},
		{"through a second link", [][2]string{{guard, "../../../next"}, {"next", BriefPath}}, guard},
		{"a hooks folder that is a link", [][2]string{{".leji/work/hooks", "../../kept"}, {"kept/approval-guard.mjs", "../" + BriefPath}}, guard},
		{"the file a brief links to", [][2]string{{layoutBriefAt(3), "../../notes/a.json"}, {guard, "../../../notes/a.json"}}, guard},
		{"the settings, to the file a brief links to", [][2]string{{layoutBriefAt(3), "../../notes/a.json"}, {settings, "../notes/a.json"}}, settings},
		{"the settings, to a brief", [][2]string{{settings, "../" + BriefPath}}, settings},
		{"the ignore file", [][2]string{{ignore, "work/onboarding-brief.md"}}, ignore},
		{"the ignore file, to a name nothing stands at", [][2]string{{ignore, "work/onboarding-brief-7.md"}}, ignore},
		{"elsewhere", [][2]string{{guard, "../../../notes/a.json"}}, ""},
		{"elsewhere in the workspace", [][2]string{{guard, "../onboarding-brief.txt"}}, ""},
	} {
		t.Run(row.name, func(t *testing.T) {
			dir := layoutRepo(t, map[string]string{BriefPath: earlier, "notes/a.json": "{}\n"})
			for _, l := range row.links {
				at := filepath.Join(dir, l[0])
				if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
					t.Fatal(err)
				}
				layoutLink(t, l[1], at, false)
			}
			action, err := EnsureApprovalGuard(dir, "docs/")
			if row.refused == "" {
				if err != nil || action != "installed" {
					t.Fatalf("%q, %v", action, err)
				}
				layoutHolds(t, layoutRead(t, dir, guard), "AskUserQuestion")
			} else {
				way := "leads to an onboarding brief"
				if row.refused == ignore || row.name == "the settings, to a brief" {
					way = "escapes the target"
				}
				if want := "refusing to write through a symlink that " + way + ": \"" + row.refused + "\""; err == nil || err.Error() != want {
					t.Fatalf("err = %v, want %s", err, want)
				}
				layoutEqual(t, layoutRead(t, dir, "notes/a.json"), "{}\n", "the note")
				if layoutStands(dir, layoutBriefAt(7)) {
					t.Fatal("a file was made at a brief's name")
				}
				if row.refused == settings && layoutStands(dir, guard) {
					t.Fatal("the script was written")
				}
			}
			layoutEqual(t, layoutRead(t, dir, BriefPath), earlier, "the earlier brief")
		})
	}
}

func TestScaffoldLayoutAScriptOfTheGuardThatNeedsNoWriteIsNoReasonToRefuseIt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a link needs a privilege here")
	}
	const guard = ".leji/work/hooks/approval-guard.mjs"
	dir := layoutRepo(t, map[string]string{"notes/a.md": "# A\n"})
	kept := filepath.Join(dir, "notes", "guard.mjs")
	if _, err := EnsureApprovalGuard(dir, "docs/"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, guard), kept); err != nil {
		t.Fatal(err)
	}
	layoutLink(t, "../../../notes/guard.mjs", filepath.Join(dir, guard), false)
	layoutLink(t, "../../notes/guard.mjs", filepath.Join(dir, layoutBriefAt(3)), false)
	before, err := os.Stat(kept)
	if err != nil {
		t.Fatal(err)
	}
	if action, err := EnsureApprovalGuard(dir, "docs/"); err != nil || action != "unchanged" {
		t.Fatalf("%q, %v", action, err)
	}
	// Another brief's name changes the script, so now it would be written.
	want := "refusing to write through a symlink that leads to an onboarding brief: \"" + guard + "\""
	if _, err := ensureApprovalGuard(dir, layoutBriefAt(2)); err == nil || err.Error() != want {
		t.Fatalf("err = %v, want %s", err, want)
	}
	if after, err := os.Stat(kept); err != nil || !os.SameFile(before, after) {
		t.Fatalf("the file was written: %v", err)
	}
}

func TestScaffoldLayoutAWorkspaceLinkedToATeamFolderKeepsTheTeamsFile(t *testing.T) {
	layoutBoth(t, func(t *testing.T, command string) {
		dir := layoutRepo(t, map[string]string{"handbook/onboarding-brief.md": "# Ours\n", ".leji/mounts/held.md": "Held.\n"})
		// The link names the folder by its real path: macOS reaches its temp folder through a link.
		realDir, err := filepath.EvalSymlinks(dir)
		if err != nil {
			t.Fatal(err)
		}
		layoutLink(t, filepath.Join(realDir, "handbook"), filepath.Join(dir, ".leji", "work"), true)
		res := layoutMust(t, command, dir, "", false)
		layoutEqual(t, res.BriefPath, layoutBriefAt(2), "BriefPath")
		layoutNoticesAre(t, res.Notices, layoutEarlierLine(2))
		layoutEqual(t, layoutRead(t, dir, "handbook/onboarding-brief.md"), "# Ours\n", "the team's file")
		layoutOwnBrief(t, dir, layoutBriefAt(2))
	})
}

func TestScaffoldLayoutAWorkspaceTheBriefMayNotBeWrittenInIsRefusedAsBefore(t *testing.T) {
	outside := map[string]string{"onboarding-brief.md": "Theirs.\n"}
	theirs := layoutRepo(t, outside)
	for _, row := range []struct {
		name  string
		setup func(t *testing.T, dir, work string)
		holds func(err error) bool
	}{
		{"linked outside", func(t *testing.T, _, work string) { layoutLink(t, theirs, work, true) },
			func(err error) bool { return strings.HasPrefix(err.Error(), "refusing to write through a symlink") }},
		{"linked into mounts", func(t *testing.T, dir, work string) { layoutLink(t, filepath.Join(dir, ".leji", "mounts"), work, true) },
			func(err error) bool { return strings.HasPrefix(err.Error(), "refusing to write") }},
		{"closed to writing", func(t *testing.T, _, work string) {
			if layoutReadsAll() {
				t.Skip("this account writes in any folder")
			}
			if err := os.Mkdir(work, 0o555); err != nil {
				t.Fatal(err)
			}
		}, func(err error) bool { return errors.Is(err, os.ErrPermission) }},
		{"closed", func(t *testing.T, _, work string) {
			if layoutReadsAll() {
				t.Skip("this account reads any folder")
			}
			if err := os.Mkdir(work, 0); err != nil {
				t.Fatal(err)
			}
		}, func(err error) bool { return strings.HasPrefix(err.Error(), "refusing to write") }},
	} {
		t.Run(row.name, func(t *testing.T) {
			layoutBoth(t, func(t *testing.T, command string) {
				// What stands behind a workspace the brief is refused in decides no name.
				dir := layoutRepo(t, map[string]string{".leji/mounts/onboarding-brief.md": "Held.\n"})
				row.setup(t, dir, filepath.Join(dir, ".leji", "work"))
				preview := layoutMust(t, command, dir, "", true)
				layoutPlansBrief(t, preview, BriefPath)
				layoutNoticesAre(t, preview.Notices)
				if _, err := layoutScaffold(t, command, dir, "", false); err == nil || !row.holds(err) {
					t.Fatalf("err = %v", err)
				}
				layoutEqual(t, fileTree(t, theirs), outside, "the folder outside")
				layoutEqual(t, fileTree(t, filepath.Join(dir, ".leji", "mounts")), map[string]string{"onboarding-brief.md": "Held.\n"}, "the mounts")
			})
		})
	}
}

// --- a page that cannot be written ---

const (
	layoutRules    = "docs/governance/operating-rules.md"
	layoutBootPage = "docs/boot-profile.md"
)

// layoutEnter answers every question of `leji init` with Enter.
var layoutEnter = strings.Repeat("\n", 20)

func layoutPageRefused(rel string) string {
	return "leji: refusing to write through a symlink that escapes the target: \"" + rel + "\"\n"
}

// layoutTree is every name under dir, folders included: a link with its target, a file with
// its bytes, and any other entry, which a read could wait on, with its kind alone.
func layoutTree(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		held := d.Type().String()
		switch {
		case d.Type()&fs.ModeSymlink != 0:
			var target string
			target, err = os.Readlink(p)
			held = "-> " + target
		case d.Type().IsRegular():
			var b []byte
			b, err = os.ReadFile(p)
			held = "file " + string(b)
		}
		out[filepath.ToSlash(rel)] = held
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func layoutLinkAt(t *testing.T, dir, rel, target string) {
	t.Helper()
	at := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, at); err != nil {
		t.Fatal(err)
	}
}

// layoutLinks is the setup that makes one link.
func layoutLinks(rel, target string) func(*testing.T, string) {
	return func(t *testing.T, dir string) { layoutLinkAt(t, dir, rel, target) }
}

// layoutFileThenLink is the setup that writes a file and makes a link.
func layoutFileThenLink(file, rel, target string) func(*testing.T, string) {
	return func(t *testing.T, dir string) {
		mustWrite(t, filepath.Join(dir, filepath.FromSlash(file)), "# Ours\n")
		layoutLinkAt(t, dir, rel, target)
	}
}

// layoutChain makes count links from l000.md on, the last of them to end.
func layoutChain(t *testing.T, dir string, count int, end string) {
	t.Helper()
	for n := range count {
		target := fmt.Sprintf("l%03d.md", n+1)
		if n == count-1 {
			target = end
		}
		layoutLinkAt(t, dir, fmt.Sprintf("l%03d.md", n), target)
	}
}

// layoutRan is one run of the command: what it returned and printed, and whether the tree
// is as it was.
type layoutRan struct {
	what      string
	code      int
	out, errs string
	same      bool
	dir       string
}

// layoutDryAndReal runs the command over a repository of its own that setup lays out, as a
// dry run and for real, input on its standard input.
func layoutDryAndReal(t *testing.T, leji func(string, ...string) (int, string, string), args []string, setup func(*testing.T, string), input string) (dry, real layoutRan) {
	t.Helper()
	run := func(what string, flags ...string) layoutRan {
		// One name for each, since the command offers the folder's name as the layer's.
		dir := filepath.Join(t.TempDir(), "repo")
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		setup(t, dir)
		before := layoutTree(t, dir)
		code, out, errs := leji(input, slices.Concat(args, []string{"--dir", dir}, flags)...)
		return layoutRan{what, code, out, errs, reflect.DeepEqual(layoutTree(t, dir), before), dir}
	}
	return run("dry", "--dry-run"), run("real")
}

// layoutRefusedAt fails unless the dry run and the run both end at rel with nothing changed.
func layoutRefusedAt(t *testing.T, rel string, runs ...layoutRan) {
	t.Helper()
	for _, run := range runs {
		if run.code != 2 || run.errs != layoutPageRefused(rel) || !run.same {
			t.Fatalf("%s: exit %d, unchanged %v: %s", run.what, run.code, run.same, run.errs)
		}
	}
}

// layoutOverGovernance runs command over a repository with a page under docs/governance/,
// so that it plans the operating rules: init asks, and adopt has an entrypoint to import.
func layoutOverGovernance(t *testing.T, leji func(string, ...string) (int, string, string), command string, setup func(*testing.T, string)) (dry, real layoutRan) {
	t.Helper()
	args := []string{"init"}
	if command == "adopt" {
		args = []string{"adopt", "--yes"}
	}
	return layoutDryAndReal(t, leji, args, func(t *testing.T, dir string) {
		mustWrite(t, filepath.Join(dir, "docs", "governance", "notes.md"), "# Notes\n")
		if command == "adopt" {
			mustWrite(t, filepath.Join(dir, "AGENTS.md"), "# Rules\n")
		}
		setup(t, dir)
	}, layoutEnter)
}

func layoutNeedsLinks(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("a link needs a privilege here")
	}
}

func TestScaffoldLayoutAFolderAtAPagesNameEndsTheRunBeforeItsFirstWrite(t *testing.T) {
	leji := layoutCLIReading(t)
	layoutBoth(t, func(t *testing.T, command string) {
		dry, real := layoutOverGovernance(t, leji, command, func(t *testing.T, dir string) {
			if err := os.Mkdir(filepath.Join(dir, filepath.FromSlash(layoutRules)), 0o755); err != nil {
				t.Fatal(err)
			}
		})
		layoutRefusedAt(t, layoutRules, dry, real)
	})
}

func TestScaffoldLayoutARepositoryFolderThatDoesNotExistYetHasNoPageToRefuse(t *testing.T) {
	leji := layoutCLI(t)
	layoutBoth(t, func(t *testing.T, command string) {
		dir := filepath.Join(t.TempDir(), "new")
		if code, _, errs := leji(command, "--dir", dir, "--yes", "--dry-run"); code != 0 || errs != "" {
			t.Fatalf("the preview: exit %d: %s", code, errs)
		}
		if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("the preview makes no folder: %v", err)
		}
		if code, _, errs := leji(command, "--dir", dir, "--yes"); code != 0 || errs != "" {
			t.Fatalf("exit %d: %s", code, errs)
		}
		if !layoutStands(dir, layoutBootPage) {
			t.Fatal("no boot profile")
		}
	})
}

func TestScaffoldLayoutALinkAtAPagesNameThatLeadsToNoPageEndsTheRunBeforeItsFirstWrite(t *testing.T) {
	layoutNeedsLinks(t)
	leji := layoutCLIReading(t)
	outside := layoutRepo(t, map[string]string{"there.md": "# Theirs\n", "secret.md": "Nobody reads this.\n"})
	layoutBoth(t, func(t *testing.T, command string) {
		var outputs [][2]string
		for _, target := range []string{
			"gone.md",
			filepath.Join(outside, "there.md"), filepath.Join(outside, "secret.md"), filepath.Join(outside, "missing.md"),
		} {
			dry, real := layoutOverGovernance(t, leji, command, layoutLinks(layoutRules, target))
			layoutRefusedAt(t, layoutRules, dry, real)
			outputs = append(outputs, [2]string{dry.out, real.out})
		}
		// What the outside file holds, and whether it is there, is told by nothing.
		for _, out := range outputs[2:] {
			layoutEqual(t, out, outputs[1], "the output over an outside file")
		}
	})
}

// layoutTwoBroken is the setup that links earlier and AGENTS.md to one missing file.
func layoutTwoBroken(earlier string) func(*testing.T, string) {
	return func(t *testing.T, dir string) {
		layoutLinkAt(t, dir, earlier, "missing.md")
		layoutLinkAt(t, dir, "AGENTS.md", "missing.md")
	}
}

func TestScaffoldLayoutInitYesEndsBeforeItsFirstWriteAtAPageNoWriteCanMake(t *testing.T) {
	layoutNeedsLinks(t)
	leji := layoutCLIReading(t)
	for _, row := range []struct {
		name, rel string
		setup     func(*testing.T, string)
	}{
		{"a broken boot profile", layoutBootPage, layoutLinks(layoutBootPage, "gone.md")},
		{"a broken AGENTS.md", "AGENTS.md", layoutLinks("AGENTS.md", "nothing-here.md")},
		{"a link to itself", layoutBootPage, layoutLinks(layoutBootPage, "boot-profile.md")},
		{"a link to a folder", "AGENTS.md", layoutFileThenLink("team/a.md", "AGENTS.md", "team")},
		{"a child of a file", layoutBootPage, layoutFileThenLink("README.md", layoutBootPage, "../README.md/child.md")},
		{"a child of leji.json", "AGENTS.md", layoutLinks("AGENTS.md", "leji.json/child.md")},
		// The run cannot create a file at a name where a link stands, so that file is not to come.
		{"beside a broken leji.json", "AGENTS.md", layoutTwoBroken("leji.json")},
		{"beside a broken .gitignore", "AGENTS.md", layoutTwoBroken(".gitignore")},
		{"the index", layoutBootPage, layoutLinks(layoutBootPage, "context-index.json")},
		{"a page written later", layoutBootPage, layoutLinks(layoutBootPage, "../AGENTS.md")},
		{"a chain past the hop budget", "AGENTS.md", func(t *testing.T, dir string) {
			layoutChain(t, dir, 255, "leji.json")
			layoutLinkAt(t, dir, "AGENTS.md", "l000.md")
		}},
		{"an entry of another kind", "AGENTS.md", func(t *testing.T, dir string) {
			if err := exec.Command("mkfifo", filepath.Join(dir, "AGENTS.md")).Run(); err != nil {
				t.Fatal(err)
			}
		}},
		{"the page before .gitignore", layoutBootPage, func(t *testing.T, dir string) {
			layoutLinkAt(t, dir, layoutBootPage, "gone.md")
			layoutLinkAt(t, dir, ".gitignore", filepath.Join(filepath.Dir(dir), "elsewhere"))
		}},
	} {
		t.Run(row.name, func(t *testing.T) {
			dry, real := layoutDryAndReal(t, leji, []string{"init", "--yes"}, row.setup, "")
			layoutRefusedAt(t, row.rel, dry, real)
		})
	}
	t.Run("the changelog at the indexed level", func(t *testing.T) {
		dry, real := layoutDryAndReal(t, leji, []string{"init", "--yes", "--level", "indexed"},
			layoutLinks(layoutBootPage, "context-changelog.json"), "")
		layoutRefusedAt(t, layoutBootPage, dry, real)
	})
}

func TestScaffoldLayoutAPageThatALinkGivesNowOrOnceTheRunHasWrittenItIsLeftAlone(t *testing.T) {
	layoutNeedsLinks(t)
	leji := layoutCLIReading(t)
	for _, row := range []struct {
		name, args, rel, target string
	}{
		{"AGENTS.md to the boot profile", "init --yes", "AGENTS.md", layoutBootPage},
		{"the same, by adopt", "adopt --yes", "AGENTS.md", layoutBootPage},
		{"the rules to the boot profile", "init", layoutRules, "../boot-profile.md"},
		{"the rules to leji.json", "init", layoutRules, "../../leji.json"},
		{"the rules to .gitignore", "init", layoutRules, "../../.gitignore"},
		{"the rules to a file of the repository", "init", layoutRules, "../../README.md"},
		{"a chain the walk follows", "init --yes", "AGENTS.md", "l000.md"},
	} {
		t.Run(row.name, func(t *testing.T) {
			dry, real := layoutDryAndReal(t, leji, strings.Fields(row.args), func(t *testing.T, dir string) {
				if row.target == "l000.md" {
					layoutChain(t, dir, 254, "leji.json")
				}
				layoutFileThenLink("README.md", row.rel, row.target)(t, dir)
			}, layoutEnter)
			for _, run := range []layoutRan{dry, real} {
				if run.code != 0 || run.errs != "" || run.same != (run.what == "dry") {
					t.Fatalf("%s: exit %d, unchanged %v: %s", run.what, run.code, run.same, run.errs)
				}
				if got, err := os.Readlink(filepath.Join(run.dir, filepath.FromSlash(row.rel))); err != nil || got != row.target {
					t.Fatalf("%s: the link: %q, %v", run.what, got, err)
				}
				layoutEqual(t, layoutRead(t, run.dir, "README.md"), "# Ours\n", "the team's file")
			}
		})
	}
}

func TestScaffoldLayoutAContextRootLinkedToWhereNoPageCanBeMadeEndsTheRunBeforeItsFirstWrite(t *testing.T) {
	layoutNeedsLinks(t)
	leji := layoutCLIReading(t)
	layoutBoth(t, func(t *testing.T, command string) {
		for _, target := range []string{"leji.json", ".gitignore", ".leji/mounts"} {
			for _, linked := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s, AGENTS.md linked %v", target, linked), func(t *testing.T) {
					dry, real := layoutDryAndReal(t, leji, []string{command, "--yes"}, func(t *testing.T, dir string) {
						if target == ".leji/mounts" {
							writeAt(t, dir, ".leji/mounts/a.md", "A\n")
						}
						layoutLinkAt(t, dir, "docs", target)
						if linked {
							layoutLinkAt(t, dir, "AGENTS.md", layoutBootPage)
						}
					}, "")
					layoutRefusedAt(t, layoutBootPage, dry, real)
				})
			}
		}
	})
}

func TestScaffoldLayoutAContextRootLinkedToAFolderThereOrNotGetsItsPages(t *testing.T) {
	layoutNeedsLinks(t)
	leji := layoutCLIReading(t)
	layoutBoth(t, func(t *testing.T, command string) {
		for _, target := range []string{"kept", "gone", "LEJI.json"} {
			t.Run(target, func(t *testing.T) {
				dry, real := layoutDryAndReal(t, leji, []string{command, "--yes"}, func(t *testing.T, dir string) {
					if target != "gone" {
						writeAt(t, dir, target+"/ours.md", "Ours\n")
					}
					layoutLinkAt(t, dir, "docs", target)
					layoutLinkAt(t, dir, "AGENTS.md", layoutBootPage)
				}, "")
				if target == "LEJI.json" && layoutStands(dry.dir, "leji.json") {
					t.Skip("this disk folds letter case")
				}
				if dry.code != 0 || dry.errs != "" || !dry.same {
					t.Fatalf("the preview: exit %d, unchanged %v: %s", dry.code, dry.same, dry.errs)
				}
				if real.code != 0 || real.errs != "" || !layoutStands(real.dir, target+"/boot-profile.md") {
					t.Fatalf("exit %d: %s", real.code, real.errs)
				}
			})
		}
	})
}

func TestScaffoldLayoutAPageLinkedToAnotherSpellingOfAFileToComeIsAsTheDiskTakesIt(t *testing.T) {
	layoutNeedsLinks(t)
	leji := layoutCLIReading(t)
	for _, row := range []struct{ name, root, target string }{
		{"another letter case", "", "docs/BOOT-PROFILE.md"},
		{"another letter case beyond ASCII", "\u00c9quipe/", "\u00e9quipe/boot-profile.md"},
		{"decomposed", "\u00c9quipe/", "E\u0301quipe/boot-profile.md"},
		{"a root that folds to ASCII", "doc\u212a/", "dock/boot-profile.md"},
	} {
		t.Run(row.name, func(t *testing.T) {
			dry, real := layoutDryAndReal(t, leji, []string{"init"}, layoutLinks("AGENTS.md", row.target), layoutAnswers{root: row.root}.typed())
			if dry.code != 0 || dry.errs != "" || !dry.same {
				t.Fatalf("the preview: exit %d, unchanged %v: %s", dry.code, dry.same, dry.errs)
			}
			// The run came as far as its boot profile, so a refusal after it is the write's own:
			// an earlier one would leave the other spelling absent on any disk.
			for _, rel := range []string{"leji.json", cmp.Or(row.root, "docs/") + "boot-profile.md"} {
				if !layoutStands(real.dir, rel) {
					t.Fatalf("no %s: exit %d: %s", rel, real.code, real.errs)
				}
			}
			if !layoutStands(real.dir, row.target) {
				if real.code != 2 || real.errs != layoutPageRefused("AGENTS.md") {
					t.Fatalf("the write decides: exit %d: %s", real.code, real.errs)
				}
				t.Skip("this disk tells the two spellings apart")
			}
			if real.code != 0 || real.errs != "" {
				t.Fatalf("exit %d: %s", real.code, real.errs)
			}
		})
	}
}

func TestScaffoldLayoutAPageLinkedToAFileToComeIsLeftAloneHoweverManyFoldersAreMissingAboveIt(t *testing.T) {
	layoutNeedsLinks(t)
	leji := layoutCLI(t)
	dir := t.TempDir()
	// `docs` leads through 20 links to 9,000 folders, none of which stands.
	below := strings.TrimSuffix(strings.Repeat("a/", 450), "/")
	for n := range 20 {
		at, target := fmt.Sprintf("k%d", n), fmt.Sprintf("k%d/%s", n+1, below)
		if n == 0 {
			at = "docs"
		}
		if n == 19 {
			target = below
		}
		layoutLinkAt(t, dir, at, target)
	}
	for _, target := range []string{layoutBootPage, "docs/BOOT-PROFILE.md"} {
		if err := os.RemoveAll(filepath.Join(dir, "AGENTS.md")); err != nil {
			t.Fatal(err)
		}
		layoutLinkAt(t, dir, "AGENTS.md", target)
		if code, _, errs := leji("init", "--yes", "--dry-run", "--dir", dir); code != 0 || errs != "" {
			t.Fatalf("%s: exit %d: %s", target, code, errs)
		}
	}
}

func TestScaffoldLayoutWhatTheLookAtThePagesCannotTellIsLeftToTheWrite(t *testing.T) {
	layoutNeedsLinks(t)
	leji := layoutCLIReading(t)
	outside := t.TempDir()
	for _, row := range []struct {
		name, errs string
		setup      func(*testing.T, string)
	}{
		{"a text that goes on after a file to come", layoutPageRefused("AGENTS.md"), layoutLinks("AGENTS.md", "leji.json/.")},
		{
			"a text that steps back from a file to come", layoutPageRefused("AGENTS.md"),
			layoutFileThenLink("README.md", "AGENTS.md", "leji.json/../README.md"),
		},
		{
			"a file in leji's own folder", layoutPageRefused(layoutBootPage),
			layoutFileThenLink(".leji/mounts/a.md", layoutBootPage, "../.leji/mounts/a.md"),
		},
		{"a folder that links outside", layoutPageRefused(layoutBootPage), layoutLinks("docs", outside)},
		// The first page makes a folder of that name, so no file is made there.
		{"a context root that links to a page written later", layoutPageRefused("AGENTS.md"), layoutLinks("docs", "AGENTS.md")},
		{
			"a context root in leji's own folder, where its boot profile stands", layoutPageRefused(layoutBootPage),
			layoutFileThenLink(".leji/mounts/boot-profile.md", "docs", ".leji/mounts"),
		},
		{
			"a broken leji.json", "leji: leji.json already exists here; init refuses to overwrite an existing layer\n",
			layoutLinks("leji.json", "gone.json"),
		},
		{
			"a folder at the brief's name in a workspace it may not use", layoutPageRefused(layoutBriefAt(2)),
			layoutFileThenLink(".leji/mounts/onboarding-brief.md/a.md", ".leji/work", "mounts"),
		},
	} {
		t.Run(row.name, func(t *testing.T) {
			dry, real := layoutDryAndReal(t, leji, []string{"init", "--yes"}, row.setup, "")
			if dry.code != 0 || dry.errs != "" || !dry.same {
				t.Fatalf("the preview: exit %d, unchanged %v: %s", dry.code, dry.same, dry.errs)
			}
			if real.code != 2 || real.errs != row.errs {
				t.Fatalf("exit %d: %s", real.code, real.errs)
			}
			// The refusal is the write's own: the manifest is written before it, but where the
			// manifest is what cannot be written.
			layoutEqual(t, layoutWroteManifest(real.dir), row.name != "a broken leji.json", "the manifest is written")
		})
	}
	t.Run("a link into a folder that cannot be looked in", func(t *testing.T) {
		if layoutReadsAll() {
			t.Skip("this account looks in any folder")
		}
		for flag, want := range map[string]int{"--dry-run": 0, "--yes": 2} {
			dir := t.TempDir()
			layoutFileThenLink("shut/rules.md", "AGENTS.md", "shut/rules.md")(t, dir)
			shut := filepath.Join(dir, "shut")
			if err := os.Chmod(shut, 0); err != nil {
				t.Fatal(err)
			}
			code, _, errs := leji("", "init", "--yes", "--dir", dir, flag)
			if err := os.Chmod(shut, 0o755); err != nil {
				t.Fatal(err)
			}
			if wantErrs := map[int]string{0: "", 2: layoutPageRefused("AGENTS.md")}[want]; code != want || errs != wantErrs {
				t.Fatalf("%s: exit %d: %s", flag, code, errs)
			}
			layoutEqual(t, layoutWroteManifest(dir), want == 2, "the manifest is written")
		}
	})
}

// layoutWroteManifest reports whether a run wrote leji.json in dir.
func layoutWroteManifest(dir string) bool {
	info, err := os.Lstat(filepath.Join(dir, "leji.json"))
	return err == nil && info.Mode().IsRegular()
}

func TestScaffoldLayoutAPageThatStandsAndCannotBeReadIsNoReasonToRefuseThePreview(t *testing.T) {
	if layoutReadsAll() {
		t.Skip("this account reads any file")
	}
	dir := layoutRepo(t, map[string]string{layoutBootPage: "# Ours\n"})
	if err := os.Chmod(filepath.Join(dir, filepath.FromSlash(layoutBootPage)), 0); err != nil {
		t.Fatal(err)
	}
	code, out, errs := layoutCLI(t)("init", "--yes", "--dry-run", "--dir", dir)
	if code != 0 || errs != "" {
		t.Fatalf("exit %d: %s", code, errs)
	}
	layoutHolds(t, out, "   skip        "+layoutBootPage+"\n")
}

// --- imports ---

func TestScaffoldLayoutAnEntrypointIsImportedAndWiredIntoALayerWhoseNamesMoved(t *testing.T) {
	for _, flow := range []struct {
		name, command string
		present       bool
	}{
		{"adopt imports it, then wires", "adopt", true},
		{"adopt, then it is added and wired", "adopt", false},
		{"init, then it is added and wired", "init", false},
	} {
		t.Run(flow.name, func(t *testing.T) {
			dir := layoutRepo(t, layoutExisting)
			claude := filepath.Join(dir, "CLAUDE.md")
			if flow.present {
				mustWrite(t, claude, "Ask before a deploy.\n")
			}
			layoutMust(t, flow.command, dir, "", false)
			if !flow.present {
				mustWrite(t, claude, "Ask before a deploy.\n")
			}
			res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
			if err != nil {
				t.Fatal(err)
			}
			layoutNoticesAre(t, res.Notices)
			layoutEqual(t, res.Wired, []string{"CLAUDE.md"}, "wired")
			layoutKept(t, dir, layoutExisting)
			layoutHolds(t, layoutRead(t, dir, "docs/governance/imported-claude.md"), "Ask before a deploy.")
			layoutEqual(t, wlLoad(t, dir).Categories["governance"].Indexes, []string{"docs/leji-context/guardrails.md"}, "governance")
			layoutHolds(t, layoutRead(t, dir, "docs/leji-context-index.json"), "docs/governance/imported-claude.md")
			layoutValid(t, dir)
		})
	}
}

// The text of an entrypoint is trimmed of the white space the Node CLI trims: a byte order
// mark counts, and U+0085, which strings.TrimSpace drops, does not.
func TestScaffoldLayoutTheTextOfAnEntrypointIsTrimmedAsTheNodeCLITrimsIt(t *testing.T) {
	redirect := detect.AdapterContent(layoutBoot)
	for _, row := range []struct {
		name, text string
		// archived is the text between the archive's fences, empty where nothing is imported.
		archived string
		// left is true where wiring finds the redirect it would write.
		left bool
	}{
		{"the redirect after a mark", "\ufeff" + redirect, "", true},
		{"a mark alone", "\ufeff", "", false},
		{"content after a mark", "\ufeff# Rules\n\nPrefer small diffs.\n", "# Rules\n\nPrefer small diffs.", false},
		{"U+0085 alone", "\u0085", "\u0085", false},
		{"content between two U+0085", "\u0085Prefer small diffs.\u0085\n", "\u0085Prefer small diffs.\u0085", false},
		{"the redirect after U+0085", "\u0085" + redirect, "\u0085" + strings.TrimSuffix(redirect, "\n"), false},
	} {
		t.Run(row.name, func(t *testing.T) {
			holds := func(t *testing.T, dir, archive, entrypoint string, wired bool) {
				t.Helper()
				layoutEqual(t, layoutStands(dir, archive), row.archived != "", "an archive stands")
				if row.archived != "" && !strings.HasSuffix(layoutRead(t, dir, archive), " -->\n\n```\n"+row.archived+"\n```\n") {
					t.Fatalf("the archive: %q", layoutRead(t, dir, archive))
				}
				want := row.text
				if wired && !row.left {
					want = redirect
				}
				layoutEqual(t, layoutRead(t, dir, entrypoint), want, entrypoint)
			}
			// A governance folder that stands is selected only where something is imported.
			for _, wire := range []bool{false, true} {
				t.Run(fmt.Sprintf("adopt, wiring %v", wire), func(t *testing.T) {
					dir := layoutRepo(t, map[string]string{"AGENTS.md": row.text, "docs/governance/notes.md": "# Notes\n"})
					if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: wire}); err != nil {
						t.Fatal(err)
					}
					holds(t, dir, "docs/governance/imported-agents.md", "AGENTS.md", wire)
					layoutEqual(t, layoutStands(dir, "docs/context/guardrails.md"), row.archived != "", "the folder is selected")
				})
			}
			t.Run("wired into a layer", func(t *testing.T) {
				dir := t.TempDir()
				layoutMust(t, "init", dir, "", false)
				mustWrite(t, filepath.Join(dir, "CLAUDE.md"), row.text)
				if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true}); err != nil {
					t.Fatal(err)
				}
				holds(t, dir, "docs/governance/imported-claude.md", "CLAUDE.md", true)
			})
		})
	}
}

const layoutArchive = "docs/governance/imported-agents.md"

// layoutReleasedArchives is what the released Python and Go CLIs archived of an AGENTS.md,
// by its text.
func layoutReleasedArchives(t *testing.T) []struct{ Entrypoint, Python, Go string } {
	t.Helper()
	var recorded struct {
		Archives []struct{ Entrypoint, Python, Go string }
	}
	text := readText(t, filepath.Join(filepath.Dir(wlReleased), "archives-1.5.3", "recorded.json"))
	if err := json.Unmarshal([]byte(text), &recorded); err != nil {
		t.Fatal(err)
	}
	return recorded.Archives
}

// layoutArchiveCounts wires AGENTS.md where archive stands at its archive's name, and tells
// whether that one counted. It stays as it is either way.
func layoutArchiveCounts(t *testing.T, text, archive string) bool {
	t.Helper()
	dir := layoutRepo(t, map[string]string{"AGENTS.md": "# Rules\n"})
	layoutMust(t, "adopt", dir, "", false)
	mustWrite(t, filepath.Join(dir, "AGENTS.md"), text)
	mustWrite(t, filepath.Join(dir, filepath.FromSlash(layoutArchive)), archive)
	res := wlWire(t, dir)
	layoutEqual(t, res.Wired, []string{"AGENTS.md"}, "wired")
	counts := len(res.Migrated) == 0
	archives := []string{"imported-agents.md"}
	if !counts {
		archives = []string{"imported-agents-2.md", "imported-agents.md"}
		layoutHolds(t, layoutRead(t, dir, "docs/governance/imported-agents-2.md"), strings.Trim(text, "\ufeff\n"))
	}
	layoutEqual(t, rsImported(t, dir), archives, "the archives")
	layoutEqual(t, layoutRead(t, dir, layoutArchive), archive, "the archive that stood")
	layoutValid(t, dir)
	return counts
}

func TestScaffoldLayoutAnArchiveAReleasedCLIWroteCountsAsThatArchive(t *testing.T) {
	for _, recorded := range layoutReleasedArchives(t) {
		archives := []string{recorded.Python}
		if recorded.Go != recorded.Python {
			archives = append(archives, recorded.Go)
		}
		if strings.Contains(recorded.Entrypoint, "\r\n") {
			// A checkout that converts line endings gives the archive CRLF on every line.
			archives = append(archives, strings.ReplaceAll(crlfAsLf(recorded.Python), "\n", "\r\n"))
		}
		for _, archive := range archives {
			if !layoutArchiveCounts(t, recorded.Entrypoint, archive) {
				t.Errorf("%+q: another archive was written beside %+q", recorded.Entrypoint, archive)
			}
		}
	}
}

func TestScaffoldLayoutAnArchiveWithAnyOtherDifferenceIsNotThatArchive(t *testing.T) {
	const text = "\ufeff# Rules\n"
	recorded := layoutReleasedArchives(t)
	at := slices.IndexFunc(recorded, func(a struct{ Entrypoint, Python, Go string }) bool { return a.Entrypoint == text })
	archive := recorded[at].Go
	latin1 := strings.Replace(archive, "\ufeff# Rules", "# Caf\xe9 rules", 1)
	for _, row := range []struct {
		name, text, archive string
		counts              bool
	}{
		{"another word", text, strings.Replace(archive, "# Rules", "# Rulez", 1), false},
		{"white space kept at the end", text, strings.Replace(archive, "# Rules", "# Rules\n", 1), false},
		{"a mark the entrypoint has not", "# Rules\n", archive, false},
		{"U+FFFD for a byte that is not UTF-8", "# Caf\xe9 rules\n", strings.ToValidUTF8(latin1, "\ufffd"), false},
		{"a byte that is not UTF-8 for U+FFFD", "# Caf\ufffd rules\n", latin1, false},
		{"the entrypoint's own bytes, not UTF-8", "# Caf\xe9 rules\n", latin1, true},
	} {
		layoutEqual(t, layoutArchiveCounts(t, row.text, row.archive), row.counts, row.name)
	}
}

func TestScaffoldLayoutAnArchiveTheWiringRunWritesOverIsNotThatArchive(t *testing.T) {
	const index = "docs/context-index.json"
	at := func(dir, rel string) string { return filepath.Join(dir, filepath.FromSlash(rel)) }
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	move := func(dir, from, to string) { must(os.Rename(at(dir, from), at(dir, to))) }
	remove := func(dir, rel string) { must(os.Remove(at(dir, rel))) }
	link := func(dir, rel, to string) { must(os.Symlink(filepath.FromSlash(to), at(dir, rel))) }
	hardLink := func(dir, rel, to string) { must(os.Link(at(dir, to), at(dir, rel))) }
	indexAt := func(dir, rel string) {
		var m map[string]any
		must(json.Unmarshal([]byte(layoutRead(t, dir, "leji.json")), &m))
		m["machine"] = map[string]any{"indexPath": rel}
		text, err := json.Marshal(m)
		must(err)
		mustWrite(t, at(dir, "leji.json"), string(text))
	}
	counts := []string{"imported-agents.md"}
	another := []string{"imported-agents-2.md", "imported-agents.md"}
	withClaude := []string{"imported-agents-2.md", "imported-agents.md", "imported-claude.md"}
	for _, row := range []struct {
		name     string
		archives []string
		setup    func(dir string)
	}{
		{"a link to the index", another, func(dir string) {
			move(dir, layoutArchive, index)
			link(dir, layoutArchive, "../context-index.json")
		}},
		{"a hard link to the index", another, func(dir string) {
			move(dir, layoutArchive, index)
			hardLink(dir, layoutArchive, index)
		}},
		{"the index a link to it", another, func(dir string) {
			remove(dir, index)
			link(dir, index, "governance/imported-agents.md")
		}},
		{"the index at its name", another, func(dir string) { indexAt(dir, layoutArchive) }},
		{"the index to come at its name, in another letter case", another[:1], func(dir string) {
			remove(dir, layoutArchive)
			indexAt(dir, "docs/governance/Imported-Agents.md")
		}},
		{"the index to come in its folder, by a link to it", another[:1], func(dir string) {
			remove(dir, layoutArchive)
			link(dir, "docs/other", "governance")
			indexAt(dir, "docs/other/Imported-Agents.md")
		}},
		{"the index to come in its folder to come, in another letter case", another[:1], func(dir string) {
			must(os.RemoveAll(at(dir, "docs/governance")))
			indexAt(dir, "docs/Governance/Imported-Agents.md")
		}},
		{"a link to an entrypoint", withClaude, func(dir string) {
			move(dir, layoutArchive, "CLAUDE.md")
			link(dir, layoutArchive, "../../CLAUDE.md")
		}},
		{"a hard link to an entrypoint", withClaude, func(dir string) { hardLink(dir, "CLAUDE.md", layoutArchive) }},
		{"a link to a page of its own", counts, func(dir string) {
			move(dir, layoutArchive, "docs/a.md")
			link(dir, layoutArchive, "../a.md")
		}},
		{"a plain file under a linked docs/", counts, func(dir string) {
			move(dir, "docs", "pages")
			link(dir, "docs", "pages")
		}},
	} {
		t.Run(row.name, func(t *testing.T) {
			dir := layoutRepo(t, map[string]string{"AGENTS.md": "# Rules\n"})
			layoutMust(t, "adopt", dir, "", false)
			archive := layoutRead(t, dir, layoutArchive)
			row.setup(dir)
			res := wlWire(t, dir)
			layoutEqual(t, slices.Contains(res.Wired, "AGENTS.md"), true, "AGENTS.md wired")
			layoutEqual(t, layoutRead(t, dir, "AGENTS.md"), detect.AdapterContent(layoutBoot), "AGENTS.md")
			layoutEqual(t, layoutRead(t, dir, "docs/governance/"+row.archives[0]), archive, "the archive that holds the words")
			layoutEqual(t, rsImported(t, dir), row.archives, "the archives")
		})
	}
}

func TestScaffoldLayoutAnIndexToComeInAnotherFolderLeavesAnArchiveItsName(t *testing.T) {
	const index = "docs/other/imported-agents.md"
	dir := layoutRepo(t, nil)
	layoutMust(t, "init", dir, "", false)
	var m map[string]any
	if err := json.Unmarshal([]byte(layoutRead(t, dir, "leji.json")), &m); err != nil {
		t.Fatal(err)
	}
	m["machine"] = map[string]any{"indexPath": index}
	text, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(dir, "leji.json"), string(text))
	if err := os.Remove(filepath.Join(dir, "docs", "context-index.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "docs", "other"), 0o755); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(dir, "docs", "context", "guardrails.md"), "# Guardrails\n\n```leji-index\n- path: "+layoutArchive+"\n```\n")
	mustWrite(t, filepath.Join(dir, "AGENTS.md"), "# Rules\n")
	res := wlWire(t, dir)
	layoutEqual(t, len(res.Findings), 0, "findings")
	layoutEqual(t, rsImported(t, dir), []string{"imported-agents.md"}, "the archives")
	layoutHolds(t, layoutRead(t, dir, layoutArchive), "# Rules\n")
	layoutHolds(t, layoutRead(t, dir, index), layoutArchive)
	layoutValid(t, dir)
}

// --- the five topic pages ---

// layoutPage is what a topic page says: its file, category, title, sentence and folder.
type layoutPage struct{ file, category, title, sentence, folder string }

var (
	layoutSharedPages = []layoutPage{
		{"engineering.md", "system", "\U0001f527 Engineering",
			"How it is built: the architecture and the constraints every change lives with.", "engineering"},
		{"work.md", "practice", "\U0001f5c2\ufe0f Work",
			"How work gets done here: the conventions and patterns that have proven out.", "work"},
		{"guardrails.md", "governance", "\U0001f6e1\ufe0f Guardrails",
			"What an agent may do on its own, what needs a person, and how this layer itself changes.", "governance"},
	}
	layoutPages = map[string][]layoutPage{
		"team": append([]layoutPage{{"product.md", "domain", "\U0001f4e6 Product",
			"What the product is and what its words mean: the terms, the people it serves, and what it promises them.",
			"product"}}, layoutSharedPages...),
		"solo": append([]layoutPage{{"business.md", "domain", "\U0001f4bc Business",
			"Who is behind this work and what it offers: the identity, the audience, the positioning and the words used for them.",
			"business"}}, layoutSharedPages...),
	}
)

// layoutWritten is every file a run writes where nothing stands.
var layoutWritten = map[string][]string{
	"team": {
		".leji/work/onboarding-brief.md",
		"AGENTS.md",
		"docs/agents/core.md",
		"docs/boot-profile.md",
		"docs/context-index.json",
		"docs/context/decisions.md",
		"docs/context/engineering.md",
		"docs/context/guardrails.md",
		"docs/context/product.md",
		"docs/context/work.md",
		"docs/decisions/0001-adopt-leji.md",
		"docs/engineering/invariants.md",
		"docs/governance/operating-rules.md",
		"docs/product/glossary.md",
		"docs/work/conventions.md",
		"leji.json",
	},
	"solo": {
		".leji/work/onboarding-brief.md",
		"AGENTS.md",
		"docs/agents/core.md",
		"docs/boot-profile.md",
		"docs/business/glossary.md",
		"docs/business/identity.md",
		"docs/context-index.json",
		"docs/context/business.md",
		"docs/context/decisions.md",
		"docs/context/engineering.md",
		"docs/context/guardrails.md",
		"docs/context/work.md",
		"docs/decisions/0001-adopt-leji.md",
		"docs/engineering/invariants.md",
		"docs/governance/operating-rules.md",
		"docs/work/conventions.md",
		"docs/work/writing-style.md",
		"leji.json",
	},
}

// layoutGuardrails is what the Guardrails page brings with it.
var layoutGuardrails = []string{"docs/context/guardrails.md", "docs/governance/operating-rules.md"}

const layoutAdoption = "docs/decisions/0002-adopt-existing-agent-context.md"

func layoutWrittenBut(mode string, without []string, and ...string) []string {
	kept := slices.DeleteFunc(slices.Clone(layoutWritten[mode]), func(rel string) bool { return slices.Contains(without, rel) })
	kept = append(kept, and...)
	slices.Sort(kept)
	return kept
}

// layoutAdded is the files a run added to before, without the two ignore files it keeps to
// itself.
func layoutAdded(t *testing.T, dir string, before map[string]string) []string {
	t.Helper()
	var added []string
	for rel := range fileTree(t, dir) {
		if _, stood := before[rel]; !stood && rel != ".gitignore" && rel != ".leji/.gitignore" {
			added = append(added, rel)
		}
	}
	slices.Sort(added)
	return added
}

// layoutEach is one case for each command in each mode.
func layoutEach(t *testing.T, run func(t *testing.T, command, mode string)) {
	layoutBoth(t, func(t *testing.T, command string) {
		for _, mode := range layoutModes {
			t.Run(mode, func(t *testing.T) { run(t, command, mode) })
		}
	})
}

func TestScaffoldLayoutEachTopicPageHoldsItsTopicItsCategoryAndItsFolder(t *testing.T) {
	layoutEqual(t, []int{len(layoutWritten["team"]), len(layoutWritten["solo"])}, []int{16, 18}, "the counts")
	layoutEach(t, func(t *testing.T, command, mode string) {
		dir := t.TempDir()
		layoutMust(t, command, dir, mode, false)
		mapped := map[string][]string{"decisions": {"docs/context/decisions.md"}}
		for _, page := range layoutPages[mode] {
			mapped[page.category] = []string{"docs/context/" + page.file}
			layoutEqual(t, layoutRead(t, dir, "docs/context/"+page.file),
				"# "+page.title+"\n\n"+page.sentence+"\n\nThis topic page is assigned to the `"+page.category+"` category in "+
					"`leji.json`. Content lives where it sits; the index block below declares what belongs to this "+
					"topic.\n\n```leji-index\n- path: docs/"+page.folder+"/\n```\n", page.file)
		}
		layoutEqual(t, layoutRead(t, dir, "docs/context/decisions.md"),
			layoutRead(t, wlReleased, "init/docs/context/decisions.md"), "decisions.md")
		indexes := map[string][]string{}
		for category, mapping := range wlLoad(t, dir).Categories {
			indexes[category] = mapping.Indexes
		}
		layoutEqual(t, indexes, mapped, "the categories")
	})
}

func TestScaffoldLayoutTheWholeListOfFilesARunWrites(t *testing.T) {
	const own = "Prefer small diffs.\n"
	for _, row := range []struct {
		name     string
		commands []string
		standing map[string]string
		want     func(mode string) []string
	}{
		{"nothing stands", layoutCommands, nil, func(mode string) []string { return layoutWritten[mode] }},
		{"an AGENTS.md to import", []string{"adopt"}, map[string]string{"AGENTS.md": own}, func(mode string) []string {
			return layoutWrittenBut(mode, []string{"AGENTS.md"}, layoutAdoption, "docs/governance/imported-agents.md")
		}},
		{"a CLAUDE.md to import", []string{"adopt"}, map[string]string{"CLAUDE.md": own}, func(mode string) []string {
			return layoutWrittenBut(mode, nil, layoutAdoption, "docs/governance/imported-claude.md")
		}},
		{"an AGENTS.md that already redirects", layoutCommands, map[string]string{"AGENTS.md": detect.AdapterContent(layoutBoot)},
			func(mode string) []string { return layoutWrittenBut(mode, []string{"AGENTS.md"}) }},
		{"a governance folder, and nothing to import", layoutCommands, map[string]string{"docs/governance/notes.md": "# Notes\n"},
			func(mode string) []string { return layoutWrittenBut(mode, layoutGuardrails) }},
	} {
		t.Run(row.name, func(t *testing.T) {
			layoutEach(t, func(t *testing.T, command, mode string) {
				if !slices.Contains(row.commands, command) {
					t.Skip("init imports nothing")
				}
				dir := layoutRepo(t, row.standing)
				res := layoutMust(t, command, dir, mode, false)
				layoutEqual(t, res.Written, row.want(mode), "the written list")
				layoutEqual(t, layoutAdded(t, dir, row.standing), row.want(mode), "the files added")
				layoutKept(t, dir, row.standing)
			})
		})
	}
}

func TestScaffoldLayoutInAnEmptyGitRepositoryTheNewLayerPassesItsOwnChecks(t *testing.T) {
	leji := layoutCLI(t)
	layoutEach(t, func(t *testing.T, command, mode string) {
		dir := wlRepo(t)
		code, out, errs := leji(command, "--dir", dir, "--yes", "--mode", mode)
		if code != 0 {
			t.Fatalf("exit %d: %s", code, errs)
		}
		root := ""
		if command == "adopt" {
			root = " (context root: docs/)"
		}
		layoutHolds(t, out, fmt.Sprintf("Wrote %d files%s:\n   %s\n\n", len(layoutWritten[mode]), root, strings.Join(layoutWritten[mode], "\n   ")))
		layoutLacks(t, out, "already exists")
		layoutValid(t, dir)
	})
}

func TestScaffoldLayoutTheBootProfileTheCoreProfileAndTheBriefNameNoDocumentTheRunDidNotWrite(t *testing.T) {
	// The repository's own files and the names the brief gives as examples, which are no
	// document of the layer.
	others := []string{
		".github/copilot-instructions.md",
		".leji/work/proposal.md",
		"Agent.md",
		"CLAUDE.md",
		"README.md",
		"_sidebar.md",
		"docs/architecture/overview.md",
	}
	document := regexp.MustCompile(`[\w.<>/-]+\.md\b`)
	route := regexp.MustCompile("→ `[^`]+`")
	layoutEach(t, func(t *testing.T, command, mode string) {
		dir := t.TempDir()
		written := layoutMust(t, command, dir, mode, false).Written
		named := map[string]bool{}
		for _, rel := range []string{layoutBoot, "docs/agents/core.md", BriefPath} {
			for _, name := range document.FindAllString(layoutRead(t, dir, rel), -1) {
				if slices.Contains(others, name) {
					continue
				}
				named[name] = true
				// Named from the repository, from the context root, or beside its folder.
				if !slices.ContainsFunc(written, func(w string) bool {
					return w == name || w == "docs/"+name || strings.HasSuffix(w, "/"+name)
				}) {
					t.Fatalf("%s names %s", rel, name)
				}
			}
		}
		if !named["docs/engineering/invariants.md"] {
			t.Fatalf("the documents named: %v", named)
		}
		for _, name := range []string{"docs/business/identity.md", "docs/work/writing-style.md", "business/identity.md"} {
			layoutEqual(t, named[name], mode == "solo", name)
		}
		var routes []string
		if mode == "solo" {
			routes = []string{"→ `docs/business/identity.md`", "→ `docs/work/writing-style.md`"}
		}
		layoutEqual(t, route.FindAllString(layoutRead(t, dir, layoutBoot), -1), routes, "the routes")
		layoutHolds(t, layoutRead(t, dir, "docs/agents/core.md"), "requiredRead:\n  - "+layoutBoot+"\n  - docs/governance/\n")
	})
}

// --- the questions about the categories ---

func TestScaffoldLayoutEnterThroughoutGivesTheFilesOfYesAndANoLeavesItsPageOut(t *testing.T) {
	leji := layoutCLIReading(t)
	question := regexp.MustCompile(`Map (\w+) \([^)]*\)\? \[(\w/\w)\]: `)
	for mode, categories := range map[string][]string{
		"team": {"domain", "system", "practice", "governance"},
		"solo": {"system", "governance"},
	} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			code, out, errs := leji(layoutAnswers{mode: mode}.typed(), "init", "--dir", dir, "--mode", mode)
			if code != 0 {
				t.Fatalf("exit %d: %s", code, errs)
			}
			layoutEqual(t, layoutAdded(t, dir, nil), layoutWritten[mode], "the files")
			byDefault := t.TempDir()
			layoutMust(t, "init", byDefault, mode, false)
			for _, page := range layoutPages[mode] {
				layoutEqual(t, layoutRead(t, dir, "docs/context/"+page.file), layoutRead(t, byDefault, "docs/context/"+page.file), page.file)
			}
			var asked, want [][]string
			for _, m := range question.FindAllStringSubmatch(out, -1) {
				asked = append(asked, m[1:])
			}
			for _, category := range categories {
				want = append(want, []string{category, "Y/n"})
			}
			layoutEqual(t, asked, want, "the questions")
			// The level question alone defaults to no.
			layoutCount(t, out, " [y/N]: ", 1)

			ungoverned := t.TempDir()
			layoutAnswering(t, ungoverned, layoutAnswers{governance: "n", mode: mode})
			layoutEqual(t, layoutAdded(t, ungoverned, nil), layoutWrittenBut(mode, layoutGuardrails), "the files without governance")
			layoutHolds(t, layoutRead(t, ungoverned, "docs/agents/core.md"), "requiredRead:\n  - "+layoutBoot+"\n  - docs/decisions/\n")
			layoutValid(t, ungoverned)
		})
	}
	unpracticed := t.TempDir()
	layoutAnswering(t, unpracticed, layoutAnswers{practice: "n"})
	layoutEqual(t, layoutAdded(t, unpracticed, nil),
		layoutWrittenBut("team", []string{"docs/context/work.md", "docs/work/conventions.md"}), "the files without practice")
	layoutValid(t, unpracticed)
}

// The white space round an answer is what the Node CLI trims: a byte order mark, and not
// U+0085, which strings.TrimSpace drops.
func TestScaffoldLayoutTheWhiteSpaceRoundAnAnswerIsWhatTheNodeCLITakesForIt(t *testing.T) {
	for answer, mapped := range map[string]bool{
		"\ufeffyes": true, "y\u00a0": true, "\ufeff": true, "\u0085": false, "\u001c": false, "\u0085yes": false,
	} {
		dir := layoutRepo(t, map[string]string{"docs/governance/notes.md": "# Notes\n"})
		layoutAnswering(t, dir, layoutAnswers{governance: answer})
		layoutEqual(t, layoutStands(dir, "docs/context/guardrails.md"), mapped, fmt.Sprintf("mapped on %+q", answer))
	}
	for answer, root := range map[string]string{"\ufeffkb": "kb/", "\ufeff": "docs/", "kb\u0085": "kb\u0085/"} {
		dir := t.TempDir()
		layoutAnswering(t, dir, layoutAnswers{root: answer})
		layoutEqual(t, wlLoad(t, dir).RootPath, root, fmt.Sprintf("the root of %+q", answer))
	}
}

func TestScaffoldLayoutATypedLineEndsAtLFAlone(t *testing.T) {
	for answer, mapped := range map[string]bool{
		"\rn": false, "\u2028n": false, "\u2029n": false, "\u0085n": false, "y\r": true, "\u2028y\u2029": true,
	} {
		dir := layoutRepo(t, map[string]string{"docs/governance/notes.md": "# Notes\n"})
		layoutAnswering(t, dir, layoutAnswers{governance: answer, description: "a\rb"})
		layoutEqual(t, layoutStands(dir, "docs/context/guardrails.md"), mapped, fmt.Sprintf("mapped on %+q", answer))
		layoutEqual(t, wlLoad(t, dir).Description, "a\rb", "the description")
	}
}

// At the end of input every question takes its default, and that is no yes: a governance
// folder that stands is then left outside, as with --yes. A line gives an answer whether or
// not it is empty, and whether or not it is ended.
func TestScaffoldLayoutTheEndOfInputIsNoYesToGovernance(t *testing.T) {
	for _, row := range []struct {
		name, mode, input string
		mapped            bool
	}{
		{"team, before the question", "team", strings.Repeat("\n", 8), false},
		{"solo, before the question", "solo", strings.Repeat("\n", 6), false},
		{"no input at all", "team", "", false},
		{"an empty line", "team", strings.Repeat("\n", 9), true},
		{"an empty line, solo", "solo", strings.Repeat("\n", 7), true},
		{"a yes with no line end", "team", strings.Repeat("\n", 8) + "yes", true},
	} {
		t.Run(row.name, func(t *testing.T) {
			standing := map[string]string{"docs/governance/notes.md": "# Notes\n"}
			dir := layoutRepo(t, standing)
			res, err := InitLayer(Options{Dir: dir, Mode: row.mode, In: strings.NewReader(row.input), Out: io.Discard})
			if err != nil {
				t.Fatal(err)
			}
			line, without := layoutMappedLine, []string(nil)
			if !row.mapped {
				line, without = layoutLeftLine("docs/governance/"), layoutGuardrails
			}
			layoutNoticesAre(t, res.Notices, line)
			layoutEqual(t, layoutAdded(t, dir, standing), layoutWrittenBut(row.mode, without), "the files added")
			layoutEqual(t, slices.Contains(layoutIndexed(t, dir, "docs/context-index.json"), "docs/governance/notes.md"), row.mapped, "the note is in the index")
		})
	}
	// Where nothing stands the default maps the category, as before.
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Mode: "team", In: strings.NewReader(""), Out: io.Discard}); err != nil {
		t.Fatal(err)
	}
	layoutEqual(t, layoutAdded(t, dir, nil), layoutWritten["team"], "the files where nothing stands")
}

const layoutWorkLine = "docs/work/ already exists and is left outside the layer; docs/leji-work/ is used instead. " +
	"To include it, add it to docs/context/work.md."

func TestScaffoldLayoutAWorkFolderThatStandsIsLeftAloneByAdoptWhetherItImportsOrNot(t *testing.T) {
	for _, imported := range []bool{false, true} {
		for _, mode := range layoutModes {
			t.Run(fmt.Sprintf("importing %v, %s", imported, mode), func(t *testing.T) {
				standing := map[string]string{"docs/work/conventions.md": "# How we work\n"}
				if imported {
					standing["AGENTS.md"] = "Prefer small diffs.\n"
				}
				dir := layoutRepo(t, standing)
				layoutNoticesAre(t, layoutMust(t, "adopt", dir, mode, false).Notices, layoutWorkLine)
				layoutKept(t, dir, standing)
				if !layoutStands(dir, "docs/leji-work/conventions.md") {
					t.Fatal("the starter is in the next folder")
				}
				if page := layoutRead(t, dir, "docs/context/work.md"); !strings.HasSuffix(page, "```leji-index\n- path: docs/leji-work/\n```\n") {
					t.Fatalf("the page: %q", page)
				}
				layoutLacks(t, layoutRead(t, dir, "docs/context-index.json"), "\"docs/work/")
			})
		}
	}
}

// --- what stands where Guardrails keeps its documents ---

// layoutWay is a way a run comes to the governance category: what it runs, the answer it
// gives where it is asked, and whether an entrypoint stands to be imported.
type layoutWay struct {
	name, command string
	asked         bool
	answer        string
	imports       bool
}

var layoutWays = []layoutWay{
	{name: "init --yes", command: "init"},
	{name: "adopt --yes, nothing to import", command: "adopt"},
	{name: "a typed yes", command: "init", asked: true, answer: "y"},
	{name: "Enter", command: "init", asked: true},
	{name: "adopt --yes over an AGENTS.md", command: "adopt", imports: true},
}

type layoutAtGovernance struct {
	// standing is what stands, as the line about it spells it: with a slash where it is a
	// real directory. Empty where nothing stands.
	standing string
	setup    func(t *testing.T, dir string)
	// besideWork: a work folder stands too. Its line is printed first, and the run keeps its
	// Work documents in `docs/leji-work/`.
	besideWork bool
	// unlisted: the context root cannot be listed, so the filesystem's lookup alone finds it.
	unlisted bool
}

func layoutHolding(standing map[string]string) func(*testing.T, string) {
	return func(t *testing.T, dir string) {
		for rel, text := range standing {
			mustWrite(t, filepath.Join(dir, filepath.FromSlash(rel)), text)
		}
	}
}

func layoutLinkedTo(target string) func(*testing.T, string) {
	return func(t *testing.T, dir string) {
		if err := os.MkdirAll(filepath.Join(dir, "docs"), 0o755); err != nil {
			t.Fatal(err)
		}
		layoutLink(t, target, filepath.Join(dir, "docs", "governance"), false)
	}
}

const layoutMappedLine = "docs/governance/ already exists and is selected for the governance category; check what it holds."

func layoutLeftLine(rel string) string {
	line := rel + " already exists and is left outside the layer; no Guardrails page is written."
	if strings.HasSuffix(rel, "/") {
		line += " To include it, list it in an index page and map that page to governance in leji.json."
	}
	return line
}

func layoutRefusal(rel string) string {
	return "leji: " + strings.TrimSuffix(rel, "/") + " already exists, and leji adopt puts imported entrypoints in docs/governance/. " +
		"Rename or move it, then run the command again. Nothing was written.\n"
}

// layoutUnlistedNotices is what way's run over dir says of standing folders where its first
// listing fails and every later one does not. The run writes, and a write is refused in a
// folder that cannot be listed, so this one is made in this process, where the test can
// fail that call; what the command prints and returns is not in it.
func layoutUnlistedNotices(t *testing.T, way layoutWay, dir string) string {
	t.Helper()
	listFolder = func(string) ([]os.DirEntry, error) {
		listFolder = os.ReadDir
		return nil, os.ErrPermission
	}
	t.Cleanup(func() { listFolder = os.ReadDir })
	if way.asked {
		return strings.Join(layoutAnswering(t, dir, layoutAnswers{governance: way.answer}).Notices, "\n")
	}
	return strings.Join(layoutMust(t, way.command, dir, "", false).Notices, "\n")
}

// layoutGovernanceHolds runs every way of ways over at, each under --dry-run and then for
// real, and holds what it printed and wrote to the rule.
func layoutGovernanceHolds(t *testing.T, at layoutAtGovernance, ways []layoutWay) {
	if at.unlisted && layoutReadsAll() {
		t.Skip("this account lists any folder")
	}
	leji := layoutCLIReading(t)
	for _, way := range ways {
		t.Run(way.name, func(t *testing.T) {
			dir := t.TempDir()
			at.setup(t, dir)
			if way.imports {
				mustWrite(t, filepath.Join(dir, "AGENTS.md"), "Prefer small diffs.\n")
			}
			before := fileTree(t, dir)
			run := func(flags ...string) (int, string, string) {
				if at.unlisted {
					docs := filepath.Join(dir, "docs")
					if err := os.Chmod(docs, 0o311); err != nil {
						t.Fatal(err)
					}
					defer func() { _ = os.Chmod(docs, 0o755) }()
				}
				args, input := []string{way.command, "--dir", dir}, ""
				if way.asked {
					input = layoutAnswers{governance: way.answer}.typed()
				} else {
					args = append(args, "--yes")
				}
				return leji(input, append(args, flags...)...)
			}
			whole := at.standing == "docs/governance/" && !at.unlisted

			if way.imports && at.standing != "" && !whole {
				for _, flags := range [][]string{{"--dry-run"}, {"--dry-run", "--json"}, {"--json"}, nil} {
					code, out, errs := run(flags...)
					layoutEqual(t, []any{code, out, errs}, []any{2, "", layoutRefusal(at.standing)}, "the refusal")
					layoutEqual(t, fileTree(t, dir), before, "the tree after the refusal")
				}
				return
			}

			mapped := at.standing == "" || whole && (way.asked || way.imports)
			var lines []string
			if at.besideWork {
				lines = append(lines, layoutWorkLine)
			}
			if at.standing != "" && mapped {
				lines = append(lines, layoutMappedLine)
			} else if at.standing != "" {
				lines = append(lines, layoutLeftLine(at.standing))
			}
			said := func(start, end string, flags ...string) {
				t.Helper()
				var out string
				if at.unlisted && len(flags) == 0 {
					start, end, out = "", "", layoutUnlistedNotices(t, way, dir)
				} else {
					code, printed, errs := run(flags...)
					if code != 0 {
						t.Fatalf("exit %d: %s%s", code, printed, errs)
					}
					out = printed
				}
				if len(lines) > 0 {
					layoutHolds(t, out, start+strings.Join(lines, "\n")+end)
				}
				layoutCount(t, out, "already exists", len(lines))
			}
			said("(left untouched).\n\n", "\n\nNo files written", "--dry-run")
			layoutEqual(t, fileTree(t, dir), before, "the tree after the preview")
			said("   leji.json\n\n", "\n\n")
			layoutKept(t, dir, before)

			var without, and []string
			if !mapped {
				without = append(without, layoutGuardrails...)
			}
			if way.imports {
				without, and = append(without, "AGENTS.md"), []string{layoutAdoption, "docs/governance/imported-agents.md"}
			}
			want := layoutWrittenBut("team", without, and...)
			if at.besideWork {
				for i, rel := range want {
					want[i] = strings.Replace(rel, "docs/work/", "docs/leji-work/", 1)
				}
				slices.Sort(want)
			}
			layoutEqual(t, layoutAdded(t, dir, before), want, "the files added")
			second := "decisions"
			if mapped {
				second = "governance"
				layoutEqual(t, wlMapped(t, dir), []string{"docs/context/guardrails.md"}, "governance")
				if page := layoutRead(t, dir, "docs/context/guardrails.md"); !strings.HasSuffix(page, "```leji-index\n- path: docs/governance/\n```\n") {
					t.Fatalf("the page: %q", page)
				}
			} else {
				layoutEqual(t, wlMapped(t, dir), []string(nil), "governance")
			}
			layoutHolds(t, layoutRead(t, dir, "docs/agents/core.md"), "requiredRead:\n  - "+layoutBoot+"\n  - docs/"+second+"/\n")
			// A team's note is in the index exactly where its folder is selected.
			indexed := layoutIndexed(t, dir, "docs/context-index.json")
			for rel := range before {
				if strings.HasSuffix(rel, "/notes.md") {
					layoutEqual(t, slices.Contains(indexed, rel), mapped, rel+" is in the index")
				}
			}
			if way.imports {
				wlCheckPasses(t, dir)
				if !slices.Contains(indexed, "docs/governance/imported-agents.md") {
					t.Fatalf("the index: %q", indexed)
				}
				leErrorsAre(t, dir, "AGENTS.md")
				wlWire(t, dir)
			}
			layoutValid(t, dir)
		})
	}
}

func TestScaffoldLayoutAtTheGovernanceFolder(t *testing.T) {
	notes := layoutHolding(map[string]string{"docs/governance/notes.md": "# Notes\n"})
	for _, row := range []struct {
		what string
		at   layoutAtGovernance
	}{
		{"nothing", layoutAtGovernance{setup: func(*testing.T, string) {}}},
		{"a plain folder", layoutAtGovernance{standing: "docs/governance/", setup: notes}},
		{"a file", layoutAtGovernance{standing: "docs/governance", setup: layoutHolding(map[string]string{"docs/governance": "a file\n"})}},
		{"a link to a folder another line leaves outside", layoutAtGovernance{standing: "docs/governance", besideWork: true,
			setup: func(t *testing.T, dir string) {
				layoutHolding(map[string]string{"docs/work/notes.md": "# Notes\n"})(t, dir)
				layoutLinkedTo("work")(t, dir)
			}}},
		{"a link to nothing", layoutAtGovernance{standing: "docs/governance", setup: layoutLinkedTo("nothing-here.md")}},
		{"a link to nothing in a folder that is missing", layoutAtGovernance{standing: "docs/governance", setup: layoutLinkedTo("missing/folder")}},
		{"a folder only the lookup finds", layoutAtGovernance{standing: "docs/governance", setup: notes, unlisted: true}},
		{"a file in another letter case", layoutAtGovernance{standing: "docs/GOVERNANCE", setup: layoutHolding(map[string]string{"docs/GOVERNANCE": "a file\n"})}},
	} {
		t.Run(row.what, func(t *testing.T) { layoutGovernanceHolds(t, row.at, layoutWays) })
	}
}

// adopt alone imports; init meets the same folder by each of its answers.
func TestScaffoldLayoutAGovernanceFolderInAnotherLetterCaseIsLeftOutsideAndRefusesAnImport(t *testing.T) {
	layoutBoth(t, func(t *testing.T, command string) {
		layoutGovernanceHolds(t,
			layoutAtGovernance{standing: "docs/Governance/", setup: layoutHolding(map[string]string{"docs/Governance/notes.md": "# Notes\n"})},
			slices.DeleteFunc(slices.Clone(layoutWays), func(way layoutWay) bool { return way.command != command }))
	})
}

func TestScaffoldLayoutAJunctionAtGovernanceGetsTheShortLine(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("only Windows has junctions")
	}
	layoutGovernanceHolds(t, layoutAtGovernance{standing: "docs/governance", besideWork: true, setup: func(t *testing.T, dir string) {
		layoutHolding(map[string]string{"docs/work/notes.md": "# Notes\n"})(t, dir)
		layoutLink(t, filepath.Join(dir, "docs", "work"), filepath.Join(dir, "docs", "governance"), true)
	}}, layoutWays)
}

func TestScaffoldLayoutAGovernanceFolderBesideOneInAnotherLetterCase(t *testing.T) {
	if layoutStands(layoutRepo(t, map[string]string{"Docs": "a file\n"}), "docs") {
		t.Skip("this disk folds letter case")
	}
	const other = "docs/Governance/"
	standing := map[string]string{other + "ours.md": "# Ours\n", "docs/governance/notes.md": "# Notes\n"}
	byDefault := layoutMust(t, "init", layoutRepo(t, standing), "", false)
	layoutNoticesAre(t, byDefault.Notices, layoutLeftLine(other), layoutLeftLine("docs/governance/"))
	lines := []string{other + " already exists and is left outside the layer; docs/governance/ is used instead. " +
		"To include it, add it to docs/context/guardrails.md.", layoutMappedLine}
	asked := layoutRepo(t, standing)
	layoutNoticesAre(t, layoutAnswering(t, asked, layoutAnswers{governance: "y"}).Notices, lines...)
	adopted := layoutRepo(t, standing)
	mustWrite(t, filepath.Join(adopted, "AGENTS.md"), "Prefer small diffs.\n")
	layoutNoticesAre(t, layoutMust(t, "adopt", adopted, "", false).Notices, lines...)
	for _, dir := range []string{asked, adopted} {
		layoutLacks(t, layoutRead(t, dir, "docs/context-index.json"), other+"ours.md")
	}
}

func TestScaffoldLayoutANoToGovernanceSaysNothingOfTheFolderThatStands(t *testing.T) {
	standing := map[string]string{"docs/governance/notes.md": "# Notes\n"}
	dir := layoutRepo(t, standing)
	layoutNoticesAre(t, layoutAnswering(t, dir, layoutAnswers{governance: "n"}).Notices)
	layoutEqual(t, layoutAdded(t, dir, standing), layoutWrittenBut("team", layoutGuardrails), "the files added")
}

func TestScaffoldLayoutTheLastLineOfAKeptBootProfileNamesAGovernanceFolderLeftOutside(t *testing.T) {
	dir := layoutRepo(t, map[string]string{
		layoutBoot:                            "# Ours\n",
		"docs/engineering/a.md":               "# A\n",
		"docs/governance/notes.md":            "# Notes\n",
		"docs/decisions/0001-use-postgres.md": "# Use Postgres\n",
	})
	notices := layoutMust(t, "init", dir, "", false).Notices
	if len(notices) != 4 {
		t.Fatalf("notices: %q", notices)
	}
	layoutEqual(t, notices[1], layoutLeftLine("docs/governance/"), "the second line")
	layoutEqual(t, notices[3], "docs/boot-profile.md already exists and is kept as the boot profile. It may point to files outside the "+
		"layer: docs/engineering/, docs/governance/, docs/decisions/.", "the last line")
	// A selected folder is not outside.
	asked := layoutRepo(t, map[string]string{layoutBoot: "# Ours\n", "docs/governance/notes.md": "# Notes\n"})
	layoutNoticesAre(t, layoutAnswering(t, asked, layoutAnswers{governance: "y"}).Notices, layoutMappedLine)
}

func TestScaffoldLayoutALayerWithoutGuardrailsIsWiredWithTheGovernancePage153Wrote(t *testing.T) {
	for contextDir, standing := range map[string]map[string]string{
		"docs/context/":      {},
		"docs/leji-context/": {"docs/context/ours.md": "# Ours\n"},
	} {
		t.Run(contextDir, func(t *testing.T) {
			layoutBoth(t, func(t *testing.T, command string) {
				dir := layoutRepo(t, standing)
				mustWrite(t, filepath.Join(dir, "docs", "governance", "notes.md"), "# Notes\n")
				layoutMust(t, command, dir, "", false)
				if layoutStands(dir, contextDir+"guardrails.md") {
					t.Fatal("a Guardrails page is written")
				}
				mustWrite(t, filepath.Join(dir, "CLAUDE.md"), "Ask before a deploy.\n")
				layoutEqual(t, wlWire(t, dir).Wired, []string{"CLAUDE.md"}, "wired")
				layoutEqual(t, layoutRead(t, dir, contextDir+"governance.md"), wlReleasedPage(t), "the page")
				if layoutStands(dir, contextDir+"guardrails.md") {
					t.Fatal("a Guardrails page is written")
				}
				layoutEqual(t, rsImported(t, dir), []string{"imported-claude.md"}, "the archives")
				layoutValid(t, dir)
			})
		})
	}
}
