package initcmd

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/leji-org/leji/packages/sdk-go/internal/detect"
	"github.com/leji-org/leji/packages/sdk-go/internal/ecosystem"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// Mirrors packages/sdk/test/preflight.test.ts: the report is read-only, every probe
// failure fails closed, and only per-clone or per-user state is ever offered.

var preflightManifest = &manifest.Manifest{Leji: "1.0", RootPath: "docs/", BootProfilePath: "docs/boot-profile.md"}

var (
	claudeStartHost = &StartHost{ID: "claude-code", Bin: "claude", Name: "Claude Code"}
	codexStartHost  = &StartHost{ID: "codex", Bin: "codex", Name: "Codex"}
	copilotHost     = detectedHost("copilot", "GitHub Copilot", true)
)

// preflightGitLayer is a committed example layer in its own git repository: the shape
// every hook class is derived from.
func preflightGitLayer(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	gitRun := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v (%s)", args, err, out)
		}
	}
	gitRun("init", "-q")
	if err := os.MkdirAll(filepath.Join(dir, "docs"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "docs", "boot-profile.md"), []byte("# boot\n"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	gitRun("add", "-A")
	gitRun("-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-qm", "seed")
	return dir
}

type recordedProbe struct {
	bin  string
	args []string
	cwd  string
	opts RunOptions
}

// probeIO answers each Run in order (the last result repeats) and records every call,
// so a probe's argv, cwd and bounds can be asserted.
func probeIO(results []LaunchResult, answers ...string) (*HandoffIO, *[]recordedProbe, *[]string) {
	runs := []recordedProbe{}
	questions := []string{}
	idx := 0
	answered := 0
	hio := &HandoffIO{
		ReadLine: func(q, _ string) string {
			questions = append(questions, q)
			if answered < len(answers) {
				a := answers[answered]
				if len(answers) > 1 {
					answered++
				}
				return a
			}
			return ""
		},
		Run: func(bin string, args []string, cwd string, opts RunOptions) LaunchResult {
			runs = append(runs, recordedProbe{bin: bin, args: args, cwd: cwd, opts: opts})
			res := LaunchResult{Started: true, Stdout: "1.4.0\n"}
			if len(results) > 0 {
				if idx < len(results) {
					res = results[idx]
				} else {
					res = results[len(results)-1]
				}
			}
			idx++
			return res
		},
	}
	return hio, &runs, &questions
}

func okProbe() []LaunchResult { return []LaunchResult{{Started: true, Stdout: "1.4.0\n"}} }

func runFor(t *testing.T, dir string, host *StartHost, detected []detect.DetectedHost, hio *HandoffIO) PreflightResult {
	t.Helper()
	return RunPreflight(PreflightOptions{
		Root: dir, Manifest: preflightManifest, Host: host, Detected: detected, Report: ecosystem.Detect(dir),
	}, hio)
}

func rowByID(t *testing.T, checks []Check, id string) Check {
	t.Helper()
	for _, c := range checks {
		if c.ID == id {
			return c
		}
	}
	t.Fatalf("no %s check in %v", id, checks)
	return Check{}
}

func writeAt(t *testing.T, dir, rel, content string) {
	t.Helper()
	abs := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(abs, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", rel, err)
	}
}

// installNodeBin writes the bin shim a Node package manager's install puts in the
// tree. The probe executes this file directly, so every Node case that expects a
// version has to have it.
func installNodeBin(t *testing.T, dir string) string {
	t.Helper()
	binDir := filepath.Join(dir, "node_modules", ".bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	abs := filepath.Join(binDir, "leji")
	if err := os.WriteFile(abs, []byte("#!/bin/sh\necho 1.4.0\n"), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}
	return abs
}

func gitConfigAt(t *testing.T, dir, key, value string) {
	t.Helper()
	cmd := exec.Command("git", "config", key, value)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git config: %v (%s)", err, out)
	}
}

// --- hookStatus: one class per ownership -------------------------------------

func TestHookStatusOrdinaryCloneIsPersonalAndAbsent(t *testing.T) {
	dir := preflightGitLayer(t)
	s := HookStatus(dir, []string{"leji"})
	if s.Ownership != "personal" || s.State != "absent" || s.Path != ".git/hooks/pre-commit" || s.Managed != "file" {
		t.Fatalf("status = %+v", s)
	}
}

func TestHookStatusManagedIsCurrentAndForeignIsForeign(t *testing.T) {
	dir := preflightGitLayer(t)
	if _, err := EnsureLocalHook(dir, []string{"leji"}); err != nil {
		t.Fatalf("ensure: %v", err)
	}
	if s := HookStatus(dir, []string{"leji"}); s.State != "current" {
		t.Fatalf("state = %q, want current", s.State)
	}
	writeAt(t, dir, ".git/hooks/pre-commit", "#!/bin/sh\necho mine\n")
	s := HookStatus(dir, []string{"leji"})
	if s.State != "foreign" || s.Ownership != "personal" {
		t.Fatalf("status = %+v, want foreign/personal", s)
	}
}

func TestHookStatusHuskyIsShared(t *testing.T) {
	dir := preflightGitLayer(t)
	gitConfigAt(t, dir, "core.hooksPath", ".husky/_")
	s := HookStatus(dir, []string{"leji"})
	if s.Ownership != "shared" || s.State != "absent" || s.Path != ".husky/pre-commit" || s.Managed != "block" {
		t.Fatalf("status = %+v", s)
	}
}

func TestHookStatusWorktreeHooksPathIsShared(t *testing.T) {
	dir := preflightGitLayer(t)
	gitConfigAt(t, dir, "core.hooksPath", "githooks")
	s := HookStatus(dir, []string{"leji"})
	if s.Ownership != "shared" || s.Path != "githooks/pre-commit" {
		t.Fatalf("status = %+v", s)
	}
}

func TestHookStatusGlobalHooksPathIsExternalAndReportOnly(t *testing.T) {
	dir := preflightGitLayer(t)
	outside := t.TempDir()
	gitConfigAt(t, dir, "core.hooksPath", outside)
	s := HookStatus(dir, []string{"leji"})
	if s.Ownership != "external" {
		t.Fatalf("ownership = %q, want external", s.Ownership)
	}
	hio, _, _ := probeIO(okProbe())
	row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckHook)
	if row.Status != "missing" || len(row.Fix) == 0 || row.Fix[0] != "# >>> leji hooks (managed) >>>" ||
		strings.Contains(strings.Join(row.Fix, "\n"), "#!/bin/sh") {
		t.Fatalf("the block, not a whole hook file, is the fix: %+v", row)
	}
	if _, err := os.Stat(filepath.Join(outside, "pre-commit")); !os.IsNotExist(err) {
		t.Fatalf("the report wrote into the external hooks dir")
	}
}

func TestHookStatusLinkedWorktreeResolvesSharedHooksDirAsPersonal(t *testing.T) {
	main := preflightGitLayer(t)
	wt := filepath.Join(t.TempDir(), "wt")
	cmd := exec.Command("git", "worktree", "add", "-q", wt)
	cmd.Dir = main
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Skipf("git worktree unavailable: %v (%s)", err, out)
	}
	s := HookStatus(wt, []string{"leji"})
	// The hooks git runs live in the COMMON dir, outside this worktree. It is still
	// per-clone state, but the writer refuses everything outside the repository root,
	// so it is reported rather than offered.
	if s.Ownership != "outside-root" || s.State != "absent" {
		t.Fatalf("status = %+v", s)
	}
	hio, _, questions := probeIO(okProbe(), "y")
	res := runFor(t, wt, nil, nil, hio)
	row := rowByID(t, res.Checks, CheckHook)
	if row.Status != "missing" || !strings.Contains(row.Detail, "hooks dir is outside this worktree") ||
		len(row.Fix) == 0 || row.Fix[0] != "# >>> leji hooks (managed) >>>" ||
		strings.Contains(strings.Join(row.Fix, "\n"), "#!/bin/sh") {
		t.Fatalf("the block, not a whole hook file, is the fix: %+v", row)
	}
	OfferPreflightFixes(PreflightOfferOptions{Root: wt, Host: nil, Result: res, Runner: []string{"leji"}, Interactive: true}, hio, &strings.Builder{})
	if len(*questions) != 0 {
		t.Fatalf("a target outside the worktree is never offered: %v", *questions)
	}
	if _, err := os.Stat(filepath.Join(main, ".git", "hooks", "pre-commit")); !os.IsNotExist(err) {
		t.Fatalf("a hook was written for a linked worktree")
	}
}

func TestHookStatusNonRepositoryIsNoGit(t *testing.T) {
	s := HookStatus(t.TempDir(), []string{"leji"})
	if s.Ownership != "no-git" || s.Path != "" {
		t.Fatalf("status = %+v", s)
	}
}

// --- HookStatus: what stands in a pre-commit that already exists -------------------
// Mirrors the same group in preflight.test.ts.

const pythonHook = "#!/usr/bin/env python3\nprint(\"mine\")\n"

// layerWithHook is a layer whose pre-commit at rel holds body, with core.hooksPath set
// when hooksPath is not empty.
func layerWithHook(t *testing.T, rel, body, hooksPath string) string {
	t.Helper()
	dir := preflightGitLayer(t)
	if hooksPath != "" {
		gitConfigAt(t, dir, "core.hooksPath", hooksPath)
	}
	writeAt(t, dir, rel, body)
	return dir
}

// assertBlockRow holds a hook row to its status and detail, with the block as the fix
// to paste.
func assertBlockRow(t *testing.T, row Check, status, detail string) {
	t.Helper()
	block := golden(t, "husky-fallback.sh")
	if row.Status != status || row.Detail != detail || !reflect.DeepEqual(row.Fix, strings.Split(block, "\n")) ||
		row.fixKind != "snippet" {
		t.Fatalf("row = %+v", row)
	}
}

func TestHookStatusHookCarryingTheBlockReadsCurrent(t *testing.T) {
	for _, c := range []struct{ rel, hooksPath string }{
		{"githooks/pre-commit", "githooks"},
		{".git/hooks/pre-commit", ""},
	} {
		dir := layerWithHook(t, c.rel, "#!/bin/sh\n"+golden(t, "husky-fallback.sh")+"\necho mine\n", c.hooksPath)
		if s := HookStatus(dir, []string{"leji"}); s.State != "current" || s.Managed != "block" || s.NonShell {
			t.Fatalf("%s: status %+v", c.rel, s)
		}
		hio, _, _ := probeIO(okProbe())
		if row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckHook); row.Status != "ok" {
			t.Fatalf("%s: row %+v", c.rel, row)
		}
	}
}

func TestHookStatusGatesWithoutTheBlockReadCurrentPersonalAndShared(t *testing.T) {
	gates := "#!/bin/sh\n'leji' validate || exit 1\n'leji' index --check || exit 1\n"
	for _, c := range []struct{ rel, hooksPath, ownership string }{
		{"githooks/pre-commit", "githooks", "shared"},
		{".git/hooks/pre-commit", "", "personal"},
	} {
		dir := layerWithHook(t, c.rel, gates, c.hooksPath)
		if err := os.Chmod(filepath.Join(dir, c.rel), 0o755); err != nil {
			t.Fatal(err)
		}
		s := HookStatus(dir, []string{"leji"})
		if s.Ownership != c.ownership || s.State != "current" || s.Managed != "none" || s.NonShell {
			t.Fatalf("%s: status %+v", c.rel, s)
		}
		hio, _, _ := probeIO(okProbe())
		row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckHook)
		if row.Status != "ok" || row.Detail != "runs leji checks from its own lines: "+c.rel || row.Fix != nil {
			t.Fatalf("%s: row %+v", c.rel, row)
		}
	}
}

func TestHookStatusPersonalShellHookNamesTheCommand(t *testing.T) {
	dir := layerWithHook(t, ".git/hooks/pre-commit", "#!/bin/sh\necho mine\n", "")
	hio, _, _ := probeIO(okProbe())
	row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckHook)
	if row.Status != "missing" || row.Detail != "not leji-managed; add the block to .git/hooks/pre-commit" ||
		!reflect.DeepEqual(row.Fix, []string{"leji ci --hooks"}) || row.fixKind != "command" {
		t.Fatalf("row = %+v", row)
	}
}

func TestHookStatusPersonalPythonHookCarriesTheBlock(t *testing.T) {
	dir := layerWithHook(t, ".git/hooks/pre-commit", pythonHook, "")
	if s := HookStatus(dir, []string{"leji"}); s.State != "foreign" || !s.NonShell || s.Snippet != golden(t, "husky-fallback.sh") {
		t.Fatalf("status %+v", s)
	}
	hio, _, _ := probeIO(okProbe())
	row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckHook)
	assertBlockRow(t, row, "missing", "not leji-managed; add the block to .git/hooks/pre-commit")
}

func TestHookStatusSharedPythonHookIsASharedGapWithTheBlock(t *testing.T) {
	dir := layerWithHook(t, "githooks/pre-commit", pythonHook, "githooks")
	hio, _, _ := probeIO(okProbe())
	row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckHook)
	assertBlockRow(t, row, "shared-gap", "not leji-managed; add the block to githooks/pre-commit")
}

func TestHookStatusSharedPythonHookCarryingBothMarkersIsNeverOK(t *testing.T) {
	body := "#!/usr/bin/env python3\n" + golden(t, "husky-fallback.sh") + "print(\"mine\")\n"
	dir := layerWithHook(t, "githooks/pre-commit", body, "githooks")
	if s := HookStatus(dir, []string{"leji"}); s.State != "foreign" || !s.NonShell {
		t.Fatalf("status %+v", s)
	}
	hio, _, _ := probeIO(okProbe())
	row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckHook)
	assertBlockRow(t, row, "shared-gap", "not leji-managed; add the block to githooks/pre-commit")
}

func TestHookStatusManagedIsFileForStandaloneAndBlockForMerged(t *testing.T) {
	dir := preflightGitLayer(t)
	if _, err := EnsureLocalHook(dir, []string{"leji"}); err != nil {
		t.Fatal(err)
	}
	if s := HookStatus(dir, []string{"leji"}); s.State != "current" || s.Managed != "file" {
		t.Fatalf("standalone %+v", s)
	}
	writeAt(t, dir, ".git/hooks/pre-commit", "#!/bin/sh\necho mine\n")
	if _, err := EnsureLocalHook(dir, []string{"leji"}); err != nil {
		t.Fatal(err)
	}
	if s := HookStatus(dir, []string{"leji"}); s.State != "current" || s.Managed != "block" {
		t.Fatalf("merged %+v", s)
	}
}

func TestHookStatusHuskyStartMarkerWithoutEndMarkerIsNotABlock(t *testing.T) {
	body := "#!/bin/sh\n# >>> leji hooks (managed) >>>\nnpm test\n"
	if s := HookStatus(layerWithHook(t, ".husky/pre-commit", body, ".husky/_"), []string{"leji"}); s.State != "foreign" {
		t.Fatalf("status %+v", s)
	}
}

func TestHookStatusHuskyNeverJudgesTheShebang(t *testing.T) {
	s := HookStatus(layerWithHook(t, ".husky/pre-commit", pythonHook, ".husky/_"), []string{"leji"})
	if s.State != "foreign" || s.NonShell {
		t.Fatalf("status %+v", s)
	}
}

// --- the version probe --------------------------------------------------------

func TestCLIUndeclaredIsASharedGapCarryingTheDeclareCommand(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app","packageManager":"pnpm@9.0.0"}`+"\n")
	hio, _, _ := probeIO([]LaunchResult{{Started: false, Err: errors.New("spawn leji ENOENT")}})
	res := runFor(t, dir, nil, nil, hio)
	row := rowByID(t, res.Checks, CheckCLI)
	if row.Status != "shared-gap" || !reflect.DeepEqual(row.Fix, []string{"pnpm add -D @leji-org/leji"}) {
		t.Fatalf("row = %+v", row)
	}
	if res.Ready {
		t.Fatalf("a shared cli gap still leaves the clone unready")
	}
}

func TestCLIUndeclaredNamesAnAmbientLejiAsYourOwnInstall(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app"}`+"\n")
	hio, _, _ := probeIO(okProbe())
	row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckCLI)
	if row.Detail != "not declared here (PATH has your own 1.4.0)" {
		t.Fatalf("detail = %q", row.Detail)
	}
}

func TestCLIDeclaredNodeIsProbedByExecutingTheInstalledShim(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}`+"\n")
	writeAt(t, dir, "pnpm-lock.yaml", "lockfileVersion: 9\n")
	binAbs := installNodeBin(t, dir)
	hio, runs, _ := probeIO(okProbe())
	res := runFor(t, dir, nil, nil, hio)
	row := rowByID(t, res.Checks, CheckCLI)
	want := "1.4.0 (node_modules/.bin/leji)"
	if row.Status != "ok" || row.Detail != want || row.Fix != nil {
		t.Fatalf("row = %+v", row)
	}
	p := (*runs)[0]
	wantCwd, _ := filepath.Abs(dir)
	// The shim itself, by absolute path: no `pnpm exec`, no `npx`, no shell.
	wantBin := filepath.Join(wantCwd, "node_modules", ".bin", "leji")
	_ = binAbs
	if p.bin != wantBin || !reflect.DeepEqual(p.args, []string{"--version"}) || p.cwd != wantCwd {
		t.Fatalf("probe = %+v", p)
	}
	if !p.opts.Capture || !p.opts.Quiet || p.opts.TimeoutMs != 10000 || p.opts.MaxBytes != 4096 {
		t.Fatalf("probe opts = %+v", p.opts)
	}
	// The environment REPLACES this process's: no inherited PATH, no HOME of the user's.
	if p.opts.Env == nil {
		t.Fatalf("the probe passes no environment")
	}
	if p.opts.Env["PATH"] != nodeBinDir() {
		t.Fatalf("probe PATH = %q, want the node binary's dir %q", p.opts.Env["PATH"], nodeBinDir())
	}
	if p.opts.Env["HOME"] == os.Getenv("HOME") {
		t.Fatalf("the probe inherited HOME")
	}
	for _, leaked := range []string{"NODE_OPTIONS", "LD_PRELOAD", "GOPATH"} {
		if _, ok := p.opts.Env[leaked]; ok {
			t.Fatalf("%s must not reach the probe", leaked)
		}
	}
	// The clone still has no hook, so one ok row is not readiness.
	if res.Ready || rowByID(t, res.Checks, CheckHook).Status != "missing" {
		t.Fatalf("ready = %v", res.Ready)
	}
}

func TestCLINodeWithoutTheInstalledShimIsMissingAndRunsNoManager(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}`+"\n")
	writeAt(t, dir, "package-lock.json", `{"lockfileVersion":3}`+"\n")
	hio, runs, _ := probeIO(okProbe())
	row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckCLI)
	wantFix := []string{"npm install", "npx --no-install @leji-org/leji --version"}
	if row.Status != "missing" || row.Detail != "not installed yet (node_modules/.bin/leji)" ||
		!reflect.DeepEqual(row.Fix, wantFix) {
		t.Fatalf("row = %+v", row)
	}
	// Nothing was executed at all: a missing shim is answered from the filesystem.
	if len(*runs) != 0 {
		t.Fatalf("no probe should run when the shim is absent: %+v", *runs)
	}
}

func TestCLIShimResolvingOutsideTheRepositoryIsRefused(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}`+"\n")
	writeAt(t, dir, "package-lock.json", `{"lockfileVersion":3}`+"\n")
	outside := t.TempDir()
	target := filepath.Join(outside, "leji")
	if err := os.WriteFile(target, []byte("#!/bin/sh\necho 9.9.9\n"), 0o755); err != nil {
		t.Fatalf("write: %v", err)
	}
	binDir := filepath.Join(dir, "node_modules", ".bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.Symlink(target, filepath.Join(binDir, "leji")); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	hio, runs, _ := probeIO(okProbe())
	row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckCLI)
	if row.Status != "missing" || len(*runs) != 0 {
		t.Fatalf("row = %+v runs = %+v", row, *runs)
	}
}

func TestCLIProbeOverridesForUvAndGo(t *testing.T) {
	uvDir := preflightGitLayer(t)
	writeAt(t, uvDir, "pyproject.toml", "[project]\nname = \"app\"\ndependencies = [\"leji\"]\n")
	writeAt(t, uvDir, "uv.lock", "version = 1\n")
	hio, runs, _ := probeIO(okProbe())
	runFor(t, uvDir, nil, nil, hio)
	if !reflect.DeepEqual((*runs)[0].args, []string{"run", "--no-sync", "leji", "--version"}) {
		t.Fatalf("uv never syncs to answer a probe: %v", (*runs)[0].args)
	}

	goDir := preflightGitLayer(t)
	writeAt(t, goDir, "go.mod", "module example.com/app\n\ngo 1.24\n\ntool github.com/leji-org/leji/packages/sdk-go/cmd/leji\n")
	ghio, gruns, _ := probeIO(okProbe())
	runFor(t, goDir, nil, nil, ghio)
	if !reflect.DeepEqual((*gruns)[0].args, []string{"tool", "leji", "--version"}) {
		t.Fatalf("go probe args = %v", (*gruns)[0].args)
	}
	goEnv := (*gruns)[0].opts.Env
	for k, want := range map[string]string{"GOFLAGS": "-mod=readonly", "GOTOOLCHAIN": "local", "GOPROXY": "off", "GOWORK": "off"} {
		if goEnv[k] != want {
			t.Fatalf("go probe %s = %q, want %q", k, goEnv[k], want)
		}
	}
	// A manager has to be found on PATH, so PATH survives; nothing unrelated does.
	if goEnv["PATH"] != os.Getenv("PATH") {
		t.Fatalf("go probe PATH = %q", goEnv["PATH"])
	}
	for _, leaked := range []string{"NODE_OPTIONS", "LD_PRELOAD", "GOPRIVATE"} {
		if _, ok := goEnv[leaked]; ok {
			t.Fatalf("%s must not reach the probe", leaked)
		}
	}
}

func TestCLIEveryProbeFailureFailsClosed(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}`+"\n")
	writeAt(t, dir, "package-lock.json", `{"lockfileVersion":3}`+"\n")
	installNodeBin(t, dir)
	failures := []LaunchResult{
		{Started: false, Err: errors.New("spawn npx ENOENT")},             // never started
		{Started: true, Err: errors.New("context deadline exceeded")},     // timed out
		{Started: true, Err: errors.New("exit status 1")},                 // ran, failed
		{Started: true, Stdout: "leji version one\n"},                     // malformed
		{Started: true, Stdout: "\n"},                                     // empty
		{Started: true, Err: errors.New("probe output exceeded the cap")}, // over the cap
	}
	for _, outcome := range failures {
		hio, _, _ := probeIO([]LaunchResult{outcome})
		row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckCLI)
		wantFix := []string{"npm install", "npx --no-install @leji-org/leji --version"}
		if row.Status != "missing" || !reflect.DeepEqual(row.Fix, wantFix) {
			t.Fatalf("row = %+v for outcome %+v", row, outcome)
		}
	}
}

func TestCLIBelowTheSpecLineMinimumIsMissing(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}`+"\n")
	installNodeBin(t, dir)
	hio, _, _ := probeIO([]LaunchResult{{Started: true, Stdout: "0.9.3\n"}})
	row := rowByID(t, runFor(t, dir, nil, nil, hio).Checks, CheckCLI)
	if row.Status != "missing" || !strings.Contains(row.Detail, "is below 1.0.0 for spec 1.0") {
		t.Fatalf("row = %+v", row)
	}
}

// --- MCP rows -----------------------------------------------------------------

func TestMcpRegisteredIsOkAndUnregisteredOffersTheUserScope(t *testing.T) {
	dir := preflightGitLayer(t)
	okIO, _, _ := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true}})
	if row := rowByID(t, runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, okIO).Checks, CheckMCP); row.Status != "ok" {
		t.Fatalf("row = %+v", row)
	}
	missIO, _, _ := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true, Err: errors.New("exit status 1")}})
	row := rowByID(t, runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, missIO).Checks, CheckMCP)
	if row.Status != "missing" || !reflect.DeepEqual(row.Fix, []string{"claude mcp add leji --scope user -- npx -y @leji-org/mcp"}) {
		t.Fatalf("row = %+v", row)
	}
}

func TestMcpCodexRegistersAtUserLevelAndHasNoSharedForm(t *testing.T) {
	dir := preflightGitLayer(t)
	hio, _, _ := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true, Err: errors.New("exit status 1")}})
	checks := runFor(t, dir, codexStartHost, []detect.DetectedHost{codexHost}, hio).Checks
	if row := rowByID(t, checks, CheckMCP); !reflect.DeepEqual(row.Fix, []string{"codex mcp add leji -- npx -y @leji-org/mcp"}) {
		t.Fatalf("row = %+v", row)
	}
	if row := rowByID(t, checks, CheckMCPShared); row.Status != "n/a" {
		t.Fatalf("Codex has no shared form: %+v", row)
	}
}

// queryIO answers the registration query with the status given for each host bin (an
// unlisted bin is not registered), and every other run as a version probe answering
// 1.4.0. The queries are recorded in the order they ran.
func queryIO(status map[string]int) (*HandoffIO, *[]string) {
	queried := []string{}
	hio := &HandoffIO{
		ReadLine: func(_, _ string) string { return "n" },
		Launch: func(_, _, _ string, _ []string) LaunchResult {
			panic("the preflight never launches")
		},
		Run: func(bin string, args []string, _ string, _ RunOptions) LaunchResult {
			if strings.Join(args, " ") != "mcp get leji" {
				return LaunchResult{Started: true, Stdout: "1.4.0\n"}
			}
			queried = append(queried, bin)
			code, listed := status[bin]
			if listed && code == 0 {
				return LaunchResult{Started: true}
			}
			return LaunchResult{Started: true, Err: errors.New("exit status 1")}
		},
	}
	return hio, &queried
}

var twoHosts = []detect.DetectedHost{claudeHost, codexHost}

const lejiMcpJSON = `{"mcpServers":{"leji":{"command":"npx","args":["-y","@leji-org/mcp"]}}}` + "\n"

// rowOf is a row without its id, for comparing status, detail and fix at once.
func rowOf(t *testing.T, checks []Check, id string) Check {
	t.Helper()
	c := rowByID(t, checks, id)
	return Check{Status: c.Status, Detail: c.Detail, Fix: c.Fix}
}

func TestMcpSeveralHostsAndNoneRegisteredIsUnresolvedNamingTheCommandsThatPickOne(t *testing.T) {
	dir := preflightGitLayer(t)
	hio, queried := queryIO(nil)
	checks := runFor(t, dir, nil, twoHosts, hio).Checks
	// This root is not the working directory, so each command names it.
	want := Check{Status: "unresolved", Detail: "pick one: Claude Code, Codex",
		Fix: []string{"leji start --root " + dir, "leji doctor --agent claude-code --root " + dir, "leji doctor --agent codex --root " + dir}}
	if got := rowOf(t, checks, CheckMCP); !reflect.DeepEqual(got, want) {
		t.Fatalf("mcp = %+v", got)
	}
	if !reflect.DeepEqual(*queried, []string{"claude", "codex"}) {
		t.Fatalf("each host's own query runs, in launch order: %q", *queried)
	}
	if got := rowOf(t, checks, CheckMCPShared); !reflect.DeepEqual(got, Check{Status: "n/a", Detail: "no host selected"}) {
		t.Fatalf("mcp-shared = %+v", got)
	}
}

func TestShellQuotePrintsASafeRootBareAndSingleQuotesAnyOther(t *testing.T) {
	for _, safe := range []string{"/tmp/leji-x", "a@b%c_d+e=f:g,h.i/j-k", "Repo2"} {
		if got := shellQuote(safe); got != safe {
			t.Fatalf("shellQuote(%q) = %q", safe, got)
		}
	}
	for in, want := range map[string]string{
		"a b": "'a b'", "it's": `'it'\''s'`, "$HOME": "'$HOME'", "a;b": "'a;b'", "*": "'*'",
		"a\tb": "'a\tb'", "café": "'café'", "": "''",
	} {
		if got := shellQuote(in); got != want {
			t.Fatalf("shellQuote(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestMcpSeveralHostsAndNoPickAnswersForTheOneRegisteredHere(t *testing.T) {
	dir := preflightGitLayer(t)
	claudeIO, _ := queryIO(map[string]int{"claude": 0})
	claude := runFor(t, dir, nil, twoHosts, claudeIO).Checks
	if got := rowOf(t, claude, CheckMCP); !reflect.DeepEqual(got, Check{Status: "ok", Detail: "registered for Claude Code"}) {
		t.Fatalf("mcp = %+v", got)
	}
	// The shared row answers for the registered host that has a shared form.
	if got := rowByID(t, claude, CheckMCPShared); got.Status != "shared-gap" {
		t.Fatalf("mcp-shared = %+v", got)
	}

	codexIO, _ := queryIO(map[string]int{"codex": 0})
	codex := runFor(t, dir, nil, twoHosts, codexIO).Checks
	if got := rowOf(t, codex, CheckMCP); !reflect.DeepEqual(got, Check{Status: "ok", Detail: "registered for Codex"}) {
		t.Fatalf("mcp = %+v", got)
	}
	if got := rowOf(t, codex, CheckMCPShared); !reflect.DeepEqual(got, Check{Status: "n/a", Detail: "none for this host"}) {
		t.Fatalf("mcp-shared = %+v", got)
	}
}

func TestMcpBothHostsRegisteredIsOneOkRowNamingBothInLaunchOrder(t *testing.T) {
	dir := preflightGitLayer(t)
	hio, _ := queryIO(map[string]int{"claude": 0, "codex": 0})
	checks := runFor(t, dir, nil, twoHosts, hio).Checks
	if got := rowOf(t, checks, CheckMCP); !reflect.DeepEqual(got, Check{Status: "ok", Detail: "registered for Claude Code, Codex"}) {
		t.Fatalf("mcp = %+v", got)
	}
	ids := []string{}
	for _, c := range checks {
		ids = append(ids, c.ID)
	}
	if !reflect.DeepEqual(ids, []string{CheckCLI, CheckMCP, CheckMCPShared, CheckHook}) {
		t.Fatalf("ids = %q", ids)
	}
}

func TestMcpMcpJSONAtTheRepositoryRootCarryingLejiRegistersClaudeCodeWhateverItsQueryAnswers(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, ".mcp.json", lejiMcpJSON)
	hio, _ := queryIO(nil)
	inferred := runFor(t, dir, nil, twoHosts, hio).Checks
	if got := rowOf(t, inferred, CheckMCP); !reflect.DeepEqual(got, Check{Status: "ok", Detail: "registered for Claude Code"}) {
		t.Fatalf("mcp = %+v", got)
	}
	if got := rowOf(t, inferred, CheckMCPShared); !reflect.DeepEqual(got, Check{Status: "ok", Detail: "found at the repository root: .mcp.json"}) {
		t.Fatalf("mcp-shared = %+v", got)
	}
	// The same definition holds when the host was selected.
	pinnedIO, _ := queryIO(nil)
	pinned := runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, pinnedIO).Checks
	if got := rowOf(t, pinned, CheckMCP); !reflect.DeepEqual(got, Check{Status: "ok", Detail: "registered for Claude Code"}) {
		t.Fatalf("pinned mcp = %+v", got)
	}
}

func TestMcpMcpJSONWithoutTheLejiKeyOrNotJSONRegistersNothingAndAddsNoFinding(t *testing.T) {
	dir := preflightGitLayer(t)
	for _, body := range []string{
		`{"mcpServers":{}}` + "\n",
		`{"mcpServers":{"other":{}}}` + "\n",
		`{"leji":{}}` + "\n",
		`{"mcpServers":["leji"]}` + "\n",
		"{ not json\n",
	} {
		writeAt(t, dir, ".mcp.json", body)
		hio, _ := queryIO(nil)
		inferred := runFor(t, dir, nil, twoHosts, hio).Checks
		if got := rowByID(t, inferred, CheckMCP); got.Status != "unresolved" {
			t.Fatalf("%q: mcp = %+v", body, got)
		}
		if len(inferred) != 4 {
			t.Fatalf("%q: checks = %+v", body, inferred)
		}
		pinnedIO, _ := queryIO(nil)
		pinned := runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, pinnedIO).Checks
		want := Check{Status: "missing", Detail: "not registered for Claude Code",
			Fix: []string{"claude mcp add leji --scope user -- npx -y @leji-org/mcp"}}
		if got := rowOf(t, pinned, CheckMCP); !reflect.DeepEqual(got, want) {
			t.Fatalf("%q: pinned mcp = %+v", body, got)
		}
		// The Team MCP row asks only whether the file is present at the root, so it is unchanged.
		if got := rowByID(t, pinned, CheckMCPShared); got.Status != "ok" {
			t.Fatalf("%q: mcp-shared = %+v", body, got)
		}
	}
}

func TestMcpMcpJSONCarryingLejiRegistersOnlyWithinTheSizeCapAndAsStrictUTF8(t *testing.T) {
	dir := preflightGitLayer(t)
	const capBytes = 1024 * 1024
	head, tail := `{"mcpServers":{"leji":{}},"note":"`, `"}`+"\n"
	padded := func(size int) string { return head + strings.Repeat("x", size-len(head)-len(tail)) + tail }
	for _, tc := range []struct {
		label, body, status string
	}{
		{"an invalid byte in an unrelated string", head + "\xff" + tail, "unresolved"},
		{"a leading byte-order mark", "\xef\xbb\xbf" + padded(64), "unresolved"},
		{"one byte past 1 MiB", padded(capBytes + 1), "unresolved"},
		{"exactly 1 MiB", padded(capBytes), "ok"},
	} {
		if err := os.WriteFile(filepath.Join(dir, ".mcp.json"), []byte(tc.body), 0o644); err != nil {
			t.Fatalf("write: %v", err)
		}
		hio, _ := queryIO(nil)
		inferred := runFor(t, dir, nil, twoHosts, hio).Checks
		if got := rowByID(t, inferred, CheckMCP); got.Status != tc.status {
			t.Fatalf("%s: mcp = %+v", tc.label, got)
		}
		if len(inferred) != 4 {
			t.Fatalf("%s: checks = %+v", tc.label, inferred)
		}
	}
}

func TestMcpMcpJSONSymlinkedOutsideTheRepositoryIsNeverRead(t *testing.T) {
	dir := preflightGitLayer(t)
	outside := filepath.Join(t.TempDir(), "mcp.json")
	if err := os.WriteFile(outside, []byte(lejiMcpJSON), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, ".mcp.json")); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	hio, _ := queryIO(nil)
	if got := rowByID(t, runFor(t, dir, nil, twoHosts, hio).Checks, CheckMCP); got.Status != "unresolved" {
		t.Fatalf("mcp = %+v", got)
	}
	pinnedIO, _ := queryIO(nil)
	if got := rowByID(t, runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, pinnedIO).Checks, CheckMCP); got.Status != "missing" {
		t.Fatalf("pinned mcp = %+v", got)
	}
}

func TestMcpAgentStillPinsTheHostTheRowsAnswerForAndAnUnknownOneIsAUsageError(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, ".mcp.json", lejiMcpJSON)
	pinned, err := ResolveStartHost(twoHosts, "codex", false, nil, io.Discard)
	if err != nil || !reflect.DeepEqual(pinned, codexStartHost) {
		t.Fatalf("pinned = %+v, %v", pinned, err)
	}
	// Claude Code is registered twice over here, and the rows still answer for Codex alone.
	hio, queried := queryIO(map[string]int{"claude": 0})
	checks := runFor(t, dir, pinned, twoHosts, hio).Checks
	want := Check{Status: "missing", Detail: "not registered for Codex",
		Fix: []string{"codex mcp add leji -- npx -y @leji-org/mcp"}}
	if got := rowOf(t, checks, CheckMCP); !reflect.DeepEqual(got, want) {
		t.Fatalf("mcp = %+v", got)
	}
	if !reflect.DeepEqual(*queried, []string{"codex"}) {
		t.Fatalf("no other host is asked: %q", *queried)
	}
	if got := rowByID(t, checks, CheckMCPShared); got.Status != "n/a" {
		t.Fatalf("mcp-shared = %+v", got)
	}
	if _, err := ResolveStartHost(twoHosts, "nosuchhost", false, nil, io.Discard); err == nil ||
		!strings.Contains(err.Error(), "--agent must be a launchable host") {
		t.Fatalf("err = %v", err)
	}
}

// --- a host whose registration query does not answer --------------------------

const (
	claudeSilent = "claude mcp get leji did not answer within 10 s"
	codexSilent  = "codex mcp get leji did not answer within 10 s"
	bothSilent   = "claude mcp get leji, codex mcp get leji did not answer within 10 s"
)

var (
	// queryNoAnswer is what the real run returns when the query's deadline ended it.
	queryNoAnswer = LaunchResult{Started: true, Err: context.DeadlineExceeded, TimedOut: true}
	queryNo       = LaunchResult{Started: true, Err: errors.New("exit status 1")}
	queryYes      = LaunchResult{Started: true}
)

// answeringIO answers each host's query as given, and any other run as a version probe;
// every query is recorded with its options.
func answeringIO(claude, codex LaunchResult, reply string) (*HandoffIO, *[]recordedProbe, *[]string) {
	queries := []recordedProbe{}
	questions := []string{}
	hio := &HandoffIO{
		ReadLine: func(q, _ string) string {
			questions = append(questions, q)
			return reply
		},
		Launch: func(_, _, _ string, _ []string) LaunchResult { panic("nothing here launches") },
		Run: func(bin string, args []string, cwd string, opts RunOptions) LaunchResult {
			if strings.Join(args, " ") != "mcp get leji" {
				return LaunchResult{Started: true, Stdout: "1.4.0\n"}
			}
			queries = append(queries, recordedProbe{bin: bin, args: args, cwd: cwd, opts: opts})
			if bin == "claude" {
				return claude
			}
			return codex
		},
	}
	return hio, &queries, &questions
}

func TestARegistrationQueryIsBoundedCapturesNothingAndInheritsTheEnvironment(t *testing.T) {
	// From the report and from the offer alike.
	query := func(bin, cwd string) recordedProbe {
		return recordedProbe{bin: bin, args: mcpCheck, cwd: cwd, opts: RunOptions{Quiet: true, TimeoutMs: 10000}}
	}
	dir := preflightGitLayer(t)
	hio, queries, _ := answeringIO(queryNo, queryNo, "n")
	runFor(t, dir, nil, twoHosts, hio)
	runFor(t, dir, codexStartHost, twoHosts, hio)
	if want := []recordedProbe{query("claude", dir), query("codex", dir), query("codex", dir)}; !reflect.DeepEqual(*queries, want) {
		t.Fatalf("queries = %+v", *queries)
	}
	hio, queries, questions := answeringIO(queryNo, queryNo, "n")
	OfferMcpInstall(McpOfferOptions{Root: "/repo", Detected: []detect.DetectedHost{claudeHost}, Interactive: true}, hio, &strings.Builder{})
	if want := []recordedProbe{query("claude", "/repo")}; !reflect.DeepEqual(*queries, want) {
		t.Fatalf("queries = %+v", *queries)
	}
	if len(*questions) != 1 {
		t.Fatalf("a query that answered no is followed by the offer: %q", *questions)
	}
}

func TestMcpAQueryThatDidNotAnswerIsUnresolvedWithNoFixUnlessSomethingRegisters(t *testing.T) {
	for _, c := range []struct {
		name           string
		host           *StartHost
		claude, codex  LaunchResult
		file           bool
		status, detail string
	}{
		{"claude alone", claudeStartHost, queryNoAnswer, queryNoAnswer, false, "unresolved", claudeSilent},
		{"claude alone, the shared file naming the server", claudeStartHost, queryNoAnswer, queryNoAnswer, true,
			"ok", "registered for Claude Code; " + claudeSilent},
		{"codex pinned: the shared file is not its registration", codexStartHost, queryNoAnswer, queryNoAnswer, true,
			"unresolved", codexSilent},
		{"neither answered", nil, queryNoAnswer, queryNoAnswer, false, "unresolved", bothSilent},
		{"claude silent, codex not registered", nil, queryNoAnswer, queryNo, false, "unresolved", claudeSilent},
		{"claude not registered, codex silent", nil, queryNo, queryNoAnswer, false, "unresolved", codexSilent},
		{"claude silent, codex registered", nil, queryNoAnswer, queryYes, false, "ok", "registered for Codex; " + claudeSilent},
		{"claude registered, codex silent", nil, queryYes, queryNoAnswer, false, "ok", "registered for Claude Code; " + codexSilent},
		{"neither answered, the shared file naming the server", nil, queryNoAnswer, queryNoAnswer, true,
			"ok", "registered for Claude Code; " + bothSilent},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := preflightGitLayer(t)
			if c.file {
				writeAt(t, dir, ".mcp.json", lejiMcpJSON)
			}
			hio, _, _ := answeringIO(c.claude, c.codex, "n")
			res := runFor(t, dir, c.host, twoHosts, hio)
			if got := rowOf(t, res.Checks, CheckMCP); !reflect.DeepEqual(got, Check{Status: c.status, Detail: c.detail}) {
				t.Fatalf("mcp = %+v", got)
			}
			if c.status != "unresolved" {
				return
			}
			if res.Ready {
				t.Fatal("ready = true")
			}
			// The row counts for the reader, so a run holding it never reads as complete.
			block := RenderPreflight([]Check{rowByID(t, res.Checks, CheckMCP)}, false, false)
			if !strings.HasSuffix(block, "\n  1 fix for you.") {
				t.Fatalf("block:\n%s", block)
			}
		})
	}
}

func TestMcpSharedAQueryThatDidNotAnswerLeavesTheTeamMcpRowAsItIs(t *testing.T) {
	dir := preflightGitLayer(t)
	row := func(claude LaunchResult) Check {
		hio, _, _ := answeringIO(claude, queryNo, "n")
		return rowByID(t, runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, hio).Checks, CheckMCPShared)
	}
	if got := row(queryNoAnswer); got.Status != "shared-gap" || !reflect.DeepEqual(got, row(queryNo)) {
		t.Fatalf("mcp-shared = %+v", got)
	}
}

func TestTheOffersAQueryThatDidNotAnswerSkipsTheRegistration(t *testing.T) {
	hio, _, questions := answeringIO(queryNoAnswer, queryNoAnswer, "y")
	out := &strings.Builder{}
	outcome := OfferMcpInstall(McpOfferOptions{Root: "/repo", Detected: []detect.DetectedHost{claudeHost}, Interactive: true}, hio, out)
	if out.String() != claudeSilent+"\n" || outcome.next != "default" || len(*questions) != 0 {
		t.Fatalf("out = %q, outcome = %+v, questions = %q", out, outcome, *questions)
	}
	// The repair `start` offers is for a missing registration, which this is not.
	dir := preflightGitLayer(t)
	if _, err := EnsureLocalHook(dir, []string{"leji"}); err != nil {
		t.Fatal(err)
	}
	hio, _, questions = answeringIO(queryNoAnswer, queryNoAnswer, "y")
	res := runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, hio)
	OfferPreflightFixes(PreflightOfferOptions{Root: dir, Host: claudeStartHost, Result: res, Runner: []string{"leji"}, Interactive: true}, hio, &strings.Builder{})
	if len(*questions) != 0 {
		t.Fatalf("questions = %q", *questions)
	}
}

func TestMcpUnregisterableHostGetsTheStandardConfigAndItsPath(t *testing.T) {
	dir := preflightGitLayer(t)
	hio, _, _ := probeIO(okProbe())
	row := rowByID(t, runFor(t, dir, nil, []detect.DetectedHost{cursorHost}, hio).Checks, CheckMCP)
	if row.Status != "missing" || row.Fix[0] != ".cursor/mcp.json (project scope)" ||
		!strings.Contains(strings.Join(row.Fix, "\n"), `"@leji-org/mcp"`) {
		t.Fatalf("row = %+v", row)
	}
}

func TestMcpPrintedBlockTakesTheShapeTheHostConfigFileUses(t *testing.T) {
	dir := preflightGitLayer(t)
	// VS Code, which is how GitHub Copilot reads MCP servers, spells the map
	// `servers`; pasting the common `mcpServers` block into .vscode/mcp.json leaves
	// the editor with a file it ignores.
	hio, _, _ := probeIO(okProbe())
	copilot := rowByID(t, runFor(t, dir, nil, []detect.DetectedHost{copilotHost}, hio).Checks, CheckMCP)
	want := []string{
		".vscode/mcp.json (project scope)",
		"{",
		`  "servers": {`,
		`    "leji": { "command": "npx", "args": ["-y", "@leji-org/mcp"] }`,
		"  }",
		"}",
	}
	if copilot.Status != "missing" || !reflect.DeepEqual(copilot.Fix, want) {
		t.Fatalf("row = %+v", copilot)
	}
	// Every other host Leji cannot register for takes the common shape.
	chio, _, _ := probeIO(okProbe())
	cursor := rowByID(t, runFor(t, dir, nil, []detect.DetectedHost{cursorHost}, chio).Checks, CheckMCP)
	if !strings.Contains(strings.Join(cursor.Fix, "\n"), `  "mcpServers": {`) {
		t.Fatalf("row = %+v", cursor)
	}
}

func TestMcpNoDetectedHostIsSkippedAndNeverCountsAgainstReady(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}`+"\n")
	installNodeBin(t, dir)
	if _, err := EnsureLocalHook(dir, []string{"leji"}); err != nil {
		t.Fatalf("ensure: %v", err)
	}
	hio, _, _ := probeIO(okProbe())
	res := runFor(t, dir, nil, nil, hio)
	if rowByID(t, res.Checks, CheckMCP).Status != "skipped" || !res.Ready {
		t.Fatalf("checks = %+v ready = %v", res.Checks, res.Ready)
	}
}

func TestMcpSharedPresenceAndAbsence(t *testing.T) {
	dir := preflightGitLayer(t)
	absentIO, _, _ := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true}})
	res := runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, absentIO)
	gap := rowByID(t, res.Checks, CheckMCPShared)
	if gap.Status != "shared-gap" || gap.Detail != "not found at the repository root: .mcp.json" ||
		!reflect.DeepEqual(gap.Fix, []string{"claude mcp add leji --scope project -- npx -y @leji-org/mcp"}) {
		t.Fatalf("row = %+v", gap)
	}
	if res.Ready {
		t.Fatalf("ready is decided by cli, mcp and hook")
	}
	writeAt(t, dir, ".mcp.json", `{"mcpServers":{}}`+"\n")
	presentIO, _, _ := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true}})
	if row := rowByID(t, runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, presentIO).Checks, CheckMCPShared); row.Status != "ok" ||
		row.Detail != "found at the repository root: .mcp.json" {
		t.Fatalf("row = %+v", row)
	}
}

func TestMcpSharedNeverDecidesReadyOnItsOwn(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}`+"\n")
	installNodeBin(t, dir)
	if _, err := EnsureLocalHook(dir, []string{"npx", "--no-install", "@leji-org/leji"}); err != nil {
		t.Fatalf("ensure: %v", err)
	}
	hio, _, _ := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true}})
	res := runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, hio)
	if rowByID(t, res.Checks, CheckMCPShared).Status != "shared-gap" || !res.Ready {
		t.Fatalf("checks = %+v ready = %v", res.Checks, res.Ready)
	}
}

// --- the report ---------------------------------------------------------------

func TestChecksAreAlwaysTheSameFourIdsInOrder(t *testing.T) {
	dir := preflightGitLayer(t)
	hio, _, _ := probeIO(okProbe())
	got := []string{}
	for _, c := range runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, hio).Checks {
		got = append(got, c.ID)
	}
	if !reflect.DeepEqual(got, []string{"cli", "mcp", "mcp-shared", "hook"}) {
		t.Fatalf("ids = %v", got)
	}
}

// --- the Setup block ------------------------------------------------------------
// The three scenarios the layout was cut against, as exact bytes: the other two SDKs
// print these same strings, so the render is pinned here rather than described.

// checkRow is a check exactly as the internal constructors build it.
func checkRow(id, status, detail string, fix ...string) Check {
	return newCheck(id, status, detail, fix)
}

const (
	mcpUserFix    = "claude mcp add leji --scope user -- npx -y @leji-org/mcp"
	mcpProjectFix = "claude mcp add leji --scope project -- npx -y @leji-org/mcp"
)

var startScenarios = []struct {
	name   string
	checks []Check
	want   string
}{
	{
		// Nothing is this clone's to fix: the CLI, the shared server and the hook are
		// all the repository's own state.
		name: "every gap belongs to a maintainer",
		checks: []Check{
			checkRow(CheckCLI, "shared-gap", "not declared in this repository", "npm i -D @leji-org/leji"),
			checkRow(CheckMCP, "ok", "registered for Claude Code"),
			checkRow(CheckMCPShared, "shared-gap", "not found at the repository root: .mcp.json", mcpProjectFix),
			checkRow(CheckHook, "shared-gap", "no leji block in .husky/pre-commit", "leji ci --hooks"),
		},
		want: strings.Join([]string{
			"Setup for this clone",
			"",
			"  team  Leji CLI    not declared in this repository",
			"        $ npm i -D @leji-org/leji",
			"  ok    MCP server  registered for Claude Code",
			"  team  Team MCP    not found at the repository root: .mcp.json",
			"        $ " + mcpProjectFix,
			"  team  Git hook    no leji block in .husky/pre-commit",
			"        $ leji ci --hooks",
			"",
			"  3 fixes for a maintainer. The agent starts either way.",
		}, "\n"),
	},
	{
		// The CLI and the hook are the maintainer's; both MCP registrations are there.
		name: "the CLI and the hook are a maintainer's, both MCP rows ok",
		checks: []Check{
			checkRow(CheckCLI, "shared-gap", "not declared here (PATH has your own 1.4.0)", "npm i -D @leji-org/leji"),
			checkRow(CheckMCP, "ok", "registered for Claude Code"),
			checkRow(CheckMCPShared, "ok", "found at the repository root: .mcp.json"),
			checkRow(CheckHook, "shared-gap", "no leji block in .husky/pre-commit", "leji ci --hooks"),
		},
		want: strings.Join([]string{
			"Setup for this clone",
			"",
			"  team  Leji CLI    not declared here (PATH has your own 1.4.0)",
			"        $ npm i -D @leji-org/leji",
			"  ok    MCP server  registered for Claude Code",
			"  ok    Team MCP    found at the repository root: .mcp.json",
			"  team  Git hook    no leji block in .husky/pre-commit",
			"        $ leji ci --hooks",
			"",
			"  2 fixes for a maintainer. The agent starts either way.",
		}, "\n"),
	},
	{
		// One fix each: this user's own registration, and the one a maintainer commits.
		name: "one fix for this user and one for a maintainer",
		checks: []Check{
			checkRow(CheckCLI, "ok", "1.4.0 (node_modules/.bin/leji)"),
			checkRow(CheckMCP, "missing", "not registered for Claude Code", mcpUserFix),
			checkRow(CheckMCPShared, "shared-gap", "not found at the repository root: .mcp.json", mcpProjectFix),
			checkRow(CheckHook, "ok", "runs leji checks before each commit: .git/hooks/pre-commit"),
		},
		want: strings.Join([]string{
			"Setup for this clone",
			"",
			"  ok    Leji CLI    1.4.0 (node_modules/.bin/leji)",
			"  you   MCP server  not registered for Claude Code",
			"        $ " + mcpUserFix,
			"  team  Team MCP    not found at the repository root: .mcp.json",
			"        $ " + mcpProjectFix,
			"  ok    Git hook    runs leji checks before each commit: .git/hooks/pre-commit",
			"",
			"  1 fix for you, 1 for a maintainer. The agent starts either way.",
		}, "\n"),
	},
}

func TestRenderPreflightScenarios(t *testing.T) {
	for _, sc := range startScenarios {
		t.Run(sc.name, func(t *testing.T) {
			block := RenderPreflight(sc.checks, false, true)
			if block != sc.want {
				t.Fatalf("block =\n%s\nwant\n%s", block, sc.want)
			}
			if strings.ContainsAny(block, "\u2013\u2014") {
				t.Fatalf("no en or em dash reaches the terminal: %q", block)
			}
		})
	}
}

func TestNoRowOfAnyScenarioWrapsAt80Columns(t *testing.T) {
	for _, sc := range startScenarios {
		for _, l := range strings.Split(RenderPreflight(sc.checks, false, true), "\n") {
			// Commands and snippets are exact and exempt: they are what a person pastes.
			if strings.HasPrefix(l, preflightFixIndent) {
				continue
			}
			if len(l) > 80 {
				t.Fatalf("%s: %d columns: %q", sc.name, len(l), l)
			}
		}
	}
}

// doctorClosing is `leji doctor`'s closing line in each of the four summary branches:
// the counts alone, because doctor launches nothing.
var doctorClosing = []struct {
	name    string
	checks  []Check
	closing string
}{
	{
		// Only this clone's own gaps: the user's registration and the per-clone hook.
		name: "personal only",
		checks: []Check{
			checkRow(CheckCLI, "ok", "1.4.0 (node_modules/.bin/leji)"),
			checkRow(CheckMCP, "missing", "not registered for Claude Code", mcpUserFix),
			checkRow(CheckMCPShared, "ok", "found at the repository root: .mcp.json"),
			checkRow(CheckHook, "missing", "none yet (per clone)", "leji ci --hooks"),
		},
		closing: "  2 fixes for you.",
	},
	{name: "maintainer only", checks: startScenarios[0].checks, closing: "  3 fixes for a maintainer."},
	{name: "mixed", checks: startScenarios[2].checks, closing: "  1 fix for you, 1 for a maintainer."},
	{
		// Nothing owed by anyone.
		name: "complete",
		checks: []Check{
			checkRow(CheckCLI, "ok", "1.4.0 (node_modules/.bin/leji)"),
			checkRow(CheckMCP, "ok", "registered for Claude Code"),
			checkRow(CheckMCPShared, "ok", "found at the repository root: .mcp.json"),
			checkRow(CheckHook, "ok", "runs leji checks before each commit: .git/hooks/pre-commit"),
		},
		closing: "  Setup complete.",
	},
}

func TestRenderPreflightWithLaunchOff(t *testing.T) {
	for _, sc := range doctorClosing {
		t.Run(sc.name, func(t *testing.T) {
			doctor := strings.Split(RenderPreflight(sc.checks, false, false), "\n")
			start := strings.Split(RenderPreflight(sc.checks, false, true), "\n")
			if got := doctor[len(doctor)-1]; got != sc.closing {
				t.Fatalf("closing line %q, want %q", got, sc.closing)
			}
			// Every other line is start's, and start's closing line is this one plus the
			// agent sentence (none when nothing is owed).
			if strings.Join(doctor[:len(doctor)-1], "\n") != strings.Join(start[:len(start)-1], "\n") {
				t.Fatalf("a line above the closing line differs:\n%s", strings.Join(doctor, "\n"))
			}
			want := sc.closing + " The agent starts either way."
			if sc.name == "complete" {
				want = sc.closing
			}
			if got := start[len(start)-1]; got != want {
				t.Fatalf("start's closing line %q, want %q", got, want)
			}
		})
	}
}

func TestRenderPreflightSnippetIsPastedAndCommandCarriesThePrompt(t *testing.T) {
	snippet := RenderPreflight([]Check{
		newSnippetCheck(CheckHook, "missing", "add it yourself; hooks run from /etc/hooks", []string{"#!/bin/sh", "leji ci"}),
	}, false, true)
	if !strings.Contains(snippet, "\n        #!/bin/sh\n        leji ci\n") {
		t.Fatalf("block = %q", snippet)
	}
	// A Check assembled outside this file has no fix kind, and still renders as a command.
	plain := RenderPreflight([]Check{
		{ID: CheckHook, Status: "missing", Detail: "none yet (per clone)", Fix: []string{"leji ci --hooks"}},
	}, false, true)
	if !strings.Contains(plain, "\n        $ leji ci --hooks\n") {
		t.Fatalf("block = %q", plain)
	}
}

func TestRenderPreflightNothingOwedIsOneClosingLine(t *testing.T) {
	block := RenderPreflight([]Check{
		checkRow(CheckCLI, "ok", "1.4.0 (node_modules/.bin/leji)"),
		checkRow(CheckMCP, "skipped", "no coding agent detected"),
	}, false, true)
	lines := strings.Split(block, "\n")
	if lines[len(lines)-1] != "  Setup complete." {
		t.Fatalf("block = %q", block)
	}
}

// --- the color convention -------------------------------------------------------

func TestRenderPreflightColorOffLeavesNotOneEscapeByte(t *testing.T) {
	for _, sc := range startScenarios {
		if strings.Contains(RenderPreflight(sc.checks, false, true), "\x1b") {
			t.Fatalf("%s: an escape reached a plain render", sc.name)
		}
	}
}

func TestRenderPreflightColorOnWrapsTheStatusWordOnly(t *testing.T) {
	block := RenderPreflight([]Check{
		checkRow(CheckCLI, "ok", "1.4.0 (node_modules/.bin/leji)"),
		checkRow(CheckMCP, "missing", "not registered for Claude Code"),
		checkRow(CheckMCPShared, "shared-gap", "not found at the repository root: .mcp.json"),
		checkRow(CheckHook, "n/a", "not a git repository"),
	}, true, true)
	want := strings.Join([]string{
		"Setup for this clone",
		"",
		"  \x1b[32mok\x1b[0m    Leji CLI    1.4.0 (node_modules/.bin/leji)",
		"  \x1b[33myou\x1b[0m   MCP server  not registered for Claude Code",
		"  \x1b[36mteam\x1b[0m  Team MCP    not found at the repository root: .mcp.json",
		"  \x1b[2mn/a\x1b[0m   Git hook    not a git repository",
		"",
		"  1 fix for you, 1 for a maintainer. The agent starts either way.",
	}, "\n")
	if block != want {
		t.Fatalf("block =\n%q\nwant\n%q", block, want)
	}
}

func TestColorDecisionIsATerminalThatHasNotAskedForPlainText(t *testing.T) {
	lookup := func(m map[string]string) func(string) (string, bool) {
		return func(k string) (string, bool) {
			v, ok := m[k]
			return v, ok
		}
	}
	cases := []struct {
		isTTY bool
		env   map[string]string
		want  bool
	}{
		{true, map[string]string{}, true},
		{false, map[string]string{}, false},
		{true, map[string]string{"NO_COLOR": "1"}, false},
		{true, map[string]string{"NO_COLOR": ""}, false},
		{false, map[string]string{"NO_COLOR": ""}, false},
		{true, map[string]string{"TERM": "dumb"}, false},
		{true, map[string]string{"TERM": "xterm-256color"}, true},
		{false, map[string]string{"TERM": "xterm-256color"}, false},
	}
	for _, c := range cases {
		if got := ColorDecision(c.isTTY, lookup(c.env)); got != c.want {
			t.Fatalf("ColorDecision(%v, %v) = %v", c.isTTY, c.env, got)
		}
	}
}

// --- the consented repairs ----------------------------------------------------

func TestOfferPreflightFixesWritesNothingNonInteractively(t *testing.T) {
	dir := preflightGitLayer(t)
	hio, runs, questions := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true, Err: errors.New("exit status 1")}})
	res := runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, hio)
	before := len(*runs)
	OfferPreflightFixes(PreflightOfferOptions{Root: dir, Host: claudeStartHost, Result: res, Runner: []string{"leji"}, Interactive: false}, hio, &strings.Builder{})
	if len(*questions) != 0 || len(*runs) != before {
		t.Fatalf("questions=%v runs=%d", *questions, len(*runs))
	}
	if _, err := os.Stat(filepath.Join(dir, ".git", "hooks", "pre-commit")); !os.IsNotExist(err) {
		t.Fatalf("a non-interactive run wrote the hook")
	}
}

func TestOfferPreflightFixesRegistersThenInstallsInThatOrder(t *testing.T) {
	dir := preflightGitLayer(t)
	hio, runs, questions := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true, Err: errors.New("exit status 1")}, {Started: true}}, "y")
	res := runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, hio)
	OfferPreflightFixes(PreflightOfferOptions{Root: dir, Host: claudeStartHost, Result: res, Runner: []string{"leji"}, Interactive: true}, hio, &strings.Builder{})
	if len(*questions) != 2 || !strings.Contains((*questions)[0], "Register the Leji MCP server for Claude Code") ||
		!strings.Contains((*questions)[1], "Install the pre-commit hook") {
		t.Fatalf("questions = %v", *questions)
	}
	last := (*runs)[len(*runs)-1]
	want := []string{"mcp", "add", "leji", "--scope", "user", "--", "npx", "-y", "@leji-org/mcp"}
	if !reflect.DeepEqual(last.args, want) {
		t.Fatalf("registration = %v", last.args)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git", "hooks", "pre-commit")); err != nil {
		t.Fatalf("the clone hook was not written: %v", err)
	}
}

func TestOfferPreflightFixesNeverOffersASharedGap(t *testing.T) {
	dir := preflightGitLayer(t)
	gitConfigAt(t, dir, "core.hooksPath", ".husky/_")
	hio, _, questions := probeIO(okProbe(), "y")
	res := runFor(t, dir, nil, nil, hio)
	if rowByID(t, res.Checks, CheckHook).Status != "shared-gap" {
		t.Fatalf("checks = %+v", res.Checks)
	}
	OfferPreflightFixes(PreflightOfferOptions{Root: dir, Host: nil, Result: res, Runner: []string{"leji"}, Interactive: true}, hio, &strings.Builder{})
	if len(*questions) != 0 {
		t.Fatalf("a committed hook is a maintainer decision: %v", *questions)
	}
	if _, err := os.Stat(filepath.Join(dir, ".husky", "pre-commit")); !os.IsNotExist(err) {
		t.Fatalf("the shared hook was written")
	}
}

// acceptHookOffer writes the clone's hook under a hooks path holding control characters,
// the offer accepted: what the run prints, and each line it hands to the IO's line
// printer when withPrinter gives it one.
func acceptHookOffer(t *testing.T, withPrinter bool) (string, []string, string) {
	t.Helper()
	hooks := ".git/git\u001b[31mhooks\u007f\u009b"
	dir := preflightGitLayer(t)
	gitConfigAt(t, dir, "core.hooksPath", hooks)
	hio, _, _ := probeIO(okProbe(), "y")
	var printed []string
	if withPrinter {
		hio.PrintLine = func(_ io.Writer, line string) { printed = append(printed, line) }
	}
	res := runFor(t, dir, nil, nil, hio)
	out := &strings.Builder{}
	OfferPreflightFixes(PreflightOfferOptions{Root: dir, Host: nil, Result: res, Runner: []string{"leji"}, Interactive: true}, hio, out)
	if _, err := os.Stat(filepath.Join(dir, hooks, "pre-commit")); err != nil {
		t.Fatalf("the clone hook was not written: %v", err)
	}
	return out.String(), printed, hooks
}

func TestTheHookLineAHooksPathHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	// The library hands the line to the caller's printer, which escapes it, and prints
	// nothing of it itself.
	out, printed, hooks := acceptHookOffer(t, true)
	line := "Wrote " + hooks + "/pre-commit; it runs before every commit in this clone."
	if !reflect.DeepEqual(printed, []string{line}) || out != "" {
		t.Fatalf("printed %q, out %q", printed, out)
	}
	// Without a printer the line is printed as it is.
	if out, _, _ := acceptHookOffer(t, false); out != line+"\n" {
		t.Fatalf("out %q", out)
	}
}

func TestTheLibrarysSetupBlockIsUnchangedRenderPreflightReturnsADetailAsItIs(t *testing.T) {
	dir := preflightGitLayer(t)
	gitConfigAt(t, dir, "core.hooksPath", "git\u001b[31mhooks\u007f\u009b")
	hio, _, _ := probeIO(okProbe())
	text := RenderPreflight(runFor(t, dir, nil, nil, hio).Checks, false, true)
	if !strings.Contains(text, "no leji block in git\u001b[31mhooks\u007f\u009b/pre-commit") {
		t.Fatalf("%q", text)
	}
}

func TestOfferPreflightFixesDeclinesCleanly(t *testing.T) {
	dir := preflightGitLayer(t)
	hio, _, questions := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true, Err: errors.New("exit status 1")}}, "n")
	res := runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, hio)
	OfferPreflightFixes(PreflightOfferOptions{Root: dir, Host: claudeStartHost, Result: res, Runner: []string{"leji"}, Interactive: true}, hio, &strings.Builder{})
	if len(*questions) != 2 {
		t.Fatalf("questions = %v", *questions)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git", "hooks", "pre-commit")); !os.IsNotExist(err) {
		t.Fatalf("a declined offer wrote the hook")
	}
}

func TestSecondRunOfAnAllOkCloneOffersNothing(t *testing.T) {
	dir := preflightGitLayer(t)
	writeAt(t, dir, "package.json", `{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}`+"\n")
	writeAt(t, dir, ".mcp.json", `{"mcpServers":{}}`+"\n")
	installNodeBin(t, dir)
	if _, err := EnsureLocalHook(dir, []string{"npx", "--no-install", "@leji-org/leji"}); err != nil {
		t.Fatalf("ensure: %v", err)
	}
	hio, _, questions := probeIO([]LaunchResult{{Started: true, Stdout: "1.4.0\n"}, {Started: true}}, "y")
	res := runFor(t, dir, claudeStartHost, []detect.DetectedHost{claudeHost}, hio)
	for _, c := range res.Checks {
		if c.Status != "ok" {
			t.Fatalf("checks = %+v", res.Checks)
		}
	}
	if !res.Ready {
		t.Fatalf("ready = false")
	}
	OfferPreflightFixes(PreflightOfferOptions{Root: dir, Host: claudeStartHost, Result: res, Runner: []string{"leji"}, Interactive: true}, hio, &strings.Builder{})
	if len(*questions) != 0 {
		t.Fatalf("questions = %v", *questions)
	}
}

// --- the capture bounds, against a real child ---------------------------------
// The probe's two guarantees are about THIS process: nothing of its environment
// reaches the child, and nothing the child prints can grow past the cap or outlast
// the deadline. Both are exercised against real programs, not fakes.

// captureStub writes an executable /bin/sh script and returns its path.
func captureStub(t *testing.T, dir, name, body string) string {
	t.Helper()
	abs := filepath.Join(dir, name)
	if err := os.WriteFile(abs, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatalf("write stub: %v", err)
	}
	return abs
}

const captureCanaryVar = "LEJI_PROBE_CANARY"

// The deadline a run that must NOT reach it is given: generous enough that a loaded
// runner cannot trip it, so finishing early can only mean the cap cut the child off.
const overflowTimeoutMs = 30000

// The bound a terminated run has to finish inside: far below the deadline above, and
// far above anything scheduling delay on a busy machine can add. What it proves is
// which mechanism ended the run, not how fast the machine is.
const promptWithin = 15 * time.Second

// How long a stub holds stdout open after it has said its piece: longer than every
// deadline in this file, so a run that ended early ended because leji ended it and not
// because the child happened to exit.
const stubHold = "sleep 60"

func TestCaptureReplacesTheEnvironmentRatherThanExtendingIt(t *testing.T) {
	dir := t.TempDir()
	stub := captureStub(t, dir, "echo-canary", `printf '%s' "${`+captureCanaryVar+`:-}"`)
	t.Setenv(captureCanaryVar, "leaked")

	// The parent has it; the probe's environment does not, because Env replaces.
	res := captureRun(stub, nil, dir, RunOptions{
		Capture: true, TimeoutMs: 10000, MaxBytes: 4096, Env: map[string]string{"PATH": "/usr/bin:/bin"},
	}, probeWaitDelay)
	if !res.Started || res.Err != nil {
		t.Fatalf("res = %+v", res)
	}
	if res.Stdout != "" {
		t.Fatalf("the parent's %s reached the probe: %q", captureCanaryVar, res.Stdout)
	}
	// The positive control: what the caller names IS present, so the empty result
	// above is replacement rather than a stub that cannot see any environment.
	kept := captureRun(stub, nil, dir, RunOptions{
		Capture: true, TimeoutMs: 10000, MaxBytes: 4096,
		Env: map[string]string{"PATH": "/usr/bin:/bin", captureCanaryVar: "named"},
	}, probeWaitDelay)
	if kept.Stdout != "named" {
		t.Fatalf("a named variable did not reach the probe: %+v", kept)
	}
}

func TestCaptureKillsAChildThatStreamsPastTheCap(t *testing.T) {
	dir := t.TempDir()
	// 1 MiB in 1 KiB writes, far past the cap, then a slow tail: a run that did not
	// kill the child at the cap would still be waiting when the deadline arrives.
	stub := captureStub(t, dir, "flood", "i=0\nwhile [ $i -lt 1024 ]; do printf '%1024s' ''; i=$((i+1)); done\nexec "+stubHold)
	started := time.Now()
	res := captureRun(stub, nil, dir, RunOptions{Capture: true, TimeoutMs: overflowTimeoutMs, MaxBytes: 4096}, probeWaitDelay)
	elapsed := time.Since(started)
	if !res.Started || res.Err == nil || res.Err.Error() != "probe output exceeded the cap" {
		t.Fatalf("res = %+v", res)
	}
	if len(res.Stdout) > 4096 {
		t.Fatalf("held %d bytes, more than the cap", len(res.Stdout))
	}
	if elapsed >= promptWithin {
		t.Fatalf("the cap did not cut the child off: %s, against a %dms deadline", elapsed, overflowTimeoutMs)
	}
}

func TestCaptureEndsASparseOverflowPromptly(t *testing.T) {
	// One byte past the cap, then a child that holds stdout open and does nothing. The
	// overflow has to be decided from that single byte, not from a full buffer or from
	// EOF, or the run would sit until the deadline.
	dir := t.TempDir()
	const cap = 64
	stub := captureStub(t, dir, "trickle", "printf '%"+strconv.Itoa(cap+1)+"s' ''\nexec "+stubHold)
	started := time.Now()
	res := captureRun(stub, nil, dir, RunOptions{Capture: true, TimeoutMs: overflowTimeoutMs, MaxBytes: cap}, probeWaitDelay)
	elapsed := time.Since(started)
	if !res.Started || res.Err == nil || res.Err.Error() != "probe output exceeded the cap" {
		t.Fatalf("res = %+v", res)
	}
	if elapsed >= promptWithin {
		t.Fatalf("a sparse overflow waited for the deadline: %s, against a %dms deadline", elapsed, overflowTimeoutMs)
	}
}

func TestCaptureCapBoundary(t *testing.T) {
	dir := t.TempDir()
	const cap = 64
	for _, tc := range []struct {
		name   string
		size   int
		capped bool
	}{
		{"below the cap", cap - 1, false},
		{"exactly the cap", cap, false},
		{"one past the cap", cap + 1, true},
	} {
		stub := captureStub(t, dir, "size-"+tc.name[:5]+strconv.Itoa(tc.size),
			"printf '%"+strconv.Itoa(tc.size)+"s' ''")
		res := captureRun(stub, nil, dir, RunOptions{Capture: true, TimeoutMs: 10000, MaxBytes: cap}, probeWaitDelay)
		gotCapped := res.Err != nil && res.Err.Error() == "probe output exceeded the cap"
		if gotCapped != tc.capped {
			t.Fatalf("%s (%d bytes): capped = %v, want %v (res %+v)", tc.name, tc.size, gotCapped, tc.capped, res)
		}
		if !tc.capped && len(res.Stdout) != tc.size {
			t.Fatalf("%s: held %d bytes, want %d", tc.name, len(res.Stdout), tc.size)
		}
	}
}

func TestCaptureTimesOutAChildThatNeverFinishes(t *testing.T) {
	dir := t.TempDir()
	stub := captureStub(t, dir, "hang", "exec "+stubHold)
	started := time.Now()
	res := captureRun(stub, nil, dir, RunOptions{Capture: true, TimeoutMs: 500, MaxBytes: 4096}, probeWaitDelay)
	elapsed := time.Since(started)
	if !res.Started || res.Err == nil {
		t.Fatalf("res = %+v", res)
	}
	// Here the deadline IS the mechanism under test; the bound only has to separate it
	// from the child's own 60s, with room for a loaded runner.
	if elapsed >= promptWithin {
		t.Fatalf("the timeout did not end the run (%s)", elapsed)
	}
}

// --- a probe that leaves a process holding its stdout -------------------------
// The run's result is the direct child's own exit. Once it has exited, the capture
// reads on for a short grace and then lets go of the pipe, whatever still holds the
// other end; a bound while the child runs ends it with no grace at all.

// holder is the process a probe leaves behind: it writes a newline a second to the
// stdout it inherited. It ignores SIGPIPE, so the first write after leji has let go of
// the pipe fails, creates <stub>.released beside the stub and ends it, which lets a test
// see the release without a process id. The first write comes a second in, past the
// grace, so a healthy run captures none of it, and after 30 turns it gives up, so a
// capture that never lets go fails an assertion instead of leaving it behind.
const holder = `( trap '' PIPE; i=0; while [ $i -lt 30 ] && /bin/sleep 1; do echo 2>/dev/null || { : > "$0.released"; exit 0; }; i=$((i+1)); done ) &`

// holderStub is a stub that runs body, starts the holder, and ends with tail.
func holderStub(t *testing.T, dir, name, body, tail string) string {
	t.Helper()
	return captureStub(t, dir, name, body+"\n"+holder+"\n"+tail)
}

// pipeReleased reports whether the holder saw the pipe released within promptWithin.
func pipeReleased(stub string) bool {
	until := time.Now().Add(promptWithin)
	for time.Now().Before(until) {
		if _, err := os.Stat(stub + ".released"); err == nil {
			return true
		}
		time.Sleep(50 * time.Millisecond)
	}
	return false
}

// longGrace is far longer than every other time in these tests, so that what ends a run
// inside it can only be the deadline or the cap, never the grace.
const longGrace = 20 * time.Second

func TestCaptureAProbeThatLeavesAHolderReturnsItsOwnExit(t *testing.T) {
	dir := t.TempDir()
	stub := holderStub(t, dir, "holder", "echo 1.4.0", "exit 0")
	started := time.Now()
	res := captureRun(stub, nil, dir, RunOptions{Capture: true, TimeoutMs: overflowTimeoutMs, MaxBytes: 4096}, probeWaitDelay)
	elapsed := time.Since(started)
	if !res.Started || res.Err != nil || strings.Split(res.Stdout, "\n")[0] != "1.4.0" {
		t.Fatalf("res = %+v", res)
	}
	if elapsed >= promptWithin {
		t.Fatalf("the run waited on the holder: %s", elapsed)
	}
	if !pipeReleased(stub) {
		t.Fatalf("the run never let go of the pipe")
	}
}

func TestCaptureAFailingProbeThatLeavesAHolderIsItsExit(t *testing.T) {
	dir := t.TempDir()
	stub := holderStub(t, dir, "holder", "echo 1.4.0", "exit 3")
	started := time.Now()
	res := captureRun(stub, nil, dir, RunOptions{Capture: true, TimeoutMs: overflowTimeoutMs, MaxBytes: 4096}, probeWaitDelay)
	elapsed := time.Since(started)
	var exitErr *exec.ExitError
	if !res.Started || !errors.As(res.Err, &exitErr) || exitErr.ExitCode() != 3 {
		t.Fatalf("res = %+v", res)
	}
	if elapsed >= promptWithin {
		t.Fatalf("the run waited on the holder: %s", elapsed)
	}
}

func TestCaptureADeadlineInsideTheGraceEndsTheReading(t *testing.T) {
	// The child exits at once and the holder keeps the pipe; the deadline then falls
	// inside the grace. It ends the reading there, and the result is still the exit.
	dir := t.TempDir()
	stub := holderStub(t, dir, "holder", "echo 1.4.0", "exit 0")
	started := time.Now()
	res := captureRun(stub, nil, dir, RunOptions{Capture: true, TimeoutMs: 2000, MaxBytes: 4096}, longGrace)
	elapsed := time.Since(started)
	if !res.Started || res.Err != nil || strings.Split(res.Stdout, "\n")[0] != "1.4.0" {
		t.Fatalf("the deadline made the answer a failure: %+v", res)
	}
	if elapsed >= promptWithin {
		t.Fatalf("the grace outlasted the deadline: %s", elapsed)
	}
}

func TestCaptureBytesPastTheCapInsideTheGraceAreTheCapFailure(t *testing.T) {
	// The child exits at once; a second later what it left behind writes past the cap.
	dir := t.TempDir()
	const cap = 64
	stub := captureStub(t, dir, "late-flood", "echo 1.4.0\n( /bin/sleep 1; printf '%"+strconv.Itoa(cap*2)+"s' '' ) &\nexit 0")
	started := time.Now()
	res := captureRun(stub, nil, dir, RunOptions{Capture: true, TimeoutMs: overflowTimeoutMs, MaxBytes: cap}, longGrace)
	elapsed := time.Since(started)
	if !res.Started || res.Err != errProbeCapped {
		t.Fatalf("res = %+v", res)
	}
	if elapsed >= promptWithin {
		t.Fatalf("the cap was not checked inside the grace: %s", elapsed)
	}
}

func TestCaptureABoundWithAHolderOnThePipeReturnsAtTheBound(t *testing.T) {
	// The child itself hangs, so the deadline ends it, and no grace follows a bound:
	// the pipe is let go at once although the holder still has it.
	dir := t.TempDir()
	stub := holderStub(t, dir, "holder", ":", "exec /bin/sleep 60")
	started := time.Now()
	res := captureRun(stub, nil, dir, RunOptions{Capture: true, TimeoutMs: 500, MaxBytes: 4096}, probeWaitDelay)
	elapsed := time.Since(started)
	var exitErr *exec.ExitError
	if !res.Started || !errors.As(res.Err, &exitErr) || exitErr.ExitCode() != -1 {
		t.Fatalf("want the deadline's kill, got %+v", res)
	}
	if elapsed >= promptWithin {
		t.Fatalf("the deadline did not hold: %s, against a 500ms deadline", elapsed)
	}
	if !pipeReleased(stub) {
		t.Fatalf("the run never let go of the pipe")
	}
}

func TestCLIRowForAShimThatLeavesAHolderIsItsOwnExit(t *testing.T) {
	for _, tc := range []struct {
		exit   int
		status string
		detail string
	}{
		{0, "ok", "1.4.0 (node_modules/.bin/leji)"},
		{3, "missing", "node_modules/.bin/leji reported no version here"},
	} {
		dir := preflightGitLayer(t)
		writeAt(t, dir, "package.json", `{"name":"app","devDependencies":{"@leji-org/leji":"^1"}}`+"\n")
		writeAt(t, dir, "package-lock.json", `{"lockfileVersion":3}`+"\n")
		shim := installNodeBin(t, dir)
		body := "#!/bin/sh\necho 1.4.0\n" + holder + "\nexit " + strconv.Itoa(tc.exit) + "\n"
		if err := os.WriteFile(shim, []byte(body), 0o755); err != nil {
			t.Fatalf("write shim: %v", err)
		}
		row := rowByID(t, runFor(t, dir, nil, nil, DefaultHandoffIO(strings.NewReader(""), io.Discard)).Checks, CheckCLI)
		if row.Status != tc.status || row.Detail != tc.detail || (tc.exit == 0 && row.Fix != nil) {
			t.Fatalf("exit %d: row = %+v", tc.exit, row)
		}
	}
}

// --- the quiet run's deadline, against a real child ---------------------------
// A registration query is read for its exit alone, so nothing it prints is held, and
// what ends it at the deadline is told apart from every other failure.

// hangStub records its pid, ignores SIGTERM, and becomes a sleep that ends by itself.
const hangStub = `echo $$ > "$0.pid"
trap '' TERM
exec /bin/sleep 60`

// leftRunning reports whether the process a stub recorded in `<stub>.pid` is still there.
func leftRunning(stub string) bool {
	pid, err := os.ReadFile(stub + ".pid")
	if err != nil {
		return false
	}
	return exec.Command("/bin/kill", "-0", strings.TrimSpace(string(pid))).Run() == nil
}

func quietRun(bin, dir string, timeoutMs int) LaunchResult {
	return DefaultHandoffIO(strings.NewReader(""), io.Discard).Run(bin, nil, dir, RunOptions{Quiet: true, TimeoutMs: timeoutMs})
}

func TestQuietRunReturnsTheExitOfAChildThatAnsweredAndTellsItsDeadlineFromEveryOtherFailure(t *testing.T) {
	dir := t.TempDir()
	if res := quietRun(captureStub(t, dir, "ok", "exit 0"), dir, overflowTimeoutMs); res != (LaunchResult{Started: true}) {
		t.Fatalf("ok = %+v", res)
	}
	var exitErr *exec.ExitError
	res := quietRun(captureStub(t, dir, "failing", "exit 3"), dir, overflowTimeoutMs)
	if !res.Started || res.TimedOut || !errors.As(res.Err, &exitErr) || exitErr.ExitCode() != 3 {
		t.Fatalf("failing = %+v", res)
	}
	if res := quietRun(filepath.Join(dir, "absent"), dir, overflowTimeoutMs); res.Started || res.TimedOut || res.Err == nil {
		t.Fatalf("absent = %+v", res)
	}
	// Ended by the same signal the deadline uses, before the deadline.
	res = quietRun(captureStub(t, dir, "killed", "kill -KILL $$"), dir, overflowTimeoutMs)
	if !res.Started || res.TimedOut || !errors.As(res.Err, &exitErr) || exitErr.ExitCode() != -1 {
		t.Fatalf("killed = %+v", res)
	}

	hung := captureStub(t, dir, "hung", hangStub)
	started := time.Now()
	res = quietRun(hung, dir, 1000)
	elapsed := time.Since(started)
	if !res.Started || !res.TimedOut || res.Err == nil {
		t.Fatalf("hung = %+v", res)
	}
	if elapsed >= promptWithin {
		t.Fatalf("the deadline did not hold: %s", elapsed)
	}
	if leftRunning(hung) {
		t.Fatal("the child was left running")
	}
}

func TestQuietRunHoldsNothingAChildPrintsAndGivesItTheWholeEnvironment(t *testing.T) {
	dir := t.TempDir()
	flood := captureStub(t, dir, "flood", "i=0\nwhile [ $i -lt 1024 ]; do printf '%1024s' ''; i=$((i+1)); done\nexit 0")
	if res := quietRun(flood, dir, overflowTimeoutMs); res != (LaunchResult{Started: true}) {
		t.Fatalf("flood = %+v", res)
	}
	// A host finds its configuration through HOME.
	home := t.TempDir()
	t.Setenv("HOME", home)
	needsHome := captureStub(t, dir, "needs-home", `[ -f "$HOME/registered" ]`)
	if res := quietRun(needsHome, dir, overflowTimeoutMs); !res.Started || res.Err == nil {
		t.Fatalf("needs-home = %+v", res)
	}
	writeAt(t, home, "registered", "")
	if res := quietRun(needsHome, dir, overflowTimeoutMs); res != (LaunchResult{Started: true}) {
		t.Fatalf("needs-home = %+v", res)
	}
}

// quietRunChild names how TestQuietRunChild ends: an exit code, or "outlive".
const quietRunChild = "LEJI_QUIET_RUN_TEST_CHILD"

// TestQuietRunChild is the child of the test below: this test binary, started again to
// run it alone. Outside one it returns at once.
func TestQuietRunChild(t *testing.T) {
	how, ok := os.LookupEnv(quietRunChild)
	if !ok {
		return
	}
	if how == "outlive" {
		time.Sleep(45 * time.Second)
		os.Exit(0)
	}
	code, err := strconv.Atoi(how)
	if err != nil {
		t.Fatal(err)
	}
	os.Exit(code)
}

func TestQuietRunOfANativeChildKeepsItsExitAndTheDeadlineEndsOneThatOutlivesIt(t *testing.T) {
	// This binary is the child, so this runs on every platform.
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	child := func(how string, timeoutMs int) LaunchResult {
		t.Setenv(quietRunChild, how)
		return DefaultHandoffIO(strings.NewReader(""), io.Discard).Run(self, []string{"-test.run=^TestQuietRunChild$"}, "", RunOptions{Quiet: true, TimeoutMs: timeoutMs})
	}
	if res := child("0", overflowTimeoutMs); res != (LaunchResult{Started: true}) {
		t.Fatalf("exit 0 = %+v", res)
	}
	var exitErr *exec.ExitError
	if res := child("3", overflowTimeoutMs); !res.Started || res.TimedOut || !errors.As(res.Err, &exitErr) || exitErr.ExitCode() != 3 {
		t.Fatalf("exit 3 = %+v", res)
	}
	started := time.Now()
	res := child("outlive", 1000)
	elapsed := time.Since(started)
	if !res.Started || !res.TimedOut || res.Err == nil {
		t.Fatalf("outlive = %+v", res)
	}
	if elapsed >= promptWithin {
		t.Fatalf("the deadline did not hold: %s", elapsed)
	}
}

func TestAKillEndedAChildOnlyWhenItsSignalIsTheKills(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a child has no signal on Windows")
	}
	for body, want := range map[string]bool{
		"kill -KILL $$": true,
		"kill -TERM $$": false,
		"exit 0":        false,
		"exit 3":        false,
	} {
		cmd := exec.Command("/bin/sh", "-c", body)
		_ = cmd.Run()
		if got := endedByKill(cmd.ProcessState); got != want {
			t.Errorf("%s: endedByKill = %v, want %v", body, got, want)
		}
	}
}

// shortDeadlineIO is the real IO with the registration query's deadline shortened, so a
// test does not wait for the real one. A question is answered with the first choice.
func shortDeadlineIO() *HandoffIO {
	hio := DefaultHandoffIO(strings.NewReader(""), io.Discard)
	hio.ReadLine = func(_, _ string) string { return "1" }
	run := hio.Run
	hio.Run = func(bin string, args []string, cwd string, opts RunOptions) LaunchResult {
		if !opts.Capture {
			opts.TimeoutMs = 500
		}
		return run(bin, args, cwd, opts)
	}
	return hio
}

func TestAHostThatNeverAnswersHoldsUpNeitherTheReportNorTheOffer(t *testing.T) {
	dir := preflightGitLayer(t)
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skipf("git not available: %v", err)
	}
	bin := t.TempDir()
	if err := os.Symlink(git, filepath.Join(bin, "git")); err != nil {
		t.Fatal(err)
	}
	claude, codex := captureStub(t, bin, "claude", hangStub), captureStub(t, bin, "codex", hangStub)
	t.Setenv("PATH", bin)
	t.Setenv("HOME", t.TempDir())
	started := time.Now()
	for _, c := range []struct {
		detected []detect.DetectedHost
		detail   string
		asked    []string
	}{
		{[]detect.DetectedHost{claudeHost}, claudeSilent, []string{claude}},
		{twoHosts, bothSilent, []string{claude, codex}},
	} {
		hio := shortDeadlineIO()
		host, err := ResolveStartHost(c.detected, "", false, hio, io.Discard)
		if err != nil {
			t.Fatal(err)
		}
		res := runFor(t, dir, host, c.detected, hio)
		if res.Ready {
			t.Fatal("ready = true")
		}
		// The row, and right after it the next row: no fix line under it.
		block := RenderPreflight(res.Checks, false, false)
		if !regexp.MustCompile(`\n  you   MCP server  ` + c.detail + `\n  \S+ +Team MCP`).MatchString(block) {
			t.Fatalf("block:\n%s", block)
		}
		for _, stub := range c.asked {
			if leftRunning(stub) {
				t.Fatalf("%s was left running", stub)
			}
		}
		// The offer asks the one host picked.
		out := &bytes.Buffer{}
		OfferMcpInstall(McpOfferOptions{Root: dir, Detected: c.detected, Interactive: true}, hio, out)
		if lines := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n"); lines[len(lines)-1] != claudeSilent {
			t.Fatalf("out = %q", out)
		}
		if leftRunning(claude) {
			t.Fatal("claude was left running")
		}
	}
	if elapsed := time.Since(started); elapsed >= promptWithin {
		t.Fatalf("the hosts held the run: %s", elapsed)
	}
}
