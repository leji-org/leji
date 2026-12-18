package cli

// A store or cache under `.leji/mounts` that the repository tracks, or whose tracking
// git cannot list, is never read, written or run in; and no hook runs on any git
// command the mounts role starts, wherever the hook was put. Mirrors
// packages/sdk/test/mounts-tracked.test.ts.
//
// Every fixture is a throwaway repository under the test's own temporary directory.
// The declared source is rewritten to a local sibling through git's environment
// configuration and the transport is limited to `file`, so nothing reaches a network.
// A planted hook appends one line to a marker file beside the fixture.

import (
	"bytes"
	"compress/zlib"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/mounts"
)

const (
	trackedMountName       = "acme-product-context"
	trackedPlaceholderPin  = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"
	trackedOnWindows       = runtime.GOOS == "windows"
	envUnset               = "\x00"
	trackedHooksDirectory  = "hooks directory"
	trackedHooksPathConfig = "core.hooksPath"
)

// The values every git process of the role is started with, in order.
var roleGitPrefix = []string{
	"--no-replace-objects",
	"-c", "core.hooksPath=/dev/null/?",
	"-c", "protocol.ext.allow=never",
	"-c", "hook.reference-transaction.enabled=false",
	"-c", "hook.pre-auto-gc.enabled=false",
}

var pathspecVariableNames = []string{
	"GIT_LITERAL_PATHSPECS",
	"GIT_GLOB_PATHSPECS",
	"GIT_NOGLOB_PATHSPECS",
	"GIT_ICASE_PATHSPECS",
}

var trackedHookCases = []string{trackedHooksDirectory, trackedHooksPathConfig}

// tdir is a fresh temporary directory, spelled as the file system resolves it.
func tdir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

// trackedGitEnv gives the test one git environment: no system or user configuration,
// a fixed identity and fixed dates (so every commit id, pin and cache key is the same
// on every run), and the file transport only. On Windows the user file lifts the path
// limit, which leji's refs under a temporary root pass. Every value is put back after
// the test.
func trackedGitEnv(t *testing.T) {
	t.Helper()
	home := tdir(t)
	var config []byte
	if trackedOnWindows {
		config = []byte("[core]\n\tlongpaths = true\n")
	}
	if err := os.WriteFile(filepath.Join(home, "gitconfig"), config, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, "GIT_") {
			t.Setenv(name, "")
			os.Unsetenv(name)
		}
	}
	for _, kv := range [][2]string{
		{"GIT_CONFIG_NOSYSTEM", "1"},
		{"GIT_CONFIG_GLOBAL", filepath.Join(home, "gitconfig")},
		{"GIT_ALLOW_PROTOCOL", "file"},
		{"GIT_AUTHOR_NAME", "T"},
		{"GIT_AUTHOR_EMAIL", "t@example.com"},
		{"GIT_COMMITTER_NAME", "T"},
		{"GIT_COMMITTER_EMAIL", "t@example.com"},
		{"GIT_AUTHOR_DATE", "2026-07-01T00:00:00 +0000"},
		{"GIT_COMMITTER_DATE", "2026-07-01T00:00:00 +0000"},
	} {
		t.Setenv(kv[0], kv[1])
	}
}

// realGit is the git a stand-in hands its calls on to, found before any stand-in
// is put on PATH.
func realGit(t *testing.T) string {
	t.Helper()
	p, err := exec.LookPath("git")
	if err != nil {
		t.Fatal("no git on PATH")
	}
	return p
}

func tgitIn(t *testing.T, cwd, input string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = cwd
	if input != "" {
		cmd.Stdin = strings.NewReader(input)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, cwd, err, stderr.String())
	}
	return strings.TrimSpace(string(out))
}

func tgit(t *testing.T, cwd string, args ...string) string {
	t.Helper()
	return tgitIn(t, cwd, "", args...)
}

// setEnv applies env to this process (envUnset removes a name); the returned
// function puts every value back.
func setEnv(env map[string]string) func() {
	saved := map[string]*string{}
	for name, value := range env {
		if old, ok := os.LookupEnv(name); ok {
			saved[name] = &old
		} else {
			saved[name] = nil
		}
		if value == envUnset {
			os.Unsetenv(name)
		} else {
			os.Setenv(name, value)
		}
	}
	return func() {
		for name, value := range saved {
			if value == nil {
				os.Unsetenv(name)
			} else {
				os.Setenv(name, *value)
			}
		}
	}
}

func withEnv(env map[string]string, fn func()) {
	restore := setEnv(env)
	defer restore()
	fn()
}

// joinEnv is the union of the maps, a later one winning.
func joinEnv(envs ...map[string]string) map[string]string {
	out := map[string]string{}
	for _, env := range envs {
		for k, v := range env {
			out[k] = v
		}
	}
	return out
}

// configEnv is git configuration given through the environment, as the role's
// commands read it.
func configEnv(pairs ...[2]string) map[string]string {
	env := map[string]string{"GIT_CONFIG_COUNT": fmt.Sprint(len(pairs))}
	for i, p := range pairs {
		env[fmt.Sprintf("GIT_CONFIG_KEY_%d", i)] = p[0]
		env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", i)] = p[1]
	}
	return env
}

// sourceEnv serves the declared source from the local sibling; submodules may use
// the file transport.
func sourceEnv(sibling string) map[string]string {
	return configEnv([2]string{"url." + sibling + ".insteadOf", acmeSource}, [2]string{"protocol.file.allow", "always"})
}

type ran struct {
	code   int
	stdout string
	stderr string
}

// cliRun is the CLI in this process, both output streams captured, under env.
func cliRun(t *testing.T, args []string, env map[string]string) ran {
	t.Helper()
	var r ran
	withEnv(env, func() {
		r.code, r.stdout, r.stderr = captureRun(t, args)
	})
	return r
}

func storeKey(t *testing.T) string {
	t.Helper()
	sum := sha256.Sum256([]byte(acmeIdentity(t)))
	return hex.EncodeToString(sum[:])
}

func answerFor(root string, folds ...func(dir, name string) bool) mounts.TrackedAnswer {
	return mounts.TrackedCacheFiles(root, folds...)
}

func trackedRefusal(p string) string {
	return "leji: git-tracked files under .leji/mounts/ (" + p + "); the cache is never committed\n"
}

func unlistedRefusal(cause string) string {
	return "leji: could not list git-tracked files under .leji/mounts/ (" + cause + "); the cache is never committed\n"
}

// firstListed is the first path git lists under a pathspec, read as the refusal names it.
func firstListed(t *testing.T, repo, spec string) string {
	t.Helper()
	cmd := exec.Command("git", "ls-files", "-z", "--", spec)
	cmd.Dir = repo
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git ls-files %s: %v", spec, err)
	}
	first, _, _ := strings.Cut(string(out), "\x00")
	if first == "" {
		t.Fatalf("the fixture tracks something under %s", spec)
	}
	return first
}

// --- Fixtures --------------------------------------------------------------------

func copyMultiRepoExample(t *testing.T, name, dst string) {
	t.Helper()
	if err := os.CopyFS(dst, withoutLeji{os.DirFS(filepath.Join(repoRoot(t), "examples", "multi-repo", name))}); err != nil {
		t.Fatal(err)
	}
}

// makeSibling is the multi-repo example's sibling, committed, serving any commit by id.
func makeSibling(t *testing.T, dir string) (sibling, pin string) {
	t.Helper()
	sibling = filepath.Join(dir, "sibling")
	copyMultiRepoExample(t, "product-context", sibling)
	tgit(t, sibling, "init", "-q", "-b", "main")
	tgit(t, sibling, "config", "uploadpack.allowAnySHA1InWant", "true")
	tgit(t, sibling, "add", "-A")
	tgit(t, sibling, "commit", "-q", "-m", "seed")
	return sibling, tgit(t, sibling, "rev-parse", "HEAD")
}

func loadLayer(t *testing.T, root string) *manifest.Manifest {
	t.Helper()
	load := manifest.LoadManifest(root)
	if load.Manifest == nil {
		t.Fatalf("the layer at %s loads: %v", root, load.Findings)
	}
	return load.Manifest
}

var reviewAfterRe = regexp.MustCompile(`reviewAfter: [0-9-]+`)

// makeLayer is the multi-repo example's host at root, pinned to pin, with a current index
// and, given one, the review horizon reviewAfter.
func makeLayer(t *testing.T, root, pin string, reviewAfter ...string) {
	t.Helper()
	copyMultiRepoExample(t, "core-context", root)
	mp := filepath.Join(root, "leji.json")
	raw, err := os.ReadFile(mp)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mp, []byte(strings.Replace(string(raw), trackedPlaceholderPin, pin, 1)), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, horizon := range reviewAfter {
		doc := filepath.Join(root, "docs", "system", "invariants.md")
		before, err := os.ReadFile(doc)
		if err != nil {
			t.Fatal(err)
		}
		after := reviewAfterRe.ReplaceAllString(string(before), "reviewAfter: "+horizon)
		if after == string(before) {
			t.Fatal("the host declares a review horizon to move")
		}
		if err := os.WriteFile(doc, []byte(after), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := indexgen.WriteIndex(root, loadLayer(t, root)); err != nil {
		t.Fatal(err)
	}
}

// hydrateByHint hydrates the cache from a hint that is removed again, so only the
// cache remains.
func hydrateByHint(t *testing.T, root, sibling string) {
	t.Helper()
	hint := filepath.Join(root, ".leji", "mounts.local.json")
	if err := os.MkdirAll(filepath.Dir(hint), 0o755); err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"mounts": map[string]any{trackedMountName: map[string]string{"repo": sibling}}})
	if err := os.WriteFile(hint, append(body, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	r, err := mounts.HydrateMounts(root, loadLayer(t, root), mounts.HydrateOptions{})
	if err != nil || len(r.Outcomes) == 0 || r.Outcomes[0].Status != "hydrated" {
		t.Fatalf("the fixture hydrates its cache: %+v %v", r, err)
	}
	if err := os.Remove(hint); err != nil {
		t.Fatal(err)
	}
}

// plainStore is the managed store as `--fetch` leaves it, built with plain git.
func plainStore(t *testing.T, root, sibling, pin string) string {
	t.Helper()
	identity := acmeIdentity(t)
	store := filepath.Join(root, ".leji", "mounts", "store", storeKey(t))
	if err := os.MkdirAll(store, 0o755); err != nil {
		t.Fatal(err)
	}
	tgit(t, store, "init", "--bare", "-q", store)
	tgit(t, store, "fetch", "-q", sibling, "+refs/heads/main:refs/leji-test/pin-objects")
	tgit(t, store, "update-ref", mounts.PinRefFor(identity, pin), pin)
	tgit(t, store, "update-ref", "-d", "refs/leji-test/pin-objects")
	tgit(t, store, "fetch", "-q", sibling, "+refs/heads/main:"+mounts.WitnessRefFor(identity, "refs/heads/main"))
	os.Remove(filepath.Join(store, "FETCH_HEAD"))
	os.RemoveAll(filepath.Join(store, "hooks"))
	return store
}

// markerProgram writes a program that appends one line to marker. A hook drains what
// git writes to it; a transport program (fail) must not, since its input is git's side
// of the conversation, and it exits 1 without answering.
func markerProgram(t *testing.T, file, marker string, fail bool) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	body := "cat > /dev/null\necho ran >> '" + filepath.ToSlash(marker) + "'\n"
	if fail {
		body = "echo ran >> '" + filepath.ToSlash(marker) + "'\nexit 1\n"
	}
	if err := os.WriteFile(file, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
		t.Fatal(err)
	}
	return file
}

// plantHook puts a `reference-transaction` hook in the store's own hooks directory,
// or in one its configuration names.
func plantHook(t *testing.T, store, marker, hookCase string) {
	t.Helper()
	dir := "hooks"
	if hookCase == trackedHooksPathConfig {
		dir = "custom-hooks"
	}
	markerProgram(t, filepath.Join(store, dir, "reference-transaction"), marker, false)
	if hookCase == trackedHooksPathConfig {
		tgit(t, store, "config", "core.hooksPath", dir)
	}
}

func hookRan(marker string) bool {
	_, err := os.Stat(marker)
	return err == nil
}

func commitAll(t *testing.T, repo string, force ...string) {
	t.Helper()
	if _, err := os.Lstat(filepath.Join(repo, ".git")); err != nil {
		tgit(t, repo, "init", "-q", "-b", "main")
	}
	tgit(t, repo, "add", "-A")
	for _, f := range force {
		tgit(t, repo, "add", "-f", f)
	}
	tgit(t, repo, "commit", "-q", "-m", "the layer")
}

type trackedOrigin struct {
	dir     string
	origin  string
	sibling string
	pin     string
	marker  string
	env     map[string]string
	clones  int
}

// committedOrigin is a repository that commits its hydrated cache, and its store
// unless commit is "cache", with a hook in the store.
func committedOrigin(t *testing.T, commit, hookCase string) *trackedOrigin {
	t.Helper()
	dir := tdir(t)
	sibling, pin := makeSibling(t, dir)
	origin := filepath.Join(dir, "origin")
	makeLayer(t, origin, pin)
	hydrateByHint(t, origin, sibling)
	marker := filepath.Join(dir, "hook-ran")
	if commit == "store and cache" {
		plantHook(t, plainStore(t, origin, sibling, pin), marker, hookCase)
	}
	commitAll(t, origin, ".leji/mounts")
	return &trackedOrigin{dir: dir, origin: origin, sibling: sibling, pin: pin, marker: marker, env: sourceEnv(sibling)}
}

func freshClone(t *testing.T, o *trackedOrigin, flags ...string) string {
	t.Helper()
	o.clones++
	clone := filepath.Join(o.dir, fmt.Sprintf("clone-%d", o.clones))
	withEnv(o.env, func() {
		tgit(t, o.dir, append(append([]string{"clone", "-q"}, flags...), o.origin, clone)...)
	})
	return clone
}

type plantedFixture struct {
	dir, root, sibling, pin, store, marker string
}

// plantedLayer is a committed layer with nothing under `.leji/` tracked, and an
// untracked store.
func plantedLayer(t *testing.T) plantedFixture {
	t.Helper()
	dir := tdir(t)
	sibling, pin := makeSibling(t, dir)
	root := filepath.Join(dir, "host")
	makeLayer(t, root, pin)
	commitAll(t, root)
	store := plainStore(t, root, sibling, pin)
	return plantedFixture{dir: dir, root: root, sibling: sibling, pin: pin, store: store, marker: filepath.Join(dir, "hook-ran")}
}

// --- Recorders -------------------------------------------------------------------

type gitCall struct {
	cwd  string
	env  []string
	args []string
}

// gitRecorder is a stand-in `git` first on PATH that logs each call, its working
// directory and the pathspec variables it was given, then runs the real git. POSIX
// only.
func gitRecorder(t *testing.T) (map[string]string, func() []gitCall) {
	t.Helper()
	dir := tdir(t)
	log := filepath.Join(dir, "calls.log")
	var vars []string
	for _, v := range pathspecVariableNames {
		vars = append(vars, `"${`+v+`-unset}"`)
	}
	script := strings.Join([]string{
		"#!/bin/sh",
		"{",
		`  printf '%s\037' "$(pwd -P)"`,
		`  printf '%s,' ` + strings.Join(vars, " "),
		`  printf '\037'`,
		`  for a in "$@"; do printf '%s\037' "$a"; done`,
		`  printf '\036'`,
		"} >> '" + log + "'",
		"exec '" + realGit(t) + "' \"$@\"",
		"",
	}, "\n")
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"PATH": dir + string(os.PathListSeparator) + os.Getenv("PATH")}
	calls := func() []gitCall {
		raw, err := os.ReadFile(log)
		if err != nil {
			return nil
		}
		var out []gitCall
		for _, record := range strings.Split(string(raw), "\x1e") {
			if record == "" {
				continue
			}
			fields := strings.Split(record, "\x1f")
			vars := strings.Split(fields[1], ",")
			out = append(out, gitCall{cwd: fields[0], env: vars[:len(vars)-1], args: fields[2 : len(fields)-1]})
		}
		return out
	}
	return env, calls
}

// gitTarget is the repository a recorded call ran in: its `-C` operand after the
// role's values.
func gitTarget(c gitCall) string {
	if i := slices.Index(c.args, "-C"); i >= 0 && i+1 < len(c.args) {
		return c.args[i+1]
	}
	return c.cwd
}

func listings(calls []gitCall) []gitCall {
	var out []gitCall
	for _, c := range calls {
		if slices.Contains(c.args, "ls-files") {
			out = append(out, c)
		}
	}
	return out
}

func isUnder(p, dir string) bool {
	return strings.HasPrefix(p, dir+string(filepath.Separator))
}

// dirFolds is whether dir folds case, asked as the module asks: an entry's swapped
// spelling finds it while the listing does not hold that spelling.
func dirFolds(t *testing.T, dir string) bool {
	t.Helper()
	probe := filepath.Join(dir, "Case-Probe")
	if err := os.WriteFile(probe, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(probe)
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.Name() == "cASE-pROBE" {
			return false
		}
	}
	_, err = os.Lstat(filepath.Join(dir, "cASE-pROBE"))
	return err == nil
}

// --- The outcomes ----------------------------------------------------------------

type trackedFinding struct {
	Rule    string `json:"rule"`
	Message string `json:"message"`
	Detail  string `json:"detail"`
}

func trackedFindingsOf(t *testing.T, r ran) []trackedFinding {
	t.Helper()
	var doc struct {
		Findings []trackedFinding `json:"findings"`
	}
	if err := json.Unmarshal([]byte(r.stdout), &doc); err != nil {
		t.Fatalf("a JSON document: %v\n%s%s", err, r.stdout, r.stderr)
	}
	return doc.Findings
}

type conformanceDoc struct {
	VerifiedLevel string `json:"verifiedLevel"`
	Items         []struct {
		ID     string `json:"id"`
		Status string `json:"status"`
		Detail string `json:"detail"`
	} `json:"items"`
}

func pinReachable(t *testing.T, r ran) (status, detail, level string) {
	t.Helper()
	var doc conformanceDoc
	if err := json.Unmarshal([]byte(r.stdout), &doc); err != nil {
		t.Fatalf("a conformance document: %v\n%s%s", err, r.stdout, r.stderr)
	}
	for _, item := range doc.Items {
		if item.ID == "pin-reachable" {
			return item.Status, item.Detail, doc.VerifiedLevel
		}
	}
	return "", "", doc.VerifiedLevel
}

// assertNotHydrated: `validate`, its availability mode and `conformance
// --federation=verify` treat the mount as not hydrated, from outcomes they already
// have.
func assertNotHydrated(t *testing.T, root string, env map[string]string, label string, storeDetail bool) {
	t.Helper()
	v := cliRun(t, []string{"validate", "--json", "--root", root}, env)
	if v.code != 0 {
		t.Fatalf("%s: validate exit %d\n%s%s", label, v.code, v.stdout, v.stderr)
	}
	if !slices.ContainsFunc(trackedFindingsOf(t, v), func(f trackedFinding) bool { return f.Rule == "mount-unavailable" }) {
		t.Fatalf("%s: validate reports mount-unavailable\n%s", label, v.stdout)
	}
	f := cliRun(t, []string{"validate", "--federation=available", "--json", "--root", root}, env)
	if f.code != 1 {
		t.Fatalf("%s: validate --federation=available exit %d", label, f.code)
	}
	message := ""
	for _, x := range trackedFindingsOf(t, f) {
		if x.Rule == "mount-enforcement" {
			message = x.Message
			break
		}
	}
	if !strings.Contains(message, "is not hydrated") {
		t.Fatalf("%s: the mount is not hydrated: %q", label, message)
	}
	c := cliRun(t, []string{"conformance", "--federation=verify", "--json", "--root", root}, env)
	status, detail, level := pinReachable(t, c)
	if status != "unknown" {
		t.Fatalf("%s: pin-reachable is unknown, got %q", label, status)
	}
	if storeDetail && !strings.Contains(detail, "the managed store could not be initialized") {
		t.Fatalf("%s: detail %q", label, detail)
	}
	if level == "federated" {
		t.Fatalf("%s: the federated level is not awarded", label)
	}
}

// refusingCommands are the four mounts commands that refuse, with every flag form but
// `update-pin --fetch`, which has a test of its own.
var refusingCommands = [][]string{
	{"mounts", "status", "--json"},
	{"mounts", "status", "--check-integrity", "--json"},
	{"mounts", "locate", trackedMountName, "--json"},
	{"mounts", "update-pin", trackedMountName},
	{"mounts", "hydrate"},
	{"mounts", "hydrate", "--fetch"},
}

var updatePinFetch = []string{"mounts", "update-pin", trackedMountName, "--fetch"}

func assertRefused(t *testing.T, root string, args []string, env map[string]string, refusal, label string) {
	t.Helper()
	r := cliRun(t, append(append([]string{}, args...), "--root", root), env)
	command := strings.Join(args, " ")
	if r.code != 1 {
		t.Fatalf("%s: `%s` exit %d\n%s%s", label, command, r.code, r.stdout, r.stderr)
	}
	if r.stderr != refusal {
		t.Fatalf("%s: `%s` refuses\n got %q\nwant %q", label, command, r.stderr, refusal)
	}
	if r.stdout != "" {
		t.Fatalf("%s: `%s` prints no document: %q", label, command, r.stdout)
	}
}

// --- A committed store and cache, each command in a fresh clone -------------------

func TestMountsTrackedEveryCommandRefusesACommittedStoreAndCache(t *testing.T) {
	trackedGitEnv(t)
	for _, hookCase := range trackedHookCases {
		o := committedOrigin(t, "store and cache", hookCase)
		label := "the store's " + hookCase
		for _, args := range refusingCommands {
			clone := freshClone(t, o)
			assertRefused(t, clone, args, o.env, trackedRefusal(firstListed(t, clone, ".leji/mounts")), label)
			if hookRan(o.marker) {
				t.Fatalf("%s: `%s` runs no hook", label, strings.Join(args, " "))
			}
		}
		for _, check := range []string{"validate", "validate --federation=available", "conformance --federation=verify"} {
			clone := freshClone(t, o)
			assertNotHydrated(t, clone, o.env, label+", "+check, true)
			if hookRan(o.marker) {
				t.Fatalf("%s: %s runs no hook", label, check)
			}
		}
	}
}

func TestMountsTrackedUpdatePinFetchRefuses(t *testing.T) {
	trackedGitEnv(t)
	for _, hookCase := range trackedHookCases {
		o := committedOrigin(t, "store and cache", hookCase)
		clone := freshClone(t, o)
		label := "the store's " + hookCase
		assertRefused(t, clone, updatePinFetch, o.env, trackedRefusal(firstListed(t, clone, ".leji/mounts")), label)
		if hookRan(o.marker) {
			t.Fatalf("%s: no hook runs", label)
		}
	}
}

func TestMountsTrackedCommittedCacheAloneIsRefusedAndIsNotHydration(t *testing.T) {
	trackedGitEnv(t)
	o := committedOrigin(t, "cache", trackedHooksDirectory)
	for _, args := range append(slices.Clone(refusingCommands), updatePinFetch) {
		clone := freshClone(t, o)
		assertRefused(t, clone, args, o.env, trackedRefusal(firstListed(t, clone, ".leji/mounts")), "a committed cache")
	}
	assertNotHydrated(t, freshClone(t, o), o.env, "a committed cache", true)
}

// --- A repository git will not list ----------------------------------------------

type hydratedFixture struct {
	dir, root string
	env       map[string]string
}

// hydratedLayer is a hydrated layer at dir/host, committed with nothing under
// `.leji/` tracked when inRepository.
func hydratedLayer(t *testing.T, inRepository bool) hydratedFixture {
	t.Helper()
	dir := tdir(t)
	sibling, pin := makeSibling(t, dir)
	root := filepath.Join(dir, "host")
	makeLayer(t, root, pin)
	hydrateByHint(t, root, sibling)
	if inRepository {
		commitAll(t, root)
	}
	return hydratedFixture{dir: dir, root: root, env: sourceEnv(sibling)}
}

func TestMountsTrackedUnlistedRepositoryIsRefusedWithASentenceOfItsOwn(t *testing.T) {
	trackedGitEnv(t)
	kinds := []struct {
		name string
		make func() (string, map[string]string)
	}{
		{"another owner", func() (string, map[string]string) {
			l := hydratedLayer(t, true)
			return l.root, joinEnv(l.env, map[string]string{"GIT_TEST_ASSUME_DIFFERENT_OWNER": "1"})
		}},
		{"a damaged index", func() (string, map[string]string) {
			l := hydratedLayer(t, true)
			f, err := os.OpenFile(filepath.Join(l.root, ".git", "index"), os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.WriteAt([]byte("XXXX"), 0); err != nil {
				t.Fatal(err)
			}
			f.Close()
			return l.root, l.env
		}},
		{"a .git that is not a repository", func() (string, map[string]string) {
			l := hydratedLayer(t, false)
			if err := os.Mkdir(filepath.Join(l.root, ".git"), 0o755); err != nil {
				t.Fatal(err)
			}
			return l.root, joinEnv(l.env, map[string]string{"GIT_CEILING_DIRECTORIES": l.dir})
		}},
	}
	for _, kind := range kinds {
		root, env := kind.make()
		refusal := unlistedRefusal("git ls-files exited 128")
		for _, args := range append(slices.Clone(refusingCommands), updatePinFetch) {
			assertRefused(t, root, args, env, refusal, kind.name)
		}
		// Another owner's checkout also refuses the local source's upload-pack, so the
		// reachability check stops at the source there.
		assertNotHydrated(t, root, env, kind.name, kind.name != "another owner")
	}
}

func TestMountsTrackedListingPastTheLimitOrUnfinishedIsUnknownWithItsCause(t *testing.T) {
	if trackedOnWindows {
		t.Skip("the stand-in git is a POSIX shell script")
	}
	trackedGitEnv(t)
	l := hydratedLayer(t, true)
	real := realGit(t)
	for _, c := range []struct{ name, body, cause string }{
		{"printed more than 64 MiB", "head -c 67108865 /dev/zero; exit 0", "git ls-files printed more than 64 MiB"},
		{"did not finish", "kill -KILL $$", "git ls-files did not finish"},
	} {
		dir := tdir(t)
		script := "#!/bin/sh\nfor a in \"$@\"; do if [ \"$a\" = ls-files ]; then " + c.body + "; fi; done\nexec '" + real + "' \"$@\"\n"
		if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		var answer mounts.TrackedAnswer
		withEnv(map[string]string{"PATH": dir + string(os.PathListSeparator) + os.Getenv("PATH")}, func() {
			answer = answerFor(l.root)
		})
		if want := (mounts.TrackedAnswer{State: "unknown", Cause: c.cause}); answer != want {
			t.Fatalf("%s: %+v, want %+v", c.name, answer, want)
		}
		if got := "leji: " + mounts.TrackedMountsRefusal(l.root, answer) + "\n"; got != unlistedRefusal(c.cause) {
			t.Fatalf("%s: %q", c.name, got)
		}
	}
}

func TestMountsTrackedNoGitAnswersNoneAndACommittedCacheIsPresentButUnverified(t *testing.T) {
	trackedGitEnv(t)
	o := committedOrigin(t, "cache", trackedHooksDirectory)
	clone := freshClone(t, o)
	empty := map[string]string{"PATH": tdir(t)}
	var answer mounts.TrackedAnswer
	withEnv(empty, func() { answer = answerFor(clone) })
	if answer != (mounts.TrackedAnswer{State: "none"}) {
		t.Fatalf("answer %+v", answer)
	}
	r := cliRun(t, []string{"mounts", "locate", trackedMountName, "--json", "--root", clone}, empty)
	var located struct {
		Present  bool   `json:"present"`
		Verified bool   `json:"verified"`
		Detail   string `json:"detail"`
	}
	if err := json.Unmarshal([]byte(r.stdout), &located); err != nil {
		t.Fatalf("%v\n%s%s", err, r.stdout, r.stderr)
	}
	if !located.Present || located.Verified || !strings.HasPrefix(located.Detail, "projection present but not verified") {
		t.Fatalf("located %+v", located)
	}
}

func TestMountsTrackedNoListingStartsOutsideAnyRepositoryOrBelowACeiling(t *testing.T) {
	if trackedOnWindows {
		t.Skip("the git recorder is a POSIX shell script")
	}
	trackedGitEnv(t)
	outside := tdir(t)
	_, pin := makeSibling(t, outside)
	alone := filepath.Join(outside, "host")
	makeLayer(t, alone, pin)
	enclosing := tdir(t)
	tgit(t, enclosing, "init", "-q", "-b", "main")
	below := filepath.Join(enclosing, "a", "host")
	makeLayer(t, below, pin)
	for _, c := range []struct{ label, root, ceiling string }{
		{"outside any repository", alone, outside},
		{"below a ceiling between the layer and an enclosing repository", below, filepath.Join(enclosing, "a")},
	} {
		recorder, calls := gitRecorder(t)
		env := joinEnv(recorder, map[string]string{"GIT_CEILING_DIRECTORIES": c.ceiling})
		var answer mounts.TrackedAnswer
		withEnv(env, func() { answer = answerFor(c.root) })
		if answer != (mounts.TrackedAnswer{State: "none"}) {
			t.Fatalf("%s: %+v", c.label, answer)
		}
		cliRun(t, []string{"mounts", "hydrate", "--json", "--root", c.root}, env)
		cliRun(t, []string{"mounts", "status", "--json", "--root", c.root}, env)
		if got := listings(calls()); len(got) != 0 {
			t.Fatalf("%s: no git ls-files starts, got %+v", c.label, got)
		}
	}
}

// A guard on the rule that the search looks at every directory up to the root: git
// never excludes the directory it starts in, so a ceiling there hides nothing.
func TestMountsTrackedACeilingAtTheRootOrInsideItNeverHidesTheRootsRepository(t *testing.T) {
	trackedGitEnv(t)
	l := hydratedLayer(t, true)
	trackOneCacheFile(t, l.root)
	for _, ceiling := range []string{l.root, filepath.Join(l.root, ".leji")} {
		r := cliRun(t, []string{"mounts", "hydrate", "--root", l.root}, map[string]string{"GIT_CEILING_DIRECTORIES": ceiling})
		if r.code != 1 || r.stderr != trackedRefusal(".leji/mounts/cache/x") {
			t.Fatalf("a ceiling at %s: exit %d, %q", ceiling, r.code, r.stderr)
		}
	}
}

func trackOneCacheFile(t *testing.T, root string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, ".leji", "mounts", "cache"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".leji", "mounts", "cache", "x"), []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	tgit(t, root, "add", "-f", ".leji/mounts/cache/x")
}

// A guard: the role writes each pathspec's magic itself, and a variable that would
// have git read that magic as part of the name is not passed on.
func TestMountsTrackedAnInheritedLiteralPathspecsVariableDoesNotHideATrackedFile(t *testing.T) {
	trackedGitEnv(t)
	l := hydratedLayer(t, true)
	trackOneCacheFile(t, l.root)
	r := cliRun(t, []string{"mounts", "hydrate", "--root", l.root}, map[string]string{"GIT_LITERAL_PATHSPECS": "1"})
	if r.code != 1 || r.stderr != trackedRefusal(".leji/mounts/cache/x") {
		t.Fatalf("exit %d, %q", r.code, r.stderr)
	}
}

// --- An untracked store carrying a hook ------------------------------------------

var (
	configHookGateOnce   sync.Once
	configHookGateReason string
)

// configHookGate measures, in a throwaway repository, whether this git runs hooks
// configuration defines and whether the event switch stops them. A case that needs
// both runs only where both hold (the answer is then empty); otherwise the answer
// names the one that is missing.
func configHookGate(t *testing.T) string {
	t.Helper()
	configHookGateOnce.Do(func() {
		dir := tdir(t)
		repo := filepath.Join(dir, "repo")
		tgit(t, dir, "init", "-q", "-b", "main", repo)
		tgit(t, repo, "commit", "-q", "--allow-empty", "-m", "seed")
		marker := filepath.Join(dir, "ran")
		tgit(t, repo, "config", "hook.gate.command", filepath.ToSlash(markerProgram(t, filepath.Join(dir, "prog"), marker, false)))
		tgit(t, repo, "config", "hook.gate.event", "reference-transaction")
		tgit(t, repo, "update-ref", "refs/heads/a", "HEAD")
		runsThem := hookRan(marker)
		os.Remove(marker)
		tgit(t, repo, "-c", "hook.reference-transaction.enabled=false", "update-ref", "refs/heads/b", "HEAD")
		switch {
		case !runsThem:
			configHookGateReason = "this git does not run configuration-defined hooks"
		case hookRan(marker):
			configHookGateReason = "this git runs configuration-defined hooks and has no command-line switch for them"
		}
	})
	return configHookGateReason
}

// looseObjectsPastAutoGc writes loose objects in the store past `gc.auto=1`, so a
// fetch's automatic maintenance decides to collect garbage and raises `pre-auto-gc`.
// Git counts the loose objects in one fan-out directory, so the objects are chosen to
// land there.
func looseObjectsPastAutoGc(t *testing.T, store string) {
	t.Helper()
	written := 0
	for n := 0; written < 3; n++ {
		body := fmt.Sprintf("loose %d\n", n)
		raw := append([]byte(fmt.Sprintf("blob %d\x00", len(body))), body...)
		sum := sha1.Sum(raw)
		oid := hex.EncodeToString(sum[:])
		if !strings.HasPrefix(oid, "17") {
			continue
		}
		var z bytes.Buffer
		w := zlib.NewWriter(&z)
		w.Write(raw)
		w.Close()
		if err := os.MkdirAll(filepath.Join(store, "objects", "17"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(store, "objects", "17", oid[2:]), z.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
		written++
	}
}

func autoGcConfig(t *testing.T, store string) {
	t.Helper()
	for _, kv := range [][2]string{
		{"maintenance.auto", "true"},
		{"maintenance.strategy", "gc"},
		{"maintenance.autoDetach", "false"},
		{"gc.auto", "1"},
		{"gc.autoDetach", "false"},
	} {
		tgit(t, store, "config", kv[0], kv[1])
	}
	looseObjectsPastAutoGc(t, store)
}

// fetchCopy runs a plain fetch into a copy of store, with values ahead of its
// configuration: what the role's fetch would do without the rest of its values.
func fetchCopy(t *testing.T, store, sibling string, values []string) {
	t.Helper()
	copyDir := store + "-copy"
	os.RemoveAll(copyDir)
	if err := os.CopyFS(copyDir, os.DirFS(store)); err != nil {
		t.Fatal(err)
	}
	tgit(t, store, append(slices.Clone(values), "-C", copyDir, "fetch", "-q", sibling, "+refs/heads/main:refs/leji-test/copy")...)
	os.RemoveAll(copyDir)
}

type planting struct {
	name  string
	gated bool
	plant func(store, marker, sibling string)
}

func plantings(t *testing.T) []planting {
	var out []planting
	for _, hookCase := range trackedHookCases {
		out = append(out, planting{name: "the store's " + hookCase, plant: func(store, marker, _ string) {
			plantHook(t, store, marker, hookCase)
		}})
	}
	return append(out,
		planting{name: "a reference-transaction hook the store configuration defines", gated: true, plant: func(store, marker, sibling string) {
			tgit(t, store, "config", "hook.leji-test.command", filepath.ToSlash(markerProgram(t, store+"-prog", marker, false)))
			tgit(t, store, "config", "hook.leji-test.event", "reference-transaction")
			// The setup is live: without the switch, this git runs the hook on a fetch.
			fetchCopy(t, store, sibling, nil)
			if !hookRan(marker) {
				t.Fatal("without the switch, the configuration-defined hook runs on a fetch")
			}
			os.Remove(marker)
		}},
		planting{name: "a pre-auto-gc hook in the store's hooks directory", plant: func(store, marker, sibling string) {
			autoGcConfig(t, store)
			markerProgram(t, filepath.Join(store, "hooks", "pre-auto-gc"), marker, false)
			// The setup raises the event: the hook runs on a plain fetch into a copy.
			fetchCopy(t, store, sibling, nil)
			if !hookRan(marker) {
				t.Fatal("a fetch's automatic maintenance raises pre-auto-gc in this setup")
			}
			os.Remove(marker)
		}},
		planting{name: "a pre-auto-gc hook the store configuration defines", gated: true, plant: func(store, marker, sibling string) {
			autoGcConfig(t, store)
			tgit(t, store, "config", "hook.leji-test.command", filepath.ToSlash(markerProgram(t, store+"-prog", marker, false)))
			tgit(t, store, "config", "hook.leji-test.event", "pre-auto-gc")
			// Without this event's own switch, the role's other values do not stop it.
			fetchCopy(t, store, sibling, roleGitPrefix[1:len(roleGitPrefix)-2])
			if !hookRan(marker) {
				t.Fatal("without its switch, the pre-auto-gc hook runs")
			}
			os.Remove(marker)
		}},
	)
}

// fetchingCommands are the three commands that fetch, each succeeding as it does on
// an untracked store.
var fetchingCommands = []struct {
	args  []string
	check func(t *testing.T, r ran)
}{
	{updatePinFetch, func(t *testing.T, r ran) {
		if r.code != 0 {
			t.Fatalf("exit %d\n%s%s", r.code, r.stdout, r.stderr)
		}
	}},
	{[]string{"mounts", "hydrate", "--fetch", "--json"}, func(t *testing.T, r ran) {
		var doc struct {
			Outcomes []struct {
				Status string `json:"status"`
			} `json:"outcomes"`
		}
		if r.code != 0 || json.Unmarshal([]byte(r.stdout), &doc) != nil || len(doc.Outcomes) == 0 || doc.Outcomes[0].Status != "hydrated" {
			t.Fatalf("exit %d\n%s%s", r.code, r.stdout, r.stderr)
		}
	}},
	{[]string{"conformance", "--federation=verify", "--json"}, func(t *testing.T, r ran) {
		if status, _, _ := pinReachable(t, r); status != "pass" {
			t.Fatalf("pin-reachable %q\n%s", status, r.stdout)
		}
	}},
}

func TestMountsTrackedUntrackedStoreHooks(t *testing.T) {
	trackedGitEnv(t)
	for _, p := range plantings(t) {
		if reason := configHookGate(t); p.gated && reason != "" {
			t.Logf("skipped, %s: %s", p.name, reason)
			continue
		}
		for _, command := range fetchingCommands {
			l := plantedLayer(t)
			p.plant(l.store, l.marker, l.sibling)
			r := cliRun(t, append(slices.Clone(command.args), "--root", l.root), sourceEnv(l.sibling))
			command.check(t, r)
			if hookRan(l.marker) {
				t.Fatalf("%s: `%s` runs no hook", p.name, strings.Join(command.args, " "))
			}
		}
	}
	// The hooks path names a place no file can stand under: below a device on POSIX,
	// and through a name Windows does not allow on Windows.
	l := plantedLayer(t)
	drive := filepath.VolumeName(l.store) + string(filepath.Separator)
	hooksPath := "/dev/null/?"
	if trackedOnWindows {
		hooksPath = filepath.Join(drive, "dev", "null", "?")
	}
	if err := os.MkdirAll(hooksPath, 0o755); err == nil {
		if err := os.WriteFile(filepath.Join(hooksPath, "reference-transaction"), nil, 0o755); err == nil {
			t.Fatal("nothing can be created at the hooks path")
		}
	}
	if trackedOnWindows && os.Getenv("CI") != "" {
		// Plain `/dev/null` names this ordinary path on Windows, which any user can make.
		plain := filepath.Join(drive, "dev", "null")
		_, statErr := os.Stat(plain)
		made := statErr != nil
		markerProgram(t, filepath.Join(plain, "reference-transaction"), l.marker, false)
		defer func() {
			os.Remove(filepath.Join(plain, "reference-transaction"))
			if made {
				os.RemoveAll(filepath.Join(drive, "dev"))
			}
		}()
		r := cliRun(t, []string{"mounts", "update-pin", trackedMountName, "--fetch", "--root", l.root}, sourceEnv(l.sibling))
		if r.code != 0 {
			t.Fatalf("exit %d\n%s%s", r.code, r.stdout, r.stderr)
		}
		if hookRan(l.marker) {
			t.Fatal("a hook where plain /dev/null points does not run")
		}
	}
}

func TestMountsTrackedTheExtTransportIsRefused(t *testing.T) {
	trackedGitEnv(t)
	l := plantedLayer(t)
	prog := markerProgram(t, l.store+"-prog", l.marker, true)
	tgit(t, l.store, "config", "url.ext::"+filepath.ToSlash(prog)+" .insteadOf", acmeSource)
	tgit(t, l.store, "config", "protocol.ext.allow", "always")
	// The store's own configuration is the only route to the source: the web and ssh
	// transports are closed, so nothing can reach a network either way.
	env := joinEnv(map[string]string{"GIT_ALLOW_PROTOCOL": envUnset},
		configEnv([2]string{"protocol.https.allow", "never"}, [2]string{"protocol.ssh.allow", "never"}))
	r := cliRun(t, []string{"mounts", "hydrate", "--fetch", "--json", "--root", l.root}, env)
	if r.code != 0 {
		t.Fatalf("exit %d\n%s%s", r.code, r.stdout, r.stderr)
	}
	got := trackedFindingsOf(t, r)
	if len(got) != 1 || got[0].Rule != "mount-witness-refresh-failed" ||
		got[0].Detail != "witness: the tracking ref could not be fetched from the source" {
		t.Fatalf("findings %+v", got)
	}
	if hookRan(l.marker) {
		t.Fatal("the program the ext address names does not run")
	}
}

// --- The layouts a check from the layer root misses ------------------------------

// moveInIndex rewrites every index path under from to begin with to instead.
func moveInIndex(t *testing.T, repo, from, to string) {
	t.Helper()
	cmd := exec.Command("git", "ls-files", "-s", "-z", "--", from)
	cmd.Dir = repo
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	tgit(t, repo, "rm", "-r", "-q", "--cached", from)
	var info strings.Builder
	for _, e := range strings.Split(string(out), "\x00") {
		if e != "" {
			info.WriteString(strings.Replace(e, "\t"+from+"/", "\t"+to+"/", 1) + "\x00")
		}
	}
	tgitIn(t, repo, info.String(), "update-index", "-z", "--index-info")
}

func assertLayoutRefused(t *testing.T, root string, o *trackedOrigin, named, label string) {
	t.Helper()
	assertRefused(t, root, []string{"mounts", "hydrate"}, o.env, trackedRefusal(named), label)
	assertRefused(t, root, []string{"mounts", "locate", trackedMountName, "--json"}, o.env, trackedRefusal(named), label)
	for _, args := range [][]string{updatePinFetch, {"mounts", "hydrate", "--fetch"}} {
		cliRun(t, append(slices.Clone(args), "--root", root), o.env)
		if hookRan(o.marker) {
			t.Fatalf("%s: `%s` runs no hook", label, strings.Join(args, " "))
		}
	}
}

func TestMountsTrackedCaseFolded(t *testing.T) {
	trackedGitEnv(t)
	o := committedOrigin(t, "store and cache", trackedHooksDirectory)
	if !dirFolds(t, o.dir) {
		t.Skip("this directory keeps letter case apart")
	}
	moveInIndex(t, o.origin, ".leji/mounts", ".Leji/Mounts")
	tgit(t, o.origin, "commit", "-q", "-m", "case")
	// The machine's own `.leji/mounts` exists first, and the checkout writes the tracked
	// case variant into it, so the directory and the index spell it differently.
	clone := freshClone(t, o, "--no-checkout")
	if err := os.MkdirAll(filepath.Join(clone, ".leji", "mounts"), 0o755); err != nil {
		t.Fatal(err)
	}
	tgit(t, clone, "reset", "-q", "--hard")
	top, _ := os.ReadDir(clone)
	inner, _ := os.ReadDir(filepath.Join(clone, ".leji"))
	names := func(es []os.DirEntry) []string {
		var out []string
		for _, e := range es {
			out = append(out, e.Name())
		}
		return out
	}
	if !slices.Contains(names(top), ".leji") || slices.Contains(names(top), ".Leji") || !slices.Contains(names(inner), "mounts") {
		t.Fatalf("the directory keeps the machine's spelling: %v %v", names(top), names(inner))
	}
	named := firstListed(t, clone, ".Leji/Mounts")
	if _, err := os.Lstat(filepath.Join(clone, ".leji", "mounts", filepath.FromSlash(strings.TrimPrefix(named, ".Leji/Mounts/")))); err != nil {
		t.Fatalf("the checkout wrote into the machine's directory: %v", err)
	}
	if got := answerFor(clone); got != (mounts.TrackedAnswer{State: "tracked", Path: named}) {
		t.Fatalf("answer %+v", got)
	}
	// The probe is what finds it: answered as a directory that keeps case apart, the
	// same layout reads as nothing tracked.
	if got := answerFor(clone, func(string, string) bool { return false }); got != (mounts.TrackedAnswer{State: "none"}) {
		t.Fatalf("answer without the probe %+v", got)
	}
	assertLayoutRefused(t, clone, o, named, "a case-folded path")
}

// A guard: where case is kept apart, a tracked `.Leji/Mounts` is another directory.
func TestMountsTrackedCaseKeptApart(t *testing.T) {
	trackedGitEnv(t)
	o := committedOrigin(t, "cache", trackedHooksDirectory)
	if dirFolds(t, o.dir) {
		t.Skip("this directory folds letter case")
	}
	moveInIndex(t, o.origin, ".leji/mounts", ".Leji/Mounts")
	tgit(t, o.origin, "commit", "-q", "-m", "case")
	assertPlainPins(t, freshClone(t, o), o.env, nil)
}

func TestMountsTrackedAnInheritedIcasePathspecsVariableDoesNotFoldAQuery(t *testing.T) {
	trackedGitEnv(t)
	o := committedOrigin(t, "cache", trackedHooksDirectory)
	if dirFolds(t, o.dir) {
		t.Skip("this directory folds letter case")
	}
	moveInIndex(t, o.origin, ".leji/mounts", ".Leji/Mounts")
	tgit(t, o.origin, "commit", "-q", "-m", "case")
	assertPlainPins(t, freshClone(t, o), o.env, map[string]string{"GIT_ICASE_PATHSPECS": "1"})
}

func TestMountsTrackedLinkInsideTheRootIsRefusedNamingTheTarget(t *testing.T) {
	if trackedOnWindows {
		t.Skip("the fixture commits a symbolic link")
	}
	trackedGitEnv(t)
	dir := tdir(t)
	sibling, pin := makeSibling(t, dir)
	origin := filepath.Join(dir, "origin")
	makeLayer(t, origin, pin)
	hydrateByHint(t, origin, sibling)
	marker := filepath.Join(dir, "hook-ran")
	plantHook(t, plainStore(t, origin, sibling, pin), marker, trackedHooksDirectory)
	if err := os.Rename(filepath.Join(origin, ".leji"), filepath.Join(origin, "inner")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("inner", filepath.Join(origin, ".leji")); err != nil {
		t.Fatal(err)
	}
	commitAll(t, origin, "inner/mounts", ".leji")
	o := &trackedOrigin{dir: dir, origin: origin, sibling: sibling, pin: pin, marker: marker, env: sourceEnv(sibling)}
	clone := freshClone(t, o)
	assertLayoutRefused(t, clone, o, firstListed(t, clone, "inner/mounts"), "a link inside the root")
}

func TestMountsTrackedALayerRootShapedAsABareRepositoryIsRefused(t *testing.T) {
	trackedGitEnv(t)
	dir := tdir(t)
	sibling, pin := makeSibling(t, dir)
	origin := filepath.Join(dir, "origin")
	layer := filepath.Join(origin, "layer")
	makeLayer(t, layer, pin)
	hydrateByHint(t, layer, sibling)
	marker := filepath.Join(dir, "hook-ran")
	plantHook(t, plainStore(t, layer, sibling, pin), marker, trackedHooksDirectory)
	for _, d := range []string{"objects", "refs"} {
		if err := os.Mkdir(filepath.Join(layer, d), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(layer, d, "keep"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(layer, "HEAD"), []byte("ref: refs/heads/main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	commitAll(t, origin, "layer/.leji/mounts")
	o := &trackedOrigin{dir: dir, origin: origin, sibling: sibling, pin: pin, marker: marker, env: sourceEnv(sibling)}
	clone := freshClone(t, o)
	named := strings.TrimPrefix(firstListed(t, clone, "layer/.leji/mounts"), "layer/")
	assertLayoutRefused(t, filepath.Join(clone, "layer"), o, named, "a shaped layer root")
}

func TestMountsTrackedASubmoduleAtLejiThatTracksTheFilesIsRefused(t *testing.T) {
	trackedGitEnv(t)
	dir := tdir(t)
	sibling, pin := makeSibling(t, dir)
	origin := filepath.Join(dir, "origin")
	makeLayer(t, origin, pin)
	hydrateByHint(t, origin, sibling)
	marker := filepath.Join(dir, "hook-ran")
	plantHook(t, plainStore(t, origin, sibling, pin), marker, trackedHooksDirectory)
	inner := filepath.Join(dir, "leji-dir")
	if err := os.Rename(filepath.Join(origin, ".leji"), inner); err != nil {
		t.Fatal(err)
	}
	commitAll(t, inner, "mounts")
	env := sourceEnv(sibling)
	tgit(t, origin, "init", "-q", "-b", "main")
	withEnv(env, func() { tgit(t, origin, "submodule", "add", "-q", inner, ".leji") })
	commitAll(t, origin)
	o := &trackedOrigin{dir: dir, origin: origin, sibling: sibling, pin: pin, marker: marker, env: env}
	clone := freshClone(t, o, "--recurse-submodules")
	named := ".leji/" + firstListed(t, filepath.Join(clone, ".leji"), "mounts")
	assertLayoutRefused(t, clone, o, named, "a submodule at .leji")
}

func TestMountsTrackedANameOutsideASCIIIsNamedAsItIs(t *testing.T) {
	trackedGitEnv(t)
	l := hydratedLayer(t, true)
	name := "x-\u00e9.txt"
	if err := os.MkdirAll(filepath.Join(l.root, ".leji", "mounts"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(l.root, ".leji", "mounts", name), []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	tgit(t, l.root, "add", "-f", ".leji/mounts/"+name)
	r := cliRun(t, []string{"mounts", "hydrate", "--root", l.root}, nil)
	if r.code != 1 || r.stderr != trackedRefusal(".leji/mounts/"+name) {
		t.Fatalf("exit %d, %q", r.code, r.stderr)
	}
}

func TestTheErrorLineOfARefusedMountsCommandATrackedFileNameHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	trackedGitEnv(t)
	// U+007F and U+009B, and U+001B with them where the platform accepts it in a name.
	for _, row := range []struct{ name, shown string }{
		{"x-\x7f\u009b.txt", `x-\u007f\u009b.txt`},
		{"x-\x1b\x7f\u009b.txt", `x-\u001b\u007f\u009b.txt`},
	} {
		l := hydratedLayer(t, true)
		if err := os.MkdirAll(filepath.Join(l.root, ".leji", "mounts"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(l.root, ".leji", "mounts", row.name), []byte("x\n"), 0o644); err != nil {
			t.Logf("this platform refuses %q as a name", row.name)
			continue
		}
		tgit(t, l.root, "add", "-f", ".leji/mounts/"+row.name)
		for _, args := range [][]string{
			{"mounts", "status"},
			{"mounts", "locate", "x"},
			{"mounts", "update-pin", "x"},
			{"mounts", "hydrate"},
		} {
			label := strings.Join(args, " ")
			r := cliRun(t, append(args, "--root", l.root), nil)
			if r.code != 1 {
				t.Fatalf("%s: exit %d", label, r.code)
			}
			if r.stderr != trackedRefusal(".leji/mounts/"+row.shown) {
				t.Fatalf("%s: %q", label, r.stderr)
			}
			if controlCharacter.MatchString(r.stderr[:len(r.stderr)-1]) {
				t.Fatalf("%s: standard error holds a control character: %q", label, r.stderr)
			}
			if r.stdout != "" {
				t.Fatalf("%s: standard output %q", label, r.stdout)
			}
		}
	}
}

// A listed path is compared as the file system holds the name, because the path it is
// compared with is built from the file system's own names. Only the path shown is
// decoded, with replacement, so that it is always text.
func TestMountsTrackedAListedPathIsComparedAsTheFileSystemHoldsTheName(t *testing.T) {
	if trackedOnWindows {
		t.Skip("the fixture commits a symbolic link")
	}
	trackedGitEnv(t)
	dir := tdir(t)
	raw := "store-\xff"
	if err := os.Mkdir(filepath.Join(dir, raw), 0o755); err != nil {
		t.Skipf("this file system refuses a name that is not UTF-8: %v", err)
	}
	host := filepath.Join(dir, "host")
	repoWith(t, host, map[string]string{raw + "/mounts/store/x": "x\n"}, map[string]string{".leji": raw})
	want := mounts.TrackedAnswer{State: "tracked", Path: "store-�/mounts/store/x"}
	if got := answerFor(host); got != want {
		t.Fatalf("%+v, want %+v", got, want)
	}
}

// --- The search stays inside what the walk accepted -------------------------------

func repoWith(t *testing.T, dir string, files map[string]string, links map[string]string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	tgit(t, dir, "init", "-q", "-b", "main")
	var rels []string
	for rel, body := range files {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, rel)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		rels = append(rels, rel)
	}
	for rel, target := range links {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, rel)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(dir, rel)); err != nil {
			t.Fatal(err)
		}
		rels = append(rels, rel)
	}
	slices.Sort(rels)
	for _, rel := range rels {
		tgit(t, dir, "add", "-f", rel)
	}
	tgit(t, dir, "commit", "-q", "--allow-empty", "-m", "seed")
}

// Go has no file-system recorder here: this half of the containment check is the
// answer and the git recorder, which names the one listing and where it runs.
func TestMountsTrackedTheSearchStaysInsideWhatTheContainmentWalkAccepted(t *testing.T) {
	if trackedOnWindows {
		t.Skip("the fixtures commit symbolic links and the git recorder is a POSIX shell script")
	}
	trackedGitEnv(t)
	cases := []struct {
		name      string
		make      func(dir string) string
		answer    mounts.TrackedAnswer
		gitRunsIn func(root string) string
	}{
		{".leji a link out of the root, to a repository tracking mounts/", func(dir string) string {
			repoWith(t, filepath.Join(dir, "outside"), map[string]string{"mounts/cache/x": "x\n"}, nil)
			repoWith(t, filepath.Join(dir, "host"), nil, map[string]string{".leji": "../outside"})
			return filepath.Join(dir, "host")
		}, mounts.TrackedAnswer{State: "none"}, func(root string) string { return root }},
		{".leji a link loop", func(dir string) string {
			repoWith(t, filepath.Join(dir, "host"), nil, map[string]string{".leji": ".leji"})
			return filepath.Join(dir, "host")
		}, mounts.TrackedAnswer{State: "none"}, func(root string) string { return root }},
		{".leji a link inside the root", func(dir string) string {
			repoWith(t, filepath.Join(dir, "host"), map[string]string{"inner/mounts/cache/x": "x\n"}, map[string]string{".leji": "inner"})
			return filepath.Join(dir, "host")
		}, mounts.TrackedAnswer{State: "tracked", Path: "inner/mounts/cache/x"}, func(root string) string { return root }},
		{"a submodule at .leji", func(dir string) string {
			repoWith(t, filepath.Join(dir, "sub"), map[string]string{"mounts/cache/x": "x\n"}, nil)
			repoWith(t, filepath.Join(dir, "host"), nil, nil)
			withEnv(configEnv([2]string{"protocol.file.allow", "always"}), func() {
				tgit(t, filepath.Join(dir, "host"), "submodule", "add", "-q", filepath.Join(dir, "sub"), ".leji")
			})
			return filepath.Join(dir, "host")
		}, mounts.TrackedAnswer{State: "tracked", Path: ".leji/mounts/cache/x"}, func(root string) string { return filepath.Join(root, ".leji") }},
		{".leji and mounts links that name the root itself", func(dir string) string {
			repoWith(t, filepath.Join(dir, "host"), nil, map[string]string{".leji": ".", "mounts": "."})
			return filepath.Join(dir, "host")
		}, mounts.TrackedAnswer{State: "tracked", Path: ".leji"}, func(root string) string { return root }},
		{"the same links in a layer below its repository top, tracked there", func(dir string) string {
			repoWith(t, filepath.Join(dir, "top"), map[string]string{"other/x": "x\n"}, map[string]string{"sub/.leji": ".", "sub/mounts": "."})
			return filepath.Join(dir, "top", "sub")
		}, mounts.TrackedAnswer{State: "tracked", Path: ".leji"}, filepath.Dir},
		{"the same links, untracked, below a top that tracks a file outside the layer", func(dir string) string {
			repoWith(t, filepath.Join(dir, "top"), map[string]string{"other/x": "x\n"}, nil)
			sub := filepath.Join(dir, "top", "sub")
			if err := os.Mkdir(sub, 0o755); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{".leji", "mounts"} {
				if err := os.Symlink(".", filepath.Join(sub, name)); err != nil {
					t.Fatal(err)
				}
			}
			return sub
		}, mounts.TrackedAnswer{State: "none"}, filepath.Dir},
	}
	for _, c := range cases {
		root := c.make(tdir(t))
		recorder, calls := gitRecorder(t)
		var answer mounts.TrackedAnswer
		withEnv(recorder, func() { answer = answerFor(root) })
		if answer != c.answer {
			t.Fatalf("%s: %+v, want %+v", c.name, answer, c.answer)
		}
		got := listings(calls())
		if len(got) != 1 {
			t.Fatalf("%s: one listing, got %+v", c.name, got)
		}
		if target := gitTarget(got[0]); target != c.gitRunsIn(root) {
			t.Fatalf("%s: git runs in %s", c.name, target)
		}
	}
}

// --- Folding, then filtering -----------------------------------------------------

func TestMountsTrackedAListedPathIsKeptOnlyWhereEachDifferingComponentFolds(t *testing.T) {
	q := []string{"sub", ".leji", "mounts"}
	for _, c := range []struct {
		listed string
		folds  []bool
		want   bool
		label  string
	}{
		{"Sub/.leji/mounts/cache/x", []bool{false, true, true}, false, "a variant above the folding role directory"},
		{"sub/.Leji/mounts/cache/x", []bool{false, true, true}, true, "a variant at a folding directory"},
		{"sub/.leji/mounts/Cache/X", []bool{false, false, false}, true, "a variant below the role directory"},
		{"sub/.leji/Mounts/cache/x", []bool{false, false, false}, false, "no folding directory"},
		{"sub/.leji/mounts/cache/x", []bool{false, false, false}, true, "the exact path"},
		{"SUB/.LEJI/MOUNTS/cache/x", []bool{true, true, true}, true, "every directory folding"},
	} {
		if got := mounts.KeptByFold(c.listed, q, c.folds); got != c.want {
			t.Fatalf("%s: %v", c.label, got)
		}
	}
}

func TestMountsTrackedWhereOnlySomeDirectoriesFoldAVariantIsRefusedOnlyBelowAFoldingOne(t *testing.T) {
	trackedGitEnv(t)
	for _, c := range []struct {
		listed  string
		folding []string
		label   string
		want    mounts.TrackedAnswer
	}{
		// `Sub` is held by the top, which keeps case apart.
		{"Sub/.leji/mounts/cache/x", []string{"sub", "sub/.leji"}, "folding at the root and at .leji", mounts.TrackedAnswer{State: "none"}},
		// A guard: `.Leji` is held by the root and `Mounts` by `.leji`, and both fold.
		{"sub/.Leji/Mounts/cache/x", []string{"sub", "sub/.leji"}, "folding at the root and at .leji", mounts.TrackedAnswer{State: "tracked", Path: ".Leji/Mounts/cache/x"}},
		// A guard: `Mounts` is held by `.leji`, which folds.
		{"sub/.leji/Mounts/cache/x", []string{"sub/.leji"}, "folding at .leji", mounts.TrackedAnswer{State: "tracked", Path: ".leji/Mounts/cache/x"}},
		// `.Leji` is held by the root, which keeps case apart.
		{"sub/.Leji/mounts/cache/x", []string{"sub/.leji"}, "folding at .leji", mounts.TrackedAnswer{State: "none"}},
	} {
		top := tdir(t)
		tgit(t, top, "init", "-q", "-b", "main")
		if err := os.Mkdir(filepath.Join(top, "sub"), 0o755); err != nil {
			t.Fatal(err)
		}
		blob := tgitIn(t, top, "x\n", "hash-object", "-w", "--stdin")
		tgit(t, top, "update-index", "--add", "--cacheinfo", "100644,"+blob+","+c.listed)
		folding := map[string]bool{}
		for _, d := range c.folding {
			folding[filepath.Join(top, filepath.FromSlash(d))] = true
		}
		got := answerFor(filepath.Join(top, "sub"), func(dir, _ string) bool { return folding[dir] })
		if got != c.want {
			t.Fatalf("%s, %s: %+v, want %+v", c.listed, c.label, got, c.want)
		}
	}
}

// --- The module, called directly -------------------------------------------------

func TestMountsTrackedEveryReaderAndWriterGivesItsOutcomeForFilesThatAreNotThere(t *testing.T) {
	if trackedOnWindows {
		t.Skip("the git recorder is a POSIX shell script")
	}
	trackedGitEnv(t)
	o := committedOrigin(t, "store and cache", trackedHooksDirectory)
	root := freshClone(t, o)
	m := loadLayer(t, root)
	decl := m.Federation.Mounts[0]
	mount := mounts.MountDecl{Name: decl.Name, Source: decl.Source, Pin: decl.Pin, TrackingRef: decl.TrackingRef}
	identity := acmeIdentity(t)
	store := filepath.Join(root, ".leji", "mounts", "store", storeKey(t))
	recorder, calls := gitRecorder(t)
	withEnv(joinEnv(recorder, o.env), func() {
		rows, err := mounts.MountStatus(root, m, mounts.StatusOptions{CheckIntegrity: true})
		if err != nil || rows[0].Present || rows[0].Verified != nil || rows[0].PinReport.Reason != "mount-pin-unavailable" {
			t.Fatalf("status %+v %v", rows, err)
		}
		located, err := mounts.LocateMount(root, m, trackedMountName)
		if err != nil || located.Present || located.Path != nil {
			t.Fatalf("locate %+v %v", located, err)
		}
		if v, err := mounts.VerifyProjection(root, mount); err != nil || v == nil || *v {
			t.Fatalf("verify %v %v", v, err)
		}
		if s := mounts.SelectComparison(root, mount, "refs/heads/main"); s != (mounts.ComparisonSelection{Reason: "mount-pin-unavailable"}) {
			t.Fatalf("selection %+v", s)
		}
		if candidates, ambiguous := mounts.ObjectSourceCandidates(root, mount, identity); len(candidates) != 0 || ambiguous {
			t.Fatalf("candidates %+v %v", candidates, ambiguous)
		}
		if repo, msg, err := mounts.RetainPinInStore(root, mount, identity, o.pin); repo != "" || msg != "the managed store could not be initialized" || err != nil {
			t.Fatalf("retain %q %q %v", repo, msg, err)
		}
		r, err := mounts.CheckPinReachability(root, mount)
		if err != nil || r.State != "unknown" || r.WitnessRef == nil || *r.WitnessRef != "refs/heads/main" ||
			r.Detail != "the managed store could not be initialized" {
			t.Fatalf("reachability %+v %v", r, err)
		}
	})
	for _, c := range calls() {
		if target := gitTarget(c); target == store || isUnder(target, store) {
			t.Fatalf("no git runs in the tracked store: %v", c.args)
		}
	}
	// Asked once per operation: three mounts, one listing.
	three := *m
	federation := *m.Federation
	federation.Mounts = nil
	for _, name := range []string{"a", "b", "c"} {
		d := decl
		d.Name = name
		federation.Mounts = append(federation.Mounts, d)
	}
	three.Federation = &federation
	counted, countedCalls := gitRecorder(t)
	withEnv(counted, func() {
		if _, err := mounts.MountStatus(root, &three, mounts.StatusOptions{}); err != nil {
			t.Fatal(err)
		}
	})
	if n := len(listings(countedCalls())); n != 1 {
		t.Fatalf("one listing for three mounts, got %d", n)
	}
}

func TestMountsTrackedEveryGitProcessOfTheRoleStartsWithTheRoleValues(t *testing.T) {
	if trackedOnWindows {
		t.Skip("the git recorder is a POSIX shell script")
	}
	trackedGitEnv(t)
	recorder, calls := gitRecorder(t)
	inherited := map[string]string{}
	for _, v := range pathspecVariableNames {
		inherited[v] = "1"
	}
	plainRun(t, joinEnv(recorder, inherited), "", nil)
	// The role's runner is the one that starts git with `--no-replace-objects`; the host
	// repository's own queries are another package's.
	var role []gitCall
	for _, c := range calls() {
		if len(c.args) > 0 && c.args[0] == "--no-replace-objects" {
			role = append(role, c)
		}
	}
	if len(role) <= 10 {
		t.Fatalf("the plain run starts the role git: %d calls", len(role))
	}
	for _, act := range []string{"ls-files", "fetch", "update-ref", "merge-base"} {
		if !slices.ContainsFunc(role, func(c gitCall) bool { return slices.Contains(c.args, act) }) {
			t.Fatalf("the run covers `git %s`", act)
		}
	}
	for _, c := range role {
		if len(c.args) < len(roleGitPrefix) || !slices.Equal(c.args[:len(roleGitPrefix)], roleGitPrefix) {
			t.Fatalf("argv %v", c.args)
		}
		if !slices.Equal(c.env, []string{"unset", "unset", "unset", "unset"}) {
			t.Fatalf("pathspec variables %v for %v", c.env, c.args)
		}
	}
}

func TestMountsTrackedAnInheritedPathspecVariableInAnyCaseIsRemovedOnWindows(t *testing.T) {
	inherited := []string{"git_literal_pathspecs=1", "Git_Icase_Pathspecs=1", "GIT_GLOB_PATHSPECS=1", "Path=p"}
	if got := mounts.WithoutPathspecVariables(inherited, "windows"); !slices.Equal(got, []string{"Path=p"}) {
		t.Fatalf("Windows reads a name without regard to case: %v", got)
	}
	// Elsewhere a name in another case is another variable, which git does not read.
	if got := mounts.WithoutPathspecVariables(inherited, "linux"); !slices.Equal(got, []string{"git_literal_pathspecs=1", "Git_Icase_Pathspecs=1", "Path=p"}) {
		t.Fatalf("elsewhere: %v", got)
	}
}

// Git reads GIT_ALLOW_PROTOCOL in place of the protocol configuration, so an `ext`
// entry in it would reopen the transport the role's values close.
func TestMountsTrackedAnInheritedAllowProtocolListReachesGitWithoutExt(t *testing.T) {
	cases := []struct{ inherited, want string }{{"file:ext:https", "file:https"}, {"ext", ""}}
	for _, c := range cases {
		got := mounts.WithoutExtTransport([]string{"GIT_ALLOW_PROTOCOL=" + c.inherited, "PATH=p"}, runtime.GOOS)
		if !slices.Equal(got, []string{"GIT_ALLOW_PROTOCOL=" + c.want, "PATH=p"}) {
			t.Fatalf("%s: %v", c.inherited, got)
		}
	}
	if trackedOnWindows {
		t.Log("skipped, what the runner starts git with: the stand-in git is a POSIX shell script")
		return
	}
	// What git would be started with is read where the runner starts it: a stand-in
	// git records the list and exits, so no git runs. The other entries stay in order,
	// and a list of ext alone allows nothing.
	dir := tdir(t)
	log := filepath.Join(dir, "allowed.log")
	script := "#!/bin/sh\nprintf '%s\\n' \"${GIT_ALLOW_PROTOCOL-unset}\" >> '" + log + "'\n"
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		withEnv(map[string]string{"PATH": dir, "GIT_ALLOW_PROTOCOL": c.inherited}, func() {
			mounts.RunGit([]string{"version"}, "")
		})
	}
	raw, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(raw); got != "file:https\n\n" {
		t.Fatalf("the runner started git with %q", got)
	}
}

// --- A layer whose mounts directory the machine made ----------------------------

// plainCommands is every command, in order, on a clone whose store and cache the
// first one makes.
var plainCommands = [][]string{
	{"mounts", "hydrate", "--fetch", "--json"},
	{"mounts", "status", "--json"},
	{"mounts", "status", "--check-integrity", "--json"},
	{"mounts", "locate", trackedMountName, "--json"},
	{"mounts", "update-pin", trackedMountName, "--json"},
	{"mounts", "update-pin", trackedMountName, "--fetch", "--json"},
	{"mounts", "hydrate", "--json"},
	{"validate", "--json"},
	{"validate", "--federation=available", "--json"},
	{"conformance", "--federation=verify", "--json"},
}

var isoTimeRe = regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z`)
var expiredRe = regexp.MustCompile(`(\d+ horizon\(s\) declared, )\d+( expired)`)

// plainClone is a plain clone of the committed host, given one with the review horizon
// reviewAfter, and the variables that serve its source.
func plainClone(t *testing.T, reviewAfter ...string) (string, map[string]string) {
	t.Helper()
	dir := tdir(t)
	sibling, pin := makeSibling(t, dir)
	origin := filepath.Join(dir, "origin")
	makeLayer(t, origin, pin, reviewAfter...)
	commitAll(t, origin)
	root := filepath.Join(dir, "clone")
	tgit(t, dir, "clone", "-q", origin, root)
	return root, sourceEnv(sibling)
}

// plainRun is the outputs of every command on the plain clone (made here when root is
// ""), with the per-run root, the times and the count of passed review horizons written
// as placeholders.
func plainRun(t *testing.T, extra map[string]string, root string, env map[string]string) map[string]ran {
	t.Helper()
	if root == "" {
		root, env = plainClone(t)
	}
	scrub := func(s string) string {
		s = isoTimeRe.ReplaceAllString(strings.ReplaceAll(s, root, "<ROOT>"), "<TIME>")
		return expiredRe.ReplaceAllString(s, "${1}<EXPIRED>${2}")
	}
	out := map[string]ran{}
	for _, args := range plainCommands {
		r := cliRun(t, append(slices.Clone(args), "--root", root), joinEnv(env, extra))
		out[strings.Join(args, " ")] = ran{code: r.code, stdout: scrub(r.stdout), stderr: scrub(r.stderr)}
	}
	return out
}

func assertPlainPins(t *testing.T, root string, env, extra map[string]string) {
	t.Helper()
	got := plainRun(t, extra, root, env)
	if len(got) != len(plainPins) {
		t.Fatalf("%d commands, %d pins", len(got), len(plainPins))
	}
	for _, args := range plainCommands {
		command := strings.Join(args, " ")
		want, ok := plainPins[command]
		if !ok {
			t.Fatalf("no pin for %s", command)
		}
		if got[command] != want {
			t.Fatalf("%s\n got %+v\nwant %+v", command, got[command], want)
		}
	}
}

// A guard: a machine-made `.leji/mounts` gives every pinned outcome.
func TestMountsTrackedAMachineMadeMountsDirectoryGivesEveryPinnedOutcome(t *testing.T) {
	trackedGitEnv(t)
	assertPlainPins(t, "", nil, nil)
}

func TestMountsTrackedAReviewHorizonThatHasPassedChangesNoPinnedOutcome(t *testing.T) {
	trackedGitEnv(t)
	root, env := plainClone(t, "2020-01-01")
	assertPlainPins(t, root, env, nil)
}

// plainPins is each command's exit and output on the plain clone: the outcomes the
// guard leaves as they are.
var plainPins = map[string]ran{
	"mounts hydrate --fetch --json": {
		code:   0,
		stdout: "{\n  \"command\": \"mounts hydrate\",\n  \"ok\": true,\n  \"outcomes\": [\n    {\n      \"name\": \"acme-product-context\",\n      \"status\": \"hydrated\",\n      \"cacheKey\": \"0d123d766261d1ae62c9c5c28b377b1570a4cbb3c0277b6c0ecb40336d639d68\",\n      \"objectSource\": \"store\",\n      \"storeFetched\": true\n    }\n  ],\n  \"findings\": []\n}\n",
		stderr: "",
	},
	"mounts status --json": {
		code:   0,
		stdout: "{\n  \"command\": \"mounts status\",\n  \"mounts\": [\n    {\n      \"name\": \"acme-product-context\",\n      \"sourceIdentity\": \"https://github.com/acme/product-context\",\n      \"pin\": \"320b0d9ba09c517b35975ae431fbd32847dfd023\",\n      \"trackingRef\": \"refs/heads/main\",\n      \"present\": true,\n      \"verified\": null,\n      \"pinReport\": {\n        \"state\": \"up-to-date\",\n        \"behind\": 0,\n        \"ahead\": 0,\n        \"comparedRef\": \"refs/heads/main\",\n        \"comparisonRepository\": \"managed-store\",\n        \"witnessProvenance\": \"managed\",\n        \"ancestryComplete\": true,\n        \"observedAt\": \"<TIME>\"\n      }\n    }\n  ],\n  \"findings\": []\n}\n",
		stderr: "",
	},
	"mounts status --check-integrity --json": {
		code:   0,
		stdout: "{\n  \"command\": \"mounts status\",\n  \"mounts\": [\n    {\n      \"name\": \"acme-product-context\",\n      \"sourceIdentity\": \"https://github.com/acme/product-context\",\n      \"pin\": \"320b0d9ba09c517b35975ae431fbd32847dfd023\",\n      \"trackingRef\": \"refs/heads/main\",\n      \"present\": true,\n      \"verified\": true,\n      \"pinReport\": {\n        \"state\": \"up-to-date\",\n        \"behind\": 0,\n        \"ahead\": 0,\n        \"comparedRef\": \"refs/heads/main\",\n        \"comparisonRepository\": \"managed-store\",\n        \"witnessProvenance\": \"managed\",\n        \"ancestryComplete\": true,\n        \"observedAt\": \"<TIME>\"\n      }\n    }\n  ],\n  \"findings\": []\n}\n",
		stderr: "",
	},
	"mounts locate acme-product-context --json": {
		code:   0,
		stdout: "{\n  \"command\": \"mounts locate\",\n  \"name\": \"acme-product-context\",\n  \"sourceIdentity\": \"https://github.com/acme/product-context\",\n  \"pin\": \"320b0d9ba09c517b35975ae431fbd32847dfd023\",\n  \"present\": true,\n  \"verified\": true,\n  \"path\": \"<ROOT>/.leji/mounts/cache/0d123d766261d1ae62c9c5c28b377b1570a4cbb3c0277b6c0ecb40336d639d68/projection\"\n}\n",
		stderr: "",
	},
	"mounts update-pin acme-product-context --json": {
		code:   0,
		stdout: "{\n  \"command\": \"mounts update-pin\",\n  \"ok\": true,\n  \"findings\": [],\n  \"summary\": {\n    \"errors\": 0,\n    \"warnings\": 0\n  },\n  \"mount\": {\n    \"name\": \"acme-product-context\",\n    \"sourceIdentity\": \"https://github.com/acme/product-context\",\n    \"trackingRef\": \"refs/heads/main\",\n    \"from\": \"320b0d9ba09c517b35975ae431fbd32847dfd023\",\n    \"to\": \"320b0d9ba09c517b35975ae431fbd32847dfd023\"\n  },\n  \"pinReport\": {\n    \"state\": \"up-to-date\",\n    \"behind\": 0,\n    \"ahead\": 0,\n    \"comparedRef\": \"refs/heads/main\",\n    \"comparisonRepository\": \"managed-store\",\n    \"witnessProvenance\": \"managed\",\n    \"ancestryComplete\": true,\n    \"observedAt\": \"<TIME>\"\n  },\n  \"action\": \"unchanged\",\n  \"override\": false\n}\n",
		stderr: "",
	},
	"mounts update-pin acme-product-context --fetch --json": {
		code:   0,
		stdout: "{\n  \"command\": \"mounts update-pin\",\n  \"ok\": true,\n  \"findings\": [],\n  \"summary\": {\n    \"errors\": 0,\n    \"warnings\": 0\n  },\n  \"mount\": {\n    \"name\": \"acme-product-context\",\n    \"sourceIdentity\": \"https://github.com/acme/product-context\",\n    \"trackingRef\": \"refs/heads/main\",\n    \"from\": \"320b0d9ba09c517b35975ae431fbd32847dfd023\",\n    \"to\": \"320b0d9ba09c517b35975ae431fbd32847dfd023\"\n  },\n  \"pinReport\": {\n    \"state\": \"up-to-date\",\n    \"behind\": 0,\n    \"ahead\": 0,\n    \"comparedRef\": \"refs/heads/main\",\n    \"comparisonRepository\": \"managed-store\",\n    \"witnessProvenance\": \"managed\",\n    \"ancestryComplete\": true,\n    \"observedAt\": \"<TIME>\"\n  },\n  \"action\": \"unchanged\",\n  \"override\": false\n}\n",
		stderr: "",
	},
	"mounts hydrate --json": {
		code:   0,
		stdout: "{\n  \"command\": \"mounts hydrate\",\n  \"ok\": true,\n  \"outcomes\": [\n    {\n      \"name\": \"acme-product-context\",\n      \"status\": \"cached\",\n      \"cacheKey\": \"0d123d766261d1ae62c9c5c28b377b1570a4cbb3c0277b6c0ecb40336d639d68\"\n    }\n  ],\n  \"findings\": []\n}\n",
		stderr: "",
	},
	"validate --json": {
		code:   0,
		stdout: "{\n  \"command\": \"validate\",\n  \"ok\": true,\n  \"findings\": [],\n  \"summary\": {\n    \"errors\": 0,\n    \"warnings\": 0\n  }\n}\n",
		stderr: "",
	},
	"validate --federation=available --json": {
		code:   0,
		stdout: "{\n  \"command\": \"validate --federation=available\",\n  \"ok\": true,\n  \"findings\": [],\n  \"summary\": {\n    \"errors\": 0,\n    \"warnings\": 0\n  }\n}\n",
		stderr: "",
	},
	"conformance --federation=verify --json": {
		code:   0,
		stdout: "{\n  \"command\": \"conformance\",\n  \"ok\": true,\n  \"findings\": [],\n  \"summary\": {\n    \"errors\": 0,\n    \"warnings\": 0\n  },\n  \"claimedLevel\": \"federated\",\n  \"verifiedLevel\": \"federated\",\n  \"processAttested\": 4,\n  \"items\": [\n    {\n      \"id\": \"manifest-valid\",\n      \"level\": \"core\",\n      \"description\": \"leji.json at the repository root, valid against the manifest schema\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"git\",\n      \"level\": \"core\",\n      \"description\": \"the context layer lives in a git repository, versioned with the work it describes\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"boot-profile\",\n      \"level\": \"core\",\n      \"description\": \"a boot profile at the declared path covering identity, loading, and posture\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"categories\",\n      \"level\": \"core\",\n      \"description\": \"at least domain or system mapped and populated with at least one intent document, plus decisions with a real record\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"owner\",\n      \"level\": \"core\",\n      \"description\": \"a named primary owner\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"vendor-redirects\",\n      \"level\": \"core\",\n      \"description\": \"vendor entrypoint files, if present, redirect to the boot profile\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"index-current\",\n      \"level\": \"indexed\",\n      \"description\": \"a generated context index, current with the tree\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"changelog\",\n      \"level\": \"indexed\",\n      \"description\": \"a machine-readable changelog; layer changes append entries\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"review-gate\",\n      \"level\": \"governed\",\n      \"description\": \"layer changes ride the repository's review gate; people approve\",\n      \"status\": \"manual\"\n    },\n    {\n      \"id\": \"agent-profiles\",\n      \"level\": \"governed\",\n      \"description\": \"agent profiles (at least a core profile) valid against the profile schema\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"ci-validates\",\n      \"level\": \"governed\",\n      \"description\": \"CI validates the surface: manifest, index currency, changelog discipline, profiles\",\n      \"status\": \"manual\"\n    },\n    {\n      \"id\": \"freshness-declared\",\n      \"level\": \"governed\",\n      \"description\": \"freshness horizons are declared and checked (report-only is acceptable)\",\n      \"status\": \"pass\",\n      \"detail\": \"1 horizon(s) declared, <EXPIRED> expired\"\n    },\n    {\n      \"id\": \"consumed-externally\",\n      \"level\": \"federated\",\n      \"description\": \"the context layer is consumed by at least one other repository as a pinned mount\",\n      \"status\": \"manual\"\n    },\n    {\n      \"id\": \"stale-pin-reporting\",\n      \"level\": \"federated\",\n      \"description\": \"stale-pin reporting is in place\",\n      \"status\": \"manual\"\n    },\n    {\n      \"id\": \"sibling-mounts\",\n      \"level\": \"federated\",\n      \"description\": \"sibling layers are declared as pinned mounts: a normalized source and a full commit pin, ownership intact\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"pin-reachable\",\n      \"level\": \"federated\",\n      \"description\": \"each mount's pin is reachable from an advertised ref of its source\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"mount-routing\",\n      \"level\": \"federated\",\n      \"description\": \"each mount carries routing metadata: categories, plus topics or requiredWhen\",\n      \"status\": \"pass\"\n    },\n    {\n      \"id\": \"mount-discovery\",\n      \"level\": \"federated\",\n      \"description\": \"the boot profile carries a mount-surfacing block entry for every declared sibling, and the generated index carries the `mounts` routing array (enforced by index currency); what each sibling carries and when to read it are authored task language, whose fidelity to the declaration is the team's to attest\",\n      \"status\": \"pass\"\n    }\n  ]\n}\n",
		stderr: "",
	},
}
