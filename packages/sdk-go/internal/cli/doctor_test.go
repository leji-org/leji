package cli

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// `leji doctor` end to end: the report `leji start` prints before it launches, as a
// command of its own. The central cases run both commands on the same inputs (the same
// seeded root from fixtures/start-preflight/, the same stub PATH, a non-TTY so start
// launches nothing) and compare what they print. Mirrors
// packages/sdk/test/proc/doctor.test.ts.

const launchSentence = " The agent starts either way."

// doctorPrompt is how every question the CLI asks ends: `<question> [<default>]: `.
var doctorPrompt = regexp.MustCompile(`\[[^\]\n]*\]: `)

// aboveLaunch is start's output above its launch line: the Setup block, as start
// printed it.
func aboveLaunch(t *testing.T, stdout string) string {
	t.Helper()
	cut := strings.Index(stdout, "No coding agent was launched.")
	if cut <= 0 {
		t.Fatalf("start printed no entry instructions:\n%s", stdout)
	}
	return strings.TrimRight(stdout[:cut], " \n") + "\n"
}

// assertSameBlock: doctor's block equals start's, line for line, except the closing
// line, which is start's with the agent sentence removed.
func assertSameBlock(t *testing.T, doctor, start string) {
	t.Helper()
	d := strings.Split(doctor, "\n")
	s := strings.Split(aboveLaunch(t, start), "\n")
	if len(d) != len(s) {
		t.Fatalf("line counts differ:\n%s\n---\n%s", doctor, start)
	}
	closing := len(d) - 2 // the last element is the empty string after the final newline
	if !slices.Equal(d[:closing], s[:closing]) {
		t.Fatalf("a line above the closing line differs:\n%s\n---\n%s", doctor, start)
	}
	if !strings.HasSuffix(s[closing], launchSentence) {
		t.Fatalf("start's closing line lacks the sentence: %q", s[closing])
	}
	if d[closing] != strings.TrimSuffix(s[closing], launchSentence) {
		t.Fatalf("closing line %q, want %q", d[closing], strings.TrimSuffix(s[closing], launchSentence))
	}
	if d[closing+1] != "" {
		t.Fatalf("doctor's block does not end in one newline: %q", doctor)
	}
}

// asDoctor is start's JSON document with the one field doctor's differs in.
func asDoctor(startJSON string) string {
	return strings.Replace(startJSON, `"command": "start"`, `"command": "doctor"`, 1)
}

// --- doctor against start, on identical inputs ---------------------------------------

func TestDoctorPrintsStartBlockExceptTheClosingLine(t *testing.T) {
	// One host reporting the server unregistered, no `.mcp.json`, no hook: a fix for
	// this user and one for a maintainer, so the closing line has both counts.
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1"})
	startCode, startOut, startErr := captureRun(t, []string{"start", "--root", dir})
	doctorCode, doctorOut, _ := captureRun(t, []string{"doctor", "--root", dir})
	if startCode != 0 {
		t.Fatalf("start exit %d: %s", startCode, startErr)
	}
	if doctorCode != 1 {
		t.Fatalf("doctor exit %d, want 1 (the clone is not ready)", doctorCode)
	}
	assertSameBlock(t, doctorOut, startOut)
	if !strings.Contains(doctorOut, "\n  2 fixes for you, 1 for a maintainer.\n") {
		t.Fatalf("closing line:\n%s", doctorOut)
	}
}

func TestDoctorJSONIsStartJSONApartFromCommand(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1"})
	startCode, startOut, startErr := captureRun(t, []string{"start", "--root", dir, "--json"})
	doctorCode, doctorOut, _ := captureRun(t, []string{"doctor", "--root", dir, "--json"})
	if startCode != 0 {
		t.Fatalf("start exit %d: %s", startCode, startErr)
	}
	if doctorCode != 1 {
		t.Fatalf("doctor exit %d, want 1: the exit status agrees with `ready`", doctorCode)
	}
	if doctorOut != asDoctor(startOut) {
		t.Fatalf("documents differ beyond `command`:\n%s\n---\n%s", doctorOut, startOut)
	}
	doc := decodeStart(t, doctorOut)
	if doc.Command != "doctor" || !doc.OK || doc.Ready {
		t.Fatalf("doc = %+v", doc)
	}
}

func TestDoctorSeveralHostsBothComparisonsHoldAndTheUnresolvedFixIsStarts(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1", "codex": "exit 1"})
	// Run from the root itself, as a person in the clone would: the fixes stay bare.
	chdirTo(t, dir)
	_, startOut, _ := captureRun(t, []string{"start", "--root", dir})
	doctorCode, doctorOut, _ := captureRun(t, []string{"doctor", "--root", dir})
	if doctorCode != 1 {
		t.Fatalf("doctor exit %d", doctorCode)
	}
	assertSameBlock(t, doctorOut, startOut)
	if !strings.Contains(doctorOut, "\n        $ leji start\n") {
		t.Fatalf("unresolved fix:\n%s", doctorOut)
	}

	_, startJSON, _ := captureRun(t, []string{"start", "--root", dir, "--json"})
	_, doctorJSON, _ := captureRun(t, []string{"doctor", "--root", dir, "--json"})
	if doctorJSON != asDoctor(startJSON) {
		t.Fatalf("documents differ beyond `command`:\n%s\n---\n%s", doctorJSON, startJSON)
	}
	for _, c := range decodeStart(t, doctorJSON).Checks {
		if c.ID == "mcp" && (c.Status != "unresolved" ||
			!slices.Equal(c.Fix, []string{"leji start", "leji doctor --agent claude-code", "leji doctor --agent codex"})) {
			t.Fatalf("mcp = %+v", c)
		}
	}
}

func TestDoctorRootFromAnotherDirectoryPrintsFixesThatNameThatRoot(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1", "codex": "exit 1"})
	chdirTo(t, t.TempDir())
	fixes := []string{
		"leji start --root " + dir,
		"leji doctor --agent claude-code --root " + dir,
		"leji doctor --agent codex --root " + dir,
	}
	code, out, _ := captureRun(t, []string{"doctor", "--json", "--root", dir})
	if code != 1 {
		t.Fatalf("doctor --json exit %d", code)
	}
	for _, c := range decodeStart(t, out).Checks {
		if c.ID == "mcp" && (c.Status != "unresolved" || !slices.Equal(c.Fix, fixes)) {
			t.Fatalf("mcp = %+v", c)
		}
	}
	code, out, _ = captureRun(t, []string{"doctor", "--root", dir})
	if code != 1 {
		t.Fatalf("doctor exit %d", code)
	}
	for _, fix := range fixes {
		if !strings.Contains(out, "$ "+fix+"\n") {
			t.Fatalf("%s:\n%s", fix, out)
		}
	}
}

func TestDoctorRootHoldingASpaceIsSingleQuotedSoEachFixRunsAsPrinted(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "a b")
	seeded := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1", "codex": "exit 1"})
	if err := os.Rename(seeded, dir); err != nil {
		t.Fatalf("rename: %v", err)
	}
	chdirTo(t, t.TempDir())
	fixes := []string{
		"leji start --root '" + dir + "'",
		"leji doctor --agent claude-code --root '" + dir + "'",
		"leji doctor --agent codex --root '" + dir + "'",
	}
	code, out, _ := captureRun(t, []string{"doctor", "--json", "--root", dir})
	if code != 1 {
		t.Fatalf("doctor --json exit %d", code)
	}
	for _, c := range decodeStart(t, out).Checks {
		if c.ID == "mcp" && (c.Status != "unresolved" || !slices.Equal(c.Fix, fixes)) {
			t.Fatalf("mcp = %+v", c)
		}
	}
	code, out, _ = captureRun(t, []string{"doctor", "--root", dir})
	if code != 1 {
		t.Fatalf("doctor exit %d", code)
	}
	for _, fix := range fixes {
		if !strings.Contains(out, "$ "+fix+"\n") {
			t.Fatalf("%s:\n%s", fix, out)
		}
	}
}

// --- what doctor does on its own ------------------------------------------------------

func TestDoctorOffersNothingAndLaunchesNothing(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1"})
	_, out, _ := captureRun(t, []string{"doctor", "--root", dir})
	if !strings.Contains(out, "Setup for this clone") {
		t.Fatalf("no block:\n%s", out)
	}
	for _, absent := range []string{
		"No coding agent was launched.",
		"Starting ",
		"Register the Leji MCP server",
		"Install the pre-commit hook",
		"either way",
	} {
		if strings.Contains(out, absent) {
			t.Fatalf("doctor printed %q:\n%s", absent, out)
		}
	}
}

func TestDoctorExits1OnACloneWithNoHookInBothModes(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	code, out, errs := captureRun(t, []string{"doctor", "--root", dir})
	if code != 1 {
		t.Fatalf("exit %d: %s", code, errs)
	}
	for _, want := range []string{"\n  you   Git hook    none yet (per clone)\n", "\n  1 fix for you.\n"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in:\n%s", want, out)
		}
	}
	code, out, _ = captureRun(t, []string{"doctor", "--root", dir, "--json"})
	if code != 1 || decodeStart(t, out).Ready {
		t.Fatalf("exit %d:\n%s", code, out)
	}
}

func TestDoctorExits0OnAReadyCloneInBothModes(t *testing.T) {
	// The ready state the start tests use: the CLI declared and answering, the host
	// reporting the server registered, `.mcp.json` committed, and the clone hook
	// installed.
	dir := startFixture(t, "node-mcp-json", map[string]string{"leji": versionStub, "claude": "exit 0"})
	if code, _, errs := captureRun(t, []string{"ci", "--hooks", "--root", dir}); code != 0 {
		t.Fatalf("ci --hooks exit %d: %s", code, errs)
	}
	code, out, errs := captureRun(t, []string{"doctor", "--root", dir, "--json"})
	if code != 0 {
		t.Fatalf("exit %d: %s", code, errs)
	}
	doc := decodeStart(t, out)
	if !doc.Ready {
		t.Fatalf("doc = %+v", doc)
	}
	for _, c := range doc.Checks {
		if c.Status != "ok" {
			t.Fatalf("%s is %s", c.ID, c.Status)
		}
	}
	// The `cli` row is `ok` because the declared CLI resolves in this context layer:
	// the probe runs the installed shim, not whatever `leji` the machine has.
	if doc.Checks[0].Detail != "1.4.0 (node_modules/.bin/leji)" {
		t.Fatalf("cli detail = %q", doc.Checks[0].Detail)
	}
	code, out, errs = captureRun(t, []string{"doctor", "--root", dir})
	if code != 0 || !strings.Contains(out, "\n  Setup complete.\n") {
		t.Fatalf("exit %d: %s\n%s", code, errs, out)
	}
}

func TestDoctorAgentBogusIsAUsageErrorInBothModes(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	for _, extra := range [][]string{nil, {"--json"}} {
		code, out, errs := captureRun(t, append([]string{"doctor", "--root", dir, "--agent", "bogus"}, extra...))
		if code != 2 || !strings.Contains(errs, "--agent must be a launchable host") {
			t.Fatalf("%v: exit %d: %s", extra, code, errs)
		}
		if strings.TrimSpace(out) != "" {
			t.Fatalf("%v: something was reported for a rejected argument:\n%s", extra, out)
		}
	}
}

func TestDoctorBootMissingExits1InBothModes(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	if err := os.Remove(filepath.Join(dir, "docs", "boot-profile.md")); err != nil {
		t.Fatal(err)
	}
	code, out, _ := captureRun(t, []string{"doctor", "--root", dir, "--json"})
	if code != 1 {
		t.Fatalf("exit %d", code)
	}
	if !strings.HasPrefix(out, "{\n  \"command\": \"doctor\",\n  \"ok\": false,\n  \"ready\": false,\n  \"error\": \"boot-missing\",\n  \"checks\": [],\n  \"ecosystem\": ") {
		t.Fatalf("document:\n%s", out)
	}
	code, out, errs := captureRun(t, []string{"doctor", "--root", dir})
	if code != 1 || !strings.Contains(errs, "boot profile docs/boot-profile.md is missing or invalid; run leji validate") {
		t.Fatalf("exit %d: %s", code, errs)
	}
	if out != "" {
		t.Fatalf("no block for a context layer with nothing to enter:\n%s", out)
	}
}

func TestDoctorNoManifestIsTheFindingsEnvelope(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", startStubs(t, map[string]string{}))
	t.Setenv("HOME", t.TempDir())
	code, out, _ := captureRun(t, []string{"doctor", "--root", dir, "--json"})
	if code != 1 {
		t.Fatalf("exit %d", code)
	}
	if !strings.HasPrefix(out, "{\n  \"command\": \"doctor\",\n  \"ok\": false,\n  \"findings\": [") {
		t.Fatalf("envelope:\n%s", out)
	}
}

func TestDoctorRejectsUndeclaredFlagsYesIncluded(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	for _, flag := range []string{"--yes", "-y", "--dry-run", "--strict", "--", "--frobnicate"} {
		code, out, errs := captureRun(t, []string{"doctor", "--root", dir, flag})
		if code != 2 {
			t.Fatalf("%s: exit %d: %s%s", flag, code, out, errs)
		}
		if strings.Contains(out, "Setup for this clone") {
			t.Fatalf("%s ran the report", flag)
		}
	}
}

// --- a terminal: never a prompt, never a write ----------------------------------------

// onTerminal gives the run a pseudo-terminal as its stdin: the one input `start` reads to
// decide it may prompt, offer, and launch. Every line waiting on it is Enter (a
// question's default), so a regression that asks one fails on the assertions instead of
// waiting on input.
func onTerminal(t *testing.T) {
	t.Helper()
	master, slave, err := openPTY()
	if err != nil {
		t.Skipf("no pseudo-terminal: %v", err)
	}
	saved := os.Stdin
	os.Stdin = slave
	t.Cleanup(func() {
		os.Stdin = saved
		slave.Close()
		master.Close()
	})
	if !stdinIsTTY() {
		t.Fatal("the pseudo-terminal does not answer as a terminal")
	}
	if _, err := master.Write([]byte(strings.Repeat("\n", 16))); err != nil {
		t.Fatalf("answer the terminal: %v", err)
	}
}

// recording is a stub body that appends its own argv to log before answering.
func recording(log, name, then string) string {
	return `echo "` + name + ` $*" >> '` + log + "'\n" + then
}

// recordShim replaces the installed bin shim, so the version probe is recorded too.
func recordShim(t *testing.T, dir, log string) {
	t.Helper()
	shim := filepath.Join(dir, "node_modules", ".bin", "leji")
	if err := os.WriteFile(shim, []byte("#!/bin/sh\n"+recording(log, "shim", versionStub)+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func recorded(t *testing.T, log string) []string {
	t.Helper()
	b, err := os.ReadFile(log)
	if err != nil {
		t.Fatalf("no call was recorded: %v", err)
	}
	return strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")
}

func TestDoctorOnATerminalWithTwoHostsAndNoAgentPromptsForNothing(t *testing.T) {
	log := filepath.Join(t.TempDir(), "calls")
	dir := startFixture(t, "node-declared", map[string]string{
		"leji":   versionStub,
		"claude": recording(log, "claude", "exit 1"),
		"codex":  recording(log, "codex", "exit 1"),
	})
	recordShim(t, dir, log)
	onTerminal(t)
	code, out, errs := captureRun(t, []string{"doctor", "--root", dir})
	if code != 1 {
		t.Fatalf("exit %d: %s", code, errs)
	}
	// A host prompt would print its question and then resolve a host; neither happened.
	if doctorPrompt.MatchString(out) {
		t.Fatalf("a prompt was printed:\n%s", out)
	}
	if !strings.Contains(out, "\n  you   MCP server  pick one: Claude Code, Codex\n") {
		t.Fatalf("mcp row:\n%s", out)
	}
	// With no host selected, each launchable host's own registration query runs
	// after the version probe, and nothing is registered or launched.
	if got := recorded(t, log); !slices.Equal(got, []string{"shim --version", "claude mcp get leji", "codex mcp get leji"}) {
		t.Fatalf("calls = %q", got)
	}
}

func TestDoctorOnATerminalWithOneHostQueriesAndOffersNothingMore(t *testing.T) {
	// The state where `start` on a terminal offers both personal fixes: the host
	// registration and the clone hook.
	log := filepath.Join(t.TempDir(), "calls")
	dir := startFixture(t, "node-declared", map[string]string{
		"leji":   versionStub,
		"claude": recording(log, "claude", "exit 1"),
	})
	recordShim(t, dir, log)
	before := treeSnapshot(t, dir)
	onTerminal(t)
	code, out, errs := captureRun(t, []string{"doctor", "--root", dir})
	if code != 1 {
		t.Fatalf("exit %d: %s", code, errs)
	}
	if doctorPrompt.MatchString(out) {
		t.Fatalf("an offer was printed:\n%s", out)
	}
	if !strings.Contains(out, "\n  you   MCP server  not registered for Claude Code\n") {
		t.Fatalf("mcp row:\n%s", out)
	}
	// The version probe and the host's registration query, and nothing else: no
	// `claude mcp add`, and no launch.
	if got := recorded(t, log); !slices.Equal(got, []string{"shim --version", "claude mcp get leji"}) {
		t.Fatalf("calls = %q", got)
	}
	if after := treeSnapshot(t, dir); !slices.Equal(before, after) {
		t.Fatal("the tree, .git included, changed")
	}
}

// --- a pre-commit the repository already has ---------------------------------------
// Mirrors the same group in doctor.test.ts.

// withHook is an undeclared root whose committed hooks directory
// (core.hooksPath=.githooks) holds this pre-commit.
func withHook(t *testing.T, body string) (string, string) {
	t.Helper()
	dir := startFixture(t, "node-undeclared", map[string]string{"leji": versionStub})
	cmd := exec.Command("git", "config", "core.hooksPath", ".githooks")
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git config: %v (%s)", err, out)
	}
	hook := filepath.Join(dir, ".githooks", "pre-commit")
	if err := os.MkdirAll(filepath.Dir(hook), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hook, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return dir, hook
}

func readBack(t *testing.T, abs string) string {
	t.Helper()
	data, err := os.ReadFile(abs)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestCIHooksMergesIntoTheRepositorysOwnPreCommitAndDoctorReadsItOK(t *testing.T) {
	dir, hook := withHook(t, "#!/bin/sh\necho mine\n")
	block := ciGolden(t, "husky-fallback.sh")
	code, out, errs := captureRun(t, []string{"ci", "--hooks", "--root", dir})
	if code != 0 {
		t.Fatalf("exit %d: %s", code, errs)
	}
	want := "Merged leji hook block into .githooks/pre-commit (validate + index --check before every commit; remove the leji block to opt out).\n"
	if !strings.HasPrefix(out, want) {
		t.Fatalf("out:\n%s", out)
	}
	if got := readBack(t, hook); got != "#!/bin/sh\n"+block+"\necho mine\n" {
		t.Fatalf("the block first, its own lines after:\n%s", got)
	}
	code, out, errs = captureRun(t, []string{"ci", "--hooks", "--root", dir})
	if code != 0 || !strings.HasPrefix(out, "Hook block already current in .githooks/pre-commit") {
		t.Fatalf("exit %d: %s\n%s", code, errs, out)
	}
	_, out, _ = captureRun(t, []string{"doctor", "--root", dir})
	if !strings.Contains(out, "\n  ok    Git hook    runs leji checks before each commit: .githooks/pre-commit\n") {
		t.Fatalf("doctor:\n%s", out)
	}
}

func TestCIHooksLeavesAPythonPreCommitAndDoctorPrintsTheBlock(t *testing.T) {
	own := "#!/usr/bin/env python3\nprint(\"mine\")\n"
	dir, hook := withHook(t, own)
	block := ciGolden(t, "husky-fallback.sh")
	code, out, errs := captureRun(t, []string{"ci", "--hooks", "--root", dir})
	if code != 0 {
		t.Fatalf("exit %d: %s", code, errs)
	}
	lead := ".githooks/pre-commit was not modified (its #! line runs python3, not a POSIX shell leji recognizes); have the hook run these two checks itself:"
	if !strings.HasPrefix(out, lead+"\n\n"+block+"\n") {
		t.Fatalf("out:\n%s", out)
	}
	if readBack(t, hook) != own {
		t.Fatal("the hook was written")
	}
	code, out, errs = captureRun(t, []string{"ci", "--hooks", "--root", dir, "--json"})
	if code != 0 {
		t.Fatalf("exit %d: %s", code, errs)
	}
	keys := regexp.MustCompile(`(?m)^  "([a-z]+)":`).FindAllStringSubmatch(out, -1)
	var names []string
	for _, k := range keys {
		names = append(names, k[1])
	}
	if !slices.Equal(names, []string{"command", "ok", "hook", "action", "reason", "interpreter", "snippet", "ecosystem"}) {
		t.Fatalf("keys %v in:\n%s", names, out)
	}
	var doc struct {
		Action      string `json:"action"`
		Reason      string `json:"reason"`
		Interpreter string `json:"interpreter"`
		Snippet     string `json:"snippet"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatal(err)
	}
	if doc.Action != "manual" || doc.Reason != "non-shell-hook" || doc.Interpreter != "python3" || doc.Snippet != block {
		t.Fatalf("doc %+v", doc)
	}
	if readBack(t, hook) != own {
		t.Fatal("the hook was written")
	}
	_, out, _ = captureRun(t, []string{"doctor", "--root", dir})
	if !strings.Contains(out, "\n  team  Git hook    not leji-managed; add the block to .githooks/pre-commit\n") {
		t.Fatalf("doctor:\n%s", out)
	}
	var pasted []string
	for _, l := range strings.Split(strings.TrimRight(block, "\n"), "\n") {
		pasted = append(pasted, "        "+l)
	}
	if !strings.Contains(out, strings.Join(pasted, "\n")) {
		t.Fatalf("the row prints the block to paste:\n%s", out)
	}
	if strings.Contains(out, "$ leji ci --hooks") {
		t.Fatal("never the command that declines this hook")
	}
}

// hookDetect is one hook of fixtures/hook-detect.
func hookDetect(t *testing.T, name string) string {
	t.Helper()
	return readBack(t, filepath.Join(repoRoot(t), "fixtures", "hook-detect", name))
}

func plantPreCommit(t *testing.T, hook, body string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(hook), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hook, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(hook, mode); err != nil {
		t.Fatal(err)
	}
}

// huskyDispatcher is the pre-commit husky writes in .husky/_, which git runs and which runs
// the user's own.
const huskyDispatcher = "#!/usr/bin/env sh\n. \"$(dirname \"$0\")/h\""

// skipWithoutModes skips where there are no execute bits.
func skipWithoutModes(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes")
	}
}

// hookRowJSON is the hook row's bytes in `<command> --json`.
func hookRowJSON(t *testing.T, command, dir string) string {
	t.Helper()
	_, out, _ := captureRun(t, []string{command, "--root", dir, "--json"})
	var doc struct {
		Checks []json.RawMessage `json:"checks"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("%s: %v\n%s", command, err, out)
	}
	for _, c := range doc.Checks {
		if strings.Contains(string(c), `"id": "hook"`) {
			return string(c)
		}
	}
	t.Fatalf("%s has no hook row:\n%s", command, out)
	return ""
}

// hookRowOf is that row, decoded.
func hookRowOf(t *testing.T, dir string) (status, detail string, fix []string) {
	t.Helper()
	var row struct {
		Status string   `json:"status"`
		Detail string   `json:"detail"`
		Fix    []string `json:"fix"`
	}
	if err := json.Unmarshal([]byte(hookRowJSON(t, "doctor", dir)), &row); err != nil {
		t.Fatal(err)
	}
	return row.Status, row.Detail, row.Fix
}

type hookDoc struct {
	Hook    string `json:"hook"`
	Action  string `json:"action"`
	Managed string `json:"managed"`
	Reason  string `json:"reason"`
	Snippet string `json:"snippet"`
}

func ciHooksJSON(t *testing.T, dir string) (hookDoc, string) {
	t.Helper()
	code, out, errs := captureRun(t, []string{"ci", "--hooks", "--root", dir, "--json"})
	var doc hookDoc
	if err := json.Unmarshal([]byte(out), &doc); err != nil || code != 0 {
		t.Fatalf("exit %d, %v: %s\n%s", code, err, errs, out)
	}
	return doc, out
}

func TestCIHooksLeavesAPreCommitThatAlreadyRunsBothChecks(t *testing.T) {
	for _, c := range []struct {
		rel, hooksPath string
		mode           os.FileMode
	}{
		{".git/hooks/pre-commit", "", 0o755},
		{".githooks/pre-commit", ".githooks", 0o755},
		{".husky/pre-commit", ".husky", 0o755},
		// Husky's dispatcher runs this one through `sh`, so it needs no execute bit.
		{".husky/pre-commit", ".husky/_", 0o644},
	} {
		dir := startFixture(t, "node-undeclared", map[string]string{"leji": versionStub})
		if c.hooksPath != "" {
			gitConfig(t, dir, "core.hooksPath", c.hooksPath)
		}
		if c.hooksPath == ".husky/_" {
			plantPreCommit(t, filepath.Join(dir, c.hooksPath, "pre-commit"), huskyDispatcher, 0o755)
		}
		hook := filepath.Join(dir, c.rel)
		for _, name := range []string{"or-exit.sh", "joined.sh", "quoted-runner.sh"} {
			own := hookDetect(t, name)
			plantPreCommit(t, hook, own, c.mode)
			for range 2 {
				code, out, errs := captureRun(t, []string{"ci", "--hooks", "--root", dir})
				want := c.rel + " already runs `leji validate` and `leji index --check`; no leji block added.\n"
				if code != 0 || !strings.HasPrefix(out, want) {
					t.Fatalf("%s %s: exit %d: %s\n%s", c.hooksPath, name, code, errs, out)
				}
			}
			doc, out := ciHooksJSON(t, dir)
			var keys []string
			for _, k := range regexp.MustCompile(`(?m)^  "([a-z]+)":`).FindAllStringSubmatch(out, -1) {
				keys = append(keys, k[1])
			}
			if !slices.Equal(keys, []string{"command", "ok", "hook", "action", "managed", "reason", "ecosystem"}) {
				t.Fatalf("keys %v in:\n%s", keys, out)
			}
			if doc != (hookDoc{Hook: c.rel, Action: "unchanged", Managed: "none", Reason: "runs-checks"}) {
				t.Fatalf("doc %+v", doc)
			}
			info, err := os.Stat(hook)
			if err != nil {
				t.Fatal(err)
			}
			if readBack(t, hook) != own || runtime.GOOS != "windows" && info.Mode().Perm() != c.mode {
				t.Fatalf("%s %s: the hook was written", c.hooksPath, name)
			}
			for _, command := range []string{"doctor", "start"} {
				row := hookRowJSON(t, command, dir)
				for _, want := range []string{`"status": "ok"`, `"detail": "runs leji checks from its own lines: ` + c.rel + `"`, `"fix": null`} {
					if !strings.Contains(row, want) {
						t.Fatalf("%s %s: %s lacks %s:\n%s", c.hooksPath, name, command, want, row)
					}
				}
			}
		}
	}
}

// The execute bits come with the block where there were none at all.
func TestCIHooksAPreCommitWithBothChecksItsOwnerCannotExecuteGetsTheBlock(t *testing.T) {
	skipWithoutModes(t)
	own := hookDetect(t, "or-exit.sh")
	dir := startFixture(t, "node-undeclared", map[string]string{"leji": versionStub})
	hook := filepath.Join(dir, ".git", "hooks", "pre-commit")
	for _, c := range []struct{ before, after os.FileMode }{{0o644, 0o755}, {0o655, 0o655}} {
		plantPreCommit(t, hook, own, c.before)
		status, detail, fix := hookRowOf(t, dir)
		if status != "missing" || detail != "not leji-managed; add the block to .git/hooks/pre-commit" || !slices.Equal(fix, []string{"leji ci --hooks"}) {
			t.Fatalf("%o: row %q %q %v", c.before, status, detail, fix)
		}
		if doc, _ := ciHooksJSON(t, dir); doc.Action != "updated" {
			t.Fatalf("%o: doc %+v", c.before, doc)
		}
		if got := readBack(t, hook); got != "#!/bin/sh\n"+ciGolden(t, "husky-fallback.sh")+"\n"+strings.TrimPrefix(own, "#!/bin/sh\n") {
			t.Fatalf("%o: bytes:\n%s", c.before, got)
		}
		info, err := os.Stat(hook)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != c.after {
			t.Fatalf("%o: mode after %o", c.before, info.Mode().Perm())
		}
	}
}

func TestCIHooksAHuskyPreCommitWithBothChecksAndNoDispatcherGitCanRunGetsTheBlock(t *testing.T) {
	skipWithoutModes(t)
	own := hookDetect(t, "or-exit.sh")
	for _, dispatcher := range []os.FileMode{0, 0o644} { // 0 is a missing dispatcher.
		dir := startFixture(t, "node-undeclared", map[string]string{"leji": versionStub})
		gitConfig(t, dir, "core.hooksPath", ".husky/_")
		if dispatcher != 0 {
			plantPreCommit(t, filepath.Join(dir, ".husky", "_", "pre-commit"), huskyDispatcher, dispatcher)
		}
		hook := filepath.Join(dir, ".husky", "pre-commit")
		plantPreCommit(t, hook, own, 0o755)
		status, detail, fix := hookRowOf(t, dir)
		if status != "shared-gap" || detail != "no leji block in .husky/pre-commit" || !slices.Equal(fix, []string{"leji ci --hooks"}) {
			t.Fatalf("%o: row %q %q %v", dispatcher, status, detail, fix)
		}
		if doc, _ := ciHooksJSON(t, dir); doc.Action != "updated" {
			t.Fatalf("%o: doc %+v", dispatcher, doc)
		}
		if got := readBack(t, hook); got != own+"\n"+ciGolden(t, "husky-fallback.sh") {
			t.Fatalf("%o: bytes:\n%s", dispatcher, got)
		}
	}
}

func TestCIHooksAPreCommitWithBothChecksOutsideTheRepositoryStaysManual(t *testing.T) {
	own, block := hookDetect(t, "or-exit.sh"), ciGolden(t, "husky-fallback.sh")
	for _, where := range []string{"worktree", "external"} {
		dir := startFixture(t, "node-undeclared", map[string]string{"leji": versionStub})
		var hook, wantDetail string
		if where == "worktree" {
			hook, wantDetail = filepath.Join(dir, ".git", "hooks", "pre-commit"), "hooks dir is outside this worktree: "
			wt := filepath.Join(t.TempDir(), "wt")
			cmd := exec.Command(gitBin(t), "worktree", "add", "-q", wt)
			cmd.Dir = dir
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("git worktree: %v (%s)", err, out)
			}
			dir = wt
		} else {
			hook, wantDetail = filepath.Join(t.TempDir(), "pre-commit"), "add it yourself; hooks run from "
			gitConfig(t, dir, "core.hooksPath", filepath.Dir(hook))
		}
		plantPreCommit(t, hook, own, 0o755)
		if doc, _ := ciHooksJSON(t, dir); doc.Action != "manual" || doc.Reason != "outside-root" || doc.Snippet != block {
			t.Fatalf("%s: doc %+v", where, doc)
		}
		if readBack(t, hook) != own {
			t.Fatalf("%s: the hook was written", where)
		}
		status, detail, fix := hookRowOf(t, dir)
		if status != "missing" || !strings.HasPrefix(detail, wantDetail) || !slices.Equal(fix, strings.Split(block, "\n")) {
			t.Fatalf("%s: row %q %q %v", where, status, detail, fix)
		}
	}
}

func TestCIHooksADirectHuskyPythonHookHoldingBothChecksInAStringGetsTheBlock(t *testing.T) {
	own := "#!/usr/bin/env python3\nprint(\"\"\"\n" + strings.TrimPrefix(hookDetect(t, "or-exit.sh"), "#!/bin/sh\n") + "\"\"\")\n"
	dir := startFixture(t, "node-undeclared", map[string]string{"leji": versionStub})
	gitConfig(t, dir, "core.hooksPath", ".husky")
	hook := filepath.Join(dir, ".husky", "pre-commit")
	plantPreCommit(t, hook, own, 0o755)
	status, detail, fix := hookRowOf(t, dir)
	if status != "shared-gap" || detail != "no leji block in .husky/pre-commit" || !slices.Equal(fix, []string{"leji ci --hooks"}) {
		t.Fatalf("row %q %q %v", status, detail, fix)
	}
	if doc, _ := ciHooksJSON(t, dir); doc.Action != "updated" {
		t.Fatalf("doc %+v", doc)
	}
	if got := readBack(t, hook); got != own+"\n"+ciGolden(t, "husky-fallback.sh") {
		t.Fatalf("bytes:\n%s", got)
	}
}

// --- text from the repository, and the printed commands --------------------------------
// The boot profile's name and git's report of the hooks path reach the terminal with
// every control character written as an escape, and each printed command passes each
// word as one argument to the shell of the platform it runs on.

const (
	controlBootPrompt = "Read ./docs/boot-profile.md, follow it, and tell me when you're ready."
	missingBoot       = "docs/boot\u001b[2J\t\u007f\u009bprofile.md"
	controlHooksPath  = "git\u001b[31mhooks\u007f\u009b"
	controlHookRow    = `  team  Git hook    no leji block in git\u001b[31mhooks\u007f\u009b/pre-commit`
	// shellName holds a command substitution, a backtick pair, a double quote and a single quote.
	shellName = "docs/a$(touch marker)b`touch marker`c\"d'e.md"
)

// pasteArgs are a trailing backslash, and a single quote, a double quote, a `;` and a
// command substitution.
var pasteArgs = []string{"--model", "opus", `x\`, `a'b"c; $(touch marker)`}

// controlButLF is U+0000 to U+001F, U+007F and U+0080 to U+009F, the line feed excepted.
var controlButLF = regexp.MustCompile("[\u0000-\u0009\u000b-\u001f\u007f-\u009f]")

// bootProfileAt sets the manifest's bootProfilePath to name; present renames the boot
// profile to it. It returns the rename's error, for a platform that refuses the name.
func bootProfileAt(t *testing.T, dir, name string, present bool) error {
	t.Helper()
	at := filepath.Join(dir, "leji.json")
	raw, err := os.ReadFile(at)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	m["bootProfilePath"] = name
	out, _ := json.MarshalIndent(m, "", "  ")
	if err := os.WriteFile(at, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	if !present {
		return nil
	}
	return os.Rename(filepath.Join(dir, "docs", "boot-profile.md"), filepath.Join(dir, name))
}

// gitConfig sets one key of the repository's own configuration.
func gitConfig(t *testing.T, dir, key, value string) {
	t.Helper()
	cmd := exec.Command(gitBin(t), "config", key, value)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git config %s: %v (%s)", key, err, out)
	}
}

// entryCommands is the two entry commands, each printed as shown writes it for its host.
func entryCommands(shown func(bin string) string) string {
	return "   " + shown("claude") + "\n   " + shown("codex") + "\n"
}

func TestTheBootProfileLineAPathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	_ = bootProfileAt(t, dir, missingBoot, false)
	for _, command := range []string{"start", "doctor"} {
		code, out, errs := captureRun(t, []string{command, "--root", dir})
		want := `leji: boot profile docs/boot\u001b[2J\t\u007f\u009bprofile.md is missing or invalid; run leji validate` + "\n"
		if code != 1 || out != "" || errs != want {
			t.Fatalf("%s: exit %d\nstdout %q\nstderr %q", command, code, out, errs)
		}
	}
}

func TestTheBootProfileLineJSONIsUnchanged(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	_ = bootProfileAt(t, dir, missingBoot, false)
	for _, command := range []string{"start", "doctor"} {
		code, out, _ := captureRun(t, []string{command, "--root", dir, "--json"})
		doc := decodeStart(t, out)
		if code != 1 || doc.Command != command || doc.Error != "boot-missing" || strings.Contains(out, "docs/boot") {
			t.Fatalf("%s: exit %d\n%s", command, code, out)
		}
	}
}

func TestTheSetupRowsAHooksPathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1"})
	gitConfig(t, dir, "core.hooksPath", controlHooksPath)
	doctorCode, doctorOut, _ := captureRun(t, []string{"doctor", "--root", dir})
	if doctorCode != 1 || !slices.Contains(strings.Split(doctorOut, "\n"), controlHookRow) || controlButLF.MatchString(doctorOut) {
		t.Fatalf("doctor exit %d:\n%s", doctorCode, doctorOut)
	}
	startCode, startOut, startErr := captureRun(t, []string{"start", "--root", dir})
	if startCode != 0 {
		t.Fatalf("start exit %d: %s", startCode, startErr)
	}
	assertSameBlock(t, doctorOut, startOut)
	// The fixture's boot profile name is printed in double quotes on every platform.
	if controlButLF.MatchString(startOut) ||
		!strings.Contains(startOut, entryCommands(func(bin string) string { return bin + ` "` + controlBootPrompt + `"` })) {
		t.Fatalf("start:\n%s", startOut)
	}
}

func TestTheSetupRowsARootHoldingAControlCharacterPrintsItAsAnEscapeInEachFixLine(t *testing.T) {
	root := filepath.Join(t.TempDir(), "a\u007fb")
	seeded := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1", "codex": "exit 1"})
	if err := os.Rename(seeded, root); err != nil {
		t.Fatalf("rename: %v", err)
	}
	chdirTo(t, t.TempDir())
	shown := "'" + strings.Replace(root, "\u007f", `\u007f`, 1) + "'"
	code, out, _ := captureRun(t, []string{"doctor", "--root", root})
	if code != 1 || controlButLF.MatchString(out) {
		t.Fatalf("doctor exit %d:\n%s", code, out)
	}
	for _, fix := range []string{
		"leji start --root " + shown,
		"leji doctor --agent claude-code --root " + shown,
		"leji doctor --agent codex --root " + shown,
	} {
		if !strings.Contains(out, "        $ "+fix+"\n") {
			t.Fatalf("%s:\n%s", fix, out)
		}
	}
}

func TestTheSetupRowsJSONKeepsTheExactStrings(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1"})
	gitConfig(t, dir, "core.hooksPath", controlHooksPath)
	code, out, _ := captureRun(t, []string{"doctor", "--root", dir, "--json"})
	if code != 1 || strings.Contains(out, "\u001b") {
		t.Fatalf("exit %d; the JSON text holds no U+001B itself:\n%s", code, out)
	}
	doc := decodeStart(t, out)
	for _, c := range doc.Checks {
		if c.ID == "hook" && (c.Detail != "no leji block in "+controlHooksPath+"/pre-commit" || !slices.Equal(c.Fix, []string{"leji ci --hooks"})) {
			t.Fatalf("hook = %+v", c)
		}
	}
	if doc.Ready {
		t.Fatal("ready")
	}

	root := filepath.Join(t.TempDir(), "a\u007fb")
	seeded := startFixture(t, "node-declared", map[string]string{"leji": versionStub, "claude": "exit 1", "codex": "exit 1"})
	if err := os.Rename(seeded, root); err != nil {
		t.Fatalf("rename: %v", err)
	}
	chdirTo(t, t.TempDir())
	code, out, _ = captureRun(t, []string{"doctor", "--json", "--root", root})
	if code != 1 {
		t.Fatalf("exit %d", code)
	}
	want := []string{
		"leji start --root '" + root + "'",
		"leji doctor --agent claude-code --root '" + root + "'",
		"leji doctor --agent codex --root '" + root + "'",
	}
	for _, c := range decodeStart(t, out).Checks {
		if c.ID == "mcp" && !slices.Equal(c.Fix, want) {
			t.Fatalf("mcp = %+v", c)
		}
	}
}

func TestTheEntryCommandsABootProfileNamedWithControlCharactersPrintsThemAsEscapes(t *testing.T) {
	first := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	if err := bootProfileAt(t, first, "docs/boot\u007f\u009bprofile.md", true); err != nil {
		t.Fatal(err)
	}
	code, out, errs := captureRun(t, []string{"start", "--root", first, "--", "x\u007fy"})
	// Escapes alone keep the double quotes, on Windows as elsewhere.
	prompt := `"Read ./docs/boot\u007f\u009bprofile.md, follow it, and tell me when you're ready."`
	if code != 0 || controlButLF.MatchString(out) ||
		!strings.Contains(out, entryCommands(func(bin string) string { return bin + ` "x\u007fy" ` + prompt })) {
		t.Fatalf("exit %d: %s\n%s", code, errs, out)
	}

	second := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	if err := bootProfileAt(t, second, "docs/boot\u007f\u009b$x-profile.md", true); err != nil {
		t.Fatal(err)
	}
	code, out, errs = captureRun(t, []string{"start", "--root", second})
	shown := `'Read ./docs/boot\u007f\u009b$x-profile.md, follow it, and tell me when you'\''re ready.'`
	if runtime.GOOS == "windows" {
		shown = "\"Read ./docs/boot\\u007f\\u009b`$x-profile.md, follow it, and tell me when you're ready.\""
	}
	if code != 0 || controlButLF.MatchString(out) ||
		!strings.Contains(out, entryCommands(func(bin string) string { return bin + " " + shown })) {
		t.Fatalf("exit %d: %s\n%s", code, errs, out)
	}
}

func TestTheEntryCommandsABootProfileNamedWithU001BPrintsItAsAnEscape(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	if err := bootProfileAt(t, dir, "docs/boot\u001b[31m\u007f\u009bprofile.md", true); err != nil {
		// Windows refuses a control character in a file name.
		t.Skipf("this platform refuses U+001B in a file name: %v", err)
	}
	code, out, errs := captureRun(t, []string{"start", "--root", dir})
	prompt := `"Read ./docs/boot\u001b[31m\u007f\u009bprofile.md, follow it, and tell me when you're ready."`
	if code != 0 || controlButLF.MatchString(out) ||
		!strings.Contains(out, entryCommands(func(bin string) string { return bin + " " + prompt })) {
		t.Fatalf("exit %d: %s\n%s", code, errs, out)
	}
}

func TestTheEntryCommandsPastedIntoShEachRunsTheHostWithTheArgumentsGivenAfterDashDashAndThePromptEachAsOneArgument(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("on Windows the printed commands are written for PowerShell")
	}
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skipf("no sh: %v", err)
	}
	systemPath := os.Getenv("PATH")
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	if err := bootProfileAt(t, dir, shellName, true); err != nil {
		t.Fatal(err)
	}
	code, out, errs := captureRun(t, append([]string{"start", "--root", dir, "--"}, pasteArgs...))
	if code != 0 {
		t.Fatalf("exit %d: %s", code, errs)
	}
	words := `--model opus 'x'\\'' 'a'\''b"c; $(touch marker)' ` +
		`'Read ./docs/a$(touch marker)b` + "`touch marker`" + `c"d'\''e.md, follow it, and tell me when you'\''re ready.'`
	if !strings.Contains(out, entryCommands(func(bin string) string { return bin + " " + words })) {
		t.Fatalf("printed:\n%s", out)
	}
	for _, bin := range []string{"claude", "codex"} {
		var line string
		for _, l := range strings.Split(out, "\n") {
			if strings.HasPrefix(l, "   "+bin+" ") {
				line = strings.TrimLeft(l, " ")
			}
		}
		// A stub host that records how many arguments it was given, then each one.
		log := filepath.Join(t.TempDir(), "args")
		hosts := t.TempDir()
		stub := "#!/bin/sh\necho \"$#\" >> '" + log + "'\nfor a in \"$@\"; do printf '%s\\n' \"$a\" >> '" + log + "'; done\n"
		if err := os.WriteFile(filepath.Join(hosts, bin), []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
		work := t.TempDir()
		cmd := exec.Command(sh, "-c", line)
		cmd.Dir = work
		cmd.Env = append(os.Environ(), "PATH="+hosts+string(os.PathListSeparator)+systemPath)
		if b, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s: %v\n%s", bin, err, b)
		}
		got, _ := os.ReadFile(log)
		want := strings.Join(append(append([]string{"5"}, pasteArgs...), "Read ./"+shellName+", follow it, and tell me when you're ready."), "\n") + "\n"
		if string(got) != want {
			t.Fatalf("%s: the host received\n%q\nwant\n%q", bin, got, want)
		}
		if entries, _ := os.ReadDir(work); len(entries) != 0 {
			t.Fatalf("%s: something besides the host ran: %v", bin, entries)
		}
	}
}

func TestTheLaunchLineABootProfileNamedWithControlCharactersPrintsThemAsEscapesAndTheAgentIsGivenTheNameAsItIs(t *testing.T) {
	name := "docs/boot\u007f\u009b$x-profile.md"
	log := filepath.Join(t.TempDir(), "launches")
	// The one host reports the server registered, so nothing is offered, and records how
	// many arguments each launch was given and the first of them.
	dir := startFixture(t, "node-declared", map[string]string{
		"leji":   versionStub,
		"claude": "[ \"$1\" = mcp ] && exit 0\nprintf '%s|%s\\n' \"$#\" \"$1\" >> '" + log + "'",
	})
	// Hooks in a directory of the working tree: a shared gap, never offered.
	gitConfig(t, dir, "core.hooksPath", "githooks")
	if err := bootProfileAt(t, dir, name, true); err != nil {
		t.Fatal(err)
	}
	onTerminal(t)
	code, out, errs := captureRun(t, []string{"start", "--root", dir})
	if code != 0 {
		t.Fatalf("exit %d: %s\n%s", code, errs, out)
	}
	shown := `'Read ./docs/boot\u007f\u009b$x-profile.md, follow it, and tell me when you'\''re ready.'`
	if runtime.GOOS == "windows" {
		shown = "\"Read ./docs/boot\\u007f\\u009b`$x-profile.md, follow it, and tell me when you're ready.\""
	}
	if !slices.Contains(strings.Split(out, "\n"), "Starting Claude Code: claude "+shown) || controlButLF.MatchString(out) {
		t.Fatalf("launch line:\n%s", out)
	}
	if got, _ := os.ReadFile(log); string(got) != "1|Read ./"+name+", follow it, and tell me when you're ready.\n" {
		t.Fatalf("the host received %q", got)
	}
}

func TestTheSetupRowsWithColorOnTheStatusWordsKeepTheirColorAndNothingElseIsStyled(t *testing.T) {
	dir := startFixture(t, "node-declared", map[string]string{"leji": versionStub})
	gitConfig(t, dir, "core.hooksPath", controlHooksPath)
	master, slave, err := openPTY()
	if err != nil {
		t.Skipf("no pseudo-terminal: %v", err)
	}
	t.Setenv("TERM", "xterm")
	t.Setenv("NO_COLOR", "")
	os.Unsetenv("NO_COLOR")
	read := make(chan string, 1)
	go func() {
		var sb strings.Builder
		buf := make([]byte, 4096)
		for {
			n, err := master.Read(buf)
			sb.Write(buf[:n])
			if err != nil {
				break
			}
		}
		read <- sb.String()
	}()
	saved := os.Stdout
	os.Stdout = slave
	code := Run([]string{"doctor", "--root", dir})
	os.Stdout = saved
	slave.Close()
	var out string
	select {
	case out = <-read:
	case <-time.After(10 * time.Second):
		t.Fatal("the terminal's output did not end")
	}
	master.Close()
	if code != 1 || !strings.Contains(out, `no leji block in git\u001b[31mhooks\u007f\u009b/pre-commit`) {
		t.Fatalf("exit %d:\n%q", code, out)
	}
	styled := regexp.MustCompile("\u001b\\[(?:32|33|36|2)m(?:ok|you|team|n/a)\u001b\\[0m").FindAllString(out, -1)
	if len(styled) != 4 || strings.Count(out, "\u001b") != 8 {
		t.Fatalf("styled %q; the status words hold every U+001B:\n%q", styled, out)
	}
}
