// Mirrors packages/sdk/test/mounts-walk.test.ts.
package mounts_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	gotoken "go/token"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/validate"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/mounts"
)

// Every read the mounts commands make under `.leji/mounts` (the managed store, a cache
// entry's projection and sidecar, the completion marker) resolves its path by the
// containment walk from the layer root, and acts on the location the walk returns. Each
// site is driven here under a root reached through a link, with a link in the repository
// that climbs out of it, enters `outside/`, steps back and names the moved original. Each
// case runs twice, with `outside/` present and with it removed, and the outcome is the
// same both times: the one the site gives a store, an entry or a marker that is not there.
//
// A link at `.leji` is committed. A link at or below `.leji/mounts` is left untracked, as
// it stands in a working tree or an unpacked archive.

const (
	walkName    = "acme-product-context"
	walkSource  = "https://github.com/acme/product-context"
	walkWitness = "refs/heads/main"
	walkPin0    = "7d3f2a19c4e8b6a0d5f1c2e9b8a7f6d5c4b3a2e1"

	walkNoSource    = "no reachable object store holds the pin (declare a hint, or pass --fetch)"
	walkNotHydrated = "mount \"" + walkName + "\" is required by --federation=available but is not hydrated; run `leji mounts hydrate`"
	walkNotVerified = "projection present but not verified: it does not match its pin, or verification prerequisites are unavailable"
)

func walkIdentity(t *testing.T) string {
	t.Helper()
	identity, ok := mounts.NormalizeSource(walkSource)
	if !ok {
		t.Fatal("the source normalizes")
	}
	return identity
}

func walkStoreHash(t *testing.T) string {
	sum := sha256.Sum256([]byte(walkIdentity(t)))
	return hex.EncodeToString(sum[:])
}

func walkPOSIX(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: the links here are POSIX symbolic links")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
}

func walkGit(t *testing.T, cwd string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}, args...)...)
	cmd.Dir = cwd
	env := []string{
		"GIT_AUTHOR_NAME=Leji Fixtures", "GIT_AUTHOR_EMAIL=fixtures@leji.org",
		"GIT_COMMITTER_NAME=Leji Fixtures", "GIT_COMMITTER_EMAIL=fixtures@leji.org",
		"GIT_CONFIG_NOSYSTEM=1",
	}
	for _, e := range os.Environ() {
		if !strings.HasPrefix(e, "GIT_DIR=") {
			env = append(env, e)
		}
	}
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func walkWrite(t *testing.T, dir, rel, body string) {
	t.Helper()
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// walkCopy copies src into dst, links as links, leaving out every entry named `.leji`
// when asked: a local `leji view` leaves a viewer build in an example's working tree.
func walkCopy(t *testing.T, src, dst string, withoutLeji bool) {
	t.Helper()
	err := filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if withoutLeji && d.Name() == ".leji" {
			return filepath.SkipDir
		}
		rel, _ := filepath.Rel(src, p)
		to := filepath.Join(dst, rel)
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			text, err := os.Readlink(p)
			if err != nil {
				return err
			}
			return os.Symlink(text, to)
		case info.IsDir():
			return os.MkdirAll(to, info.Mode().Perm()|0o700)
		default:
			body, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			return os.WriteFile(to, body, info.Mode().Perm()|0o600)
		}
	})
	if err != nil {
		t.Fatalf("copy %s -> %s: %v", src, dst, err)
	}
}

func walkLoad(t *testing.T, root string) *manifest.Manifest {
	t.Helper()
	load := manifest.LoadManifest(root)
	if load.Manifest == nil {
		t.Fatalf("the manifest failed to load: %v", load.Findings)
	}
	return load.Manifest
}

// walkTemplate is the sibling repository and the hydrated host, built once per test and
// copied for each case: the sibling's one commit, the host's mount pinned to it with a
// hint naming it, the mount hydrated through the SDK, and a managed store built with
// plain git, as the parity harness builds one. The sibling also pins a directory `sub/`
// holding `x`, a file `f` beside it and a link `l` to `f`.
type walkTemplate struct {
	dir, pin, key string
}

func newWalkTemplate(t *testing.T) walkTemplate {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	wd, _ := os.Getwd()
	examples := filepath.Join(wd, "..", "..", "..", "..", "examples", "multi-repo")
	sibling := filepath.Join(dir, "sibling")
	walkCopy(t, filepath.Join(examples, "product-context"), sibling, true)
	walkWrite(t, sibling, "sub/x", "below a pinned directory\n")
	walkWrite(t, sibling, "f", "a pinned file\n")
	if runtime.GOOS != "windows" {
		if err := os.Symlink("f", filepath.Join(sibling, "l")); err != nil {
			t.Fatal(err)
		}
	}
	walkGit(t, sibling, "init", "-q", "-b", "main")
	walkGit(t, sibling, "add", "-A")
	walkGit(t, sibling, "commit", "-q", "-m", "seed")
	pin := walkGit(t, sibling, "rev-parse", "HEAD")
	R := filepath.Join(dir, "repo")
	walkCopy(t, filepath.Join(examples, "core-context"), R, true)
	mp := filepath.Join(R, "leji.json")
	raw, err := os.ReadFile(mp)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mp, []byte(strings.Replace(string(raw), walkPin0, pin, 1)), 0o644); err != nil {
		t.Fatal(err)
	}
	walkWrite(t, R, ".leji/mounts.local.json", `{"mounts":{"`+walkName+`":{"repo":"../sibling"}}}`+"\n")
	r, err := mounts.HydrateMounts(R, walkLoad(t, R), mounts.HydrateOptions{})
	if err != nil || len(r.Outcomes) != 1 || r.Outcomes[0].Status != "hydrated" {
		t.Fatalf("the template hydrates from the hint: %+v, %v", r, err)
	}
	identity := walkIdentity(t)
	store := filepath.Join(R, ".leji", "mounts", "store", walkStoreHash(t))
	walkGit(t, dir, "init", "--bare", "-q", store)
	walkGit(t, store, "fetch", "-q", sibling, "+"+walkWitness+":"+mounts.WitnessRefFor(identity, walkWitness))
	walkGit(t, store, "update-ref", mounts.PinRefFor(identity, pin), pin)
	if err := os.RemoveAll(filepath.Join(store, "FETCH_HEAD")); err != nil {
		t.Fatal(err)
	}
	return walkTemplate{dir: dir, pin: pin, key: mounts.CacheKeyFor(identity, pin)}
}

// walkLayer is one case: base/ holding the layer repo/, the sibling, a link via -> repo
// that every function is given as its root, and outside/ with one file in it.
type walkLayer struct {
	base, R, via, outside, sibling, key string
	mount                               mounts.MountDecl
}

// walkPlanted is what a case plants: the paths left untracked, written to the
// repository's own exclude file before its commit, and the paths committed.
type walkPlanted struct {
	untracked, committed []string
}

func walkCase(t *testing.T, tpl walkTemplate, plant func(l walkLayer) walkPlanted) walkLayer {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	walkCopy(t, tpl.dir, base, false)
	R := filepath.Join(base, "repo")
	via := filepath.Join(base, "via")
	if runtime.GOOS == "windows" {
		// A junction, which needs no privilege to create.
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", via, R).CombinedOutput(); err != nil {
			t.Fatalf("mklink /J: %v\n%s", err, out)
		}
	} else if err := os.Symlink("repo", via); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(base, "outside")
	walkWrite(t, outside, "sentinel.txt", "outside the repository\n")
	l := walkLayer{
		base: base, R: R, via: via, outside: outside, sibling: filepath.Join(base, "sibling"), key: tpl.key,
		mount: mounts.MountDecl{Name: walkName, Source: walkSource, Pin: tpl.pin, TrackingRef: walkWitness},
	}
	planted := walkPlanted{}
	if plant != nil {
		planted = plant(l)
	}
	walkGit(t, R, "init", "-q", "-b", "main")
	exclude := filepath.Join(R, ".git", "info", "exclude")
	if err := os.MkdirAll(filepath.Dir(exclude), 0o755); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(exclude, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	for _, rel := range planted.untracked {
		if _, err := f.WriteString("/" + rel + "\n"); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	walkGit(t, R, "add", "-A")
	if len(planted.committed) > 0 {
		walkGit(t, R, append([]string{"add", "-f", "--"}, planted.committed...)...)
	}
	walkGit(t, R, "commit", "-q", "-m", "the layer")
	for _, rel := range planted.untracked {
		if got := walkGit(t, R, "ls-files", "--", rel); got != "" {
			t.Fatalf("%s is tracked: %s", rel, got)
		}
	}
	for _, rel := range planted.committed {
		if got := walkGit(t, R, "ls-files", "--", rel); got != rel {
			t.Fatalf("%s is not tracked: %q", rel, got)
		}
	}
	return l
}

// walkAt is a place in the layer, with the cache key and the store's hash filled in.
func walkAt(t *testing.T, l walkLayer, place string) string {
	return strings.NewReplacer("<key>", l.key, "<hash>", walkStoreHash(t)).Replace(place)
}

// walkLinkedAt plants the link at place: committed at `.leji`, untracked anywhere below
// it. What stood there moves to `kept`, and the link's text climbs out of the
// repository, enters outside/, steps back and names `kept`. The hint, or the whole
// cache, is removed first where a case asks.
func walkLinkedAt(t *testing.T, place string, noHint, noCache bool) func(l walkLayer) walkPlanted {
	return func(l walkLayer) walkPlanted {
		if noHint {
			if err := os.Remove(filepath.Join(l.R, ".leji", "mounts.local.json")); err != nil {
				t.Fatal(err)
			}
		}
		if noCache {
			if err := os.RemoveAll(filepath.Join(l.R, ".leji", "mounts", "cache")); err != nil {
				t.Fatal(err)
			}
		}
		rel := walkAt(t, l, place)
		abs := filepath.Join(l.R, filepath.FromSlash(rel))
		if err := os.Rename(abs, filepath.Join(l.R, "kept")); err != nil {
			t.Fatal(err)
		}
		text := strings.Repeat("../", len(strings.Split(rel, "/"))) + "outside/../repo/kept"
		if err := os.Symlink(text, abs); err != nil {
			t.Fatal(err)
		}
		if rel == ".leji" {
			return walkPlanted{committed: []string{rel}, untracked: []string{"kept"}}
		}
		return walkPlanted{untracked: []string{rel, "kept"}}
	}
}

// walkBoth runs check on a fresh case with outside/ present, then on another with it
// removed.
func walkBoth(t *testing.T, mk func() walkLayer, check func(l walkLayer) string) (present, absent string) {
	t.Helper()
	present = check(mk())
	gone := mk()
	if err := os.RemoveAll(gone.outside); err != nil {
		t.Fatal(err)
	}
	return present, check(gone)
}

// walkSamePerPlace asserts, for each place, one outcome in both states.
func walkSamePerPlace(t *testing.T, places []string, mk func(place string) walkLayer, check func(l walkLayer) string, want string) {
	t.Helper()
	var wrong []string
	for _, place := range places {
		present, absent := walkBoth(t, func() walkLayer { return mk(place) }, check)
		if present != want || absent != want {
			wrong = append(wrong, place+":\n    present "+present+"\n    absent  "+absent)
		}
	}
	if len(wrong) > 0 {
		t.Fatalf("want, in both states: %s\n  %s", want, strings.Join(wrong, "\n  "))
	}
}

func walkJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// walkErr names an error by its kind: a missing file, or the error's text.
func walkErr(err error) string {
	if errors.Is(err, fs.ErrNotExist) {
		return "error: ENOENT"
	}
	return "error: " + err.Error()
}

// walkTree is every path under dir with its kind and bytes, links by their text,
// following nothing, so a write anywhere in the case (inside or outside) shows.
func walkTree(t *testing.T, dir string) string {
	t.Helper()
	var out []string
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			text, _ := os.Readlink(p)
			out = append(out, rel+" -> "+text)
		case info.IsDir():
			out = append(out, rel+"/")
		default:
			body, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			sum := sha256.Sum256(body)
			out = append(out, rel+" "+hex.EncodeToString(sum[:]))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return strings.Join(out, "\n")
}

// walkHydrate is one hydration over the case: each mount's status and detail, and
// whether the case's tree moved, inside or outside.
func walkHydrate(t *testing.T, l walkLayer) string {
	t.Helper()
	before := walkTree(t, l.base)
	r, err := mounts.HydrateMounts(l.via, walkLoad(t, l.via), mounts.HydrateOptions{})
	if err != nil {
		return walkErr(err)
	}
	if r.Fatal != "" {
		t.Fatalf("hydration refused: %s", r.Fatal)
	}
	var outcomes []string
	for _, o := range r.Outcomes {
		outcomes = append(outcomes, o.Status+": "+o.Detail)
	}
	return walkJSON(map[string]any{"outcomes": outcomes, "unchanged": before == walkTree(t, l.base)})
}

// --- the completion marker, and the validators ----------------------------------------

var walkMarkerPlaces = []string{
	".leji",
	".leji/mounts",
	".leji/mounts/cache",
	".leji/mounts/cache/<key>",
	".leji/mounts/cache/<key>/projection",
	".leji/mounts/cache/<key>/projection/complete",
}

// walkMarkerReads is what each reader of the marker says of one case, by reader.
func walkMarkerReads(t *testing.T, l walkLayer) map[string]string {
	t.Helper()
	m := walkLoad(t, l.via)
	out := map[string]string{}
	for _, integrity := range []bool{false, true} {
		key := "status"
		if integrity {
			key = "integrity"
		}
		st, err := mounts.MountStatus(l.via, m, mounts.StatusOptions{CheckIntegrity: integrity})
		if err != nil {
			out[key] = walkErr(err)
			continue
		}
		out[key] = walkJSON(map[string]any{"present": st[0].Present, "verified": st[0].Verified})
	}
	loc, err := mounts.LocateMount(l.via, m, walkName)
	if err != nil {
		out["locate"] = walkErr(err)
	} else {
		out["locate"] = walkJSON(map[string]any{"present": loc.Present, "verified": loc.Verified, "path": loc.Path, "detail": loc.Detail})
	}
	found, err := mounts.FederationEnforcement(l.via, m, "available", nil)
	if err != nil {
		out["enforcement"] = walkErr(err)
	} else {
		var messages []string
		for _, f := range found {
			messages = append(messages, f.Message)
		}
		out["enforcement"] = walkJSON(messages)
	}
	out["projectionDir"] = strconv.Quote(validate.MountProjectionDir(l.via, l.mount.Source, l.mount.Pin))
	res, err := validate.ValidateLayer(l.via, false)
	if err != nil {
		out["unavailable"] = walkErr(err)
	} else {
		var severities []string
		for _, f := range res.Findings {
			if f.Rule == "mount-unavailable" {
				severities = append(severities, string(f.Severity))
			}
		}
		out["unavailable"] = walkJSON(severities)
	}
	return out
}

// walkMarkerCells is the readers' answers per marker place, read once and shared by the
// tests below.
var walkMarkerCells = map[string][2]map[string]string{}

// walkMarkerRow asserts one reader's answer at each marker place, in both states.
func walkMarkerRow(t *testing.T, want map[string]string) {
	t.Helper()
	walkPOSIX(t)
	var wrong []string
	var tpl *walkTemplate
	for _, place := range walkMarkerPlaces {
		cells, ok := walkMarkerCells[place]
		if !ok {
			if tpl == nil {
				built := newWalkTemplate(t)
				tpl = &built
			}
			mk := func() walkLayer { return walkCase(t, *tpl, walkLinkedAt(t, place, false, false)) }
			cells[0] = walkMarkerReads(t, mk())
			gone := mk()
			if err := os.RemoveAll(gone.outside); err != nil {
				t.Fatal(err)
			}
			cells[1] = walkMarkerReads(t, gone)
			walkMarkerCells[place] = cells
		}
		present, absent := cells[0], cells[1]
		for reader, w := range want {
			if present[reader] != w || absent[reader] != w {
				wrong = append(wrong, place+", "+reader+":\n    want    "+w+"\n    present "+present[reader]+"\n    absent  "+absent[reader])
			}
		}
	}
	if len(wrong) > 0 {
		t.Fatalf("a marker reached through a link out of the repository and back:\n  %s", strings.Join(wrong, "\n  "))
	}
}

func TestMountsWalkAMarkerThroughALinkOutAndBackIsNotPresentInStatus(t *testing.T) {
	walkMarkerRow(t, map[string]string{
		"status":    `{"present":false,"verified":null}`,
		"integrity": `{"present":false,"verified":null}`,
	})
}

func TestMountsWalkAMarkerThroughALinkOutAndBackIsNotPresentInLocate(t *testing.T) {
	walkMarkerRow(t, map[string]string{"locate": `{"detail":"","path":null,"present":false,"verified":false}`})
}

func TestMountsWalkAMarkerThroughALinkOutAndBackIsNotHydratedUnderFederationAvailable(t *testing.T) {
	walkMarkerRow(t, map[string]string{"enforcement": walkJSON([]string{walkNotHydrated})})
}

func TestMountsWalkAMarkerThroughALinkOutAndBackIsUnavailableToValidate(t *testing.T) {
	walkMarkerRow(t, map[string]string{"projectionDir": `""`, "unavailable": `["warning"]`})
}

func walkHydrateRow(t *testing.T, places []string, noHint, noCache bool, want string) {
	t.Helper()
	walkPOSIX(t)
	tpl := newWalkTemplate(t)
	walkSamePerPlace(t, places,
		func(place string) walkLayer { return walkCase(t, tpl, walkLinkedAt(t, place, noHint, noCache)) },
		func(l walkLayer) string { return walkHydrate(t, l) }, want)
}

func TestMountsWalkHydrateOverALejiLinkedOutAndBackFindsNoObjectStore(t *testing.T) {
	walkHydrateRow(t, []string{".leji"}, false, false,
		walkJSON(map[string]any{"outcomes": []string{"unavailable: " + walkNoSource}, "unchanged": true}))
}

// The entry reads as not there, so hydration goes on to establish its staging directory
// there, which the guarded creation refuses as it refuses any destination through such
// a link.
func TestMountsWalkHydrateOverACacheDirectoryLinkedOutAndBackCannotEstablishTheEntry(t *testing.T) {
	walkHydrateRow(t, []string{".leji/mounts", ".leji/mounts/cache", ".leji/mounts/cache/<key>"}, false, false,
		walkJSON(map[string]any{"outcomes": []string{"error: the cache entry destination could not be established"}, "unchanged": true}))
}

// The staging directory stands in the real entry directory, and the publish's rename of a
// directory onto the link fails as no destination standing would.
func TestMountsWalkHydrateOverAProjectionLinkedOutAndBackCannotPublishIt(t *testing.T) {
	walkHydrateRow(t, []string{".leji/mounts/cache/<key>/projection"}, false, false,
		walkJSON(map[string]any{"outcomes": []string{"error: the projection could not be published into the cache"}, "unchanged": true}))
}

func TestMountsWalkHydrateOverAMarkerLinkedOutAndBackReportsTheEntryIncomplete(t *testing.T) {
	walkHydrateRow(t, []string{".leji/mounts/cache/<key>/projection/complete"}, false, false,
		walkJSON(map[string]any{"outcomes": []string{"error: the cache entry is incomplete and is not repaired automatically"}, "unchanged": true}))
}

// --- the managed store ------------------------------------------------------------

var walkStorePlaces = []string{".leji/mounts/store", ".leji/mounts/store/<hash>"}

func TestMountsWalkAStoreThroughALinkOutAndBackIsNotAnObjectSource(t *testing.T) {
	walkPOSIX(t)
	tpl := newWalkTemplate(t)
	walkSamePerPlace(t, append(append([]string{}, walkStorePlaces...), ".leji/mounts"),
		func(place string) walkLayer { return walkCase(t, tpl, walkLinkedAt(t, place, true, false)) },
		func(l walkLayer) string {
			candidates, _ := mounts.ObjectSourceCandidates(l.via, l.mount, walkIdentity(t))
			kinds := []string{}
			for _, c := range candidates {
				kinds = append(kinds, c.Kind)
			}
			return walkJSON(kinds)
		}, `[]`)
}

func walkVerify(l walkLayer) string {
	v, err := mounts.VerifyProjection(l.via, l.mount)
	if err != nil {
		return walkErr(err)
	}
	return walkJSON(v)
}

func TestMountsWalkAStoreThroughALinkOutAndBackLeavesThePlainCacheUnverifiable(t *testing.T) {
	walkPOSIX(t)
	tpl := newWalkTemplate(t)
	walkSamePerPlace(t, walkStorePlaces,
		func(place string) walkLayer { return walkCase(t, tpl, walkLinkedAt(t, place, true, false)) },
		walkVerify, `null`)
}

func TestMountsWalkHydrateWithNoCacheEntryFindsNoObjectStoreThroughALinkOutAndBack(t *testing.T) {
	walkHydrateRow(t, walkStorePlaces, true, true,
		walkJSON(map[string]any{"outcomes": []string{"unavailable: " + walkNoSource}, "unchanged": true}))
}

func TestMountsWalkAStoreThroughALinkOutAndBackHoldsNoManagedWitness(t *testing.T) {
	walkPOSIX(t)
	tpl := newWalkTemplate(t)
	walkSamePerPlace(t, append(append([]string{}, walkStorePlaces...), ".leji/mounts"),
		func(place string) walkLayer { return walkCase(t, tpl, walkLinkedAt(t, place, true, false)) },
		func(l walkLayer) string {
			sel := mounts.SelectComparison(l.via, l.mount, walkWitness)
			st, err := mounts.MountStatus(l.via, walkLoad(t, l.via), mounts.StatusOptions{})
			if err != nil {
				return walkErr(err)
			}
			return walkJSON(map[string]any{
				"selection": map[string]string{"reason": sel.Reason, "comparisonRepository": sel.ComparisonRepository},
				"report":    map[string]string{"state": st[0].PinReport.State, "reason": st[0].PinReport.Reason},
			})
		}, walkJSON(map[string]any{
			"selection": map[string]string{"reason": "mount-pin-unavailable", "comparisonRepository": ""},
			"report":    map[string]string{"state": "unknown", "reason": "mount-pin-unavailable"},
		}))
}

func TestMountsWalkAStoreThroughALinkOutAndBackGivesWayToTheHint(t *testing.T) {
	walkPOSIX(t)
	tpl := newWalkTemplate(t)
	walkSamePerPlace(t, []string{".leji/mounts/store"},
		func(place string) walkLayer { return walkCase(t, tpl, walkLinkedAt(t, place, false, false)) },
		func(l walkLayer) string {
			sel := mounts.SelectComparison(l.via, l.mount, walkWitness)
			return walkJSON(map[string]string{"reason": sel.Reason, "comparisonRepository": sel.ComparisonRepository, "witnessProvenance": sel.WitnessProvenance})
		}, `{"comparisonRepository":"hint","reason":"","witnessProvenance":"unmanaged"}`)
}

// --- the sidecar ------------------------------------------------------------------

func TestMountsWalkASidecarThroughALinkOutAndBackDoesNotMatchThePin(t *testing.T) {
	walkPOSIX(t)
	tpl := newWalkTemplate(t)
	want := walkJSON(map[string]any{
		"verified": "false",
		"locate": map[string]any{
			"present": true, "verified": false, "detail": walkNotVerified,
			"path": filepath.Join("<via>", ".leji", "mounts", "cache", tpl.key, "projection"),
		},
	})
	walkSamePerPlace(t, []string{".leji/mounts/cache/<key>/projection/metadata.json"},
		func(place string) walkLayer { return walkCase(t, tpl, walkLinkedAt(t, place, false, false)) },
		func(l walkLayer) string {
			loc, err := mounts.LocateMount(l.via, walkLoad(t, l.via), walkName)
			var located any
			if err != nil {
				located = walkErr(err)
			} else {
				p := ""
				if loc.Path != nil {
					p = strings.Replace(*loc.Path, l.via, "<via>", 1)
				}
				located = map[string]any{"present": loc.Present, "verified": loc.Verified, "detail": loc.Detail, "path": p}
			}
			return walkJSON(map[string]any{"verified": walkVerify(l), "locate": located})
		}, want)
}

// --- a plain .leji/mounts reads as up to date ---------------------------------------

// walkPlainReads is what the readers say of a layer whose `.leji/mounts` is plain, under
// root as given.
func walkPlainReads(t *testing.T, root string, mount mounts.MountDecl) string {
	t.Helper()
	m := walkLoad(t, root)
	st, err := mounts.MountStatus(root, m, mounts.StatusOptions{CheckIntegrity: true})
	if err != nil {
		return walkErr(err)
	}
	loc, err := mounts.LocateMount(root, m, walkName)
	if err != nil {
		return walkErr(err)
	}
	sel := mounts.SelectComparison(root, mount, walkWitness)
	found, err := mounts.FederationEnforcement(root, m, "available", nil)
	if err != nil {
		return walkErr(err)
	}
	h, err := mounts.HydrateMounts(root, m, mounts.HydrateOptions{})
	if err != nil {
		return walkErr(err)
	}
	var statuses []string
	for _, o := range h.Outcomes {
		statuses = append(statuses, o.Status)
	}
	return walkJSON(map[string]any{
		"status": map[string]any{
			"present": st[0].Present, "verified": st[0].Verified, "state": st[0].PinReport.State,
			"comparisonRepository": st[0].PinReport.ComparisonRepository, "witnessProvenance": st[0].PinReport.WitnessProvenance,
		},
		"locate":        map[string]any{"present": loc.Present, "verified": loc.Verified, "path": loc.Path},
		"selection":     map[string]string{"comparisonRepository": sel.ComparisonRepository, "witnessProvenance": sel.WitnessProvenance},
		"projectionDir": validate.MountProjectionDir(root, mount.Source, mount.Pin),
		"enforcement":   len(found),
		"hydrate":       statuses,
	})
}

// walkPlainAsToday is the same readers on a plain layer today. `locate` and the
// validators report the projection as spelled under the root as given, never as the
// location.
func walkPlainAsToday(root, key string) string {
	projection := filepath.Join(root, ".leji", "mounts", "cache", key, "projection")
	return walkJSON(map[string]any{
		"status": map[string]any{
			"present": true, "verified": true, "state": "up-to-date",
			"comparisonRepository": "managed-store", "witnessProvenance": "managed",
		},
		"locate":        map[string]any{"present": true, "verified": true, "path": projection},
		"selection":     map[string]string{"comparisonRepository": "managed-store", "witnessProvenance": "managed"},
		"projectionDir": projection,
		"enforcement":   0,
		"hydrate":       []string{"cached"},
	})
}

func TestMountsWalkAPlainMountsDirectoryReadsAsUpToDateUnderALinkedAndARelativeRoot(t *testing.T) {
	walkPOSIX(t)
	l := walkCase(t, newWalkTemplate(t), nil)
	if got, want := walkPlainReads(t, l.via, l.mount), walkPlainAsToday(l.via, l.key); got != want {
		t.Fatalf("under the linked root:\n  got  %s\n  want %s", got, want)
	}
	t.Run("under a relative root", func(t *testing.T) {
		t.Chdir(l.base)
		if got, want := walkPlainReads(t, "via", l.mount), walkPlainAsToday("via", l.key); got != want {
			t.Fatalf("under a relative root:\n  got  %s\n  want %s", got, want)
		}
	})
}

func TestMountsWalkAMountsDirectoryLinkedInsideTheRepositoryReadsAsAPlainOne(t *testing.T) {
	walkPOSIX(t)
	l := walkCase(t, newWalkTemplate(t), func(l walkLayer) walkPlanted {
		if err := os.Rename(filepath.Join(l.R, ".leji", "mounts"), filepath.Join(l.R, "kept")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("../kept", filepath.Join(l.R, ".leji", "mounts")); err != nil {
			t.Fatal(err)
		}
		return walkPlanted{untracked: []string{".leji/mounts", "kept"}}
	})
	if got, want := walkPlainReads(t, l.via, l.mount), walkPlainAsToday(l.via, l.key); got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

// A path the walk accepts and finds missing is a location like any other, so a layer
// with nothing hydrated and no store reads as it does today, with no error.
func TestMountsWalkAnUnhydratedLayerWithNoStoreReadsAsNotPresent(t *testing.T) {
	walkPOSIX(t)
	l := walkCase(t, newWalkTemplate(t), func(l walkLayer) walkPlanted {
		if err := os.RemoveAll(filepath.Join(l.R, ".leji", "mounts")); err != nil {
			t.Fatal(err)
		}
		return walkPlanted{}
	})
	st, err := mounts.MountStatus(l.via, walkLoad(t, l.via), mounts.StatusOptions{})
	if err != nil {
		t.Fatal(err)
	}
	candidates, _ := mounts.ObjectSourceCandidates(l.via, l.mount, walkIdentity(t))
	var kinds []string
	for _, c := range candidates {
		kinds = append(kinds, c.Kind)
	}
	got := walkJSON(map[string]any{
		"present":       st[0].Present,
		"sources":       kinds,
		"projectionDir": validate.MountProjectionDir(l.via, l.mount.Source, l.mount.Pin),
		"verified":      walkVerify(l),
	})
	if want := `{"present":false,"projectionDir":"","sources":["hint"],"verified":"false"}`; got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

// A missing sidecar is not a refused walk: its location is read, and the read's error is
// the caller's, as it is today.
func TestMountsWalkAPublishedEntryWithNoSidecarIsStillAFileError(t *testing.T) {
	walkPOSIX(t)
	l := walkCase(t, newWalkTemplate(t), func(l walkLayer) walkPlanted {
		if err := os.Remove(filepath.Join(l.R, ".leji", "mounts", "cache", l.key, "projection", "metadata.json")); err != nil {
			t.Fatal(err)
		}
		return walkPlanted{}
	})
	if got := walkVerify(l); got != "error: ENOENT" {
		t.Fatalf("got %s", got)
	}
}

// The walk follows up to 255 links, each judged before it is followed, where the
// platform's own limit is 32 or 40.
func TestMountsWalkAMountsDirectoryThroughAChainOf64LinksInsideTheRepositoryIsFound(t *testing.T) {
	walkPOSIX(t)
	l := walkCase(t, newWalkTemplate(t), func(l walkLayer) walkPlanted {
		if err := os.Rename(filepath.Join(l.R, ".leji", "mounts"), filepath.Join(l.R, "kept")); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(l.R, "chain"), 0o755); err != nil {
			t.Fatal(err)
		}
		for i := 1; i < 64; i++ {
			text := strconv.Itoa(i + 1)
			if i == 63 {
				text = "../kept"
			}
			if err := os.Symlink(text, filepath.Join(l.R, "chain", strconv.Itoa(i))); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Symlink("../chain/1", filepath.Join(l.R, ".leji", "mounts")); err != nil {
			t.Fatal(err)
		}
		return walkPlanted{untracked: []string{".leji/mounts", "chain", "kept"}}
	})
	st, err := mounts.MountStatus(l.via, walkLoad(t, l.via), mounts.StatusOptions{CheckIntegrity: true})
	if err != nil {
		t.Fatal(err)
	}
	got := walkJSON(map[string]any{
		"present": st[0].Present, "verified": st[0].Verified,
		"projectionDir": validate.MountProjectionDir(l.via, l.mount.Source, l.mount.Pin),
	})
	want := walkJSON(map[string]any{
		"present": true, "verified": true,
		"projectionDir": filepath.Join(l.via, ".leji", "mounts", "cache", l.key, "projection"),
	})
	if got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

// The walk lists each directory it passes to spell the location, so a directory the run
// can enter but not list leaves the location unsettled.
func TestMountsWalkACacheDirectoryTheRunCanEnterButNotListReadsAsNotThere(t *testing.T) {
	walkPOSIX(t)
	if os.Geteuid() == 0 {
		t.Skip("running as root: a directory closed to listing is still listed")
	}
	l := walkCase(t, newWalkTemplate(t), nil)
	cache := filepath.Join(l.R, ".leji", "mounts", "cache")
	if err := os.Chmod(cache, 0o111); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(cache, 0o755) })
	st, err := mounts.MountStatus(l.via, walkLoad(t, l.via), mounts.StatusOptions{})
	if err != nil {
		t.Fatal(err)
	}
	got := walkJSON(map[string]any{
		"present": st[0].Present, "projectionDir": validate.MountProjectionDir(l.via, l.mount.Source, l.mount.Pin),
	})
	if want := `{"present":false,"projectionDir":""}`; got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

// --- a junction in a projection, on Windows -------------------------------------------

func TestMountsWalkJunctionOnWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only: a junction is a Windows reparse point")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	l := walkCase(t, newWalkTemplate(t), nil)
	projection := filepath.Join(l.R, ".leji", "mounts", "cache", l.key, "projection")
	walkCopy(t, filepath.Join(projection, "sub"), filepath.Join(l.outside, "sub"), false)
	if err := os.RemoveAll(filepath.Join(projection, "sub")); err != nil {
		t.Fatal(err)
	}
	junction := filepath.Join(projection, "sub")
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", junction, filepath.Join(l.outside, "sub")).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J: %v\n%s", err, out)
	}
	if got := walkVerify(l); got != "false" {
		t.Fatalf("a junction in a projection: got %s", got)
	}
}

// --- the role's paths are spelled only where the reads take the walk -------------------

// walkSpellings is each spelling of a role path in the mounts module: the function it
// is in, the builder, and the call it is handed to (a join is looked through), or
// "spelled" when it is handed to none.
func walkSpellings(t *testing.T) (spellings []string, fileTests []string) {
	t.Helper()
	wd, _ := os.Getwd()
	file, err := parser.ParseFile(gotoken.NewFileSet(), filepath.Join(wd, "mounts.go"), nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	builders := map[string]bool{"storeDir": true, "projectionDir": true, "MountsDir": true}
	name := func(call *ast.CallExpr) string {
		switch f := call.Fun.(type) {
		case *ast.Ident:
			return f.Name
		case *ast.SelectorExpr:
			if x, ok := f.X.(*ast.Ident); ok {
				return x.Name + "." + f.Sel.Name
			}
		}
		return ""
	}
	literalJoin := func(call *ast.CallExpr) bool {
		if name(call) != "filepath.Join" {
			return false
		}
		for i := 0; i+1 < len(call.Args); i++ {
			a, aok := call.Args[i].(*ast.BasicLit)
			b, bok := call.Args[i+1].(*ast.BasicLit)
			if aok && bok && a.Value == `".leji"` && b.Value == `"mounts"` {
				return true
			}
		}
		return false
	}
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		var stack []ast.Node
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			if n == nil {
				stack = stack[:len(stack)-1]
				return true
			}
			if call, ok := n.(*ast.CallExpr); ok {
				what := ""
				if builders[name(call)] {
					what = name(call)
				} else if literalJoin(call) {
					what = `".leji", "mounts"`
				}
				if name(call) == "fsx.IsFile" {
					fileTests = append(fileTests, fn.Name.Name)
				}
				if what != "" {
					to := "spelled"
				outer:
					for i := len(stack) - 1; i >= 0; i-- {
						switch p := stack[i].(type) {
						case *ast.CallExpr:
							if n := name(p); n != "filepath.Join" {
								to = n
								break outer
							}
						case ast.Stmt:
							break outer
						}
					}
					spellings = append(spellings, fn.Name.Name+": "+what+" -> "+to)
				}
			}
			stack = append(stack, n)
			return true
		})
	}
	sort.Strings(spellings)
	return spellings, fileTests
}

func TestMountsWalkARolePathIsSpelledOnlyToBeWalkedCreatedThroughTheChokepointOrReported(t *testing.T) {
	spellings, fileTests := walkSpellings(t)
	want := []string{
		// The marker's test, which takes the location form.
		"CacheEntryPublished: projectionDir -> markerPublished",
		// The guarded creation, which judges its own destination.
		"CheckPinReachability: MountsDir -> establishMountsDir",
		// The cache directory, handed only to the guarded creation of its staging directory.
		"HydrateMounts: MountsDir -> spelled",
		// The path `locate` reports and `ProjectionDir` returns, never read.
		"LocateMount: projectionDir -> spelled",
		"ProjectionDir: projectionDir -> spelled",
		// The builders' own definitions, and the store's guarded creation.
		"projectionDir: MountsDir -> spelled",
		"RetainPinInStore: storeDir -> establishMountsDir",
		"storeDir: MountsDir -> spelled",
		// The store's location.
		"storeLocation: storeDir -> fsx.ResolvedUnderRoot",
		// A pathspec handed to git, never opened; and the location form.
		`TrackedCacheFiles: ".leji", "mounts" -> spelled`,
		"TrackedCacheFiles: MountsDir -> fsx.ResolvedUnderRoot",
		// The projection's location and the sidecar's.
		"VerifyProjection: projectionDir -> fsx.ResolvedUnderRoot",
		"VerifyProjection: projectionDir -> fsx.ResolvedUnderRoot",
	}
	sort.Strings(want)
	if strings.Join(spellings, "\n") != strings.Join(want, "\n") {
		t.Fatalf("the role's paths are spelled at:\n  %s\nwant:\n  %s", strings.Join(spellings, "\n  "), strings.Join(want, "\n  "))
	}
	// The one file test of the role's paths is the marker's, on its location.
	if strings.Join(fileTests, ",") != "markerPublished" {
		t.Fatalf("the module's file tests are in: %v", fileTests)
	}
}
