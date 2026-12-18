// Mirrors packages/sdk/test/mounts-git-env.test.ts.
//
// Every git command the federation resolver runs gets this process's environment with
// each variable whose name begins GIT_ removed, unless the name is on the resolver's kept
// list. Git reads the repository, its object store, its ref store and its index from such
// variables before it looks at -C, so one inherited from a parent would send a command
// that names the managed store to another repository. These tests set those variables on
// the process around one call each and check that the repository a variable names is
// left as it was, that the store is filled and read as with no variable set, and that
// each kept name still reaches git.
package mounts_test

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/conformance"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/updatepin"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/mounts"
)

const (
	geName           = "acme-product-context"
	geSource         = "https://github.com/acme/product-context"
	geWitness        = "refs/heads/main"
	geExamplePin     = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"
	geNotInitialized = "the managed store could not be initialized"
	gePosixOnly      = "POSIX only: the stand-in for ssh is a POSIX program"
	geWindowsOnly    = "Windows only: elsewhere a name in another letter case is another variable"
)

// geFixture is one test's temporary root, its empty global file and its sibling.
type geFixture struct {
	t        *testing.T
	tmp      string
	empty    string
	sib      string
	pin      string
	identity string
}

// geStart is every test's first call. Every fixture, configuration file, trace and
// verification staging lands under a temporary root of the test's own, so the leftover
// check another suite runs at the same time never sees them. Every GIT_ variable the run
// inherited, in any letter case, is removed for the test, and every git process of the
// test runs with no system configuration and an empty global file, unless a test gives
// its own global file for one call. A test sets the variables it is about around one call.
func geStart(t *testing.T) *geFixture {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("temporary root: %v", err)
	}
	root := filepath.Join(base, "tmp")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatalf("temporary root: %v", err)
	}
	for _, name := range []string{"TMPDIR", "TEMP", "TMP"} {
		t.Setenv(name, root)
	}
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if name != "" && strings.HasPrefix(strings.ToUpper(name), "GIT_") {
			t.Setenv(name, "")
			os.Unsetenv(name)
		}
	}
	empty := filepath.Join(root, "empty.gitconfig")
	geWrite(t, empty, "")
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", empty)
	identity, ok := mounts.NormalizeSource(geSource)
	if !ok {
		t.Fatalf("the source does not normalize")
	}
	f := &geFixture{t: t, tmp: root, empty: empty, identity: identity}
	f.sib = filepath.Join(f.mkdtemp("sib-"), "sibling")
	geCopyTree(t, filepath.Join(geRepoRoot(t), "examples", "multi-repo", "product-context"), f.sib)
	f.git(f.sib, "init", "-q", "-b", "main")
	f.git(f.sib, "add", "-A")
	f.git(f.sib, "commit", "-q", "-m", "seed")
	f.pin = f.git(f.sib, "rev-parse", "HEAD")
	return f
}

// fixtureEnv is the environment the fixtures' own git runs in: fixed identities, no
// system or global configuration, and none of the GIT_ variables a test sets for the
// resolver's call.
func (f *geFixture) fixtureEnv() []string {
	env := []string{}
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(strings.ToUpper(name), "GIT_") {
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

func (f *geFixture) git(cwd string, args ...string) string {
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
func (f *geFixture) resolves(repo, ref string) string {
	cmd := exec.Command("git", "rev-parse", "--verify", "--quiet", ref+"^{commit}")
	cmd.Dir = repo
	cmd.Env = f.fixtureEnv()
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func (f *geFixture) mkdtemp(prefix string) string {
	f.t.Helper()
	dir, err := os.MkdirTemp(f.tmp, prefix)
	if err != nil {
		f.t.Fatalf("mkdtemp: %v", err)
	}
	return dir
}

func geRepoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	return filepath.Join(wd, "..", "..", "..", "..")
}

// geCopyTree copies src to dst, leaving out every entry named .leji, as the suites' own
// copy does.
func geCopyTree(t *testing.T, src, dst string) {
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

func geWrite(t *testing.T, p, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

// geSnapshot is every directory and file under a git directory, each file by its bytes.
// Lock files are left out: git's maintenance makes them come and go.
func geSnapshot(t *testing.T, gitDir string) []string {
	t.Helper()
	out := []string{}
	err := filepath.WalkDir(gitDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(gitDir, p)
		if rel == "." || strings.HasSuffix(d.Name(), ".lock") {
			return nil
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
		t.Fatalf("snapshot %s: %v", gitDir, err)
	}
	return out
}

// geWithEnv sets vars for one call, each as given, and puts back what was there. Each is
// registered with t.Setenv first, so the test's end restores it whatever happens.
func geWithEnv(t *testing.T, vars map[string]string, fn func()) {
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

func geMerged(maps ...map[string]string) map[string]string {
	out := map[string]string{}
	for _, m := range maps {
		for k, v := range m {
			out[k] = v
		}
	}
	return out
}

func geEqual(t *testing.T, got, want any, what string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s:\n got  %#v\n want %#v", what, got, want)
	}
}

func geDeref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// --- the fixtures -----------------------------------------------------------------

func (f *geFixture) pinRef() string { return mounts.PinRefFor(f.identity, f.pin) }

func (f *geFixture) witnessRef() string { return mounts.WitnessRefFor(f.identity, geWitness) }

func (f *geFixture) decl() mounts.MountDecl {
	return mounts.MountDecl{Name: geName, Source: geSource, Pin: f.pin, TrackingRef: geWitness}
}

// route sends the declared source, a locator no test may reach, to the sibling through
// GIT_CONFIG_COUNT; extra adds configuration the same way, after the route.
func (f *geFixture) route(to string, extra ...[2]string) map[string]string {
	if to == "" {
		to = f.sib
	}
	pairs := append([][2]string{{"url." + to + ".insteadOf", geSource}}, extra...)
	env := map[string]string{"GIT_CONFIG_COUNT": itoa(len(pairs))}
	for i, p := range pairs {
		env["GIT_CONFIG_KEY_"+itoa(i)] = p[0]
		env["GIT_CONFIG_VALUE_"+itoa(i)] = p[1]
	}
	return env
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var digits []byte
	for ; n > 0; n /= 10 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
	}
	return string(digits)
}

type geHost struct {
	// dir is the fixture's own directory, beside the host; top the host repository's top,
	// or the context layer outside any repository; root the context layer's root; store
	// the managed store's directory under the root.
	dir, top, root, store string
}

// host is the multi-repo example's host, its mount pinned to the sibling, no hint and
// .leji/ ignored. "repo" is a context layer at the top of a git repository of its own,
// "below" one a directory below that top, "plain" one outside any repository, and
// "committed" a repository holding .leji/mounts/NOTE.md in a commit.
func (f *geFixture) host(kind string) geHost {
	t := f.t
	t.Helper()
	dir := f.mkdtemp("host-")
	top := filepath.Join(dir, "host")
	root := top
	if kind == "below" {
		root = filepath.Join(top, "layer")
	}
	geCopyTree(t, filepath.Join(geRepoRoot(t), "examples", "multi-repo", "core-context"), root)
	mp := filepath.Join(root, "leji.json")
	raw, err := os.ReadFile(mp)
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	geWrite(t, mp, strings.Replace(string(raw), geExamplePin, f.pin, 1))
	if kind == "plain" {
		cmd := exec.Command("git", "rev-parse", "--git-dir")
		cmd.Dir = root
		cmd.Env = f.fixtureEnv()
		if cmd.Run() == nil {
			t.Fatalf("git finds no repository from the context layer")
		}
	} else {
		f.git(top, "init", "-q", "-b", "main")
		// The host's .git is compared byte for byte, and automatic maintenance would write there on its own.
		f.git(top, "config", "maintenance.auto", "false")
		geWrite(t, filepath.Join(root, ".gitignore"), ".leji/\n")
		if kind == "committed" {
			geWrite(t, filepath.Join(root, ".leji", "mounts", "NOTE.md"), "a note\n")
			f.git(top, "add", "-f", ".leji/mounts/NOTE.md")
		}
		f.git(top, "add", "-A")
		f.git(top, "commit", "-q", "-m", "host")
	}
	return geHost{dir: dir, top: top, root: root, store: filepath.Join(root, ".leji", "mounts", "store", mounts.Sha256Hex(f.identity))}
}

type geOthers struct {
	elsewhere, mirror string
}

// others are repositories beside a host for a variable to name: elsewhere, with one commit
// of its own, and mirror, a clone of the sibling that holds the source's commits.
func (f *geFixture) others(h geHost) geOthers {
	elsewhere := filepath.Join(h.dir, "elsewhere")
	f.git(h.dir, "init", "-q", "-b", "main", elsewhere)
	f.git(elsewhere, "config", "maintenance.auto", "false")
	geWrite(f.t, filepath.Join(elsewhere, "elsewhere.md"), "# elsewhere\n")
	f.git(elsewhere, "add", "-A")
	f.git(elsewhere, "commit", "-q", "-m", "elsewhere")
	mirror := filepath.Join(h.dir, "mirror")
	f.git(h.dir, "clone", "-q", f.sib, mirror)
	f.git(mirror, "config", "maintenance.auto", "false")
	return geOthers{elsewhere: elsewhere, mirror: mirror}
}

// withHostPins gives the host the source's commits under the witness ref and the pin's
// ref, as earlier releases wrote them.
func (f *geFixture) withHostPins(h geHost) geHost {
	f.git(h.top, "fetch", "-q", f.sib, "+refs/heads/main:"+f.witnessRef())
	f.git(h.top, "update-ref", f.pinRef(), f.pin)
	os.Remove(filepath.Join(h.top, ".git", "FETCH_HEAD"))
	return h
}

// declareSubmodules writes .gitmodules at the context layer's root with one entry for the
// source per path.
func (f *geFixture) declareSubmodules(h geHost, paths ...string) {
	var b strings.Builder
	for i, p := range paths {
		b.WriteString("[submodule \"product-" + itoa(i) + "\"]\n\tpath = " + p + "\n\turl = " + geSource + "\n")
	}
	geWrite(f.t, filepath.Join(h.root, ".gitmodules"), b.String())
}

// addSubmodule is an initialized submodule of the sibling at rel, added with plain git.
func (f *geFixture) addSubmodule(h geHost, rel string) {
	f.git(h.top, "-c", "protocol.file.allow=always", "submodule", "add", "-q", f.sib, rel)
}

// storeAnswer is what git, run in the store with no variable set, says of it: whether it
// is a repository of its own, and whether its own objects hold the pin's commit.
func (f *geFixture) storeAnswer(store string) [2]any {
	cmd := exec.Command("git", "rev-parse", "--git-dir")
	cmd.Dir = store
	cmd.Env = f.fixtureEnv()
	out, err := cmd.Output()
	if err != nil {
		return [2]any{"", false}
	}
	_, alternates := os.Stat(filepath.Join(store, "objects", "info", "alternates"))
	own := os.IsNotExist(alternates) && f.resolves(store, f.pin) == f.pin
	return [2]any{strings.TrimSpace(string(out)), own}
}

func (f *geFixture) manifestOf(root string) *manifest.Manifest {
	f.t.Helper()
	load := manifest.LoadManifest(root)
	if load.Manifest == nil {
		f.t.Fatalf("the fixture has a manifest: %v", load.Findings)
	}
	return load.Manifest
}

func (f *geFixture) kinds(root string) []string {
	found, _ := mounts.ObjectSourceCandidates(root, f.decl(), f.identity)
	out := []string{}
	for _, c := range found {
		out = append(out, c.Kind)
	}
	return out
}

// pinReport is the status read's pin report: its state, comparison repository, witness
// provenance and reason.
func (f *geFixture) pinReport(root string) [4]string {
	status, err := mounts.MountStatus(root, f.manifestOf(root), mounts.StatusOptions{})
	if err != nil {
		return [4]string{"error", err.Error()}
	}
	if len(status) == 0 {
		return [4]string{"no status"}
	}
	r := status[0].PinReport
	return [4]string{r.State, geDeref(r.ComparisonRepository), geDeref(r.WitnessProvenance), r.Reason}
}

// pinState is the pin's state and the reason it gives, for a pin no object source holds.
func (f *geFixture) pinState(root string) [2]string {
	r := f.pinReport(root)
	return [2]string{r[0], r[3]}
}

// filled is the store filled with no variable set, as a user's earlier run leaves it.
func (f *geFixture) filled(h geHost) geHost {
	var got any
	geWithEnv(f.t, f.route(""), func() { got = geUpdatePinFetch(f, h.root) })
	if got.([5]string)[2] != "up-to-date" {
		f.t.Fatalf("the store is filled with no variable set: %v", got)
	}
	return h
}

type geWriter struct {
	name    string
	retains bool
	run     func(f *geFixture, root string) any
}

func geUpdatePinFetch(f *geFixture, root string) any {
	r, err := updatepin.Run(root, f.manifestOf(root), updatepin.Options{Name: geName, Fetch: true})
	if err != nil {
		return [5]string{"error", err.Error()}
	}
	if r.PinReport == nil {
		return [5]string{r.Action, r.Reason}
	}
	return [5]string{r.Action, r.Reason, r.PinReport.State, geDeref(r.PinReport.ComparisonRepository), geDeref(r.PinReport.WitnessProvenance)}
}

func geHydrateFetch(f *geFixture, root string) any {
	r, err := mounts.HydrateMounts(root, f.manifestOf(root), mounts.HydrateOptions{Fetch: true})
	if err != nil {
		return [4]string{"error", err.Error()}
	}
	if r.Fatal != "" || len(r.Outcomes) == 0 {
		return [4]string{"fatal", r.Fatal}
	}
	o := r.Outcomes[0]
	fetched := "unset"
	if o.StoreFetched != nil {
		fetched = map[bool]string{true: "true", false: "false"}[*o.StoreFetched]
	}
	return [4]string{o.Status, o.ObjectSource, fetched, o.Detail}
}

func geConformance(f *geFixture, root string) any {
	r, err := conformance.Report(root, true)
	if err != nil {
		return [2]string{"error", err.Error()}
	}
	for _, item := range r.Items {
		if item.ID == "pin-reachable" {
			return [2]string{item.Status, item.Detail}
		}
	}
	return [2]string{}
}

var geWriters = []geWriter{
	{"leji mounts update-pin --fetch", true, geUpdatePinFetch},
	{"leji mounts hydrate --fetch", true, geHydrateFetch},
	{"leji conformance --federation=verify", false, geConformance},
}

// assertFilled is the store as git sees it with no variable set, after a writer's run.
func (f *geFixture) assertFilled(h geHost, w geWriter) {
	f.t.Helper()
	geEqual(f.t, f.storeAnswer(h.store), [2]any{".", true}, "the store is a repository of its own and its own objects hold the pin's commit")
	if w.retains {
		geEqual(f.t, f.resolves(h.store, f.pinRef()), f.pin, "the pin's ref resolves in the store")
		geEqual(f.t, f.resolves(h.store, f.witnessRef()), f.pin, "the witness resolves in the store")
	}
}

// --- the named repository only --------------------------------------------------------

// geLocation is one of the location variables these tests set, each naming a repository
// beside the host.
type geLocation struct {
	vars  func(o geOthers) map[string]string
	named func(o geOthers) string
}

var geLocations = []geLocation{
	{func(o geOthers) map[string]string {
		return map[string]string{"GIT_COMMON_DIR": filepath.Join(o.elsewhere, ".git")}
	}, func(o geOthers) string { return filepath.Join(o.elsewhere, ".git") }},
	{func(o geOthers) map[string]string {
		return map[string]string{"GIT_DIR": filepath.Join(o.elsewhere, ".git")}
	}, func(o geOthers) string { return filepath.Join(o.elsewhere, ".git") }},
	{func(o geOthers) map[string]string {
		return map[string]string{"GIT_OBJECT_DIRECTORY": filepath.Join(o.elsewhere, ".git", "objects")}
	}, func(o geOthers) string { return filepath.Join(o.elsewhere, ".git") }},
	{func(o geOthers) map[string]string {
		return map[string]string{"GIT_ALTERNATE_OBJECT_DIRECTORIES": filepath.Join(o.mirror, ".git", "objects")}
	}, func(o geOthers) string { return filepath.Join(o.mirror, ".git") }},
}

func geNamedRepositoryOnly(t *testing.T, location, writer int) {
	f := geStart(t)
	loc, w := geLocations[location], geWriters[writer]
	h := f.host("repo")
	o := f.others(h)
	named := geSnapshot(t, loc.named(o))
	before := geSnapshot(t, filepath.Join(h.top, ".git"))
	var got any
	geWithEnv(t, geMerged(f.route(""), loc.vars(o)), func() { got = w.run(f, h.root) })
	geEqual(t, geSnapshot(t, loc.named(o)), named, "that repository is unchanged")
	geEqual(t, geSnapshot(t, filepath.Join(h.top, ".git")), before, "the host's .git is unchanged")
	f.assertFilled(h, w)
	twin := f.host("repo")
	var plain any
	geWithEnv(t, f.route(""), func() { plain = w.run(f, twin.root) })
	geEqual(t, got, plain, "the result the same call gives with no variable set")
}

func TestMountsGitEnvUnderAnInheritedGITCOMMONDIRNamingAnotherRepositorySGitLejiMountsUpdatePinFetchFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 0, 0)
}

func TestMountsGitEnvUnderAnInheritedGITCOMMONDIRNamingAnotherRepositorySGitLejiMountsHydrateFetchFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 0, 1)
}

func TestMountsGitEnvUnderAnInheritedGITCOMMONDIRNamingAnotherRepositorySGitLejiConformanceFederationVerifyFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 0, 2)
}

func TestMountsGitEnvUnderAnInheritedGITDIRNamingAnotherRepositorySGitLejiMountsUpdatePinFetchFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 1, 0)
}

func TestMountsGitEnvUnderAnInheritedGITDIRNamingAnotherRepositorySGitLejiMountsHydrateFetchFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 1, 1)
}

func TestMountsGitEnvUnderAnInheritedGITDIRNamingAnotherRepositorySGitLejiConformanceFederationVerifyFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 1, 2)
}

func TestMountsGitEnvUnderAnInheritedGITOBJECTDIRECTORYNamingAnotherRepositorySObjectsLejiMountsUpdatePinFetchFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 2, 0)
}

func TestMountsGitEnvUnderAnInheritedGITOBJECTDIRECTORYNamingAnotherRepositorySObjectsLejiMountsHydrateFetchFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 2, 1)
}

func TestMountsGitEnvUnderAnInheritedGITOBJECTDIRECTORYNamingAnotherRepositorySObjectsLejiConformanceFederationVerifyFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 2, 2)
}

func TestMountsGitEnvUnderAnInheritedGITALTERNATEOBJECTDIRECTORIESNamingObjectsThatHoldTheSourceSCommitsLejiMountsUpdatePinFetchFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 3, 0)
}

func TestMountsGitEnvUnderAnInheritedGITALTERNATEOBJECTDIRECTORIESNamingObjectsThatHoldTheSourceSCommitsLejiMountsHydrateFetchFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 3, 1)
}

func TestMountsGitEnvUnderAnInheritedGITALTERNATEOBJECTDIRECTORIESNamingObjectsThatHoldTheSourceSCommitsLejiConformanceFederationVerifyFillsTheStoreAndLeavesThatRepositoryAsItWas(t *testing.T) {
	geNamedRepositoryOnly(t, 3, 2)
}

// geReaders is every reader a user runs after a fetch, as values that name no path.
type geReaders struct {
	Candidates []string
	Selection  any
	Status     [4]string
	Hydrate    any
}

func (f *geFixture) readers(root string) geReaders {
	sel := mounts.SelectComparison(root, f.decl(), geWitness)
	var selection any = [2]string{sel.ComparisonRepository, sel.WitnessProvenance}
	if sel.Reason != "" {
		selection = sel.Reason
	}
	var hydrate any
	r, err := mounts.HydrateMounts(root, f.manifestOf(root), mounts.HydrateOptions{})
	switch {
	case err != nil:
		hydrate = err.Error()
	case r.Fatal != "" || len(r.Outcomes) == 0:
		hydrate = r.Fatal
	default:
		hydrate = [2]string{r.Outcomes[0].Status, r.Outcomes[0].ObjectSource}
	}
	return geReaders{Candidates: f.kinds(root), Selection: selection, Status: f.pinReport(root), Hydrate: hydrate}
}

func geReadersReadTheStore(t *testing.T, location int) {
	f := geStart(t)
	loc := geLocations[location]
	h := f.filled(f.host("repo"))
	os.RemoveAll(filepath.Join(h.root, ".leji", "mounts", "cache"))
	o := f.others(h)
	named := geSnapshot(t, loc.named(o))
	var got geReaders
	geWithEnv(t, loc.vars(o), func() { got = f.readers(h.root) })
	geEqual(t, got, geReaders{
		Candidates: []string{"store"},
		Selection:  [2]string{"managed-store", "managed"},
		Status:     [4]string{"up-to-date", "managed-store", "managed", ""},
		Hydrate:    [2]string{"hydrated", "store"},
	}, "every reader reads the store")
	geEqual(t, geSnapshot(t, loc.named(o)), named, "that repository is unchanged")
}

func TestMountsGitEnvUnderAnInheritedGITCOMMONDIRNamingAnotherRepositorySGitTheReadersReadTheStore(t *testing.T) {
	geReadersReadTheStore(t, 0)
}

func TestMountsGitEnvUnderAnInheritedGITDIRNamingAnotherRepositorySGitTheReadersReadTheStore(t *testing.T) {
	geReadersReadTheStore(t, 1)
}

func TestMountsGitEnvUnderAnInheritedGITOBJECTDIRECTORYNamingAnotherRepositorySObjectsTheReadersReadTheStore(t *testing.T) {
	geReadersReadTheStore(t, 2)
}

func TestMountsGitEnvUnderAnInheritedGITALTERNATEOBJECTDIRECTORIESNamingObjectsThatHoldTheSourceSCommitsTheReadersReadTheStore(t *testing.T) {
	geReadersReadTheStore(t, 3)
}

var geKindNames = map[string]string{
	"repo":      "a context layer at the top of a git repository",
	"plain":     "a context layer outside any repository",
	"committed": "a repository holding .leji/mounts/NOTE.md in a commit",
}

type geAnswerAndRetain struct {
	Answer      mounts.TrackedAnswer
	Repo, Error string
	Store       string
}

// answerAndRetain is TrackedCacheFiles' answer, then RetainPinInStore's result and the
// store it leaves.
func (f *geFixture) answerAndRetain(h geHost) geAnswerAndRetain {
	answer := mounts.TrackedCacheFiles(h.root)
	repo, msg, err := mounts.RetainPinInStore(h.root, f.decl(), f.identity, f.pin)
	if err != nil {
		msg = err.Error()
	}
	if repo == h.store {
		repo = "the store"
	}
	store := "a store without the pin"
	if _, err := os.Stat(h.store); err != nil {
		store = "no store"
	} else if f.resolves(h.store, f.pinRef()) == f.pin {
		store = "the store holds the pin"
	}
	return geAnswerAndRetain{Answer: answer, Repo: repo, Error: msg, Store: store}
}

func TestMountsGitEnvUnderAnInheritedGITDIRTrackedCacheFilesAndRetainPinInStoreGiveInEachLayoutWhatTheyGiveWithNoneSet(t *testing.T) {
	values := []struct {
		name   string
		gitDir func(h geHost, o geOthers) string
	}{
		{".", func(geHost, geOthers) string { return "." }},
		{`" . "`, func(geHost, geOthers) string { return " . " }},
		{"the store's path", func(h geHost, _ geOthers) string { return h.store }},
		{"another repository's .git", func(_ geHost, o geOthers) string { return filepath.Join(o.elsewhere, ".git") }},
	}
	for _, kind := range []string{"repo", "plain", "committed"} {
		for _, v := range values {
			t.Run(geKindNames[kind]+", GIT_DIR of "+v.name, func(t *testing.T) {
				f := geStart(t)
				h := f.host(kind)
				o := f.others(h)
				named := geSnapshot(t, filepath.Join(o.elsewhere, ".git"))
				var got, plain geAnswerAndRetain
				geWithEnv(t, geMerged(f.route(""), map[string]string{"GIT_DIR": v.gitDir(h, o)}), func() { got = f.answerAndRetain(h) })
				twin := f.host(kind)
				geWithEnv(t, f.route(""), func() { plain = f.answerAndRetain(twin) })
				geEqual(t, got, plain, "the answer and the store with no variable set")
				want := geAnswerAndRetain{Answer: mounts.TrackedAnswer{State: "none"}, Repo: "the store", Store: "the store holds the pin"}
				if kind == "committed" {
					want = geAnswerAndRetain{Answer: mounts.TrackedAnswer{State: "tracked", Path: ".leji/mounts/NOTE.md"}, Error: geNotInitialized, Store: "no store"}
				}
				geEqual(t, got, want, "the answer and the store")
				geEqual(t, geSnapshot(t, filepath.Join(o.elsewhere, ".git")), named, "that repository is unchanged")
			})
		}
	}
}

// geFurther are further location variables, and the shape git gives a program it starts
// while it receives a push.
var geFurther = []func(o geOthers) map[string]string{
	func(o geOthers) map[string]string {
		return map[string]string{"GIT_REFERENCE_BACKEND": "files://" + filepath.ToSlash(filepath.Join(o.elsewhere, ".git"))}
	},
	func(geOthers) map[string]string { return map[string]string{"GIT_NAMESPACE": "leji-test"} },
	func(o geOthers) map[string]string {
		return map[string]string{
			"GIT_DIR":                          ".",
			"GIT_OBJECT_DIRECTORY":             filepath.Join(o.elsewhere, ".git", "objects", "incoming"),
			"GIT_ALTERNATE_OBJECT_DIRECTORIES": filepath.Join(o.elsewhere, ".git", "objects"),
		}
	},
}

// othersWithIncoming is others, with the directory a receiving git would give for its
// incoming objects.
func (f *geFixture) othersWithIncoming(h geHost) geOthers {
	o := f.others(h)
	if err := os.MkdirAll(filepath.Join(o.elsewhere, ".git", "objects", "incoming"), 0o755); err != nil {
		f.t.Fatalf("mkdir: %v", err)
	}
	return o
}

func geFurtherVariables(t *testing.T, further int) {
	for _, w := range geWriters {
		t.Run(w.name, func(t *testing.T) {
			f := geStart(t)
			h := f.host("repo")
			o := f.othersWithIncoming(h)
			named := geSnapshot(t, filepath.Join(o.elsewhere, ".git"))
			var got, plain any
			geWithEnv(t, geMerged(f.route(""), geFurther[further](o)), func() { got = w.run(f, h.root) })
			geEqual(t, geSnapshot(t, filepath.Join(o.elsewhere, ".git")), named, "that repository is unchanged")
			twin := f.host("repo")
			geWithEnv(t, f.route(""), func() { plain = w.run(f, twin.root) })
			geEqual(t, got, plain, "the result the same call gives with no variable set")
		})
	}
	t.Run("leji mounts status", func(t *testing.T) {
		f := geStart(t)
		h := f.filled(f.host("repo"))
		o := f.othersWithIncoming(h)
		named := geSnapshot(t, filepath.Join(o.elsewhere, ".git"))
		var got [4]string
		geWithEnv(t, geFurther[further](o), func() { got = f.pinReport(h.root) })
		geEqual(t, got, [4]string{"up-to-date", "managed-store", "managed", ""}, "the pin is up to date against the store")
		geEqual(t, geSnapshot(t, filepath.Join(o.elsewhere, ".git")), named, "that repository is unchanged")
	})
}

func TestMountsGitEnvUnderAnInheritedGITREFERENCEBACKENDNamingAnotherRepositorySRefStoreTheWritersAndTheStatusReadGiveWhatTheyGiveWithNone(t *testing.T) {
	geFurtherVariables(t, 0)
}

func TestMountsGitEnvUnderAnInheritedGITNAMESPACETheWritersAndTheStatusReadGiveWhatTheyGiveWithNone(t *testing.T) {
	geFurtherVariables(t, 1)
}

func TestMountsGitEnvUnderAnInheritedGITDIRWithGITOBJECTDIRECTORYAndGITALTERNATEOBJECTDIRECTORIESNamingAnotherRepositorySObjectsTheWritersAndTheStatusReadGiveWhatTheyGiveWithNone(t *testing.T) {
	geFurtherVariables(t, 2)
}

func TestMountsGitEnvUnderAnInheritedGITINDEXFILENamingAnotherRepositorySIndexTrackedCacheFilesAndSelfProjectionReadTheContextLayerSOwnRepository(t *testing.T) {
	f := geStart(t)
	h := f.host("repo")
	elsewhere := filepath.Join(h.dir, "elsewhere-index")
	f.git(h.dir, "init", "-q", "-b", "main", elsewhere)
	geWrite(t, filepath.Join(elsewhere, ".leji", "mounts", "NOTE.md"), "elsewhere\n")
	f.git(elsewhere, "add", "-A")
	f.git(elsewhere, "commit", "-q", "-m", "elsewhere")
	named := geSnapshot(t, filepath.Join(elsewhere, ".git"))
	vars := map[string]string{"GIT_INDEX_FILE": filepath.Join(elsewhere, ".git", "index")}
	var answer mounts.TrackedAnswer
	geWithEnv(t, vars, func() { answer = mounts.TrackedCacheFiles(h.root) })
	geEqual(t, answer, mounts.TrackedAnswer{State: "none"}, "the answer is none")
	own := mounts.ComputeSelfProjection(h.root)
	geEqual(t, own.State, "ok", "the self projection")
	var under mounts.SelfProjection
	geWithEnv(t, vars, func() { under = mounts.ComputeSelfProjection(h.root) })
	geEqual(t, under, own, "the context layer's own commit")
	geEqual(t, geSnapshot(t, filepath.Join(elsewhere, ".git")), named, "that repository is unchanged")
}

type geCandidatesAndStatus struct {
	Candidates []string
	Status     [4]string
}

func TestMountsGitEnvAnInitializedSubmoduleCountsUnderAnInheritedGITDIRGITWORKTREEOrGITCOMMONDIRAsWithNoneSet(t *testing.T) {
	cells := []struct {
		name string
		vars func(h geHost) map[string]string
	}{
		{"GIT_DIR naming the host's .git", func(h geHost) map[string]string {
			return map[string]string{"GIT_DIR": filepath.Join(h.top, ".git")}
		}},
		{"GIT_WORK_TREE=.", func(geHost) map[string]string { return map[string]string{"GIT_WORK_TREE": "."} }},
		{"GIT_COMMON_DIR naming the host's .git", func(h geHost) map[string]string {
			return map[string]string{"GIT_COMMON_DIR": filepath.Join(h.top, ".git")}
		}},
	}
	for _, c := range cells {
		t.Run(c.name, func(t *testing.T) {
			f := geStart(t)
			h := f.host("repo")
			f.addSubmodule(h, "vendor/sub")
			f.declareSubmodules(h, "vendor/sub")
			expected := geCandidatesAndStatus{f.kinds(h.root), f.pinReport(h.root)}
			geEqual(t, geContains(expected.Candidates, "submodule"), true, "with no variable set, the submodule counts")
			var got geCandidatesAndStatus
			geWithEnv(t, c.vars(h), func() { got = geCandidatesAndStatus{f.kinds(h.root), f.pinReport(h.root)} })
			geEqual(t, got, expected, "the candidates and the status with no variable set")
			geEqual(t, expected.Status[:2], []string{"up-to-date", "submodule"}, "the status with no variable set")
		})
	}
}

func geContains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// ceilingState is a ceiling at the host's top, the context layer below it, and a linked
// worktree of the host at the declared path, the host holding the source's commits.
func (f *geFixture) ceilingState() geHost {
	h := f.withHostPins(f.host("below"))
	f.git(h.top, "worktree", "add", "-q", "--detach", filepath.Join(h.root, "vendor", "product"))
	f.declareSubmodules(h, "vendor/product")
	return h
}

func TestMountsGitEnvARelativeGITDIRThatNamesTheHostFromTheDeclaredPathAloneStillGivesNoSubmodule(t *testing.T) {
	f := geStart(t)
	h := f.withHostPins(f.host("repo"))
	if err := os.MkdirAll(filepath.Join(h.root, "vendor", "empty"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	f.declareSubmodules(h, "vendor/empty")
	geWithEnv(t, map[string]string{"GIT_DIR": "../../.git"}, func() {
		geEqual(t, geContains(f.kinds(h.root), "submodule"), false, "no submodule candidate")
		geEqual(t, f.pinState(h.root), [2]string{"unknown", "mount-pin-unavailable"}, "the pin")
	})
}

func TestMountsGitEnvAnInheritedGITCEILINGDIRECTORIESStillBoundsTheSubmoduleTestForAContextLayerGitFindsInNoRepository(t *testing.T) {
	f := geStart(t)
	h := f.ceilingState()
	geWithEnv(t, map[string]string{"GIT_CEILING_DIRECTORIES": h.top}, func() {
		geEqual(t, geContains(f.kinds(h.root), "submodule"), false, "no submodule candidate")
		geEqual(t, f.pinState(h.root), [2]string{"unknown", "mount-pin-unavailable"}, "the pin")
	})
}

func TestMountsGitEnvCeilingInAnotherCase(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip(geWindowsOnly)
	}
	f := geStart(t)
	// This test's global file lifts the path limit, which leji's refs under a temporary
	// root pass.
	geWrite(t, f.empty, "[core]\n\tlongpaths = true\n")
	h := f.ceilingState()
	top := f.git(h.top, "rev-parse", "--show-toplevel")
	geWithEnv(t, map[string]string{"Git_Ceiling_Directories": top}, func() {
		geEqual(t, os.Getenv("GIT_CEILING_DIRECTORIES"), top, "the runtime's lookup by the upper-case name")
		geEqual(t, geContains(f.kinds(h.root), "submodule"), false, "no submodule candidate")
		geEqual(t, f.pinState(h.root), [2]string{"unknown", "mount-pin-unavailable"}, "the pin")
	})
}

// --- the kept variables still reach git -----------------------------------------------

// geKeptValues is each kept name with a value that is harmless for a command that
// contacts no remote.
func geKeptValues(t *testing.T, f *geFixture) map[string]string {
	out, err := exec.Command("git", "--exec-path").Output()
	if err != nil {
		t.Fatalf("git --exec-path: %v", err)
	}
	return map[string]string{
		"GIT_CEILING_DIRECTORIES":               f.tmp,
		"GIT_DISCOVERY_ACROSS_FILESYSTEM":       "0",
		"GIT_EXEC_PATH":                         strings.TrimSpace(string(out)),
		"GIT_SSH":                               "leji-test-ssh",
		"GIT_SSH_COMMAND":                       "leji-test-ssh-command",
		"GIT_SSH_VARIANT":                       "simple",
		"GIT_ASKPASS":                           "leji-test-askpass",
		"GIT_PROXY_COMMAND":                     "leji-test-proxy-command",
		"GIT_ALLOW_PROTOCOL":                    "file:https",
		"GIT_PROTOCOL_FROM_USER":                "1",
		"GIT_SSL_NO_VERIFY":                     "",
		"GIT_SSL_CAINFO":                        "leji-test-cainfo",
		"GIT_SSL_CAPATH":                        "leji-test-capath",
		"GIT_SSL_CERT":                          "leji-test-cert",
		"GIT_SSL_KEY":                           "leji-test-key",
		"GIT_SSL_CERT_PASSWORD_PROTECTED":       "0",
		"GIT_SSL_CERT_TYPE":                     "PEM",
		"GIT_SSL_KEY_TYPE":                      "PEM",
		"GIT_SSL_VERSION":                       "tlsv1.2",
		"GIT_SSL_CIPHER_LIST":                   "leji-test-ciphers",
		"GIT_HTTP_PROXY_AUTHMETHOD":             "anyauth",
		"GIT_PROXY_SSL_CAINFO":                  "leji-test-proxy-cainfo",
		"GIT_PROXY_SSL_CERT":                    "leji-test-proxy-cert",
		"GIT_PROXY_SSL_KEY":                     "leji-test-proxy-key",
		"GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED": "0",
		"GIT_HTTP_USER_AGENT":                   "leji-test-agent",
		"GIT_HTTP_LOW_SPEED_LIMIT":              "1",
		"GIT_HTTP_LOW_SPEED_TIME":               "60",
		"GIT_HTTP_MAX_REQUESTS":                 "2",
		"GIT_HTTP_KEEPALIVE_IDLE":               "30",
		"GIT_HTTP_KEEPALIVE_INTERVAL":           "5",
		"GIT_HTTP_KEEPALIVE_COUNT":              "3",
		"GIT_HTTP_RETRY_AFTER":                  "1",
		"GIT_HTTP_MAX_RETRIES":                  "1",
		"GIT_HTTP_MAX_RETRY_TIME":               "10",
		"GIT_CURL_FTP_NO_EPSV":                  "0",
		"GIT_CONFIG_GLOBAL":                     f.empty,
		"GIT_CONFIG_SYSTEM":                     f.empty,
		"GIT_CONFIG_NOSYSTEM":                   "1",
		"GIT_CONFIG_COUNT":                      "1",
		"GIT_TEST_ASSUME_DIFFERENT_OWNER":       "0",
	}
}

func TestMountsGitEnvEveryKeptNameReachesGitAndNoOtherGITNameOrInheritedCOptionDoes(t *testing.T) {
	f := geStart(t)
	nowhere := f.mkdtemp("nowhere-")
	h := f.host("repo")
	o := f.others(h)
	kept := geMerged(geKeptValues(t, f), map[string]string{"GIT_CONFIG_KEY_0": "alias.lejienv", "GIT_CONFIG_VALUE_0": "!env"})
	sentinel := "'leji-test.inherited'='sentinel'"
	dropped := map[string]string{
		"GIT_DIR":                          filepath.Join(o.elsewhere, ".git"),
		"GIT_WORK_TREE":                    o.elsewhere,
		"GIT_COMMON_DIR":                   filepath.Join(o.elsewhere, ".git"),
		"GIT_OBJECT_DIRECTORY":             filepath.Join(o.elsewhere, ".git", "objects"),
		"GIT_ALTERNATE_OBJECT_DIRECTORIES": filepath.Join(o.mirror, ".git", "objects"),
		"GIT_INDEX_FILE":                   filepath.Join(o.elsewhere, ".git", "index"),
		"GIT_NAMESPACE":                    "leji-test",
		"GIT_REFERENCE_BACKEND":            "files",
		"GIT_QUARANTINE_PATH":              filepath.Join(f.tmp, "quarantine"),
		"GIT_CONFIG_PARAMETERS":            sentinel,
	}
	var r mounts.GitResult
	geWithEnv(t, geMerged(kept, dropped), func() { r = mounts.RunGit([]string{"lejienv"}, nowhere) })
	if !r.OK {
		t.Fatalf("the alias ran: %s", r.Error)
	}
	seen := map[string]string{}
	for _, line := range strings.Split(string(r.Stdout), "\n") {
		if name, value, ok := strings.Cut(line, "="); ok && name != "" {
			seen[name] = strings.TrimSuffix(value, "\r")
		}
	}
	t.Run("the kept names, with their values, and the resolver's own entries", func(t *testing.T) {
		for name, value := range kept {
			geEqual(t, seen[name], value, name)
		}
		for _, kv := range [][2]string{{"LC_ALL", "C"}, {"GIT_PAGER", "cat"}, {"GIT_TERMINAL_PROMPT", "0"}, {"GIT_OPTIONAL_LOCKS", "0"}, {"GIT_NO_LAZY_FETCH", "1"}} {
			geEqual(t, seen[kv[0]], kv[1], kv[0])
		}
	})
	t.Run("no dropped name, and no option the parent gave git", func(t *testing.T) {
		t.Logf("GIT_CONFIG_PARAMETERS in git's child: %q", seen["GIT_CONFIG_PARAMETERS"])
		geEqual(t, strings.Contains(seen["GIT_CONFIG_PARAMETERS"], sentinel), false, "no inherited -c option")
		for name := range dropped {
			if name == "GIT_CONFIG_PARAMETERS" {
				continue
			}
			_, present := seen[name]
			geEqual(t, present, false, name)
		}
	})
}

func TestMountsGitEnvAFetchOverSshThroughGITSSHCOMMANDStillFillsTheStore(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip(gePosixOnly)
	}
	f := geStart(t)
	h := f.host("repo")
	bin := f.mkdtemp("ssh-")
	marker := filepath.Join(bin, "ran")
	program := filepath.Join(bin, "ssh")
	execPath, err := exec.Command("git", "--exec-path").Output()
	if err != nil {
		t.Fatalf("git --exec-path: %v", err)
	}
	// A stand-in for ssh: it records that it ran and runs the remote command it is handed,
	// which is its last argument, here, with git's own programs on its path.
	body := strings.Join([]string{
		"#!/bin/sh",
		"echo ran >> '" + marker + "'",
		`while [ "$#" -gt 1 ]; do shift; done`,
		"PATH='" + strings.TrimSpace(string(execPath)) + `':"$PATH"; export PATH`,
		`exec sh -c "$1"`,
		"",
	}, "\n")
	if err := os.WriteFile(program, []byte(body), 0o755); err != nil {
		t.Fatalf("write the stand-in: %v", err)
	}
	vars := geMerged(f.route("ssh://leji-test.invalid"+f.sib), map[string]string{
		"GIT_ALLOW_PROTOCOL": "file:ssh",
		"GIT_SSH_VARIANT":    "simple",
		"GIT_SSH_COMMAND":    program,
	})
	var repo string
	geWithEnv(t, vars, func() {
		repo, _, err = mounts.RetainPinInStore(h.root, f.decl(), f.identity, f.pin)
	})
	geEqual(t, repo, h.store, "the store holds the pin")
	geEqual(t, f.resolves(h.store, f.pinRef()), f.pin, "the pin's ref resolves in the store")
	_, statErr := os.Stat(marker)
	geEqual(t, statErr == nil, true, "the stand-in ran")
}

// --- what does not reach git ----------------------------------------------------------

func TestMountsGitEnvARestrictiveCOptionOfTheGitThatStartedTheRunInGITCONFIGPARAMETERSDoesNotApplyToTheFetch(t *testing.T) {
	f := geStart(t)
	// The routing set allows the file transport alone, and GIT_ALLOW_PROTOCOL is not set.
	restriction := [][2]string{{"protocol.allow", "never"}, {"protocol.file.allow", "always"}}
	run := func(root string) [3]string {
		r := geUpdatePinFetch(f, root).([5]string)
		return [3]string{r[0], r[1], r[2]}
	}
	h := f.host("repo")
	var got, plain [3]string
	geWithEnv(t, geMerged(f.route("", restriction...), map[string]string{"GIT_CONFIG_PARAMETERS": "'protocol.file.allow'='never'"}), func() { got = run(h.root) })
	twin := f.host("repo")
	geWithEnv(t, f.route("", restriction...), func() { plain = run(twin.root) })
	geEqual(t, got, plain, "the result with no variable set")
	geEqual(t, f.resolves(h.store, f.pinRef()), f.pin, "the pin's ref resolves in the store")
	geEqual(t, f.resolves(h.store, f.witnessRef()), f.pin, "the witness resolves in the store")
}

func TestMountsGitEnvTheStoreIsCreatedFromGitDefaultsNotFromAnInheritedGITTEMPLATEDIR(t *testing.T) {
	f := geStart(t)
	template := f.mkdtemp("template-")
	geWrite(t, filepath.Join(template, "info", "template-marker"), "from the template\n")
	h := f.host("repo")
	var repo string
	geWithEnv(t, geMerged(f.route(""), map[string]string{"GIT_TEMPLATE_DIR": template}), func() {
		repo, _, _ = mounts.RetainPinInStore(h.root, f.decl(), f.identity, f.pin)
	})
	geEqual(t, repo, h.store, "the store holds the pin")
	_, err := os.Stat(filepath.Join(h.store, "info", "template-marker"))
	geEqual(t, os.IsNotExist(err), true, "the store holds no file the template held")
}

func geTrace(t *testing.T, writer int) {
	f := geStart(t)
	w := geWriters[writer]
	h := f.host("repo")
	trace := filepath.Join(h.dir, "trace.json")
	global := filepath.Join(h.dir, "global.gitconfig")
	quoted := strings.ReplaceAll(strings.ReplaceAll(trace, `\`, `\\`), `"`, `\"`)
	geWrite(t, global, "[trace2]\n\teventTarget = \""+quoted+"\"\n")
	geWithEnv(t, geMerged(f.route(""), map[string]string{"GIT_CONFIG_GLOBAL": global, "GIT_TRACE2_EVENT": "0"}), func() { w.run(f, h.root) })
	info, err := os.Stat(trace)
	geEqual(t, err == nil && info.Size() > 0, true, "the trace file is written")
}

func TestMountsGitEnvLejiMountsUpdatePinFetchWritesTheTraceTheGlobalConfigurationNamesUnderAnInheritedGITTRACE2EVENTOf0(t *testing.T) {
	geTrace(t, 0)
}

func TestMountsGitEnvLejiMountsHydrateFetchWritesTheTraceTheGlobalConfigurationNamesUnderAnInheritedGITTRACE2EVENTOf0(t *testing.T) {
	geTrace(t, 1)
}

func TestMountsGitEnvLejiConformanceFederationVerifyWritesTheTraceTheGlobalConfigurationNamesUnderAnInheritedGITTRACE2EVENTOf0(t *testing.T) {
	geTrace(t, 2)
}

// --- unchanged ------------------------------------------------------------------------

func geUnchanged(t *testing.T, writer int) {
	f := geStart(t)
	w := geWriters[writer]
	h := f.host("repo")
	before := geSnapshot(t, filepath.Join(h.top, ".git"))
	geWithEnv(t, f.route(""), func() { w.run(f, h.root) })
	geEqual(t, geSnapshot(t, filepath.Join(h.top, ".git")), before, "the host's .git is unchanged")
	f.assertFilled(h, w)
}

func TestMountsGitEnvWithNoGITVariableButTheRoutingSetNoSystemConfigurationAndAnEmptyGlobalFileLejiMountsUpdatePinFetchFillsTheStoreAndLeavesTheHostAsItWas(t *testing.T) {
	geUnchanged(t, 0)
}

func TestMountsGitEnvWithNoGITVariableButTheRoutingSetNoSystemConfigurationAndAnEmptyGlobalFileLejiMountsHydrateFetchFillsTheStoreAndLeavesTheHostAsItWas(t *testing.T) {
	geUnchanged(t, 1)
}

func TestMountsGitEnvWithNoGITVariableButTheRoutingSetNoSystemConfigurationAndAnEmptyGlobalFileLejiConformanceFederationVerifyFillsTheStoreAndLeavesTheHostAsItWas(t *testing.T) {
	geUnchanged(t, 2)
}
