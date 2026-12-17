// Mirrors packages/sdk/test/mounts-store-repo.test.ts.
//
// The managed store under .leji/mounts/store/ is a bare repository at its own path.
// Git searches upward for a repository, so a store directory that is not one is
// answered for by the repository whose work tree it sits in, and so is a .gitmodules
// path that is empty, that is that repository itself, or that is a worktree of it.
// These tests build the usual layout, a context layer inside a git repository, and
// check that no mounts command fetches into, writes a ref into, or reads an object
// from that repository through either path. The host's .git is snapshotted byte for
// byte around each command that could write there.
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
	srName           = "acme-product-context"
	srSource         = "https://github.com/acme/product-context"
	srWitness        = "refs/heads/main"
	srExamplePin     = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"
	srNotInitialized = "the managed store could not be initialized"
	srNoSource       = "no reachable object store holds the pin (declare a hint, or pass --fetch)"
	srNotVerified    = "projection present but not verified: it does not match its pin, or verification prerequisites are unavailable"
	srPosixOnly      = "POSIX only: the stand-in and the links here are POSIX programs and links"
)

// srLocationVariables change which repository git finds. The SDK hands the process
// environment to every git it runs, so each test removes them for its own run and a
// test that needs one sets it for its own call.
var srLocationVariables = []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES"}

func srIdentity(t *testing.T) string {
	t.Helper()
	identity, ok := mounts.NormalizeSource(srSource)
	if !ok {
		t.Fatalf("the source does not normalize")
	}
	return identity
}

// srBegin is every test's first call. Every fixture, the stand-in git and any
// verification staging land under a temporary root of the test's own, so the leftover
// check another suite runs at the same time never sees them.
func srBegin(t *testing.T) string {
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
	for _, name := range srLocationVariables {
		t.Setenv(name, "")
		os.Unsetenv(name)
	}
	return root
}

// srFixtureEnv is the environment the fixtures' own git runs in: fixed identities, no
// system configuration, and none of the variables a test sets for the SDK's call.
func srFixtureEnv() []string {
	env := make([]string, 0, len(os.Environ())+5)
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, "GIT_CONFIG_") || srContains(srLocationVariables, name) {
			continue
		}
		env = append(env, kv)
	}
	return append(env,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=Leji Fixtures",
		"GIT_AUTHOR_EMAIL=fixtures@leji.org",
		"GIT_COMMITTER_NAME=Leji Fixtures",
		"GIT_COMMITTER_EMAIL=fixtures@leji.org",
	)
}

func srContains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func srGit(t *testing.T, cwd string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}, args...)...)
	cmd.Dir = cwd
	cmd.Env = srFixtureEnv()
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// srResolves is the commit ref names in repo, or "" when it names none.
func srResolves(repo, ref string) string {
	cmd := exec.Command("git", "rev-parse", "--verify", "--quiet", ref+"^{commit}")
	cmd.Dir = repo
	cmd.Env = srFixtureEnv()
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func srRefs(t *testing.T, repo string) []string {
	t.Helper()
	out := srGit(t, repo, "for-each-ref", "--format=%(refname)")
	if out == "" {
		return []string{}
	}
	return strings.Split(out, "\n")
}

// srStoreAnswer is what git, run in the store, reports: its git directory and whether
// it is bare.
func srStoreAnswer(t *testing.T, store string) [2]string {
	t.Helper()
	return [2]string{srGit(t, store, "rev-parse", "--git-dir"), srGit(t, store, "rev-parse", "--is-bare-repository")}
}

// srGitDirSnapshot is every directory and file under a git directory, each file by its
// bytes.
func srGitDirSnapshot(t *testing.T, gitDir string) []string {
	t.Helper()
	var out []string
	err := filepath.WalkDir(gitDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(gitDir, p)
		if rel == "." {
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

// srWithEnv sets vars for one call and puts back what was there; an empty value
// removes the variable. Each is registered with t.Setenv first, so the test's end
// restores it whatever happens.
func srWithEnv(t *testing.T, vars map[string]string, fn func()) {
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

// --- the fixtures -----------------------------------------------------------------

type srSibling struct {
	dir string
	pin string
}

// srMakeSibling is the mounted source: the multi-repo example's product layer, one
// commit on main.
func srMakeSibling(t *testing.T, tmp string) srSibling {
	t.Helper()
	dir := filepath.Join(srMkdtemp(t, tmp, "leji-mounts-store-sib-"), "sibling")
	srCopyTree(t, filepath.Join(srRepoRoot(t), "examples", "multi-repo", "product-context"), dir)
	srGit(t, dir, "init", "-q", "-b", "main")
	srGit(t, dir, "add", "-A")
	srGit(t, dir, "commit", "-q", "-m", "seed")
	return srSibling{dir: dir, pin: srGit(t, dir, "rev-parse", "HEAD")}
}

func srRepoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	return filepath.Join(wd, "..", "..", "..", "..")
}

func srMkdtemp(t *testing.T, tmp, prefix string) string {
	t.Helper()
	dir, err := os.MkdirTemp(tmp, prefix)
	if err != nil {
		t.Fatalf("mkdtemp: %v", err)
	}
	return dir
}

// srCopyTree copies src to dst for a test, leaving out every entry named .leji, as the
// suites' own copy does.
func srCopyTree(t *testing.T, src, dst string) {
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

func srWrite(t *testing.T, p, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func srMkdirAll(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(p, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", p, err)
	}
}

// srFixture is one test's sibling and its source route.
type srFixture struct {
	t        *testing.T
	tmp      string
	sib      srSibling
	identity string
}

func srStart(t *testing.T) *srFixture {
	t.Helper()
	tmp := srBegin(t)
	return &srFixture{t: t, tmp: tmp, sib: srMakeSibling(t, tmp), identity: srIdentity(t)}
}

func (f *srFixture) pinRef() string { return mounts.PinRefFor(f.identity, f.sib.pin) }

func (f *srFixture) witnessRef() string { return mounts.WitnessRefFor(f.identity, srWitness) }

func (f *srFixture) decl() mounts.MountDecl {
	return mounts.MountDecl{Name: srName, Source: srSource, Pin: f.sib.pin, TrackingRef: srWitness}
}

// route sends the declared source, a locator no test may reach, to the sibling at
// git's own level; extra adds configuration the same way, after the route.
func (f *srFixture) route(extra ...[2]string) map[string]string {
	pairs := append([][2]string{{"url." + f.sib.dir + ".insteadOf", srSource}}, extra...)
	env := map[string]string{"GIT_CONFIG_COUNT": srItoa(len(pairs))}
	for i, p := range pairs {
		env["GIT_CONFIG_KEY_"+srItoa(i)] = p[0]
		env["GIT_CONFIG_VALUE_"+srItoa(i)] = p[1]
	}
	return env
}

func srItoa(n int) string {
	if n == 0 {
		return "0"
	}
	var digits []byte
	for ; n > 0; n /= 10 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
	}
	return string(digits)
}

func srMerged(a, b map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] = v
	}
	return out
}

type srLayer struct {
	dir, top, root, store string
}

// layer is a context layer holding the multi-repo example's host, its mount pinned to
// the sibling and no hint. "repo" is a layer at the top of a git repository of its own,
// "below" one a directory below that top, and "plain" a layer outside any repository.
func (f *srFixture) layer(kind string) srLayer {
	t := f.t
	t.Helper()
	dir := srMkdtemp(t, f.tmp, "leji-mounts-store-")
	top := filepath.Join(dir, "host")
	root := top
	if kind == "below" {
		root = filepath.Join(top, "layer")
	}
	srCopyTree(t, filepath.Join(srRepoRoot(t), "examples", "multi-repo", "core-context"), root)
	mp := filepath.Join(root, "leji.json")
	raw, err := os.ReadFile(mp)
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	srWrite(t, mp, strings.Replace(string(raw), srExamplePin, f.sib.pin, 1))
	if kind == "plain" {
		cmd := exec.Command("git", "rev-parse", "--git-dir")
		cmd.Dir = root
		cmd.Env = srFixtureEnv()
		if cmd.Run() == nil {
			t.Fatalf("git finds no repository from the layer: the temporary directory is in none")
		}
	} else {
		srGit(t, top, "init", "-q", "-b", "main")
		// The host's .git is compared byte for byte, and automatic maintenance would write there on its own.
		srGit(t, top, "config", "maintenance.auto", "false")
		srGit(t, top, "add", "-A")
		srGit(t, top, "commit", "-q", "-m", "host")
	}
	return srLayer{dir: dir, top: top, root: root, store: filepath.Join(root, ".leji", "mounts", "store", mounts.Sha256Hex(f.identity))}
}

// withBareStore is a managed store built by plain git, as the parity harness builds one:
// the pin retained by its ref and the witness published.
func (f *srFixture) withBareStore(l srLayer) srLayer {
	t := f.t
	t.Helper()
	srMkdirAll(t, filepath.Dir(l.store))
	srGit(t, l.dir, "init", "--bare", "-q", l.store)
	srGit(t, l.store, "fetch", "-q", f.sib.dir, "+refs/heads/main:refs/leji-fixture/pin-objects")
	srGit(t, l.store, "update-ref", f.pinRef(), f.sib.pin)
	srGit(t, l.store, "update-ref", "-d", "refs/leji-fixture/pin-objects")
	srGit(t, l.store, "fetch", "-q", f.sib.dir, "+refs/heads/main:"+f.witnessRef())
	os.Remove(filepath.Join(l.store, "FETCH_HEAD"))
	return l
}

// withHostPins is the host holding the pin in its own repository, as earlier releases
// wrote it, by plain git: the sibling's objects under the witness ref, the pin's ref, and
// an empty store directory.
func (f *srFixture) withHostPins(l srLayer) srLayer {
	t := f.t
	t.Helper()
	srGit(t, l.top, "fetch", "-q", f.sib.dir, "+refs/heads/main:"+f.witnessRef())
	srGit(t, l.top, "update-ref", f.pinRef(), f.sib.pin)
	os.Remove(filepath.Join(l.top, ".git", "FETCH_HEAD"))
	srMkdirAll(t, l.store)
	return l
}

// declareSubmodules writes .gitmodules at the layer's root with one entry for the
// source per path.
func (f *srFixture) declareSubmodules(l srLayer, paths ...string) {
	var b strings.Builder
	for i, p := range paths {
		b.WriteString("[submodule \"product-" + srItoa(i) + "\"]\n\tpath = " + p + "\n\turl = " + srSource + "\n")
	}
	srWrite(f.t, filepath.Join(l.root, ".gitmodules"), b.String())
}

// addSubmodule is an initialized submodule of the sibling at rel, added with plain git.
// The layer's .gitmodules is written by the test afterwards, so its entries name the
// source.
func (f *srFixture) addSubmodule(l srLayer, rel string) string {
	srGit(f.t, l.top, "-c", "protocol.file.allow=always", "submodule", "add", "-q", f.sib.dir, rel)
	return filepath.Join(l.top, filepath.FromSlash(rel))
}

func (f *srFixture) hint(l srLayer, repo string) {
	srWrite(f.t, filepath.Join(l.root, ".leji", "mounts.local.json"), `{"mounts":{"`+srName+`":{"repo":"`+filepath.ToSlash(repo)+`"}}}`+"\n")
}

func (f *srFixture) manifestOf(root string) *manifest.Manifest {
	f.t.Helper()
	load := manifest.LoadManifest(root)
	if load.Manifest == nil {
		f.t.Fatalf("the fixture has a manifest: %v", load.Findings)
	}
	return load.Manifest
}

func (f *srFixture) hostGit(l srLayer) []string {
	return srGitDirSnapshot(f.t, filepath.Join(l.top, ".git"))
}

func (f *srFixture) candidates(root string) ([]mounts.ObjectSource, bool) {
	return mounts.ObjectSourceCandidates(root, f.decl(), f.identity)
}

func (f *srFixture) kinds(root string) []string {
	found, _ := f.candidates(root)
	out := []string{}
	for _, c := range found {
		out = append(out, c.Kind)
	}
	return out
}

func (f *srFixture) pinReport(root string) mounts.PinReport {
	f.t.Helper()
	status, err := mounts.MountStatus(root, f.manifestOf(root), mounts.StatusOptions{})
	if err != nil || len(status) == 0 {
		f.t.Fatalf("mount status: %v", err)
	}
	return status[0].PinReport
}

type srHydrated struct {
	Status, ObjectSource, Detail string
}

func (f *srFixture) hydrated(root string, fetch bool) srHydrated {
	f.t.Helper()
	r, err := mounts.HydrateMounts(root, f.manifestOf(root), mounts.HydrateOptions{Fetch: fetch})
	if err != nil || len(r.Outcomes) == 0 {
		f.t.Fatalf("hydrate: %v %q", err, r.Fatal)
	}
	o := r.Outcomes[0]
	return srHydrated{o.Status, o.ObjectSource, o.Detail}
}

type srRefusal struct {
	Repo, Error string
}

func (f *srFixture) retain(l srLayer, vars map[string]string) srRefusal {
	f.t.Helper()
	var got srRefusal
	srWithEnv(f.t, srMerged(f.route(), vars), func() {
		repo, msg, err := mounts.RetainPinInStore(l.root, f.decl(), f.identity, f.sib.pin)
		if err != nil {
			f.t.Fatalf("retain: %v", err)
		}
		got = srRefusal{repo, msg}
	})
	return got
}

func (f *srFixture) reachability(l srLayer, vars map[string]string) [2]string {
	f.t.Helper()
	var got [2]string
	srWithEnv(f.t, srMerged(f.route(), vars), func() {
		r, err := mounts.CheckPinReachability(l.root, f.decl())
		if err != nil {
			f.t.Fatalf("reachability: %v", err)
		}
		got = [2]string{r.State, r.Detail}
	})
	return got
}

func srDeref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func srHasKind(kinds []string, kind string) bool { return srContains(kinds, kind) }

func srAssertUnknownUnavailable(t *testing.T, r mounts.PinReport) {
	t.Helper()
	if r.State != "unknown" || r.Reason != "mount-pin-unavailable" {
		t.Fatalf("pin report: got %q %q, want unknown mount-pin-unavailable", r.State, r.Reason)
	}
}

func srAssertEqual(t *testing.T, got, want any, what string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s:\n got  %#v\n want %#v", what, got, want)
	}
}

// --- no host writes -----------------------------------------------------------------

type srWriter struct {
	retains bool
	run     func(f *srFixture, root string) any
}

func srUpdatePinFetch(f *srFixture, root string) any {
	r, err := updatepin.Run(root, f.manifestOf(root), updatepin.Options{Name: srName, Fetch: true})
	if err != nil {
		f.t.Fatalf("update-pin: %v", err)
	}
	if r.PinReport == nil {
		return [5]string{r.Action, r.Reason}
	}
	return [5]string{r.Action, r.Reason, r.PinReport.State, srDeref(r.PinReport.ComparisonRepository), srDeref(r.PinReport.WitnessProvenance)}
}

func srHydrateFetch(f *srFixture, root string) any {
	r, err := mounts.HydrateMounts(root, f.manifestOf(root), mounts.HydrateOptions{Fetch: true})
	if err != nil || len(r.Outcomes) == 0 {
		f.t.Fatalf("hydrate: %v %q", err, r.Fatal)
	}
	o := r.Outcomes[0]
	fetched := "unset"
	if o.StoreFetched != nil {
		fetched = map[bool]string{true: "true", false: "false"}[*o.StoreFetched]
	}
	return [4]string{o.Status, o.ObjectSource, fetched, o.Detail}
}

func srConformance(f *srFixture, root string) any {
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

func srNoHostWrites(t *testing.T, w srWriter) {
	f := srStart(t)
	g := f.layer("repo")
	before := f.hostGit(g)
	var got any
	srWithEnv(t, f.route(), func() { got = w.run(f, g.root) })
	srAssertEqual(t, f.hostGit(g), before, "the host's .git is unchanged: no object, no ref and no FETCH_HEAD")
	srAssertEqual(t, srStoreAnswer(t, g.store), [2]string{".", "true"}, "the store is a bare repository")
	if w.retains {
		srAssertEqual(t, srResolves(g.store, f.pinRef()), f.sib.pin, "the pin's ref resolves in the store")
		srAssertEqual(t, srResolves(g.store, f.witnessRef()), f.sib.pin, "the witness resolves in the store")
	}
	p := f.layer("plain")
	var plain any
	srWithEnv(t, f.route(), func() { plain = w.run(f, p.root) })
	srAssertEqual(t, got, plain, "the result a layer outside any repository gives")
}

func TestMountsStoreRepoLejiMountsUpdatePinFetchInALayerInsideAGitRepositoryLeavesTheHostSGitUnchanged(t *testing.T) {
	srNoHostWrites(t, srWriter{retains: true, run: srUpdatePinFetch})
}

func TestMountsStoreRepoLejiMountsHydrateFetchInALayerInsideAGitRepositoryLeavesTheHostSGitUnchanged(t *testing.T) {
	srNoHostWrites(t, srWriter{retains: true, run: srHydrateFetch})
}

func TestMountsStoreRepoLejiConformanceFederationVerifyInALayerInsideAGitRepositoryLeavesTheHostSGitUnchanged(t *testing.T) {
	srNoHostWrites(t, srWriter{retains: false, run: srConformance})
}

// --- no host reads ------------------------------------------------------------------

func TestMountsStoreRepoWithPinsAlreadyInTheHostAndAnEmptyStoreDirectoryNoReaderTakesTheHostForTheStore(t *testing.T) {
	f := srStart(t)
	l := f.withHostPins(f.layer("repo"))
	found, ambiguous := f.candidates(l.root)
	if len(found) != 0 || ambiguous {
		t.Fatalf("no object source, the store none: got %v ambiguous %v", found, ambiguous)
	}
	srAssertEqual(t, mounts.SelectComparison(l.root, f.decl(), srWitness).Reason, "mount-pin-unavailable", "the comparison")
	srAssertUnknownUnavailable(t, f.pinReport(l.root))
	srAssertEqual(t, f.hydrated(l.root, false), srHydrated{"unavailable", "", srNoSource}, "hydrate")
}

func TestMountsStoreRepoACacheEntryHydratedThroughAHintThatIsGoneIsNotVerifiedAgainstTheHost(t *testing.T) {
	f := srStart(t)
	l := f.withHostPins(f.layer("repo"))
	f.hint(l, f.sib.dir)
	srAssertEqual(t, f.hydrated(l.root, false).ObjectSource, "hint", "the entry is hydrated through the hint")
	if err := os.Remove(filepath.Join(l.root, ".leji", "mounts.local.json")); err != nil {
		t.Fatalf("remove hint: %v", err)
	}
	verified, err := mounts.VerifyProjection(l.root, f.decl())
	if err != nil || verified != nil {
		t.Fatalf("unverifiable: no object source holds the pin: got %v %v", verified, err)
	}
	located, err := mounts.LocateMount(l.root, f.manifestOf(l.root), srName)
	if err != nil {
		t.Fatalf("locate: %v", err)
	}
	srAssertEqual(t, [3]any{located.Present, located.Verified, located.Detail}, [3]any{true, false, srNotVerified}, "locate")
	findings, err := mounts.FederationEnforcement(l.root, f.manifestOf(l.root), "available", nil)
	if err != nil || len(findings) != 1 || !strings.Contains(findings[0].Message, "projection cannot be verified") {
		t.Fatalf("one cannot-be-verified finding: got %v %v", findings, err)
	}
	srAssertEqual(t, f.hydrated(l.root, false).Status, "cached", "the entry stays published")
}

func TestMountsStoreRepoADeclaredSubmoduleThatIsNotInitializedIsNotAnObjectSource(t *testing.T) {
	f := srStart(t)
	g := f.layer("repo")
	srGit(t, g.top, "fetch", "-q", f.sib.dir, "+refs/heads/main:refs/remotes/sibling/main")
	srMkdirAll(t, filepath.Join(g.root, "vendor", "product"))
	f.declareSubmodules(g, "vendor/product")
	found, ambiguous := f.candidates(g.root)
	if len(found) != 0 || ambiguous {
		t.Fatalf("the empty directory is not the host: got %v ambiguous %v", found, ambiguous)
	}
	srAssertUnknownUnavailable(t, f.pinReport(g.root))
}

func TestMountsStoreRepoASubmodulePathThatIsTheHostAtItsTopOrAboveTheLayerIsNotAnObjectSource(t *testing.T) {
	for _, c := range []struct{ kind, declared string }{{"repo", "."}, {"below", ".."}} {
		t.Run("path = "+c.declared, func(t *testing.T) {
			f := srStart(t)
			l := f.withHostPins(f.layer(c.kind))
			f.declareSubmodules(l, c.declared)
			if srHasKind(f.kinds(l.root), "submodule") {
				t.Fatalf("no submodule candidate")
			}
			srAssertUnknownUnavailable(t, f.pinReport(l.root))
			srAssertEqual(t, f.hydrated(l.root, false).Status, "unavailable", "hydrate")
		})
	}
}

func TestMountsStoreRepoALinkedWorktreeOfTheHostOrADirectoryWhoseGitFileNamesTheHostSIsNotAnObjectSource(t *testing.T) {
	cases := []struct {
		name  string
		place func(f *srFixture, l srLayer)
	}{
		{"a linked worktree", func(f *srFixture, l srLayer) {
			srGit(f.t, l.top, "worktree", "add", "-q", "--detach", filepath.Join(l.root, "vendor", "product"))
		}},
		{"a .git file naming the host's .git", func(f *srFixture, l srLayer) {
			srWrite(f.t, filepath.Join(l.root, "vendor", "product", ".git"), "gitdir: "+filepath.Join(l.top, ".git")+"\n")
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := srStart(t)
			l := f.withHostPins(f.layer("repo"))
			c.place(f, l)
			f.declareSubmodules(l, "vendor/product")
			if srHasKind(f.kinds(l.root), "submodule") {
				t.Fatalf("no submodule candidate")
			}
			srAssertUnknownUnavailable(t, f.pinReport(l.root))
			srAssertEqual(t, f.hydrated(l.root, false).Status, "unavailable", "hydrate")
		})
	}
}

func TestMountsStoreRepoTheHostAndItsWorktreeAreRefusedHoweverTheRootIsSpelledAndAnInitializedSubmoduleBesideThemCounts(t *testing.T) {
	f := srStart(t)
	l := f.withHostPins(f.layer("repo"))
	sub := f.addSubmodule(l, "vendor/sub")
	srGit(t, l.top, "worktree", "add", "-q", "--detach", filepath.Join(l.root, "vendor", "wt"))
	f.declareSubmodules(l, ".", "vendor/wt", "vendor/sub")
	real := func(p string) string {
		r, err := filepath.EvalSymlinks(p)
		if err != nil {
			t.Fatalf("eval %s: %v", p, err)
		}
		return r
	}
	check := func(t *testing.T, root string) {
		t.Helper()
		outer := f.t
		f.t = t
		defer func() { f.t = outer }()
		found, ambiguous := f.candidates(root)
		if ambiguous {
			t.Fatalf("one submodule path passes")
		}
		var subs []string
		for _, c := range found {
			if c.Kind == "submodule" {
				subs = append(subs, real(c.Repo))
			}
			if real(c.Repo) == real(l.top) {
				t.Fatalf("the host is no candidate")
			}
			if real(c.Repo) == real(filepath.Join(l.root, "vendor", "wt")) {
				t.Fatalf("its worktree is no candidate")
			}
		}
		srAssertEqual(t, subs, []string{real(sub)}, "the initialized submodule is the one submodule candidate")
	}
	t.Run("the root as created", func(t *testing.T) { check(t, l.root) })
	t.Run("the root through a symbolic link", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip(srPosixOnly)
		}
		link := filepath.Join(l.dir, "via-link")
		if err := os.Symlink(l.top, link); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		check(t, link)
	})
	t.Run("the root in another letter case", func(t *testing.T) {
		folded := filepath.Join(l.dir, "HOST")
		a, errA := os.Stat(folded)
		b, errB := os.Stat(l.top)
		if errA != nil || errB != nil || !os.SameFile(a, b) {
			t.Skip("the temporary directory is on a filesystem that does not fold letter case")
		}
		check(t, folded)
	})
}

func TestMountsStoreRepoASubmodulePathCountsUnderAnInheritedGITDIRGITWORKTREEOrGITCOMMONDIRAsWithNoneSet(t *testing.T) {
	cells := []struct {
		name string
		pins bool
		vars func(l srLayer) map[string]string
	}{
		{"GIT_DIR naming the host, an initialized submodule declared", true, func(l srLayer) map[string]string {
			return map[string]string{"GIT_DIR": filepath.Join(l.top, ".git")}
		}},
		{"GIT_WORK_TREE=., an initialized submodule declared", false, func(srLayer) map[string]string {
			return map[string]string{"GIT_WORK_TREE": "."}
		}},
		{"GIT_COMMON_DIR naming the host, an initialized submodule declared", true, func(l srLayer) map[string]string {
			return map[string]string{"GIT_COMMON_DIR": filepath.Join(l.top, ".git")}
		}},
	}
	for _, c := range cells {
		t.Run(c.name, func(t *testing.T) {
			f := srStart(t)
			l := f.layer("repo")
			if c.pins {
				l = f.withHostPins(l)
			}
			f.addSubmodule(l, "vendor/sub")
			f.declareSubmodules(l, "vendor/sub")
			if !srHasKind(f.kinds(l.root), "submodule") {
				t.Fatalf("with no variable set, the submodule counts")
			}
			var kinds []string
			srWithEnv(t, c.vars(l), func() { kinds = f.kinds(l.root) })
			if !srHasKind(kinds, "submodule") {
				t.Fatalf("a submodule candidate")
			}
		})
	}
	t.Run("a relative GIT_DIR that names the host from the declared path alone", func(t *testing.T) {
		f := srStart(t)
		l := f.withHostPins(f.layer("repo"))
		srMkdirAll(t, filepath.Join(l.root, "vendor", "empty"))
		f.declareSubmodules(l, "vendor/empty")
		srWithEnv(t, map[string]string{"GIT_DIR": "../../.git"}, func() {
			if srHasKind(f.kinds(l.root), "submodule") {
				t.Fatalf("no submodule candidate")
			}
			srAssertUnknownUnavailable(t, f.pinReport(l.root))
		})
	})
}

func TestMountsStoreRepoUnderAnInheritedGITCEILINGDIRECTORIESAWorktreeOfTheHostIsNoObjectSourceForALayerGitFindsInNoRepository(t *testing.T) {
	f := srStart(t)
	l := f.withHostPins(f.layer("below"))
	srGit(t, l.top, "worktree", "add", "-q", "--detach", filepath.Join(l.root, "vendor", "product"))
	f.declareSubmodules(l, "vendor/product")
	var kinds []string
	srWithEnv(t, map[string]string{"GIT_CEILING_DIRECTORIES": l.top}, func() { kinds = f.kinds(l.root) })
	if srHasKind(kinds, "submodule") {
		t.Fatalf("no submodule candidate")
	}
}

func TestMountsStoreRepoNoSubmodulePathCountsOnAGitThatCannotPrintAnAbsoluteCommonDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip(srPosixOnly)
	}
	f := srStart(t)
	g := f.layer("repo")
	f.addSubmodule(g, "vendor/sub")
	f.declareSubmodules(g, "vendor/sub")
	// A git before 2.31 does not know --path-format, prints the option back and exits 0.
	// The stand-in gives the real git an option it does not know in its place.
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatalf("no git on PATH: %v", err)
	}
	bin := srMkdtemp(t, f.tmp, "leji-mounts-store-git-")
	program := strings.Join([]string{
		"#!/bin/sh",
		"for arg do",
		"  shift",
		`  if [ "$arg" = "--path-format=absolute" ]; then set -- "$@" "--path-formatx=absolute"; else set -- "$@" "$arg"; fi`,
		"done",
		"exec '" + realGit + `' "$@"`,
		"",
	}, "\n")
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(program), 0o755); err != nil {
		t.Fatalf("write the stand-in: %v", err)
	}
	if !srHasKind(f.kinds(g.root), "submodule") {
		t.Fatalf("on this git, the submodule counts")
	}
	var kinds []string
	srWithEnv(t, map[string]string{"PATH": bin + string(os.PathListSeparator) + os.Getenv("PATH")}, func() { kinds = f.kinds(g.root) })
	if srHasKind(kinds, "submodule") {
		t.Fatalf("no submodule candidate")
	}
}

// --- pins already in a host ---------------------------------------------------------

func TestMountsStoreRepoPinsAlreadyInTheHostAreNotReadUntilFetchBuildsTheStoreAndTheFetchLeavesTheHostAsItWas(t *testing.T) {
	f := srStart(t)
	l := f.withHostPins(f.layer("repo"))
	before := f.hostGit(l)
	srAssertUnknownUnavailable(t, f.pinReport(l.root))
	srAssertEqual(t, f.hydrated(l.root, false), srHydrated{"unavailable", "", srNoSource}, "hydrate")
	offline, err := updatepin.Run(l.root, f.manifestOf(l.root), updatepin.Options{Name: srName})
	if err != nil {
		t.Fatalf("update-pin: %v", err)
	}
	srAssertEqual(t, [2]string{offline.Action, offline.Reason}, [2]string{"refused", "mount-pin-unavailable"}, "update-pin without --fetch")
	var fetched srHydrated
	srWithEnv(t, f.route(), func() { fetched = f.hydrated(l.root, true) })
	srAssertEqual(t, fetched, srHydrated{"hydrated", "store", ""}, "--fetch builds the store and hydrates from it")
	srAssertEqual(t, srStoreAnswer(t, l.store), [2]string{".", "true"}, "the store is a bare repository")
	srAssertEqual(t, srResolves(l.store, f.pinRef()), f.sib.pin, "the pin's ref resolves in the store")
	srAssertEqual(t, srResolves(l.store, f.witnessRef()), f.sib.pin, "the witness resolves in the store")
	srAssertEqual(t, f.hostGit(l), before, "the host's .git is unchanged")
	after := f.pinReport(l.root)
	srAssertEqual(t, [3]string{after.State, srDeref(after.ComparisonRepository), srDeref(after.WitnessProvenance)}, [3]string{"up-to-date", "managed-store", "managed"}, "status after the fetch")
}

// --- unchanged ----------------------------------------------------------------------

// srWritersAndReaders runs every writer and reader on a layer, from the store it ends
// with.
func srWritersAndReaders(t *testing.T, f *srFixture, l srLayer) {
	t.Helper()
	srWithEnv(t, f.route(), func() {
		srAssertEqual(t, srUpdatePinFetch(f, l.root), [5]string{"unchanged", "", "up-to-date", "managed-store", "managed"}, "update-pin --fetch")
	})
	srAssertEqual(t, srStoreAnswer(t, l.store), [2]string{".", "true"}, "the store is a bare repository")
	var fetched srHydrated
	srWithEnv(t, f.route(), func() { fetched = f.hydrated(l.root, true) })
	srAssertEqual(t, fetched, srHydrated{"hydrated", "store", ""}, "hydrate --fetch")
	var reach any
	srWithEnv(t, f.route(), func() { reach = srConformance(f, l.root) })
	srAssertEqual(t, reach.([2]string)[0], "pass", "pin-reachable")
	report := f.pinReport(l.root)
	srAssertEqual(t, [3]string{report.State, srDeref(report.ComparisonRepository), srDeref(report.WitnessProvenance)}, [3]string{"up-to-date", "managed-store", "managed"}, "status")
	srAssertEqual(t, f.kinds(l.root), []string{"store"}, "the object sources")
}

func TestMountsStoreRepoALayerOutsideAnyGitRepositoryFetchesIntoABareStoreAtItsOwnPath(t *testing.T) {
	f := srStart(t)
	srWritersAndReaders(t, f, f.layer("plain"))
}

func TestMountsStoreRepoALayerInsideAGitRepositoryWithABareStoreUsesThatStoreAndLeavesTheHostAsItWas(t *testing.T) {
	f := srStart(t)
	s := f.withBareStore(f.layer("repo"))
	before := f.hostGit(s)
	srWritersAndReaders(t, f, s)
	srAssertEqual(t, f.hostGit(s), before, "the host's .git is unchanged")
}

func TestMountsStoreRepoAnInitializedSubmoduleACloneBelowALayerOutsideAnyRepositoryAndAHintInsideACheckoutStillCount(t *testing.T) {
	t.Run("an initialized submodule", func(t *testing.T) {
		f := srStart(t)
		g := f.layer("repo")
		f.addSubmodule(g, "vendor/sub")
		f.declareSubmodules(g, "vendor/sub")
		srAssertEqual(t, f.kinds(g.root), []string{"submodule"}, "the object sources")
	})
	t.Run("a clone below a layer outside any repository", func(t *testing.T) {
		f := srStart(t)
		p := f.layer("plain")
		srGit(t, p.dir, "clone", "-q", f.sib.dir, filepath.Join(p.root, "vendor", "product"))
		f.declareSubmodules(p, "vendor/product")
		srAssertEqual(t, f.kinds(p.root), []string{"submodule"}, "the object sources")
	})
	t.Run("a hint naming a directory inside the sibling's checkout", func(t *testing.T) {
		f := srStart(t)
		g := f.layer("repo")
		f.hint(g, filepath.Join(f.sib.dir, "context"))
		srAssertEqual(t, f.kinds(g.root), []string{"hint"}, "the object sources")
	})
}

func TestMountsStoreRepoUnderAGITDIROfFetchUsesTheBareStoreAndTheHostIsNotWritten(t *testing.T) {
	f := srStart(t)
	s := f.withBareStore(f.layer("repo"))
	refs := srRefs(t, s.store)
	before := f.hostGit(s)
	srAssertEqual(t, f.retain(s, map[string]string{"GIT_DIR": "."}), srRefusal{s.store, ""}, "retain")
	srAssertEqual(t, srRefs(t, s.store), refs, "the store's refs are as they were")
	srAssertEqual(t, f.hostGit(s), before, "the host's .git is unchanged")
}

// --- the moved behaviours beyond the rows -------------------------------------------

func TestMountsStoreRepoFetchStopsAtAStoreDirectoryHoldingAHEADFileThatIsNotGitSAndTheHostIsNotWritten(t *testing.T) {
	f := srStart(t)
	g := f.layer("repo")
	srWrite(t, filepath.Join(g.store, "HEAD"), "not a ref\n")
	before := f.hostGit(g)
	srAssertEqual(t, f.retain(g, nil), srRefusal{"", srNotInitialized}, "retain")
	srAssertEqual(t, f.hostGit(g), before, "the host's .git is unchanged")
}

func TestMountsStoreRepoFetchUsesTheStoreUnderAGITDIRNamingTheStoreItself(t *testing.T) {
	f := srStart(t)
	s := f.withBareStore(f.layer("repo"))
	refs := srRefs(t, s.store)
	vars := map[string]string{"GIT_DIR": s.store}
	srAssertEqual(t, f.retain(s, vars), srRefusal{s.store, ""}, "retain")
	srAssertEqual(t, f.reachability(s, vars)[0], "reachable", "reachability")
	srAssertEqual(t, srRefs(t, s.store), refs, "the store's refs are as they were")
}

func TestMountsStoreRepoFetchUsesTheStoreUnderAGITDIROfNamingARepositoryInsideTheStore(t *testing.T) {
	f := srStart(t)
	s := f.withBareStore(f.layer("repo"))
	child := filepath.Join(s.store, " . ")
	srGit(t, s.dir, "init", "--bare", "-q", child)
	refs := srRefs(t, s.store)
	before := f.hostGit(s)
	srAssertEqual(t, f.retain(s, map[string]string{"GIT_DIR": " . "}), srRefusal{s.store, ""}, "retain")
	srAssertEqual(t, srRefs(t, s.store), refs, "the store's refs are as they were")
	srAssertEqual(t, srRefs(t, child), []string{}, "the repository inside the store holds no ref")
	srAssertEqual(t, f.hostGit(s), before, "the host's .git is unchanged")
}

func TestMountsStoreRepoUnderSafeBareRepositoryExplicitInTheEnvironmentFetchUsesTheBareStoreAndLeavesTheHostAsItWas(t *testing.T) {
	f := srStart(t)
	s := f.withBareStore(f.layer("repo"))
	before := f.hostGit(s)
	var got srRefusal
	srWithEnv(t, f.route([2]string{"safe.bareRepository", "explicit"}), func() {
		repo, msg, err := mounts.RetainPinInStore(s.root, f.decl(), f.identity, f.sib.pin)
		if err != nil {
			t.Fatalf("retain: %v", err)
		}
		got = srRefusal{repo, msg}
	})
	srAssertEqual(t, got, srRefusal{s.store, ""}, "retain")
	srAssertEqual(t, srResolves(s.store, f.pinRef()), f.sib.pin, "the pin's ref resolves in the store")
	srAssertEqual(t, f.hostGit(s), before, "the host's .git is unchanged")
}

func TestMountsStoreRepoAStoreDirectoryTheHostTracksIsRefusedBeforeAnyInitAndItsHookNeverRuns(t *testing.T) {
	f := srStart(t)
	g := f.layer("repo")
	marker := filepath.Join(g.dir, "hook-ran")
	srWrite(t, filepath.Join(g.store, "config"), "[core]\n\tbare = true\n")
	hook := filepath.Join(g.store, "hooks", "reference-transaction")
	srWrite(t, hook, "#!/bin/sh\necho ran >> '"+marker+"'\n")
	if err := os.Chmod(hook, 0o755); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	srGit(t, g.top, "add", "-f", ".leji/mounts")
	srGit(t, g.top, "commit", "-q", "-m", "a store directory, committed")
	before := f.hostGit(g)
	srAssertEqual(t, f.retain(g, nil), srRefusal{"", srNotInitialized}, "retain")
	srAssertEqual(t, f.reachability(g, nil), [2]string{"unknown", srNotInitialized}, "reachability")
	if _, err := os.Stat(filepath.Join(g.store, "HEAD")); err == nil {
		t.Fatalf("the store directory was not initialized")
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatalf("the hook did not run")
	}
	srAssertEqual(t, f.hostGit(g), before, "the host's .git is unchanged")
}

func TestMountsStoreRepoAStoreDirectoryHoldingAnUnrelatedFileUntrackedIsInitializedBesideIt(t *testing.T) {
	f := srStart(t)
	g := f.layer("repo")
	srWrite(t, filepath.Join(g.store, "notes.txt"), "kept\n")
	before := f.hostGit(g)
	srAssertEqual(t, f.retain(g, nil), srRefusal{g.store, ""}, "retain")
	srAssertEqual(t, srStoreAnswer(t, g.store), [2]string{".", "true"}, "the store is a bare repository")
	srAssertEqual(t, srResolves(g.store, f.pinRef()), f.sib.pin, "the pin's ref resolves in the store")
	raw, err := os.ReadFile(filepath.Join(g.store, "notes.txt"))
	srAssertEqual(t, [2]any{string(raw), err}, [2]any{"kept\n", nil}, "the file is kept")
	srAssertEqual(t, f.hostGit(g), before, "the host's .git is unchanged")
}

func TestMountsStoreRepoAStoreWhoseHEADIsGoneIsNoStoreUntilFetchRepairsItKeepingItsRefs(t *testing.T) {
	f := srStart(t)
	s := f.withBareStore(f.layer("repo"))
	refs := srRefs(t, s.store)
	if err := os.Remove(filepath.Join(s.store, "HEAD")); err != nil {
		t.Fatalf("remove HEAD: %v", err)
	}
	before := f.hostGit(s)
	if srHasKind(f.kinds(s.root), "store") {
		t.Fatalf("no store candidate")
	}
	srAssertEqual(t, f.retain(s, nil), srRefusal{s.store, ""}, "retain")
	srAssertEqual(t, srStoreAnswer(t, s.store)[0], ".", "the store is repaired")
	srAssertEqual(t, srRefs(t, s.store), refs, "and holds its earlier refs")
	if !srHasKind(f.kinds(s.root), "store") {
		t.Fatalf("a store candidate")
	}
	srAssertEqual(t, f.hostGit(s), before, "the host's .git is unchanged")
}

func TestMountsStoreRepoANonBareRepositoryAtTheStorePathIsNotTheStore(t *testing.T) {
	f := srStart(t)
	p := f.layer("plain")
	srMkdirAll(t, filepath.Dir(p.store))
	srGit(t, p.dir, "clone", "-q", f.sib.dir, p.store)
	if srHasKind(f.kinds(p.root), "store") {
		t.Fatalf("no store candidate")
	}
	srAssertEqual(t, f.retain(p, nil), srRefusal{"", srNotInitialized}, "retain")
}

func TestMountsStoreRepoOfTwoSubmodulePathsForTheSourceTheOneThatIsItsOwnRepositoryIsUsed(t *testing.T) {
	f := srStart(t)
	g := f.layer("repo")
	f.addSubmodule(g, "vendor/sub")
	srMkdirAll(t, filepath.Join(g.root, "vendor", "empty"))
	f.declareSubmodules(g, "vendor/sub", "vendor/empty")
	found, ambiguous := f.candidates(g.root)
	if ambiguous {
		t.Fatalf("not ambiguous")
	}
	var kinds []string
	for _, c := range found {
		kinds = append(kinds, c.Kind)
	}
	srAssertEqual(t, kinds, []string{"submodule"}, "the object sources")
}
