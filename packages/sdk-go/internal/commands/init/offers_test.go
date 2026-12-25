package initcmd

// Every offer leji makes asks [y/N] and runs only on a typed `y` or `yes`: an empty
// line and the end of input both decline. Mirrors packages/sdk/test/offers.test.ts.
// The offers: 1. the package manager's add, 2. the MCP registration before the
// hand-off, 3. the onboarding guard, 4. the hand-off to one host, 5. and 6. `leji
// start`'s repairs (the MCP registration for this user, and the clone's pre-commit
// hook).

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/detect"
	"github.com/leji-org/leji/packages/sdk-go/internal/ecosystem"
)

// offerGitStub answers the two questions the pre-commit hook's writer asks git, for a
// clone whose hooks are `.git/hooks`, and fails every other.
const offerGitStub = `#!/bin/sh
case "$*" in
   *"rev-parse --git-path hooks") echo .git/hooks ;;
   *"rev-parse --git-dir --git-common-dir") printf '.git\n.git\n' ;;
   *) exit 1 ;;
esac
`

// noMachinePrograms keeps the test off every program on this machine. The one binary
// an offer's code starts in this process is git, which the pre-commit hook's writer
// asks where the hooks live, so the PATH holds only a stub of it; the home is the
// test's own.
func noMachinePrograms(t *testing.T) {
	t.Helper()
	stubs := t.TempDir()
	if err := os.WriteFile(filepath.Join(stubs, "git"), []byte(offerGitStub), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", stubs)
	t.Setenv("HOME", t.TempDir())
}

type offerRun struct {
	bin  string
	args []string
}

// offerFake is a scripted offer I/O: the answers in turn (the last one repeats), with
// every question, the hint it was asked with, every run and every launch recorded.
type offerFake struct {
	answers    []string
	runResults []LaunchResult
	questions  []string
	hints      []string
	runs       []offerRun
	launches   []string
}

func (f *offerFake) readLine(question, hint string) string {
	f.questions = append(f.questions, question)
	f.hints = append(f.hints, hint)
	answer := f.answers[0]
	if len(f.answers) > 1 {
		f.answers = f.answers[1:]
	}
	return answer
}

func (f *offerFake) handoffIO() *HandoffIO {
	return &HandoffIO{
		ReadLine: f.readLine,
		Launch: func(bin, _, _ string, _ []string) LaunchResult {
			f.launches = append(f.launches, bin)
			return LaunchResult{Started: true}
		},
		Run: func(bin string, args []string, _ string, _ RunOptions) LaunchResult {
			f.runs = append(f.runs, offerRun{bin: bin, args: args})
			if i := len(f.runs) - 1; i < len(f.runResults) {
				return f.runResults[i]
			}
			return LaunchResult{Started: true}
		},
	}
}

func (f *offerFake) dependencyIO() *DependencyIO {
	return &DependencyIO{
		ReadLine: f.readLine,
		Run: func(bin string, args []string, _ string) AddResult {
			f.runs = append(f.runs, offerRun{bin: bin, args: args})
			return AddResult{Started: true}
		},
	}
}

var (
	offerProjectAdd = []string{"mcp", "add", "leji", "--scope", "project", "--", "npx", "-y", "@leji-org/mcp"}
	offerUserAdd    = []string{"mcp", "add", "leji", "--scope", "user", "--", "npx", "-y", "@leji-org/mcp"}
	offerGuardFiles = []string{".claude/settings.json", ".leji/work/hooks/approval-guard.mjs"}
)

const offerHookFile = ".git/hooks/pre-commit"

// theAdd is offer 1, the package manager's add, in a repository that pnpm manages.
func theAdd(t *testing.T, answer string) (*offerFake, DependencyOffer, string) {
	t.Helper()
	root := caseRoot(t, "node-pnpm-lock")
	f := &offerFake{answers: []string{answer}}
	var out bytes.Buffer
	offer := OfferDependency(DependencyOfferOptions{
		Root: root, Report: ecosystem.Detect(root), Interactive: true, IO: f.dependencyIO(),
	}, &out)
	return f, offer, out.String()
}

// theRegistration is offer 2, the MCP registration before the hand-off, for one host
// whose presence check reports the server absent.
func theRegistration(answer string) *offerFake {
	f := &offerFake{answers: []string{answer}, runResults: absentThenOK()}
	OfferMcpInstall(McpOfferOptions{Root: "/repo", Detected: []detect.DetectedHost{claudeHost}, Interactive: true}, f.handoffIO(), &strings.Builder{})
	return f
}

// theGuard is offer 3, the onboarding guard, for a Claude Code hand-off in a new
// repository. It returns the guard's files that were written, and what was printed.
func theGuard(t *testing.T, answer string) (*offerFake, []string, string) {
	t.Helper()
	root := t.TempDir()
	f := &offerFake{answers: []string{answer}}
	var out bytes.Buffer
	if err := OfferApprovalGuard(GuardOfferOptions{Root: root, RootPath: "docs/", Detected: []detect.DetectedHost{claudeHost}, Interactive: true}, f.handoffIO(), &out); err != nil {
		t.Fatal(err)
	}
	written := []string{}
	for _, rel := range offerGuardFiles {
		if _, err := os.Stat(filepath.Join(root, rel)); err == nil {
			written = append(written, rel)
		}
	}
	return f, written, out.String()
}

// theHandoff is offer 4, the hand-off to the one detected host.
func theHandoff(t *testing.T, answer string) (*offerFake, bool) {
	t.Helper()
	f := &offerFake{answers: []string{answer}}
	launched, err := HandoffOffer(mfst(), []detect.DetectedHost{claudeHost}, true, f.handoffIO(), &strings.Builder{}, "", "/repo", McpOfferOutcome{})
	if err != nil {
		t.Fatal(err)
	}
	return f, launched
}

// theRepairs is offers 5 and 6, `leji start`'s repairs, in a clone whose report found
// the user's registration missing and the clone's own hook absent. It returns whether
// the user's registration ran and whether the hook was written.
func theRepairs(t *testing.T, answers ...string) (*offerFake, bool, bool) {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".git", "hooks"), 0o755); err != nil {
		t.Fatal(err)
	}
	f := &offerFake{answers: answers}
	OfferPreflightFixes(PreflightOfferOptions{
		Root: root,
		Host: &StartHost{ID: "claude-code", Bin: "claude", Name: "Claude Code"},
		Result: PreflightResult{
			Checks: []Check{{ID: CheckMCP, Status: "missing"}},
			Hook:   HookReport{Ownership: "personal", State: "absent", Path: offerHookFile, Managed: "file"},
		},
		Runner:      []string{"leji"},
		Interactive: true,
	}, f.handoffIO(), &strings.Builder{})
	registered := false
	for _, r := range f.runs {
		if r.bin == "claude" && reflect.DeepEqual(r.args, offerUserAdd) {
			registered = true
		}
	}
	_, err := os.Stat(filepath.Join(root, offerHookFile))
	return f, registered, err == nil
}

func TestTheAddDeclinesOnAnEmptyAnswer(t *testing.T) {
	f, offer, out := theAdd(t, "")
	if len(f.runs) != 0 {
		t.Errorf("the manager ran: %+v", f.runs)
	}
	if offer.Ran {
		t.Error("the offer reports ran")
	}
	if !strings.Contains(out, "Skipped; declare it later with:\n   pnpm add -D @leji-org/leji\n") {
		t.Errorf("the decline does not print the command:\n%s", out)
	}
	if !reflect.DeepEqual(f.hints, []string{"y/N"}) {
		t.Errorf("hints = %q, want [y/N]", f.hints)
	}
}

func TestTheHandOffToOneHostDeclinesOnAnEmptyAnswer(t *testing.T) {
	f, launched := theHandoff(t, "")
	if launched {
		t.Error("the hand-off launched; the caller should fall back to the printed commands")
	}
	if len(f.launches) != 0 {
		t.Errorf("launches = %q", f.launches)
	}
	if !reflect.DeepEqual(f.hints, []string{"y/N"}) {
		t.Errorf("hints = %q, want [y/N]", f.hints)
	}
}

func TestTheMcpRegistrationBeforeTheHandOffDeclinesOnAnEmptyAnswer(t *testing.T) {
	f := theRegistration("")
	if want := []offerRun{{bin: "claude", args: mcpCheck}}; !reflect.DeepEqual(f.runs, want) {
		t.Errorf("runs = %+v, want only the presence check", f.runs)
	}
	if !reflect.DeepEqual(f.hints, []string{"y/N"}) {
		t.Errorf("hints = %q, want [y/N]", f.hints)
	}
}

func TestTheOnboardingGuardDeclinesOnAnEmptyAnswer(t *testing.T) {
	f, written, out := theGuard(t, "")
	if len(written) != 0 {
		t.Errorf("written = %q, want neither file", written)
	}
	if out != "" {
		t.Errorf("printed %q, want nothing", out)
	}
	if !reflect.DeepEqual(f.hints, []string{"y/N"}) {
		t.Errorf("hints = %q, want [y/N]", f.hints)
	}
}

func TestStartsRepairsDeclineOnAnEmptyAnswer(t *testing.T) {
	noMachinePrograms(t)
	f, _, hooked := theRepairs(t, "", "")
	if len(f.runs) != 0 {
		t.Errorf("runs = %+v, want nothing run", f.runs)
	}
	if hooked {
		t.Error("the hook file was written")
	}
	if len(f.questions) != 2 {
		t.Fatalf("questions = %q, want both repairs asked", f.questions)
	}
	if !strings.Contains(f.questions[0], "Register the Leji MCP server for Claude Code") || !strings.Contains(f.questions[1], "Install the pre-commit hook") {
		t.Errorf("questions = %q", f.questions)
	}
	if !reflect.DeepEqual(f.hints, []string{"y/N", "y/N"}) {
		t.Errorf("hints = %q, want [y/N y/N]", f.hints)
	}
}

func TestEveryOfferRunsOnYAndYesInAnyLetterCase(t *testing.T) {
	noMachinePrograms(t)
	for _, answer := range []string{"y", "yes", "Y", "YES"} {
		add, _, _ := theAdd(t, answer)
		if want := []offerRun{{bin: "pnpm", args: []string{"add", "-D", "@leji-org/leji"}}}; !reflect.DeepEqual(add.runs, want) {
			t.Errorf("the add, %q: runs = %+v", answer, add.runs)
		}
		registration := theRegistration(answer)
		if len(registration.runs) != 2 || !reflect.DeepEqual(registration.runs[1], offerRun{bin: "claude", args: offerProjectAdd}) {
			t.Errorf("the registration, %q: runs = %+v", answer, registration.runs)
		}
		if _, written, _ := theGuard(t, answer); !reflect.DeepEqual(written, offerGuardFiles) {
			t.Errorf("the guard, %q: written = %q", answer, written)
		}
		if handoff, _ := theHandoff(t, answer); !reflect.DeepEqual(handoff.launches, []string{"claude"}) {
			t.Errorf("the hand-off, %q: launches = %q", answer, handoff.launches)
		}
		_, registered, hooked := theRepairs(t, answer)
		if !registered {
			t.Errorf("start's registration, %q: it did not run", answer)
		}
		if !hooked {
			t.Errorf("start's hook, %q: it was not written", answer)
		}
	}
}

func TestAnAnswerThatIsNotYOrYesDeclines(t *testing.T) {
	noMachinePrograms(t)
	for _, answer := range []string{"n", "no", "yep", "1"} {
		if add, _, _ := theAdd(t, answer); len(add.runs) != 0 {
			t.Errorf("the add, %q: runs = %+v", answer, add.runs)
		}
		if registration := theRegistration(answer); len(registration.runs) != 1 {
			t.Errorf("the registration, %q: runs = %+v", answer, registration.runs)
		}
		if _, written, _ := theGuard(t, answer); len(written) != 0 {
			t.Errorf("the guard, %q: written = %q", answer, written)
		}
		if handoff, _ := theHandoff(t, answer); len(handoff.launches) != 0 {
			t.Errorf("the hand-off, %q: launches = %q", answer, handoff.launches)
		}
		repairs, _, hooked := theRepairs(t, answer)
		if len(repairs.questions) != 2 {
			t.Errorf("start's repairs, %q: questions = %q, want both asked", answer, repairs.questions)
		}
		if len(repairs.runs) != 0 {
			t.Errorf("start's registration, %q: runs = %+v", answer, repairs.runs)
		}
		if hooked {
			t.Errorf("start's hook, %q: it was written", answer)
		}
	}
}

func TestTheNumberedChoiceAndLejiInitsOwnQuestionsKeepTheirDefaults(t *testing.T) {
	// The numbered choice between several hosts skips on an empty answer.
	menu := &offerFake{answers: []string{""}}
	launched, err := HandoffOffer(mfst(), []detect.DetectedHost{claudeHost, codexHost}, true, menu.handoffIO(), &strings.Builder{}, "", "/repo", McpOfferOutcome{})
	if err != nil {
		t.Fatal(err)
	}
	if launched || len(menu.launches) != 0 {
		t.Errorf("the menu launched on an empty answer: %q", menu.launches)
	}
	if !reflect.DeepEqual(menu.hints, []string{"skip"}) {
		t.Errorf("hints = %q, want [skip]", menu.hints)
	}

	// `leji init`'s own questions take their defaults on empty lines: every category
	// is mapped, and each of those questions shows [Y/n]. Standard input is not a
	// terminal, so there are ten questions and no working-mode question.
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	dir := filepath.Join(t.TempDir(), "repo")
	var out bytes.Buffer
	if _, err := InitLayer(Options{Dir: dir, In: strings.NewReader(strings.Repeat("\n", 10)), Out: &out}); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"Map domain (business language, product semantics)? [Y/n]: ",
		"Map system (architecture, invariants)? [Y/n]: ",
		"Map practice (conventions, proven patterns)? [Y/n]: ",
		"Map governance (agent guardrails, operating rules)? [Y/n]: ",
	} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("missing %q in:\n%s", want, out.String())
		}
	}
	raw, err := os.ReadFile(filepath.Join(dir, "leji.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		Categories json.RawMessage `json:"categories"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if got := jsonKeysInOrder(t, manifest.Categories); !reflect.DeepEqual(got, []string{"domain", "system", "practice", "governance", "decisions"}) {
		t.Errorf("categories = %q, want all five in order", got)
	}
}

// jsonKeysInOrder is the keys of a JSON object, in the order they are written.
func jsonKeysInOrder(t *testing.T, raw json.RawMessage) []string {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	if _, err := dec.Token(); err != nil {
		t.Fatal(err)
	}
	keys := []string{}
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			t.Fatal(err)
		}
		keys = append(keys, tok.(string))
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			t.Fatal(err)
		}
	}
	return keys
}

func TestTheRealLineReaderEndsAnAnswerAtLFAloneAndTrimsItAsNodeDoes(t *testing.T) {
	for typed, answers := range map[string][2]string{
		"\ufeffy\n": {"y", ""}, "\u0085y\n": {"\u0085y", ""}, "\ry\n": {"y", ""}, "\u2028y\n": {"y", ""},
		"n\u2029y\n": {"n\u2029y", ""}, "y\r\nn\n": {"y", "n"}, "y": {"y", ""},
	} {
		read := DefaultHandoffIO(strings.NewReader(typed), io.Discard).ReadLine
		if got := [2]string{read("Which?", "skip"), read("Which?", "skip")}; got != answers {
			t.Errorf("%+q: %+q, want %+q", typed, got, answers)
		}
	}
}

func TestTheRealLineReaderGivesAnOfferNoAnswerAtTheEndOfInputAndTheNextOfferToo(t *testing.T) {
	root := caseRoot(t, "node-pnpm-lock")
	var shown bytes.Buffer
	reader := DefaultHandoffIO(strings.NewReader(""), &shown)
	recorded := &offerFake{answers: []string{""}}
	dio := &DependencyIO{ReadLine: reader.ReadLine, Run: recorded.dependencyIO().Run}
	recording := recorded.handoffIO()
	hio := &HandoffIO{ReadLine: reader.ReadLine, Launch: recording.Launch, Run: recording.Run}
	offer := OfferDependency(DependencyOfferOptions{Root: root, Report: ecosystem.Detect(root), Interactive: true, IO: dio}, &strings.Builder{})
	launched, err := HandoffOffer(mfst(), []detect.DetectedHost{claudeHost}, true, hio, &strings.Builder{}, "", root, McpOfferOutcome{})
	if err != nil {
		t.Fatal(err)
	}
	if offer.Ran || launched || len(recorded.runs) != 0 || len(recorded.launches) != 0 {
		t.Errorf("ran %v, launched %v, runs %+v, launches %q; want both offers declined", offer.Ran, launched, recorded.runs, recorded.launches)
	}
	for _, want := range []string{"Run it now? [y/N]: ", "Hand the scaffold to Claude Code now ("} {
		if !strings.Contains(shown.String(), want) {
			t.Errorf("missing %q in %s", want, strconv.Quote(shown.String()))
		}
	}
}
