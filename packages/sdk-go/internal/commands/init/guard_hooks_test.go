package initcmd

// Mirrors packages/sdk/test/units.test.ts ("ci: provider inference from the
// origin remote", "ci --hooks: managed pre-commit hook is created, idempotent,
// and never clobbers") and packages/sdk/test/onboarding.test.ts ("approval
// guard: installs idempotently and preserves existing settings", "approval
// guard: blocks until written and printed, inert after onboarding").

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/leji-org/leji/packages/sdk-go/internal/ecosystem"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestCiProviderInferenceFromOriginRemote(t *testing.T) {
	cases := []struct {
		url  string
		want string
	}{
		{"git@github.com:acme/app.git", "github"},
		{"git@gitlab.com:acme/app.git", "gitlab"},
		{"https://gitlab.example.co/acme/app.git", "gitlab"},
		{"https://dev.azure.com/acme/app/_git/app", "azure"},
		{"https://bitbucket.org/acme/app.git", ""},
		{"", ""},
	}
	for _, c := range cases {
		if got := CiProviderFromRemote(c.url); got != c.want {
			t.Fatalf("CiProviderFromRemote(%q) = %q, want %q", c.url, got, c.want)
		}
	}
}

func TestEnsureLocalHookCreatedIdempotentNeverClobbers(t *testing.T) {
	dir := gitInitRepo(t)
	first, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if first.Action != "created" {
		t.Fatalf("first action = %q, want created", first.Action)
	}
	second, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if second.Action != "unchanged" {
		t.Fatalf("second action = %q, want unchanged", second.Action)
	}
	hookPath := filepath.Join(dir, ".git", "hooks", "pre-commit")
	info, err := os.Stat(hookPath)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
		t.Fatal("hook is not executable")
	}
	if got := readFile(t, hookPath); got != golden(t, "hook-fallback.sh") {
		t.Fatalf("the created hook runs the plain `leji` on PATH:\n%s", got)
	}
	// A hook somebody else wrote keeps every line of its own: the gates go in as one
	// marked block after its #! line, and nothing else is rewritten.
	if err := os.WriteFile(hookPath, []byte("#!/bin/sh\necho custom hook\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	third, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if third.Action != "updated" || third.Managed != "block" {
		t.Fatalf("third = %q/%q, want updated/block", third.Action, third.Managed)
	}
	if got := readFile(t, hookPath); got != "#!/bin/sh\n"+golden(t, "husky-fallback.sh")+"\necho custom hook\n" {
		t.Fatalf("merged bytes:\n%s", got)
	}
	if fourth, _ := EnsureLocalHook(dir, nil); fourth.Action != "unchanged" {
		t.Fatalf("fourth = %q, want unchanged (a merged hook is a fixed point)", fourth.Action)
	}
}

func TestEnsureLocalHookRequiresGitRepo(t *testing.T) {
	dir := t.TempDir()
	if _, err := EnsureLocalHook(dir, nil); err == nil ||
		err.Error() != "not a git repository; hooks need one" {
		t.Fatalf("expected the no-git error, got %v", err)
	}
}

// writeFile and readFile are the two file helpers these tests plant and assert with.
func writeFile(t *testing.T, abs, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, abs string) string {
	t.Helper()
	data, err := os.ReadFile(abs)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func gitInitRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if out, err := exec.Command("git", "-C", dir, "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	return dir
}

func setHooksPath(t *testing.T, dir, value string) {
	t.Helper()
	if out, err := exec.Command("git", "-C", dir, "config", "core.hooksPath", value).CombinedOutput(); err != nil {
		t.Fatalf("git config core.hooksPath: %v: %s", err, out)
	}
}

// Mirrors units.test.ts "ci --hooks: husky (.husky/_) merges a managed block ...".
func TestEnsureLocalHookHuskyMergesManagedBlock(t *testing.T) {
	dir := gitInitRepo(t)
	setHooksPath(t, dir, ".husky/_")
	huskyPre := filepath.Join(dir, ".husky", "pre-commit")
	if err := os.MkdirAll(filepath.Dir(huskyPre), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(huskyPre, []byte("#!/bin/sh\nnpm test\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	r, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if r.Path != ".husky/pre-commit" {
		t.Fatalf("path = %q, want .husky/pre-commit", r.Path)
	}
	if r.Action != "updated" || r.Managed != "block" {
		t.Fatalf("action/managed = %q/%q, want updated/block", r.Action, r.Managed)
	}
	got, _ := os.ReadFile(huskyPre)
	if !strings.Contains(string(got), "npm test") {
		t.Fatal("existing husky content was touched")
	}
	if !strings.Contains(string(got), huskyMarkerStart) {
		t.Fatal("managed block not merged")
	}
	if _, err := os.Stat(filepath.Join(dir, ".git", "hooks", "pre-commit")); err == nil {
		t.Fatal(".git/hooks/pre-commit should not be written")
	}
	again, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if again.Action != "unchanged" {
		t.Fatalf("rerun action = %q, want unchanged", again.Action)
	}
}

// Mirrors units.test.ts "ci --hooks: husky repo without .husky/pre-commit ...".
func TestEnsureLocalHookHuskyCreatesFileWhenAbsent(t *testing.T) {
	dir := gitInitRepo(t)
	setHooksPath(t, dir, ".husky/_")
	r, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if r.Action != "created" || r.Managed != "block" {
		t.Fatalf("action/managed = %q/%q, want created/block", r.Action, r.Managed)
	}
	huskyPre := filepath.Join(dir, ".husky", "pre-commit")
	body, _ := os.ReadFile(huskyPre)
	if !strings.HasPrefix(string(body), "#!/bin/sh\n") {
		t.Fatal("husky hook missing shebang")
	}
	info, err := os.Stat(huskyPre)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
		t.Fatal("husky hook is not executable")
	}
	if _, err := os.Stat(filepath.Join(dir, ".git", "hooks", "pre-commit")); err == nil {
		t.Fatal(".git/hooks/pre-commit should not be written")
	}
}

// Mirrors units.test.ts "ci --hooks: direct .husky (v8) hook is executable and
// mode-corrected on rerun".
func TestEnsureLocalHookDirectHuskyV8ModeCorrection(t *testing.T) {
	skipWithoutPosixModes(t)
	dir := gitInitRepo(t)
	setHooksPath(t, dir, ".husky")
	first, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if first.Action != "created" || first.Path != ".husky/pre-commit" || first.Managed != "block" {
		t.Fatalf("first = %q/%q/%q, want created/.husky/pre-commit/block", first.Action, first.Path, first.Managed)
	}
	huskyPre := filepath.Join(dir, ".husky", "pre-commit")
	if info, _ := os.Stat(huskyPre); info.Mode()&0o111 == 0 {
		t.Fatal("created hook is not executable")
	}
	second, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if second.Action != "unchanged" {
		t.Fatalf("second action = %q, want unchanged", second.Action)
	}
	if err := os.Chmod(huskyPre, 0o644); err != nil {
		t.Fatal(err)
	}
	third, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if third.Action != "updated" {
		t.Fatalf("third action = %q, want updated (mode-only correction)", third.Action)
	}
	if info, _ := os.Stat(huskyPre); info.Mode()&0o111 == 0 {
		t.Fatal("hook was not re-made executable")
	}
}

// Mirrors units.test.ts "ci: a pnpm repository gets pnpm, never `npm ci`, and an
// unlocked one falls back": the generated job installs with the manager the
// repository actually uses, and declaring without a lockfile is not enough.
func TestCiJobFollowsTheRepositoryManager(t *testing.T) {
	declared := `{"devDependencies":{"@leji-org/leji":"^1.3.0"}}`

	pnpmDir := gitInitRepo(t)
	writeFile(t, filepath.Join(pnpmDir, "package.json"), declared)
	writeFile(t, filepath.Join(pnpmDir, "pnpm-lock.yaml"), "lockfileVersion: 9\n")
	if _, err := EnsureCiWorkflow(pnpmDir, "github", nil); err != nil {
		t.Fatalf("ci: %v", err)
	}
	wf := readFile(t, filepath.Join(pnpmDir, CIWorkflowPath))
	if strings.Contains(wf, "npm ci") {
		t.Fatalf("no npm ci in a pnpm repository:\n%s", wf)
	}
	if !strings.Contains(wf, "- run: corepack enable && pnpm install --frozen-lockfile") ||
		!strings.Contains(wf, "- run: pnpm exec leji validate") {
		t.Fatalf("expected the pnpm job:\n%s", wf)
	}
	if strings.Contains(wf, "npx -y @leji-org/leji@1") {
		t.Fatalf("declared + locked is never the fallback:\n%s", wf)
	}

	// Declared with no lockfile at all: nothing to install from, so the job that
	// needs no manifest is the honest one.
	unlocked := gitInitRepo(t)
	writeFile(t, filepath.Join(unlocked, "package.json"), declared)
	if _, err := EnsureCiWorkflow(unlocked, "github", nil); err != nil {
		t.Fatalf("ci: %v", err)
	}
	if fb := readFile(t, filepath.Join(unlocked, CIWorkflowPath)); !strings.Contains(fb, "npx -y @leji-org/leji@1 validate") {
		t.Fatalf("expected the pinned npx fallback:\n%s", fb)
	}
}

// The declaration rules, reached only through the detector: the direct
// package.json read this port used to carry is gone, and the eligibility path is
// the only way in.
func TestNodeDeclarationThroughTheDetector(t *testing.T) {
	declared := func(pkg string) bool {
		dir := t.TempDir()
		writeFile(t, filepath.Join(dir, "package.json"), pkg)
		writeFile(t, filepath.Join(dir, "package-lock.json"), "")
		report := ecosystem.Detect(dir)
		if report.Selected == nil {
			t.Fatalf("expected a selected manager for %q", pkg)
		}
		return report.Selected.DirectDeclared
	}
	if declared("{}") {
		t.Fatal("an empty manifest declares nothing")
	}
	if !declared(`{"devDependencies":{"@leji-org/leji":"^1.3.0"}}`) {
		t.Fatal("devDependencies entry should declare the dep")
	}
	if !declared("\ufeff" + `{"dependencies":{"@leji-org/leji":"1.3.0"}}`) {
		t.Fatal("a BOM-prefixed manifest should still declare the dep")
	}
	if declared(`{"dependencies":["@leji-org/leji"]}`) {
		t.Fatal("an array dependencies field is treated as absent")
	}
	// Unparseable, and a non-finite JSON constant: unreadable, never "not declared".
	for _, bad := range []string{"{ not json", `{"dependencies":{"@leji-org/leji":NaN}}`} {
		dir := t.TempDir()
		writeFile(t, filepath.Join(dir, "package.json"), bad)
		writeFile(t, filepath.Join(dir, "package-lock.json"), "")
		if r := ecosystem.Detect(dir); r.Reason == nil || *r.Reason != "unreadable-manifest" {
			t.Fatalf("%q should be unreadable-manifest", bad)
		}
	}
}

// Mirrors units.test.ts "ci --hooks: a byte-current .git/hooks/pre-commit that lost
// its exec bit is mode-corrected".
func TestEnsureLocalHookStandaloneModeCorrection(t *testing.T) {
	skipWithoutPosixModes(t)
	dir := gitInitRepo(t)
	first, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if first.Action != "created" {
		t.Fatalf("first action = %q, want created", first.Action)
	}
	hookPath := filepath.Join(dir, ".git", "hooks", "pre-commit")
	if info, _ := os.Stat(hookPath); info.Mode()&0o111 == 0 {
		t.Fatal("created hook is not executable")
	}
	if second, _ := EnsureLocalHook(dir, nil); second.Action != "unchanged" {
		t.Fatalf("second action = %q, want unchanged", second.Action)
	}
	if err := os.Chmod(hookPath, 0o644); err != nil {
		t.Fatal(err)
	}
	third, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if third.Action != "updated" {
		t.Fatalf("third action = %q, want updated (mode-only correction)", third.Action)
	}
	if info, _ := os.Stat(hookPath); info.Mode()&0o111 == 0 {
		t.Fatal("hook was not re-made executable")
	}
}

// Mirrors units.test.ts "ci --hooks: a relative out-of-root core.hooksPath reports a
// normalized target".
func TestEnsureLocalHookRelativeOutOfRootNormalized(t *testing.T) {
	dir := gitInitRepo(t)
	setHooksPath(t, dir, "../sibling-ext/.husky/_")
	r, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if r.Action != "manual" || r.Reason != "outside-root" || r.Managed != "block" {
		t.Fatalf("r = %q/%q/%q, want manual/outside-root/block", r.Action, r.Reason, r.Managed)
	}
	want := filepath.ToSlash(filepath.Join(filepath.Dir(dir), "sibling-ext", ".husky", "pre-commit"))
	if r.Path != want {
		t.Fatalf("path = %q, want normalized %q", r.Path, want)
	}
	if strings.Contains(r.Path, "..") {
		t.Fatalf("reported path is not normalized: %q", r.Path)
	}
}

// Mirrors units.test.ts "ci --hooks: a custom core.hooksPath dir ...".
func TestEnsureLocalHookCustomDirWritesManagedFile(t *testing.T) {
	dir := gitInitRepo(t)
	setHooksPath(t, dir, "githooks")
	r, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if r.Path != "githooks/pre-commit" {
		t.Fatalf("path = %q, want githooks/pre-commit", r.Path)
	}
	if r.Action != "created" || r.Managed != "file" {
		t.Fatalf("action/managed = %q/%q, want created/file", r.Action, r.Managed)
	}
	custom := filepath.Join(dir, "githooks", "pre-commit")
	got, _ := os.ReadFile(custom)
	if !strings.Contains(string(got), hookMarker) {
		t.Fatal("managed hook marker missing")
	}
	info, _ := os.Stat(custom)
	if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
		t.Fatal("custom hook is not executable")
	}
	if _, err := os.Stat(filepath.Join(dir, ".git", "hooks", "pre-commit")); err == nil {
		t.Fatal(".git/hooks/pre-commit should not be written")
	}
}

// Mirrors units.test.ts "ci --hooks: a core.hooksPath outside the repo ...".
func TestEnsureLocalHookHooksPathOutsideRepoIsManual(t *testing.T) {
	dir := gitInitRepo(t)
	outside := t.TempDir()
	setHooksPath(t, dir, outside)
	r, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if r.Action != "manual" || r.Managed != "block" || r.Reason != "outside-root" {
		t.Fatalf("action/managed/reason = %q/%q/%q, want manual/block/outside-root", r.Action, r.Managed, r.Reason)
	}
	if r.Path != outside+"/pre-commit" {
		t.Fatalf("path = %q, want %q", r.Path, outside+"/pre-commit")
	}
	// What is printed is the block, to add where the hooks run, never a whole file.
	if !strings.HasPrefix(r.Snippet, "# >>> leji hooks (managed) >>>\n") || strings.Contains(r.Snippet, "#!/bin/sh") {
		t.Fatalf("the snippet is the block, with no #! line: %q", r.Snippet)
	}
	if !strings.Contains(r.Snippet, "'leji' validate || exit 1") {
		t.Fatalf("manual snippet missing the quoted-runner gate: %q", r.Snippet)
	}
	if _, err := os.Stat(filepath.Join(outside, "pre-commit")); err == nil {
		t.Fatal("nothing should be written outside the repo")
	}
	if _, err := os.Stat(filepath.Join(dir, ".git", "hooks", "pre-commit")); err == nil {
		t.Fatal(".git/hooks/pre-commit should not be written")
	}
}

func TestApprovalGuardInstallsIdempotentlyPreservesSettings(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	// JSON.stringify({...}, null, 2): the shape the Node SDK would have written.
	initial := "{\n" +
		"  \"existing\": true,\n" +
		"  \"hooks\": {\n" +
		"    \"PreToolUse\": [\n" +
		"      {\n" +
		"        \"matcher\": \"Bash\",\n" +
		"        \"hooks\": [\n" +
		"          {\n" +
		"            \"type\": \"command\",\n" +
		"            \"command\": \"echo hi\"\n" +
		"          }\n" +
		"        ]\n" +
		"      }\n" +
		"    ]\n" +
		"  }\n" +
		"}"
	settingsPath := filepath.Join(dir, ".claude", "settings.json")
	if err := os.WriteFile(settingsPath, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}
	action, err := EnsureApprovalGuard(dir, "docs/")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if action != "installed" {
		t.Fatalf("first action = %q, want installed", action)
	}
	action, err = EnsureApprovalGuard(dir, "docs/")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if action != "unchanged" {
		t.Fatalf("second action = %q, want unchanged", action)
	}
	raw, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	// Byte parity with Node's JSON.parse → mutate → JSON.stringify(_, null, 2).
	want := "{\n" +
		"  \"existing\": true,\n" +
		"  \"hooks\": {\n" +
		"    \"PreToolUse\": [\n" +
		"      {\n" +
		"        \"matcher\": \"Bash\",\n" +
		"        \"hooks\": [\n" +
		"          {\n" +
		"            \"type\": \"command\",\n" +
		"            \"command\": \"echo hi\"\n" +
		"          }\n" +
		"        ]\n" +
		"      },\n" +
		"      {\n" +
		"        \"matcher\": \"AskUserQuestion\",\n" +
		"        \"hooks\": [\n" +
		"          {\n" +
		"            \"type\": \"command\",\n" +
		"            \"command\": \"node \\\"$CLAUDE_PROJECT_DIR/.leji/work/hooks/approval-guard.mjs\\\"\"\n" +
		"          }\n" +
		"        ]\n" +
		"      }\n" +
		"    ]\n" +
		"  }\n" +
		"}\n"
	if string(raw) != want {
		t.Fatalf("settings.json diverges from the Node serialization:\n%s", string(raw))
	}
	var settings struct {
		Existing bool `json:"existing"`
		Hooks    struct {
			PreToolUse []struct {
				Matcher string `json:"matcher"`
			} `json:"PreToolUse"`
		} `json:"hooks"`
	}
	if err := json.Unmarshal(raw, &settings); err != nil {
		t.Fatal(err)
	}
	if !settings.Existing {
		t.Fatal("unrelated settings not preserved")
	}
	matchers := []string{}
	for _, e := range settings.Hooks.PreToolUse {
		matchers = append(matchers, e.Matcher)
	}
	if strings.Join(matchers, ",") != "Bash,AskUserQuestion" {
		t.Fatalf("matchers = %v, want [Bash AskUserQuestion]", matchers)
	}
	if _, err := os.Stat(filepath.Join(dir, ".leji", "work", "hooks", "approval-guard.mjs")); err != nil {
		t.Fatal("guard script not written")
	}
}

// Mirrors onboarding.test.ts "approval guard: a settings file that is not UTF-8 is
// refused and left as it was".
func TestApprovalGuardRefusesASettingsFileThatIsNotUTF8(t *testing.T) {
	const notJSON = ".claude/settings.json is not valid JSON; fix it before installing the onboarding guard"
	guard := filepath.Join(".leji", "work", "hooks", "approval-guard.mjs")
	settingsAt := func(t *testing.T, data string) (string, string) {
		dir := t.TempDir()
		abs := filepath.Join(dir, ".claude", "settings.json")
		writeFile(t, abs, data)
		return dir, abs
	}
	for _, row := range []struct{ name, data string }{
		{"byte 0xe9 inside a string value", "{\"name\": \"caf\xe9\"}\n"},
		{"a truncated sequence inside a string value", "{\"name\": \"x\xe2\x82y\"}\n"},
		// The other SDKs read this byte as U+00A0, a space; here the JSON parser refuses it either way.
		{"the single byte 0xa0", "\xa0"},
		{"byte 0xff before the object", "\xff{}\n"},
		// A leading byte-order mark stays in the text, which the JSON parser refuses.
		{"a valid file opened by a byte-order mark", "\ufeff{\"name\": \"café\"}\n"},
	} {
		t.Run(row.name, func(t *testing.T) {
			dir, abs := settingsAt(t, row.data)
			if _, err := EnsureApprovalGuard(dir, "docs/"); err == nil || err.Error() != notJSON {
				t.Fatalf("error %v, want %q", err, notJSON)
			}
			if readFile(t, abs) != row.data {
				t.Fatal("the settings file was touched")
			}
			if _, err := os.Lstat(filepath.Join(dir, guard)); !os.IsNotExist(err) {
				t.Fatal("the guard script was written")
			}
		})
	}

	// A valid file is merged: the value is written raw, whichever way it was spelled.
	want := "{\n" +
		"  \"name\": \"café\",\n" +
		"  \"hooks\": {\n" +
		"    \"PreToolUse\": [\n" +
		"      {\n" +
		"        \"matcher\": \"AskUserQuestion\",\n" +
		"        \"hooks\": [\n" +
		"          {\n" +
		"            \"type\": \"command\",\n" +
		"            \"command\": \"node \\\"$CLAUDE_PROJECT_DIR/.leji/work/hooks/approval-guard.mjs\\\"\"\n" +
		"          }\n" +
		"        ]\n" +
		"      }\n" +
		"    ]\n" +
		"  }\n" +
		"}\n"
	for _, row := range []struct{ name, data string }{
		{"a non-ASCII value written raw", "{\"name\": \"café\"}\n"},
		{"a non-ASCII value written as an escape", "{\"name\": \"caf\\u00e9\"}\n"},
	} {
		t.Run(row.name, func(t *testing.T) {
			dir, abs := settingsAt(t, row.data)
			action, err := EnsureApprovalGuard(dir, "docs/")
			if err != nil || action != "installed" {
				t.Fatalf("action %q error %v, want installed", action, err)
			}
			if got := readFile(t, abs); got != want {
				t.Fatalf("settings.json:\n%s", got)
			}
			if _, err := os.Stat(filepath.Join(dir, guard)); err != nil {
				t.Fatal("guard script not written")
			}
		})
	}
}

func TestApprovalGuardBlocksUntilWrittenAndPrintedInertAfterOnboarding(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not on PATH")
	}
	dir := t.TempDir()
	if _, err := EnsureApprovalGuard(dir, "docs/"); err != nil {
		t.Fatal(err)
	}
	lejiDir := filepath.Join(dir, ".leji", "work")
	script := filepath.Join(lejiDir, "hooks", "approval-guard.mjs")
	if err := os.WriteFile(filepath.Join(lejiDir, "onboarding-brief.md"), []byte("brief"), 0o644); err != nil {
		t.Fatal(err)
	}
	run := func(transcript string) int {
		cmd := exec.Command("node", script)
		cmd.Stdin = strings.NewReader(`{"transcript_path":` + string(mustJSON(transcript)) + `}`)
		cmd.Env = append(os.Environ(), "CLAUDE_PROJECT_DIR="+dir)
		err := cmd.Run()
		if err == nil {
			return 0
		}
		if exitErr, ok := err.(*exec.ExitError); ok {
			return exitErr.ExitCode()
		}
		t.Fatalf("could not run node: %v", err)
		return -1
	}
	if got := run("/nonexistent"); got != 2 {
		t.Fatalf("no proposal: exit %d, want 2 (blocked)", got)
	}
	if err := os.WriteFile(filepath.Join(lejiDir, "proposal.md"), []byte("# Proposal for approval\n\nbody\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t1 := filepath.Join(dir, "t1.jsonl")
	line1, _ := json.Marshal(map[string]any{
		"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": "about to ask"}}},
	})
	if err := os.WriteFile(t1, append(line1, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := run(t1); got != 2 {
		t.Fatalf("written but not printed: exit %d, want 2 (blocked)", got)
	}
	t2 := filepath.Join(dir, "t2.jsonl")
	line2, _ := json.Marshal(map[string]any{
		"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": "# Proposal for approval\nbody"}}},
	})
	if err := os.WriteFile(t2, append(line2, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := run(t2); got != 0 {
		t.Fatalf("written and printed: exit %d, want 0 (allowed)", got)
	}
	if err := os.Remove(filepath.Join(lejiDir, "onboarding-brief.md")); err != nil {
		t.Fatal(err)
	}
	if got := run("/nonexistent"); got != 0 {
		t.Fatalf("brief gone: exit %d, want 0 (guard inert)", got)
	}
}

func mustJSON(s string) []byte {
	b, _ := json.Marshal(s)
	return b
}

// The generated hook's stale-index message is literal text, not a command the
// shell runs. Mirrors packages/sdk/test/onboarding.test.ts ("ci --hooks: the
// stale-index message is literal text, not a command the hook runs"); a stub
// `leji` stands in for the CLI so the test needs no built binary, and the marker
// it would leave behind proves whether the shell ran the backticked text.
func TestHookStaleIndexMessageIsLiteralNotExecuted(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	dir := gitInitRepo(t)
	if _, err := EnsureLocalHook(dir, nil); err != nil {
		t.Fatalf("EnsureLocalHook: %v", err)
	}
	// The hook runs the runner argv; this repository declares nothing, so that is
	// the `leji` on PATH. The stub goes there rather than into node_modules.
	binDir := filepath.Join(dir, "stubbin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// validate passes, `index --check` fails (the stale-index path), and a bare
	// `index` (which only a command substitution could reach) leaves a marker.
	stub := "#!/bin/sh\n" +
		"case \"$1$2\" in\n" +
		"  validate) exit 0 ;;\n" +
		"  index--check) exit 1 ;;\n" +
		"  index) echo regenerated > \"$(dirname \"$0\")/../ran-index\"; exit 0 ;;\n" +
		"esac\n" +
		"exit 0\n"
	if err := os.WriteFile(filepath.Join(binDir, "leji"), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command("sh", filepath.Join(".git", "hooks", "pre-commit"))
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "PATH="+binDir)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		t.Fatal("the hook should reject the commit")
	}
	want := "leji: stored index is stale; run `leji index` and stage the result."
	if !strings.Contains(stderr.String(), want) {
		t.Fatalf("message was not literal: %q", stderr.String())
	}
	if _, statErr := os.Stat(filepath.Join(dir, "ran-index")); !os.IsNotExist(statErr) {
		t.Fatal("the hook executed `leji index` instead of printing it")
	}
}

// --- ci --hooks: a pre-commit that already exists -------------------------------
// Mirrors the same group in units.test.ts.

// committedHook is a repository whose committed hooks directory (core.hooksPath
// githooks) already holds a pre-commit of its own, with these bytes and this mode.
func committedHook(t *testing.T, body string, mode os.FileMode) (string, string) {
	t.Helper()
	dir := gitInitRepo(t)
	setHooksPath(t, dir, "githooks")
	hook := filepath.Join(dir, "githooks", "pre-commit")
	writeFile(t, hook, body)
	if err := os.Chmod(hook, mode); err != nil {
		t.Fatal(err)
	}
	return dir, hook
}

// skipWithoutPosixModes skips where execute bits and plain symlinks do not exist.
func skipWithoutPosixModes(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes and links")
	}
}

// permBits is the permission bits: the part of a hook's mode the merge promises to keep.
func permBits(t *testing.T, abs string) os.FileMode {
	t.Helper()
	info, err := os.Stat(abs)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode().Perm()
}

// hookAction runs EnsureLocalHook with the plain `leji` runner and returns its action.
func hookAction(t *testing.T, dir string) string {
	t.Helper()
	return hookRun(t, dir).Action
}

func TestEnsureLocalHookCommittedDirOwnPreCommitGetsTheBlockAfterItsShebang(t *testing.T) {
	dir, hook := committedHook(t, "#!/bin/sh\necho mine\n", 0o755)
	block := golden(t, "husky-fallback.sh")
	if s := HookStatus(dir, []string{"leji"}); s.State != "foreign" {
		t.Fatalf("status before %q, want foreign", s.State)
	}
	r := hookRun(t, dir)
	if r.Action != "updated" || r.Managed != "block" || r.Path != "githooks/pre-commit" || r.Reason != "" {
		t.Fatalf("result %+v", r)
	}
	if got := readFile(t, hook); got != "#!/bin/sh\n"+block+"\necho mine\n" {
		t.Fatalf("bytes:\n%s", got)
	}
	if s := HookStatus(dir, []string{"leji"}); s.State != "current" || s.Managed != "block" {
		t.Fatalf("status after %q/%q, want current/block", s.State, s.Managed)
	}
	if a := hookAction(t, dir); a != "unchanged" {
		t.Fatalf("second run %q", a)
	}
}

// ownChecks is the result for a hook that runs both checks from its own lines.
var ownChecks = HookResult{Path: "githooks/pre-commit", Action: "unchanged", Managed: "none", Reason: "runs-checks"}

func TestEnsureLocalHookHookDetectCorpusReadsAsItsTableSays(t *testing.T) {
	corpus := filepath.Join(goldensDir(t), "..", "hook-detect")
	var cases map[string]bool
	if err := json.Unmarshal([]byte(readFile(t, filepath.Join(corpus, "cases.json"))), &cases); err != nil {
		t.Fatal(err)
	}
	hooks, err := filepath.Glob(filepath.Join(corpus, "*.sh"))
	if err != nil || len(hooks) != len(cases) {
		t.Fatalf("the table names %d hooks of %d (%v)", len(cases), len(hooks), err)
	}
	dir, hook := committedHook(t, "", 0o755)
	block := golden(t, "husky-fallback.sh")
	for _, abs := range hooks {
		name := filepath.Base(abs)
		runsChecks, ok := cases[name]
		if !ok {
			t.Fatalf("%s is not in the table", name)
		}
		own := readFile(t, abs)
		writeFile(t, hook, own)
		s := HookStatus(dir, []string{"leji"})
		if runsChecks {
			if s.State != "current" || s.Managed != "none" {
				t.Fatalf("%s: status %+v", name, s)
			}
			for range 2 {
				if r := hookRun(t, dir); r != ownChecks {
					t.Fatalf("%s: result %+v", name, r)
				}
				if readFile(t, hook) != own {
					t.Fatalf("%s: the hook was written", name)
				}
			}
			continue
		}
		if s.State != "foreign" || s.Managed != "block" {
			t.Fatalf("%s: status %+v", name, s)
		}
		if a := hookAction(t, dir); a != "updated" {
			t.Fatalf("%s: action %q", name, a)
		}
		first, rest, _ := strings.Cut(own, "\n")
		if got := readFile(t, hook); got != first+"\n"+block+"\n"+rest {
			t.Fatalf("%s: bytes:\n%s", name, got)
		}
	}
}

func TestEnsureLocalHookCheckLinesOfEveryGeneratedHookAreReadAsRunningTheChecks(t *testing.T) {
	dir, hook := committedHook(t, "", 0o755)
	goldens, err := filepath.Glob(filepath.Join(goldensDir(t), "hook-*.sh"))
	if err != nil || len(goldens) == 0 {
		t.Fatalf("no generated hooks: %v", err)
	}
	for _, abs := range goldens {
		// Without its marker line the hook is no longer leji's own file, so its lines are
		// asked.
		writeFile(t, hook, strings.Replace(readFile(t, abs), "# leji pre-commit (managed)\n", "", 1))
		if r := hookRun(t, dir); r != ownChecks {
			t.Fatalf("%s: result %+v", filepath.Base(abs), r)
		}
	}
}

func TestEnsureLocalHookLooseCopiesBesideTheBlockLeaveTheBlockManaged(t *testing.T) {
	own := "leji validate || exit 1\nleji index --check || exit 1\n"
	dir, hook := committedHook(t, "#!/bin/sh\n"+golden(t, "husky-pnpm.sh")+"\n"+own, 0o755)
	if s := HookStatus(dir, []string{"leji"}); s.State != "current" || s.Managed != "block" {
		t.Fatalf("status %+v", s)
	}
	if a := hookAction(t, dir); a != "updated" {
		t.Fatalf("a stale block is refreshed in place: %q", a)
	}
	if got := readFile(t, hook); got != "#!/bin/sh\n"+golden(t, "husky-fallback.sh")+"\n"+own {
		t.Fatalf("bytes:\n%s", got)
	}
	if r := hookRun(t, dir); r.Action != "unchanged" || r.Managed != "block" || r.Reason != "" {
		t.Fatalf("second run %+v", r)
	}
}

func TestEnsureLocalHookLinkedIntoTheLejiTreeIsManual(t *testing.T) {
	skipWithoutPosixModes(t)
	dir, hook := committedHook(t, "", 0o755)
	target := filepath.Join(dir, ".leji", "work", "pre-commit")
	writeFile(t, target, "#!/bin/sh\nleji validate\nleji index --check\n")
	if err := errors.Join(os.Chmod(target, 0o755), os.Remove(hook), os.Symlink("../.leji/work/pre-commit", hook)); err != nil {
		t.Fatal(err)
	}
	if s := HookStatus(dir, []string{"leji"}); s.State != "foreign" {
		t.Fatalf("status %+v", s)
	}
	if a := hookAction(t, dir); a != "manual" {
		t.Fatalf("action %q", a)
	}
}

func TestEnsureLocalHookStaleBlockReplacedWhereItStands(t *testing.T) {
	dir, hook := committedHook(t, "#!/bin/sh\necho before\n"+golden(t, "husky-pnpm.sh")+"echo after\n", 0o755)
	if a := hookAction(t, dir); a != "updated" {
		t.Fatalf("action %q", a)
	}
	if got := readFile(t, hook); got != "#!/bin/sh\necho before\n"+golden(t, "husky-fallback.sh")+"echo after\n" {
		t.Fatalf("bytes:\n%s", got)
	}
	if a := hookAction(t, dir); a != "unchanged" {
		t.Fatalf("second run %q", a)
	}
}

func TestEnsureLocalHookBlockAtTheEndReplacedInPlaceNeverMoved(t *testing.T) {
	dir, hook := committedHook(t, "#!/bin/sh\necho mine\n\n"+golden(t, "husky-pnpm.sh"), 0o755)
	if a := hookAction(t, dir); a != "updated" {
		t.Fatalf("action %q", a)
	}
	if got := readFile(t, hook); got != "#!/bin/sh\necho mine\n\n"+golden(t, "husky-fallback.sh") {
		t.Fatalf("bytes:\n%s", got)
	}
	if a := hookAction(t, dir); a != "unchanged" {
		t.Fatalf("second run %q", a)
	}
}

func TestEnsureLocalHookBlockPlacementFollowsTheFirstLine(t *testing.T) {
	dir, hook := committedHook(t, "", 0o755)
	block := golden(t, "husky-fallback.sh")
	cases := []struct{ label, before, want string }{
		{"no final newline", "#!/bin/sh\necho mine", "#!/bin/sh\n" + block + "\necho mine"},
		{"CRLF lines", "#!/bin/sh\r\necho mine\r\n", "#!/bin/sh\r\n" + block + "\necho mine\r\n"},
		{"no #! line", "echo mine\n", block + "\necho mine\n"},
		{"an empty hook", "", block},
		{"a #! line and nothing after it", "#!/bin/sh\n", "#!/bin/sh\n" + block},
		{"a #! line with no line feed", "#!/bin/sh", "#!/bin/sh\n" + block},
		{"a blank line after the #! line", "#!/bin/sh\n\necho mine\n", "#!/bin/sh\n" + block + "\n\necho mine\n"},
	}
	for _, c := range cases {
		if err := os.WriteFile(hook, []byte(c.before), 0o755); err != nil {
			t.Fatal(err)
		}
		if a := hookAction(t, dir); a != "updated" {
			t.Fatalf("%s: action %q", c.label, a)
		}
		if got := readFile(t, hook); got != c.want {
			t.Fatalf("%s: bytes:\n%q", c.label, got)
		}
		if a := hookAction(t, dir); a != "unchanged" {
			t.Fatalf("%s: second run %q", c.label, a)
		}
	}
}

func TestEnsureLocalHookMergedHookKeepsPermissionBits(t *testing.T) {
	skipWithoutPosixModes(t)
	dir, hook := committedHook(t, "", 0o755)
	for _, c := range []struct{ before, want os.FileMode }{
		{0o700, 0o700}, {0o750, 0o750}, {0o744, 0o744}, {0o755, 0o755},
		{0o644, 0o755}, {0o600, 0o700}, {0o640, 0o750},
	} {
		if err := os.WriteFile(hook, []byte("#!/bin/sh\necho mine\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(hook, c.before); err != nil {
			t.Fatal(err)
		}
		if a := hookAction(t, dir); a != "updated" {
			t.Fatalf("%o: action %q", c.before, a)
		}
		if got := permBits(t, hook); got != c.want {
			t.Fatalf("%o: permission bits %o, want %o", c.before, got, c.want)
		}
	}
	// A merged hook that lost its execute bit is a mode-only correction, reported updated.
	if err := os.WriteFile(hook, []byte("#!/bin/sh\n"+golden(t, "husky-fallback.sh")+"\necho mine\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(hook, 0o644); err != nil {
		t.Fatal(err)
	}
	if a := hookAction(t, dir); a != "updated" {
		t.Fatalf("mode-only correction %q", a)
	}
	if got := permBits(t, hook); got != 0o755 {
		t.Fatalf("permission bits %o, want 755", got)
	}
	if a := hookAction(t, dir); a != "unchanged" {
		t.Fatalf("second run %q", a)
	}
}

func TestEnsureLocalHookSetUserIDHookKeepsPermissionBits(t *testing.T) {
	skipWithoutPosixModes(t)
	// Only the permission bits are compared: whether the system clears set-user-id or
	// set-group-id on a write is its own rule, and differs between kernels.
	dir, hook := committedHook(t, "", 0o755)
	target := filepath.Join(dir, "scripts", "pre-commit.sh")
	block := golden(t, "husky-fallback.sh")
	for _, c := range []struct{ before, want os.FileMode }{
		{0o644 | os.ModeSetuid, 0o755},
		{0o700 | os.ModeSetuid, 0o700},
	} {
		_ = os.Remove(hook)
		writeFile(t, hook, "#!/bin/sh\necho mine\n")
		if err := os.Chmod(hook, c.before); err != nil {
			t.Fatal(err)
		}
		if a := hookAction(t, dir); a != "updated" {
			t.Fatalf("%v directly: action %q", c.before, a)
		}
		if got := permBits(t, hook); got != c.want {
			t.Fatalf("%v directly: permission bits %o, want %o", c.before, got, c.want)
		}
		if err := os.Remove(hook); err != nil {
			t.Fatal(err)
		}
		writeFile(t, target, "#!/bin/sh\necho mine\n")
		if err := os.Chmod(target, c.before); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("../scripts/pre-commit.sh", hook); err != nil {
			t.Fatal(err)
		}
		if a := hookAction(t, dir); a != "updated" {
			t.Fatalf("%v through a symlink: action %q", c.before, a)
		}
		if info, err := os.Lstat(hook); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatal("the link stays a link")
		}
		if got := readFile(t, target); got != "#!/bin/sh\n"+block+"\necho mine\n" {
			t.Fatalf("target bytes:\n%s", got)
		}
		if got := permBits(t, target); got != c.want {
			t.Fatalf("%v through a symlink: permission bits %o, want %o", c.before, got, c.want)
		}
	}
}

func TestEnsureLocalHookDirectHuskyHookAlreadyExecutableKeepsItsMode(t *testing.T) {
	skipWithoutPosixModes(t)
	dir := gitInitRepo(t)
	setHooksPath(t, dir, ".husky")
	huskyPre := filepath.Join(dir, ".husky", "pre-commit")
	writeFile(t, huskyPre, "#!/bin/sh\nnpm test\n")
	if err := os.Chmod(huskyPre, 0o700); err != nil {
		t.Fatal(err)
	}
	if a := hookAction(t, dir); a != "updated" {
		t.Fatalf("action %q", a)
	}
	if got := readFile(t, huskyPre); got != "#!/bin/sh\nnpm test\n\n"+golden(t, "husky-fallback.sh") {
		t.Fatalf("husky keeps the append:\n%s", got)
	}
	if got := permBits(t, huskyPre); got != 0o700 {
		t.Fatalf("permission bits %o, want 700", got)
	}
}

func TestEnsureLocalHookByteThatIsNotUTF8IsKept(t *testing.T) {
	own := "#!/bin/sh\necho caf\xe9\n"
	dir, hook := committedHook(t, own, 0o755)
	if a := hookAction(t, dir); a != "updated" {
		t.Fatalf("action %q", a)
	}
	want := "#!/bin/sh\n" + golden(t, "husky-fallback.sh") + "\n" + own[len("#!/bin/sh\n"):]
	if got, _ := os.ReadFile(hook); !bytes.Equal(got, []byte(want)) {
		t.Fatalf("bytes:\n%q", got)
	}
	if a := hookAction(t, dir); a != "unchanged" {
		t.Fatalf("second run %q", a)
	}
}

func TestEnsureLocalHookStandaloneMarkerOffTheSecondLineIsNotOwnership(t *testing.T) {
	own := "echo mine\n# leji pre-commit (managed)\necho more\n"
	dir, hook := committedHook(t, "#!/bin/sh\n"+own, 0o755)
	if s := HookStatus(dir, []string{"leji"}); s.State != "foreign" {
		t.Fatalf("status %q, want foreign", s.State)
	}
	if r := hookRun(t, dir); r.Action != "updated" || r.Managed != "block" {
		t.Fatalf("result %q/%q, want updated/block", r.Action, r.Managed)
	}
	if got := readFile(t, hook); got != "#!/bin/sh\n"+golden(t, "husky-fallback.sh")+"\n"+own {
		t.Fatalf("nothing rewritten:\n%s", got)
	}
}

func TestEnsureLocalHookCRLFStandaloneIsStillRefreshedWhole(t *testing.T) {
	dir := gitInitRepo(t)
	if a := hookAction(t, dir); a != "created" {
		t.Fatalf("action %q", a)
	}
	hook := filepath.Join(dir, ".git", "hooks", "pre-commit")
	if err := os.WriteFile(hook, []byte(strings.ReplaceAll(golden(t, "hook-fallback.sh"), "\n", "\r\n")), 0o755); err != nil {
		t.Fatal(err)
	}
	if s := HookStatus(dir, []string{"leji"}); s.State != "current" {
		t.Fatalf("status %q, want current", s.State)
	}
	if r := hookRun(t, dir); r.Action != "updated" || r.Managed != "file" {
		t.Fatalf("result %q/%q, want updated/file", r.Action, r.Managed)
	}
	if got := readFile(t, hook); got != golden(t, "hook-fallback.sh") {
		t.Fatalf("bytes:\n%s", got)
	}
}

func TestEnsureLocalHookStaleStandaloneAt0644RewrittenAndExecutableInOneRun(t *testing.T) {
	skipWithoutPosixModes(t)
	dir := gitInitRepo(t)
	hook := filepath.Join(dir, ".git", "hooks", "pre-commit")
	writeFile(t, hook, "#!/bin/sh\n# leji pre-commit (managed)\necho old gates\n")
	if err := os.Chmod(hook, 0o644); err != nil {
		t.Fatal(err)
	}
	if r := hookRun(t, dir); r.Action != "updated" || r.Managed != "file" {
		t.Fatalf("result %q/%q, want updated/file", r.Action, r.Managed)
	}
	if got := readFile(t, hook); got != golden(t, "hook-fallback.sh") {
		t.Fatalf("bytes:\n%s", got)
	}
	if got := permBits(t, hook); got != 0o755 {
		t.Fatalf("permission bits %o, want 755", got)
	}
	if a := hookAction(t, dir); a != "unchanged" {
		t.Fatalf("second run %q", a)
	}
}

func TestEnsureLocalHookSymlinkedHookInsideMergedIntoTargetOutsideManual(t *testing.T) {
	skipWithoutPosixModes(t)
	dir, hook := committedHook(t, "", 0o755)
	block := golden(t, "husky-fallback.sh")
	if err := os.Remove(hook); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "scripts", "pre-commit.sh")
	writeFile(t, target, "#!/bin/sh\necho mine\n")
	if err := os.Symlink("../scripts/pre-commit.sh", hook); err != nil {
		t.Fatal(err)
	}
	if r := hookRun(t, dir); r.Action != "updated" || r.Managed != "block" {
		t.Fatalf("result %q/%q, want updated/block", r.Action, r.Managed)
	}
	if info, err := os.Lstat(hook); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("the link stays a link")
	}
	if got := readFile(t, target); got != "#!/bin/sh\n"+block+"\necho mine\n" {
		t.Fatalf("target bytes:\n%s", got)
	}
	if got := permBits(t, target); got != 0o755 {
		t.Fatalf("the target gets the execute bits: %o", got)
	}

	outside := filepath.Join(t.TempDir(), "pre-commit")
	writeFile(t, outside, "#!/bin/sh\necho theirs\n")
	if err := os.Remove(hook); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, hook); err != nil {
		t.Fatal(err)
	}
	out := hookRun(t, dir)
	if out.Action != "manual" || out.Reason != "outside-root" || out.Managed != "block" || out.Snippet != block {
		t.Fatalf("result %+v", out)
	}
	if got := readFile(t, outside); got != "#!/bin/sh\necho theirs\n" {
		t.Fatal("nothing written outside")
	}
}

func TestEnsureLocalHookPythonHookLeftByteForByteManual(t *testing.T) {
	skipWithoutPosixModes(t)
	own := "#!/usr/bin/env python3\nprint(\"mine\")\n"
	dir, hook := committedHook(t, own, 0o755)
	block := golden(t, "husky-fallback.sh")
	before, _ := os.Stat(hook)
	r := hookRun(t, dir)
	if r.Action != "manual" || r.Reason != "non-shell-hook" || r.Interpreter != "python3" ||
		r.Managed != "block" || r.Path != "githooks/pre-commit" || r.Snippet != block {
		t.Fatalf("result %+v", r)
	}
	if got := readFile(t, hook); got != own {
		t.Fatal("the hook was written")
	}
	if after, _ := os.Stat(hook); after.Mode() != before.Mode() {
		t.Fatal("its mode is not touched")
	}
	// Through a symlink inside the repository, the target's first line decides.
	script := filepath.Join(dir, "scripts", "hook.py")
	writeFile(t, script, own)
	if err := os.Remove(hook); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../scripts/hook.py", hook); err != nil {
		t.Fatal(err)
	}
	if l := hookRun(t, dir); l.Action != "manual" || l.Reason != "non-shell-hook" || l.Interpreter != "python3" {
		t.Fatalf("through the link %+v", l)
	}
	if got := readFile(t, script); got != own {
		t.Fatal("the target was written")
	}
}

func TestEnsureLocalHookPythonHookCarryingBothMarkersIsNeverWritten(t *testing.T) {
	block := golden(t, "husky-fallback.sh")
	own := "#!/usr/bin/env python3\n" + block + "print(\"mine\")\n"
	dir, hook := committedHook(t, own, 0o755)
	if r := hookRun(t, dir); r.Action != "manual" || r.Reason != "non-shell-hook" || r.Interpreter != "python3" || r.Snippet != block {
		t.Fatalf("result %+v", r)
	}
	if got := readFile(t, hook); got != own {
		t.Fatal("the hook was written")
	}
}

func TestEnsureLocalHookBinaryHookIsManualWithAnEmptyInterpreter(t *testing.T) {
	own := "\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00"
	dir, hook := committedHook(t, own, 0o755)
	if r := hookRun(t, dir); r.Action != "manual" || r.Reason != "non-shell-hook" || r.Interpreter != "" ||
		r.Snippet != golden(t, "husky-fallback.sh") {
		t.Fatalf("result %+v", r)
	}
	if got := readFile(t, hook); got != own {
		t.Fatal("the hook was written")
	}
}

func TestEnsureLocalHookWhichFirstLinesGetTheBlock(t *testing.T) {
	// Each hook's bytes and the interpreter reported, or written=true where the hook is
	// a shell script and gets the block.
	type tc struct {
		text        string
		written     bool
		interpreter string
	}
	w := func(text string) tc { return tc{text, true, ""} }
	r := func(text, interpreter string) tc { return tc{text, false, interpreter} }
	cases := []tc{
		w("#!/bin/sh\n"), w("#!/bin/bash\n"), w("#!/usr/bin/env bash\n"),
		r("#!/usr/bin/env -S bash -e\n", "env -S bash -e"),
		w("#! /bin/sh\n"), w("#!/bin/sh -e\n"), w("#!/usr/local/bin/zsh\n"), w("#!/bin/dash\n"), w("#!/bin/ksh\n"),
		r("#!/usr/bin/env python3\n", "python3"), r("#!/usr/bin/env node\n", "node"), r("#!/usr/bin/python3\n", "python3"),
		w("#!/usr/bin/env -i bash\n"), w("#!/usr/bin/env FOO=1 sh\n"),
		r("#!/usr/bin/env -u FOO bash\n", "env -u FOO bash"), r("#!/usr/bin/env\n", "env"), r("#!/usr/bin/env -S\n", "env -S"),
		w("#!\n"), w("#!/bin/sh\r\nnpm test\r\n"), r("#!/usr/bin/env python3\r\n", "python3"),
		w("echo hi\n"), w(""), r("\x7fELF\x02\x01\x01\x00rest", ""),
		r("#!/bin/bash5\n", "bash5"), r("#!/bin/SH\n", "SH"), w("#!\t/bin/sh\n"), w("#!/usr/bin/env\tbash\n"),
		r("#!/bin/ash\n", "ash"), r("#!/bin/mksh\n", "mksh"), r("#!/usr/bin/env pwsh\n", "pwsh"), r("#!/usr/bin/perl -w\n", "perl"),
		w("\xef\xbb\xbf#!/bin/sh\n"), r("#!/opt/b\xe9/py\xe9\n", "py?"), r("#!/bin/", "/bin/"), w("#!/bin/sh"),
		w("#!/usr/bin/env - sh\n"), w("#!/usr/bin/env -i - bash\n"), w("#!/usr/bin/env -i -i zsh\n"),
		w("#!/usr/bin/env FOO=1 BAR=2 dash\n"), w("#!/usr/bin/env -i FOO=1 ksh\n"), w("#!/usr/bin/env - FOO=1 sh\n"),
		w("#!/usr/bin/env /bin/sh\n"), r("#!/usr/bin/env -i python3\n", "python3"),
		r("#!/usr/bin/env FOO=1 -i sh\n", "env FOO=1 -i sh"), r("#!/usr/bin/env - -i sh\n", "env - -i sh"),
		r("#!/usr/bin/env =x sh\n", "=x"), r("#!/usr/bin/env -i\n", "env -i"), r("#!/usr/bin/env FOO=1\n", "env FOO=1"),
		r("#!/usr/bin/env -S b\xe9sh\n", "env -S b?sh"), r("#!/usr/bin/env -Sbash -e\n", "env -Sbash -e"),
	}
	// A shell named as the argument of an `env` option is never read as the interpreter:
	// every such line is refused, reported as `env` and every word after it.
	shells := []string{"sh", "bash", "dash", "ksh", "zsh"}
	var optionLines []string
	for _, opt := range []string{"-u", "-C", "-P", "-S", "-a", "--unset", "--chdir", "--split-string", "--argv0"} {
		for _, sh := range shells {
			optionLines = append(optionLines, "#!/usr/bin/env "+opt+" "+sh+" python3")
		}
	}
	for _, sh := range shells {
		optionLines = append(optionLines,
			"#!/usr/bin/env -S -u "+sh+" python3",
			"#!/usr/bin/env -i -u "+sh+" python3",
			"#!/usr/bin/env -iu "+sh+" python3",
			"#!/usr/bin/env -u"+sh+" python3",
			"#!/usr/bin/env --unset="+sh+" python3",
			"#!/usr/bin/env - -u "+sh+" python3",
			"#!/usr/bin/env FOO=1 -u "+sh+" python3",
			"#!/usr/bin/env -v -u "+sh+" python3",
			"#!/usr/bin/env -- "+sh,
			"#!/usr/bin/env -0 "+sh,
		)
	}
	for _, line := range optionLines {
		cases = append(cases, r(line+"\n", "env "+strings.TrimPrefix(line, "#!/usr/bin/env ")))
	}
	if len(cases) != 145 {
		t.Fatalf("%d cases, want 145", len(cases))
	}
	dir, hook := committedHook(t, "", 0o755)
	for _, c := range cases {
		label := fmt.Sprintf("%q", strings.SplitN(c.text, "\n", 2)[0])
		if err := os.WriteFile(hook, []byte(c.text), 0o755); err != nil {
			t.Fatal(err)
		}
		res := hookRun(t, dir)
		if c.written {
			if res.Action != "updated" || res.Managed != "block" {
				t.Fatalf("%s: %q/%q, want updated/block", label, res.Action, res.Managed)
			}
			continue
		}
		if res.Action != "manual" || res.Reason != "non-shell-hook" || res.Interpreter != c.interpreter {
			t.Fatalf("%s: %q/%q/%q, want manual/non-shell-hook/%q", label, res.Action, res.Reason, res.Interpreter, c.interpreter)
		}
		if got := readFile(t, hook); got != c.text {
			t.Fatalf("%s is left byte for byte", label)
		}
	}
}

func TestEnsureLocalHookGatesRunFirstAndAFailingCheckStillFails(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	// The block runs the plain `leji` on PATH, so that PATH is this test's: a stub ahead
	// of the existing PATH, logging its arguments and exiting as told. A hook's exit
	// status is the commit's verdict.
	binDir := t.TempDir()
	logPath := filepath.Join(binDir, "calls.log")
	if err := os.WriteFile(filepath.Join(binDir, "leji"), []byte("#!/bin/sh\necho \"$*\" >> \"$STUB_LOG\"\nexit \"$STUB_EXIT\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	dir, hook := committedHook(t, "", 0o755)
	mergedHook := func(own string) {
		if err := os.WriteFile(hook, []byte(own), 0o755); err != nil {
			t.Fatal(err)
		}
		if a := hookAction(t, dir); a != "updated" {
			t.Fatalf("%q: action %q", own, a)
		}
	}
	runHook := func(stubExit string) (bool, []string) {
		if err := os.WriteFile(logPath, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("sh", hook)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "PATH="+binDir+string(os.PathListSeparator)+os.Getenv("PATH"), "STUB_LOG="+logPath, "STUB_EXIT="+stubExit)
		err := cmd.Run()
		var calls []string
		for _, l := range strings.Split(readFile(t, logPath), "\n") {
			if l != "" {
				calls = append(calls, l)
			}
		}
		return err == nil, calls
	}
	both := []string{"validate", "index --check"}
	// Both gates pass, and the hook's own failing check still fails it.
	mergedHook("#!/bin/sh\nfalse\n")
	if ok, calls := runHook("0"); ok || !slices.Equal(calls, both) {
		t.Fatalf("a failing check: ok=%v calls=%q", ok, calls)
	}
	// A hook that ends in `exit 0` does not hide the gates behind it.
	mergedHook("#!/bin/sh\necho mine\nexit 0\n")
	if ok, calls := runHook("1"); ok || !slices.Equal(calls, []string{"validate"}) {
		t.Fatalf("a failing gate: ok=%v calls=%q", ok, calls)
	}
	if ok, calls := runHook("0"); !ok || !slices.Equal(calls, both) {
		t.Fatalf("passing gates: ok=%v calls=%q", ok, calls)
	}
	// `exec` hands the process over, so the gates have to have run before it.
	mergedHook("#!/bin/sh\nexec sh -c 'exit 0'\n")
	if ok, calls := runHook("1"); ok || !slices.Equal(calls, []string{"validate"}) {
		t.Fatalf("exec: ok=%v calls=%q", ok, calls)
	}
}
