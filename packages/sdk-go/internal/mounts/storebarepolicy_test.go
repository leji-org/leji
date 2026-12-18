// Mirrors packages/sdk/test/mounts-store-bare-policy.test.ts.
//
// Git's safe.bareRepository=explicit makes git refuse a bare repository it finds by
// searching from a directory. The managed store under .leji/mounts/store/ is a bare
// repository, and every mounts command reaches it with `git -C <store>`, which is such a
// search. The tool lifts that policy on its own commands on the store, and on no other
// command, once git has said, without opening any repository, that the store's directory
// is itself a git directory. These tests give git the setting through its global
// configuration, compare each outcome with the one git's default gives, and read git's
// own event trace to see which processes carried the lift.
package mounts_test

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/conformance"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/updatepin"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/mounts"
)

const (
	bpName           = "acme-product-context"
	bpSource         = "https://github.com/acme/product-context"
	bpWitness        = "refs/heads/main"
	bpExamplePin     = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"
	bpLift           = "safe.bareRepository=all"
	bpNotInitialized = "the managed store could not be initialized"
	bpSettingUnknown = "the installed git does not know safe.bareRepository, which git 2.38 added"
	bpOwnerIgnored   = "git ignores its test switch for another owner here"
)

// bpLocationVariables change which repository git finds. The SDK hands the process
// environment to every git it runs, so each test removes them for its own run and a
// test that needs one sets it for its own call.
var bpLocationVariables = []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES"}

// bpFixture is one test's temporary root, its configuration files, its sibling and the
// source's route.
type bpFixture struct {
	t        *testing.T
	tmp      string
	setting  string
	empty    string
	identity string
	sibDir   string
	pin      string
	canary   map[string]bpAnswer
}

type bpAnswer struct {
	ok     bool
	stdout string
	stderr string
}

// bpBegin is every test's first call. Every fixture, the configuration files, every
// trace and any verification staging land under a temporary root of the test's own, so
// the leftover check another suite runs at the same time never sees them. Git reads the
// setting from its global configuration, as a user who chose it has it; the other file
// is empty, so a run under git's default reads nothing of the machine's.
func bpBegin(t *testing.T) *bpFixture {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("temporary root: %v", err)
	}
	tmp := filepath.Join(base, "tmp")
	if err := os.Mkdir(tmp, 0o755); err != nil {
		t.Fatalf("temporary root: %v", err)
	}
	for _, name := range []string{"TMPDIR", "TEMP", "TMP"} {
		t.Setenv(name, tmp)
	}
	for _, name := range bpLocationVariables {
		t.Setenv(name, "")
		os.Unsetenv(name)
	}
	identity, ok := mounts.NormalizeSource(bpSource)
	if !ok {
		t.Fatalf("the source does not normalize")
	}
	f := &bpFixture{
		t:        t,
		tmp:      tmp,
		setting:  filepath.Join(tmp, "bare-repository-explicit.gitconfig"),
		empty:    filepath.Join(tmp, "empty.gitconfig"),
		identity: identity,
	}
	bpWrite(t, f.setting, "[safe]\n\tbareRepository = explicit\n")
	bpWrite(t, f.empty, "")
	// The canary: plain git on a bare repository it finds by searching, under each global
	// file, and under git's default with its test switch that makes every repository look
	// owned by another user.
	bare := filepath.Join(tmp, "canary.git")
	f.git(tmp, "init", "--bare", "-q", bare)
	ask := func(vars ...string) bpAnswer {
		cmd := exec.Command("git", "-C", bare, "rev-parse", "--git-dir")
		cmd.Env = append(f.fixtureEnv(), vars...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()
		return bpAnswer{ok: err == nil, stdout: stdout.String(), stderr: stderr.String()}
	}
	f.canary = map[string]bpAnswer{
		"setting":    ask("GIT_CONFIG_GLOBAL=" + f.setting),
		"default":    ask("GIT_CONFIG_GLOBAL=" + f.empty),
		"otherOwner": ask("GIT_CONFIG_GLOBAL="+f.empty, "GIT_TEST_ASSUME_DIFFERENT_OWNER=1"),
	}
	return f
}

// bpStart is bpBegin, skipped by name where the installed git does not know the setting,
// and then the mounted source: the multi-repo example's product context layer, one
// commit on main.
func bpStart(t *testing.T) *bpFixture {
	t.Helper()
	f := bpBegin(t)
	if f.canary["setting"].ok {
		t.Skip(bpSettingUnknown)
	}
	f.sibDir = filepath.Join(f.mkdtemp("sib-"), "sibling")
	bpCopyTree(t, filepath.Join(bpRepoRoot(t), "examples", "multi-repo", "product-context"), f.sibDir)
	f.git(f.sibDir, "init", "-q", "-b", "main")
	f.git(f.sibDir, "add", "-A")
	f.git(f.sibDir, "commit", "-q", "-m", "seed")
	f.pin = f.git(f.sibDir, "rev-parse", "HEAD")
	return f
}

// on is the same fixture for a subtest, whose failures are its own.
func (f *bpFixture) on(t *testing.T) *bpFixture {
	c := *f
	c.t = t
	return &c
}

// fixtureEnv is the environment the fixtures' own git runs in: fixed identities, no
// system configuration, the empty global file, and none of the variables a test sets
// for the SDK's call.
func (f *bpFixture) fixtureEnv() []string {
	env := make([]string, 0, len(os.Environ())+7)
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, "GIT_CONFIG_") || strings.HasPrefix(name, "GIT_TRACE2") || bpContains(bpLocationVariables, name) {
			continue
		}
		env = append(env, kv)
	}
	return append(env,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL="+f.empty,
		"GIT_AUTHOR_NAME=Leji Fixtures",
		"GIT_AUTHOR_EMAIL=fixtures@leji.org",
		"GIT_COMMITTER_NAME=Leji Fixtures",
		"GIT_COMMITTER_EMAIL=fixtures@leji.org",
	)
}

func bpContains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func (f *bpFixture) git(cwd string, args ...string) string {
	f.t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}, args...)...)
	cmd.Dir = cwd
	cmd.Env = f.fixtureEnv()
	out, err := cmd.CombinedOutput()
	if err != nil {
		f.t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// resolves is the commit ref names in repo, or "" when it names none.
func (f *bpFixture) resolves(repo, ref string) string {
	cmd := exec.Command("git", "rev-parse", "--verify", "--quiet", ref+"^{commit}")
	cmd.Dir = repo
	cmd.Env = f.fixtureEnv()
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func (f *bpFixture) refsOf(repo string) []string {
	f.t.Helper()
	out := f.git(repo, "for-each-ref", "--format=%(refname)")
	if out == "" {
		return []string{}
	}
	return strings.Split(out, "\n")
}

// storeAnswer is what git, run in the store under its default, reports: its git
// directory and whether it is bare.
func (f *bpFixture) storeAnswer(store string) [2]string {
	f.t.Helper()
	return [2]string{f.git(store, "rev-parse", "--git-dir"), f.git(store, "rev-parse", "--is-bare-repository")}
}

// bpSnapshot is every directory and file under dir, each file by its bytes, leaving out
// the entry skip at the top.
func bpSnapshot(t *testing.T, dir, skip string) []string {
	t.Helper()
	out := []string{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		if rel == "." {
			return nil
		}
		if skip != "" && rel == skip {
			return filepath.SkipDir
		}
		rel = filepath.ToSlash(rel)
		switch {
		case d.Type()&fs.ModeSymlink != 0:
			target, _ := os.Readlink(p)
			out = append(out, rel+" -> "+target)
		case d.IsDir():
			out = append(out, rel+"/")
		default:
			raw, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			sum := sha256.Sum256(raw)
			out = append(out, rel+" "+hex.EncodeToString(sum[:]))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("snapshot %s: %v", dir, err)
	}
	return out
}

// bpWithEnv sets vars for one call and puts back what was there; an empty value removes
// the variable. Each is registered with t.Setenv first, so the test's end restores it
// whatever happens.
func bpWithEnv(t *testing.T, vars map[string]string, fn func()) {
	t.Helper()
	type saved struct {
		value string
		ok    bool
	}
	prev := map[string]saved{}
	for name, value := range vars {
		v, ok := os.LookupEnv(name)
		prev[name] = saved{v, ok}
		t.Setenv(name, value)
		if value == "" {
			os.Unsetenv(name)
		}
	}
	defer func() {
		for name, s := range prev {
			if s.ok {
				os.Setenv(name, s.value)
			} else {
				os.Unsetenv(name)
			}
		}
	}()
	fn()
}

func bpRepoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	return filepath.Join(wd, "..", "..", "..", "..")
}

func (f *bpFixture) mkdtemp(prefix string) string {
	f.t.Helper()
	dir, err := os.MkdirTemp(f.tmp, prefix)
	if err != nil {
		f.t.Fatalf("mkdtemp: %v", err)
	}
	return dir
}

// bpCopyTree copies src to dst for a test, leaving out every entry named .leji, as the
// suites' own copy does.
func bpCopyTree(t *testing.T, src, dst string) {
	t.Helper()
	err := filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Name() == ".leji" {
			return filepath.SkipDir
		}
		rel, _ := filepath.Rel(src, p)
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(target, raw, 0o644)
	})
	if err != nil {
		t.Fatalf("copy %s: %v", src, err)
	}
}

func bpWrite(t *testing.T, p, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func bpExists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}

// laterSibling is a source with the same context layer at two commits on main, so a pin
// at the first has somewhere to move. It serves a commit by its id although no ref names
// it, which a fetch of that pin by its id needs.
func (f *bpFixture) laterSibling() (dir, first, second string) {
	dir = filepath.Join(f.mkdtemp("sib2-"), "sibling")
	bpCopyTree(f.t, filepath.Join(bpRepoRoot(f.t), "examples", "multi-repo", "product-context"), dir)
	f.git(dir, "init", "-q", "-b", "main")
	f.git(dir, "config", "uploadpack.allowAnySHA1InWant", "true")
	f.git(dir, "add", "-A")
	f.git(dir, "commit", "-q", "-m", "seed")
	first = f.git(dir, "rev-parse", "HEAD")
	bpWrite(f.t, filepath.Join(dir, "later.md"), "# later\n")
	f.git(dir, "add", "-A")
	f.git(dir, "commit", "-q", "-m", "later")
	return dir, first, f.git(dir, "rev-parse", "HEAD")
}

func (f *bpFixture) pinRef() string { return mounts.PinRefFor(f.identity, f.pin) }

func (f *bpFixture) witnessRef() string { return mounts.WitnessRefFor(f.identity, bpWitness) }

func (f *bpFixture) decl() mounts.MountDecl {
	return mounts.MountDecl{Name: bpName, Source: bpSource, Pin: f.pin, TrackingRef: bpWitness}
}

// under runs fn with git's global configuration the setting's file or the empty one, the
// declared source (a locator no test may reach) routed to a sibling, and vars on top.
func (f *bpFixture) under(setting bool, fn func(), vars map[string]string, sibDir string) {
	f.t.Helper()
	if sibDir == "" {
		sibDir = f.sibDir
	}
	global := f.empty
	if setting {
		global = f.setting
	}
	env := map[string]string{
		"GIT_CONFIG_NOSYSTEM": "1",
		"GIT_CONFIG_GLOBAL":   global,
		"GIT_CONFIG_COUNT":    "1",
		"GIT_CONFIG_KEY_0":    "url." + sibDir + ".insteadOf",
		"GIT_CONFIG_VALUE_0":  bpSource,
	}
	for k, v := range vars {
		env[k] = v
	}
	bpWithEnv(f.t, env, fn)
}

type bpLayer struct {
	// dir is the fixture's own directory, beside the host; top the host repository's
	// top, or the context layer outside any repository; root the context layer's root;
	// store the managed store's directory under the root.
	dir, top, root, store string
	// embedded and marker are embeddedLayer's bare repository and its marker file.
	embedded, marker string
}

func (f *bpFixture) writeLayer(root, pin string) {
	t := f.t
	t.Helper()
	bpCopyTree(t, filepath.Join(bpRepoRoot(t), "examples", "multi-repo", "core-context"), root)
	mp := filepath.Join(root, "leji.json")
	raw, err := os.ReadFile(mp)
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	bpWrite(t, mp, strings.Replace(string(raw), bpExamplePin, pin, 1))
}

func (f *bpFixture) commitHost(top, message string) {
	f.git(top, "add", "-A")
	f.git(top, "commit", "-q", "-m", message)
}

// layer is a context layer holding the multi-repo example's host, its mount pinned to
// pin ("" for the sibling's) and no hint. "repo" is a context layer at the top of a git
// repository of its own, "plain" one outside any repository.
func (f *bpFixture) layer(kind, pin string) bpLayer {
	t := f.t
	t.Helper()
	if pin == "" {
		pin = f.pin
	}
	dir := f.mkdtemp("layer-")
	top := filepath.Join(dir, "host")
	f.writeLayer(top, pin)
	if kind == "plain" {
		cmd := exec.Command("git", "rev-parse", "--git-dir")
		cmd.Dir = top
		cmd.Env = f.fixtureEnv()
		if cmd.Run() == nil {
			t.Fatalf("git finds no repository from the context layer")
		}
	} else {
		f.git(top, "init", "-q", "-b", "main")
		// The host's .git is compared byte for byte, and automatic maintenance would write there on its own.
		f.git(top, "config", "maintenance.auto", "false")
		f.commitHost(top, "host")
	}
	return bpLayer{dir: dir, top: top, root: top, store: filepath.Join(top, ".leji", "mounts", "store", mounts.Sha256Hex(f.identity))}
}

// hookTo writes an executable reference-transaction script into repo that appends a
// line to marker. A test that writes one asserts afterwards that marker is absent.
func (f *bpFixture) hookTo(repo, marker string) {
	hook := filepath.Join(repo, "hooks", "reference-transaction")
	bpWrite(f.t, hook, "#!/bin/sh\necho ran >> '"+marker+"'\n")
	if err := os.Chmod(hook, 0o755); err != nil {
		f.t.Fatalf("chmod: %v", err)
	}
}

// embeddedLayer is a host with a bare repository `embedded` inside its work tree, the
// case git's policy exists for, holding a script that appends to a marker file, and the
// context layer at `embedded/layer`. Under the setting git refuses the context layer
// root's own lookup, because the search from it ends at that bare repository.
func (f *bpFixture) embeddedLayer() bpLayer {
	dir := f.mkdtemp("embedded-")
	top := filepath.Join(dir, "host")
	if err := os.Mkdir(top, 0o755); err != nil {
		f.t.Fatalf("mkdir: %v", err)
	}
	f.git(top, "init", "-q", "-b", "main")
	f.git(top, "config", "maintenance.auto", "false")
	embedded := filepath.Join(top, "embedded")
	f.git(top, "init", "--bare", "-q", embedded)
	marker := filepath.Join(dir, "embedded-marker")
	f.hookTo(embedded, marker)
	root := filepath.Join(embedded, "layer")
	f.writeLayer(root, f.pin)
	f.commitHost(top, "host")
	return bpLayer{dir: dir, top: top, root: root, store: filepath.Join(root, ".leji", "mounts", "store", mounts.Sha256Hex(f.identity)), embedded: embedded, marker: marker}
}

// withBareStore adds a managed store built by plain git, as a writer leaves one: the
// pin retained by its ref and the witness published.
func (f *bpFixture) withBareStore(l bpLayer) bpLayer {
	if err := os.MkdirAll(filepath.Dir(l.store), 0o755); err != nil {
		f.t.Fatalf("mkdir: %v", err)
	}
	f.git(l.dir, "init", "--bare", "-q", l.store)
	f.git(l.store, "fetch", "-q", f.sibDir, "+refs/heads/main:refs/leji-fixture/pin-objects")
	f.git(l.store, "update-ref", f.pinRef(), f.pin)
	f.git(l.store, "update-ref", "-d", "refs/leji-fixture/pin-objects")
	f.git(l.store, "fetch", "-q", f.sibDir, "+refs/heads/main:"+f.witnessRef())
	os.Remove(filepath.Join(l.store, "FETCH_HEAD"))
	return l
}

// withStoreDirectory adds a store directory under the context layer, holding a bare
// repository's configuration and a script that appends to a marker file. It returns
// the marker file's path.
func (f *bpFixture) withStoreDirectory(l bpLayer) string {
	marker := filepath.Join(l.dir, "store-marker")
	bpWrite(f.t, filepath.Join(l.store, "config"), "[core]\n\tbare = true\n")
	f.hookTo(l.store, marker)
	rel, _ := filepath.Rel(l.top, filepath.Join(l.root, ".leji", "mounts"))
	f.git(l.top, "add", "-f", filepath.ToSlash(rel))
	f.git(l.top, "commit", "-q", "-m", "a store directory")
	return marker
}

// declareSubmodules writes .gitmodules at the context layer's root with one entry for
// the source per path.
func (f *bpFixture) declareSubmodules(l bpLayer, paths ...string) {
	var b strings.Builder
	for i, p := range paths {
		b.WriteString("[submodule \"product-" + strconv.Itoa(i) + "\"]\n\tpath = " + p + "\n\turl = " + bpSource + "\n")
	}
	bpWrite(f.t, filepath.Join(l.root, ".gitmodules"), b.String())
}

// addSubmodule adds an initialized submodule of the sibling at rel, with plain git.
func (f *bpFixture) addSubmodule(l bpLayer, rel string) string {
	f.git(l.top, "-c", "protocol.file.allow=always", "submodule", "add", "-q", f.sibDir, rel)
	return filepath.Join(l.top, filepath.FromSlash(rel))
}

func (f *bpFixture) hint(l bpLayer, repo string) {
	bpWrite(f.t, filepath.Join(l.root, ".leji", "mounts.local.json"), `{"mounts":{"`+bpName+`":{"repo":"`+filepath.ToSlash(repo)+`"}}}`+"\n")
}

func (f *bpFixture) manifestOf(root string) *manifest.Manifest {
	f.t.Helper()
	load := manifest.LoadManifest(root)
	if load.Manifest == nil {
		f.t.Fatalf("the fixture has a manifest: %v", load.Findings)
	}
	return load.Manifest
}

func (f *bpFixture) hostGit(l bpLayer) []string {
	return bpSnapshot(f.t, filepath.Join(l.top, ".git"), "")
}

func bpHasHost(l bpLayer) bool { return bpExists(filepath.Join(l.top, ".git")) }

func (f *bpFixture) kinds(root string) []string {
	found, _ := mounts.ObjectSourceCandidates(root, f.decl(), f.identity)
	out := []string{}
	for _, c := range found {
		out = append(out, c.Kind)
	}
	return out
}

func bpDeref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func bpEqual(t *testing.T, got, want any, what string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s:\n got  %#v\n want %#v", what, got, want)
	}
}

// --- git's event trace ----------------------------------------------------------------

// bpProcess is one git process from the trace: its whole argument list, and whether git
// itself started it, which git marks by giving a child a session id under its parent's.
type bpProcess struct {
	argv  []string
	child bool
}

// traced runs fn with git writing its event trace to a file of its own, and reads back
// every git process the run started. Every traced call runs under the setting's file, and
// git reads the trace target from that global configuration for these commands, since the
// trace variable does not reach them.
func (f *bpFixture) traced(fn func()) []bpProcess {
	f.t.Helper()
	file := filepath.Join(f.mkdtemp("trace-"), "trace.json")
	settingBytes, err := os.ReadFile(f.setting)
	if err != nil {
		f.t.Fatalf("read the setting's file: %v", err)
	}
	target := strings.ReplaceAll(strings.ReplaceAll(file, `\`, `\\`), `"`, `\"`)
	written := string(settingBytes) + "[trace2]\n\teventTarget = \"" + target + "\"\n"
	bpWrite(f.t, f.setting, written)
	defer bpWrite(f.t, f.setting, string(settingBytes))
	fn()
	after, _ := os.ReadFile(f.setting)
	bpEqual(f.t, string(after), written, "the run leaves the configuration file as it was given")
	raw, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	procs := []bpProcess{}
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	scanner.Buffer(make([]byte, 1024*1024), 16*1024*1024)
	for scanner.Scan() {
		var e struct {
			Event string   `json:"event"`
			Sid   string   `json:"sid"`
			Argv  []string `json:"argv"`
		}
		if json.Unmarshal(scanner.Bytes(), &e) != nil || e.Event != "start" {
			continue
		}
		procs = append(procs, bpProcess{argv: e.Argv, child: strings.Contains(e.Sid, "/")})
	}
	return procs
}

func bpReal(p string) string {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r
	}
	abs, _ := filepath.Abs(p)
	return abs
}

func (p bpProcess) at() int {
	for i, a := range p.argv {
		if a == "-C" {
			return i
		}
	}
	return -1
}

// operand is the directory a process's -C names, resolved from the context layer's
// root, or "" for a process without one.
func (p bpProcess) operand(root string) string {
	i := p.at()
	if i < 0 || i+1 >= len(p.argv) {
		return ""
	}
	op := p.argv[i+1]
	if !filepath.IsAbs(op) {
		op = filepath.Join(root, op)
	}
	return bpReal(op)
}

// lifted is the pair directly after the operand.
func (p bpProcess) lifted() bool {
	i := p.at()
	return i >= 0 && i+3 < len(p.argv) && p.argv[i+2] == "-c" && p.argv[i+3] == bpLift
}

// shapeQuestion is the question that opens no repository: `rev-parse --resolve-git-dir .`.
func (p bpProcess) shapeQuestion() bool {
	i := p.at()
	return i >= 0 && i+4 < len(p.argv) && strings.Join(p.argv[i+2:i+5], " ") == "rev-parse --resolve-git-dir ."
}

// subcommand is the first word after git's own options.
func (p bpProcess) subcommand() string {
	for i := 1; i < len(p.argv); i++ {
		if p.argv[i] == "-c" || p.argv[i] == "-C" {
			i++
		} else if !strings.HasPrefix(p.argv[i], "-") {
			return p.argv[i]
		}
	}
	return ""
}

type bpSeen struct {
	onStore, lifted, shape int
	operands               map[string]bool
}

// liftOnTheStoreAlone is the rule the trace must keep: every process the SDK starts on
// the store carries the lift directly after its operand, or is the question that opens
// no repository; no other process carries the setting at all; and none is git config.
func bpLiftOnTheStoreAlone(t *testing.T, procs []bpProcess, root, store string) bpSeen {
	t.Helper()
	storeReal := bpReal(store)
	seen := bpSeen{operands: map[string]bool{}}
	for _, p := range procs {
		if p.subcommand() == "config" {
			t.Fatalf("no process is git config: %s", strings.Join(p.argv, " "))
		}
	}
	for _, p := range procs {
		if p.child {
			continue
		}
		op := p.operand(root)
		if op != "" {
			seen.operands[op] = true
		}
		if op == storeReal {
			seen.onStore++
			if p.shapeQuestion() {
				seen.shape++
			} else {
				if !p.lifted() {
					t.Fatalf("a process on the store carries the lift after its operand: %s", strings.Join(p.argv, " "))
				}
				seen.lifted++
			}
		} else {
			for _, a := range p.argv {
				if strings.Contains(a, "safe.bareRepository") {
					t.Fatalf("a process on anything but the store keeps git's policy: %s", strings.Join(p.argv, " "))
				}
			}
		}
	}
	return seen
}

// --- the canary -----------------------------------------------------------------------

func TestMountsStoreBarePolicyTheCanaryGitRefusesABareRepositoryItFindsBySearchingUnderTheSettingAndNotUnderItsDefault(t *testing.T) {
	f := bpBegin(t)
	if f.canary["setting"].ok {
		t.Skip(bpSettingUnknown)
	}
	if !strings.Contains(f.canary["setting"].stderr, "safe.bareRepository") {
		t.Fatalf("refused under the setting, by the setting: %q", f.canary["setting"].stderr)
	}
	bpEqual(t, [2]any{f.canary["default"].ok, f.canary["default"].stdout}, [2]any{true, ".\n"}, "used under the default")
}

// --- it works under the setting -------------------------------------------------------

type bpWriter struct {
	retains bool
	run     func(f *bpFixture, root string) any
}

func bpUpdatePinFetch(f *bpFixture, root string) any {
	r, err := updatepin.Run(root, f.manifestOf(root), updatepin.Options{Name: bpName, Fetch: true})
	if err != nil {
		f.t.Fatalf("update-pin: %v", err)
	}
	if r.PinReport == nil {
		return [5]string{r.Action, r.Reason}
	}
	return [5]string{r.Action, r.Reason, r.PinReport.State, bpDeref(r.PinReport.ComparisonRepository), bpDeref(r.PinReport.WitnessProvenance)}
}

func bpHydrateFetch(f *bpFixture, root string) any {
	r, err := mounts.HydrateMounts(root, f.manifestOf(root), mounts.HydrateOptions{Fetch: true})
	if err != nil || len(r.Outcomes) == 0 {
		f.t.Fatalf("hydrate: %v %q", err, r.Fatal)
	}
	o := r.Outcomes[0]
	fetched := "unset"
	if o.StoreFetched != nil {
		fetched = strconv.FormatBool(*o.StoreFetched)
	}
	return [4]string{o.Status, o.ObjectSource, fetched, o.Detail}
}

func bpConformance(f *bpFixture, root string) any {
	r, err := conformance.Report(root, true)
	if err != nil {
		f.t.Fatalf("conformance: %v", err)
	}
	for _, item := range r.Items {
		if item.ID == "pin-reachable" {
			return [2]string{item.Status, item.Detail}
		}
	}
	return [2]string{}
}

var bpUpdatePinWriter = bpWriter{retains: true, run: bpUpdatePinFetch}
var bpHydrateWriter = bpWriter{retains: true, run: bpHydrateFetch}
var bpConformanceWriter = bpWriter{retains: false, run: bpConformance}

// bpWriterFills runs one writer on one layout under the setting and compares it with the
// same fixture under git's default. layout is "repo", "plain" or "bare": a context layer
// inside a git repository, one outside any, or one inside a git repository with a bare
// store.
func bpWriterFills(t *testing.T, w bpWriter, layout string) {
	f := bpStart(t)
	build := func() bpLayer {
		switch layout {
		case "plain":
			return f.layer("plain", "")
		case "bare":
			return f.withBareStore(f.layer("repo", ""))
		}
		return f.layer("repo", "")
	}
	l := build()
	var before []string
	if bpHasHost(l) {
		before = f.hostGit(l)
	}
	var got, byDefault any
	procs := f.traced(func() { f.under(true, func() { got = w.run(f, l.root) }, nil, "") })
	twin := build()
	f.under(false, func() { byDefault = w.run(f, twin.root) }, nil, "")
	bpEqual(t, got, byDefault, "the result the same fixture gives under git's default")
	bpEqual(t, f.storeAnswer(l.store), [2]string{".", "true"}, "the store is a bare repository")
	if w.retains {
		bpEqual(t, f.resolves(l.store, f.pinRef()), f.pin, "the pin's ref resolves in the store")
		bpEqual(t, f.resolves(l.store, f.witnessRef()), f.pin, "the witness resolves in the store")
	}
	if before != nil {
		bpEqual(t, f.hostGit(l), before, "the host's .git is unchanged")
	}
	if bpLiftOnTheStoreAlone(t, procs, l.root, l.store).lifted == 0 {
		t.Fatalf("the store's commands ran with the lift")
	}
}

func TestMountsStoreBarePolicyLejiMountsUpdatePinFetchFillsTheStoreInAContextLayerInsideAGitRepositoryAsUnderGitSDefault(t *testing.T) {
	bpWriterFills(t, bpUpdatePinWriter, "repo")
}

func TestMountsStoreBarePolicyLejiMountsUpdatePinFetchFillsTheStoreInAContextLayerOutsideAnyRepositoryAsUnderGitSDefault(t *testing.T) {
	bpWriterFills(t, bpUpdatePinWriter, "plain")
}

func TestMountsStoreBarePolicyLejiMountsUpdatePinFetchFillsTheStoreInAContextLayerInsideAGitRepositoryWithABareStoreAsUnderGitSDefault(t *testing.T) {
	bpWriterFills(t, bpUpdatePinWriter, "bare")
}

func TestMountsStoreBarePolicyLejiMountsHydrateFetchFillsTheStoreInAContextLayerInsideAGitRepositoryAsUnderGitSDefault(t *testing.T) {
	bpWriterFills(t, bpHydrateWriter, "repo")
}

func TestMountsStoreBarePolicyLejiMountsHydrateFetchFillsTheStoreInAContextLayerOutsideAnyRepositoryAsUnderGitSDefault(t *testing.T) {
	bpWriterFills(t, bpHydrateWriter, "plain")
}

func TestMountsStoreBarePolicyLejiMountsHydrateFetchFillsTheStoreInAContextLayerInsideAGitRepositoryWithABareStoreAsUnderGitSDefault(t *testing.T) {
	bpWriterFills(t, bpHydrateWriter, "bare")
}

func TestMountsStoreBarePolicyLejiConformanceFederationVerifyFillsTheStoreInAContextLayerInsideAGitRepositoryAsUnderGitSDefault(t *testing.T) {
	bpWriterFills(t, bpConformanceWriter, "repo")
}

func TestMountsStoreBarePolicyLejiConformanceFederationVerifyFillsTheStoreInAContextLayerOutsideAnyRepositoryAsUnderGitSDefault(t *testing.T) {
	bpWriterFills(t, bpConformanceWriter, "plain")
}

func TestMountsStoreBarePolicyLejiConformanceFederationVerifyFillsTheStoreInAContextLayerInsideAGitRepositoryWithABareStoreAsUnderGitSDefault(t *testing.T) {
	bpWriterFills(t, bpConformanceWriter, "bare")
}

// bpReaders is every reader, in the order a user runs them, as values that name no path.
type bpReaders struct {
	Candidates []string
	Selection  []string
	Status     [3]string
	Hydrate    [2]string
	Verify     string
	Locate     [2]bool
	Federation []string
	UpdatePin  [2]string
}

func (f *bpFixture) readers(root string) bpReaders {
	f.t.Helper()
	m := f.manifestOf(root)
	var out bpReaders
	sel := mounts.SelectComparison(root, f.decl(), bpWitness)
	if sel.Reason != "" {
		out.Selection = []string{sel.Reason}
	} else {
		out.Selection = []string{sel.ComparisonRepository, sel.WitnessProvenance, sel.TipOid}
	}
	status, err := mounts.MountStatus(root, m, mounts.StatusOptions{})
	if err != nil || len(status) == 0 {
		f.t.Fatalf("mount status: %v", err)
	}
	r := status[0].PinReport
	out.Status = [3]string{r.State, bpDeref(r.ComparisonRepository), bpDeref(r.WitnessProvenance)}
	h, err := mounts.HydrateMounts(root, m, mounts.HydrateOptions{})
	if err != nil || len(h.Outcomes) == 0 {
		f.t.Fatalf("hydrate: %v %q", err, h.Fatal)
	}
	out.Hydrate = [2]string{h.Outcomes[0].Status, h.Outcomes[0].ObjectSource}
	located, err := mounts.LocateMount(root, m, bpName)
	if err != nil {
		f.t.Fatalf("locate: %v", err)
	}
	out.Locate = [2]bool{located.Present, located.Verified}
	offline, err := updatepin.Run(root, m, updatepin.Options{Name: bpName})
	if err != nil {
		f.t.Fatalf("update-pin: %v", err)
	}
	out.UpdatePin = [2]string{offline.Action, offline.Reason}
	out.Candidates = f.kinds(root)
	verified, err := mounts.VerifyProjection(root, f.decl())
	if err != nil {
		f.t.Fatalf("verify: %v", err)
	}
	out.Verify = "null"
	if verified != nil {
		out.Verify = strconv.FormatBool(*verified)
	}
	findings, err := mounts.FederationEnforcement(root, m, "available", nil)
	if err != nil {
		f.t.Fatalf("federation: %v", err)
	}
	out.Federation = []string{}
	for _, finding := range findings {
		out.Federation = append(out.Federation, finding.Message)
	}
	return out
}

func TestMountsStoreBarePolicyEveryReaderReadsAStoreThatIsThereAsUnderGitSDefault(t *testing.T) {
	f := bpStart(t)
	s := f.withBareStore(f.layer("repo", ""))
	var got, byDefault bpReaders
	procs := f.traced(func() { f.under(true, func() { got = f.readers(s.root) }, nil, "") })
	twin := f.withBareStore(f.layer("repo", ""))
	f.under(false, func() { byDefault = f.readers(twin.root) }, nil, "")
	cells := []struct {
		name           string
		got, def, want any
	}{
		{"objectSourceCandidates: a store candidate", got.Candidates, byDefault.Candidates, []string{"store"}},
		{"selectComparison: the managed store and its own witness", got.Selection, byDefault.Selection, []string{"managed-store", "managed", f.pin}},
		{"mountStatus: up to date", got.Status, byDefault.Status, [3]string{"up-to-date", "managed-store", "managed"}},
		{"hydrateMounts without --fetch: hydrated from the store", got.Hydrate, byDefault.Hydrate, [2]string{"hydrated", "store"}},
		{"verifyProjection: verified", got.Verify, byDefault.Verify, "true"},
		{"locateMount: present and verified", got.Locate, byDefault.Locate, [2]bool{true, true}},
		{"federationEnforcement: no finding", got.Federation, byDefault.Federation, []string{}},
		{"updatePinRun without --fetch: unchanged", got.UpdatePin, byDefault.UpdatePin, [2]string{"unchanged", ""}},
	}
	for _, c := range cells {
		t.Run(c.name, func(t *testing.T) {
			bpEqual(t, c.got, c.want, c.name)
			bpEqual(t, c.got, c.def, "as under git's default")
		})
	}
	t.Run("the trace: the lift on the store alone", func(t *testing.T) {
		if bpLiftOnTheStoreAlone(t, procs, s.root, s.store).lifted == 0 {
			t.Fatalf("the store's commands ran with the lift")
		}
	})
}

// --- the protection holds elsewhere ---------------------------------------------------

func TestMountsStoreBarePolicyTheLiftIsOnTheStoreSCommandsAloneBesideAHintASubmoduleAndTheHostSOwnRepositoryAndNoConfigurationIsChanged(t *testing.T) {
	f := bpStart(t)
	settingBefore, err := os.ReadFile(f.setting)
	if err != nil {
		t.Fatalf("read the configuration file: %v", err)
	}
	s := f.withBareStore(f.layer("repo", ""))
	checkout := filepath.Join(s.dir, "hint")
	f.git(s.dir, "clone", "-q", f.sibDir, checkout)
	f.hint(s, checkout)
	sub := f.addSubmodule(s, "vendor/sub")
	f.declareSubmodules(s, "vendor/sub")
	procs := f.traced(func() {
		f.under(true, func() {
			for _, w := range []bpWriter{bpUpdatePinWriter, bpHydrateWriter, bpConformanceWriter} {
				w.run(f, s.root)
			}
			f.readers(s.root)
			mounts.ComputeSelfProjection(s.root)
		}, nil, "")
	})
	seen := bpLiftOnTheStoreAlone(t, procs, s.root, s.store)
	if seen.lifted == 0 {
		t.Fatalf("the store's commands ran with the lift")
	}
	for _, c := range [][2]string{{"the hint", checkout}, {"the submodule", sub}, {"the host's own repository", s.root}} {
		if !seen.operands[bpReal(c[1])] {
			t.Fatalf("git ran on %s", c[0])
		}
	}
	settingAfter, _ := os.ReadFile(f.setting)
	bpEqual(t, settingAfter, settingBefore, "the configuration file is unchanged")
}

func TestMountsStoreBarePolicyAHintNamingABareRepositoryKeepsGitSPolicy(t *testing.T) {
	f := bpStart(t)
	g := f.layer("repo", "")
	bareHint := filepath.Join(g.dir, "hint.git")
	f.git(g.dir, "clone", "-q", "--bare", f.sibDir, bareHint)
	f.hint(g, bareHint)
	var got, byDefault []string
	var report mounts.PinReport
	f.under(true, func() {
		got = f.kinds(g.root)
		status, err := mounts.MountStatus(g.root, f.manifestOf(g.root), mounts.StatusOptions{})
		if err != nil || len(status) == 0 {
			t.Fatalf("mount status: %v", err)
		}
		report = status[0].PinReport
	}, nil, "")
	bpEqual(t, got, []string{}, "under the setting git refuses the hint, so it is no candidate")
	bpEqual(t, [2]string{report.State, report.Reason}, [2]string{"unknown", "mount-pin-unavailable"}, "the pin report")
	f.under(false, func() { byDefault = f.kinds(g.root) }, nil, "")
	bpEqual(t, byDefault, []string{"hint"}, "under git's default the hint is a candidate")
}

func TestMountsStoreBarePolicyNoLiftedSearchStartsOutsideAGitDirectoryInsideAnEmbeddedBareRepository(t *testing.T) {
	f := bpStart(t)
	e := f.embeddedLayer()
	if err := os.MkdirAll(e.store, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	embeddedBefore := bpSnapshot(t, e.embedded, "layer")
	var found []mounts.ObjectSource
	var ambiguous bool
	read := f.traced(func() {
		f.under(true, func() { found, ambiguous = mounts.ObjectSourceCandidates(e.root, f.decl(), f.identity) }, nil, "")
	})
	bpEqual(t, [2]any{len(found), ambiguous}, [2]any{0, false}, "the empty store directory is no store")
	onStore := []bpProcess{}
	for _, p := range read {
		if !p.child && p.operand(e.root) == bpReal(e.store) {
			onStore = append(onStore, p)
		}
	}
	bpEqual(t, len(onStore), 1, "the reader starts one process on the store")
	if onStore[0].lifted() {
		t.Fatalf("and it does not lift the policy: %s", strings.Join(onStore[0].argv, " "))
	}
	var repo, msg string
	write := f.traced(func() {
		f.under(true, func() {
			var err error
			repo, msg, err = mounts.RetainPinInStore(e.root, f.decl(), f.identity, f.pin)
			if err != nil {
				t.Fatalf("retain: %v", err)
			}
		}, nil, "")
	})
	bpEqual(t, [2]string{repo, msg}, [2]string{e.store, ""}, "the writer fills the store")
	bpEqual(t, f.resolves(e.store, f.pinRef()), f.pin, "the pin's ref resolves in the store")
	bpLiftOnTheStoreAlone(t, write, e.root, e.store)
	bpEqual(t, bpSnapshot(t, e.embedded, "layer"), embeddedBefore, "the embedded repository's files are unchanged")
	if bpExists(e.marker) {
		t.Fatalf("the embedded repository's marker file is absent")
	}
}

func TestMountsStoreBarePolicyGitSOwnershipCheckStaysUnderTheSettingAsUnderItsDefault(t *testing.T) {
	f := bpStart(t)
	if f.canary["otherOwner"].ok {
		t.Skip(bpOwnerIgnored)
	}
	p := f.layer("plain", "")
	if err := os.MkdirAll(filepath.Dir(p.store), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	f.git(p.dir, "init", "--bare", "-q", p.store)
	f.git(p.store, "fetch", "-q", f.sibDir, "+refs/heads/main:refs/leji-fixture/objects")
	os.Remove(filepath.Join(p.store, "FETCH_HEAD"))
	otherOwner := map[string]string{"GIT_TEST_ASSUME_DIFFERENT_OWNER": "1"}
	run := func(setting bool) [3]any {
		var out [3]any
		f.under(setting, func() {
			kinds := f.kinds(p.root)
			repo, msg, err := mounts.RetainPinInStore(p.root, f.decl(), f.identity, f.pin)
			if err != nil {
				t.Fatalf("retain: %v", err)
			}
			out = [3]any{kinds, repo, msg}
		}, otherOwner, "")
		return out
	}
	got := run(true)
	bpEqual(t, got[0], []string{}, "no store candidate")
	bpEqual(t, [2]any{got[1], got[2]}, [2]any{"", bpNotInitialized}, "refused")
	bpEqual(t, got, run(false), "as under git's default")
	bpEqual(t, f.resolves(p.store, f.pinRef()), "", "the store holds no pin's ref")
	var byDefault []string
	f.under(false, func() { byDefault = f.kinds(p.root) }, nil, "")
	bpEqual(t, byDefault, []string{"store"}, "under git's default, the same store owned by this user is used")
}

func TestMountsStoreBarePolicyAStoreDirectoryHoldingABareRepositorySConfigurationAndAScriptTheWritersGiveTheInitializationDetailTheDirectoryIsNotInitializedAndNoMarkerFileIsWritten(t *testing.T) {
	f := bpStart(t)
	cases := []struct {
		name string
		make func(f *bpFixture) (bpLayer, []string)
	}{
		{"a context layer inside a git repository", func(f *bpFixture) (bpLayer, []string) {
			l := f.layer("repo", "")
			return l, []string{f.withStoreDirectory(l)}
		}},
		{"a context layer inside a bare repository embedded in the host", func(f *bpFixture) (bpLayer, []string) {
			e := f.embeddedLayer()
			return e, []string{f.withStoreDirectory(e), e.marker}
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			fc := f.on(t)
			l, markers := c.make(fc)
			fc.under(true, func() {
				repo, msg, err := mounts.RetainPinInStore(l.root, fc.decl(), fc.identity, fc.pin)
				if err != nil {
					t.Fatalf("retain: %v", err)
				}
				bpEqual(t, [2]string{repo, msg}, [2]string{"", bpNotInitialized}, "retain")
				reach, err := mounts.CheckPinReachability(l.root, fc.decl())
				if err != nil {
					t.Fatalf("reachability: %v", err)
				}
				bpEqual(t, [2]string{reach.State, reach.Detail}, [2]string{"unknown", bpNotInitialized}, "reachability")
			}, nil, "")
			if bpExists(filepath.Join(l.store, "HEAD")) {
				t.Fatalf("the store directory was not initialized")
			}
			for _, marker := range markers {
				if bpExists(marker) {
					t.Fatalf("the marker file is absent")
				}
			}
		})
	}
}

// bpMovesThePin runs update-pin --fetch, on a context layer whose pin has somewhere to
// move, under the setting and under git's default, with --to naming the second commit
// when to is set.
func bpMovesThePin(t *testing.T, to bool) (*bpFixture, bpLayer, []bpProcess, [5]string) {
	f := bpStart(t)
	dir, first, second := f.laterSibling()
	opts := updatepin.Options{Name: bpName, Fetch: true}
	if to {
		opts.To, opts.HasTo = second, true
	}
	run := func(root string) [5]string {
		r, err := updatepin.Run(root, f.manifestOf(root), opts)
		if err != nil {
			t.Fatalf("update-pin: %v", err)
		}
		state := ""
		if r.PinReport != nil {
			state = r.PinReport.State
		}
		return [5]string{r.Action, r.Reason, bpDeref(r.Mount.From), bpDeref(r.Mount.To), state}
	}
	g := f.layer("repo", first)
	var got, byDefault [5]string
	procs := f.traced(func() { f.under(true, func() { got = run(g.root) }, nil, dir) })
	twin := f.layer("repo", first)
	f.under(false, func() { byDefault = run(twin.root) }, nil, dir)
	bpEqual(t, got, byDefault, "as under git's default")
	bpEqual(t, [2]string{got[0], got[3]}, [2]string{"updated", second}, "the pin moved")
	bpLiftOnTheStoreAlone(t, procs, g.root, g.store)
	return f, g, procs, got
}

func bpRanOnStore(procs []bpProcess, g bpLayer, word string) bool {
	for _, p := range procs {
		if !p.child && p.operand(g.root) == bpReal(g.store) && p.subcommand() == word && p.lifted() {
			return true
		}
	}
	return false
}

func TestMountsStoreBarePolicyUpdatePinFetchMovesThePinForwardThroughTheStoreAsUnderGitSDefault(t *testing.T) {
	_, g, procs, _ := bpMovesThePin(t, false)
	if !bpRanOnStore(procs, g, "merge-base") {
		t.Fatalf("the gate asked the store, with the lift")
	}
}

func TestMountsStoreBarePolicyUpdatePinFetchToACommitTheStoreHoldsMovesThePinAsUnderGitSDefault(t *testing.T) {
	_, g, procs, _ := bpMovesThePin(t, true)
	for _, word := range []string{"cat-file", "merge-base"} {
		if !bpRanOnStore(procs, g, word) {
			t.Fatalf("a %s ran on the store, with the lift", word)
		}
	}
}

// --- each store state gives what it gives under git's default -------------------------

type bpState struct {
	make     func(f *bpFixture) bpLayer
	vars     func(l bpLayer) map[string]string
	repaired bool
	// fills: the fetch fills the store it finds there.
	fills bool
	// inner names a repository the state places inside the store, whose refs are read
	// after the run.
	inner string
}

type bpStateResult struct {
	Before, After []string
	Repo, Error   string
	Inner         []string
}

func bpStateRun(t *testing.T, st bpState) {
	f := bpStart(t)
	run := func(setting bool) bpStateResult {
		l := st.make(f)
		var vars map[string]string
		if st.vars != nil {
			vars = st.vars(l)
		}
		var out bpStateResult
		f.under(setting, func() {
			out.Before = f.kinds(l.root)
			repo, msg, err := mounts.RetainPinInStore(l.root, f.decl(), f.identity, f.pin)
			if err != nil {
				t.Fatalf("retain: %v", err)
			}
			if repo == l.store {
				repo = "the store"
			}
			out.Repo, out.Error = repo, msg
			out.After = f.kinds(l.root)
		}, vars, "")
		if st.inner != "" {
			out.Inner = f.refsOf(filepath.Join(l.store, st.inner))
		}
		return out
	}
	got := run(true)
	bpEqual(t, got, run(false), "the results git's default gives")
	want := [2]string{"", bpNotInitialized}
	if st.repaired || st.fills {
		want = [2]string{"the store", ""}
	}
	bpEqual(t, [2]string{got.Repo, got.Error}, want, "retain")
	if st.inner != "" {
		bpEqual(t, got.Inner, []string{}, "the repository inside the store holds no ref")
	}
}

func bpStoreState(f *bpFixture) bpLayer { return f.withBareStore(f.layer("repo", "")) }

func TestMountsStoreBarePolicyAnInheritedGITDIRNamingTheStoreFetchFillsTheStoreAsUnderGitSDefault(t *testing.T) {
	bpStateRun(t, bpState{make: bpStoreState, vars: func(l bpLayer) map[string]string { return map[string]string{"GIT_DIR": l.store} }, fills: true})
}

func TestMountsStoreBarePolicyAnInheritedGITDIROfFetchFillsTheStoreAsUnderGitSDefault(t *testing.T) {
	bpStateRun(t, bpState{make: bpStoreState, vars: func(bpLayer) map[string]string { return map[string]string{"GIT_DIR": "."} }, fills: true})
}

func TestMountsStoreBarePolicyAnInheritedGITDIROfNamingARepositoryInsideTheStoreFetchFillsTheStoreAsUnderGitSDefault(t *testing.T) {
	bpStateRun(t, bpState{
		make: func(f *bpFixture) bpLayer {
			s := bpStoreState(f)
			f.git(s.dir, "init", "--bare", "-q", filepath.Join(s.store, " . "))
			return s
		},
		vars:  func(bpLayer) map[string]string { return map[string]string{"GIT_DIR": " . "} },
		fills: true,
		inner: " . ",
	})
}

func TestMountsStoreBarePolicyAHEADFileThatIsNotGitSInTheStoreSDirectoryFetchIsRefusedAsUnderGitSDefault(t *testing.T) {
	bpStateRun(t, bpState{make: func(f *bpFixture) bpLayer {
		g := f.layer("repo", "")
		bpWrite(f.t, filepath.Join(g.store, "HEAD"), "not a ref\n")
		return g
	}})
}

func TestMountsStoreBarePolicyANonBareRepositoryAtTheStorePathOutsideAnyRepositoryFetchIsRefusedAsUnderGitSDefault(t *testing.T) {
	bpStateRun(t, bpState{make: func(f *bpFixture) bpLayer {
		p := f.layer("plain", "")
		if err := os.MkdirAll(filepath.Dir(p.store), 0o755); err != nil {
			f.t.Fatalf("mkdir: %v", err)
		}
		f.git(p.dir, "clone", "-q", f.sibDir, p.store)
		return p
	}})
}

func TestMountsStoreBarePolicyAStoreWhoseHEADWasRemovedFetchRepairsTheStoreAsUnderGitSDefault(t *testing.T) {
	bpStateRun(t, bpState{make: func(f *bpFixture) bpLayer {
		s := bpStoreState(f)
		if err := os.Remove(filepath.Join(s.store, "HEAD")); err != nil {
			f.t.Fatalf("remove HEAD: %v", err)
		}
		return s
	}, repaired: true})
}

func TestMountsStoreBarePolicyAGitRepositoryInsideTheStoreFetchIsRefusedAsUnderGitSDefault(t *testing.T) {
	bpStateRun(t, bpState{make: func(f *bpFixture) bpLayer {
		s := bpStoreState(f)
		f.git(s.dir, "init", "--bare", "-q", filepath.Join(s.store, ".git"))
		return s
	}})
}

func TestMountsStoreBarePolicyAnInheritedGITDIROfNamingARepositoryInsideTheStoreThatHoldsThePinTheStoreIsTheCandidateAsUnderGitSDefault(t *testing.T) {
	f := bpStart(t)
	s := bpStoreState(f)
	child := filepath.Join(s.store, " . ")
	f.git(s.dir, "init", "--bare", "-q", child)
	f.git(child, "fetch", "-q", f.sibDir, "+refs/heads/main:refs/leji-fixture/pin-objects")
	bpEqual(t, f.resolves(child, f.pin), f.pin, "the repository inside the store holds the pin")
	for _, setting := range []bool{true, false} {
		kinds := []string{}
		var ambiguous bool
		f.under(setting, func() {
			found, amb := mounts.ObjectSourceCandidates(s.root, f.decl(), f.identity, false)
			for _, c := range found {
				kinds = append(kinds, c.Kind)
			}
			ambiguous = amb
		}, map[string]string{"GIT_DIR": " . "}, "")
		what := "the store candidate under git's default"
		if setting {
			what = "the store candidate under the setting"
		}
		bpEqual(t, [2]any{kinds, ambiguous}, [2]any{[]string{"store"}, false}, what)
	}
}
