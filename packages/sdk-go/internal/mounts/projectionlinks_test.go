// Projected links in a mounted sibling. Mirrors packages/sdk/test/mounts-projection-links.test.ts.
package mounts

import (
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

const plName = "acme-product-context"

func plPosixOnly(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX only: these links are materialized on disk")
	}
}

func plGit(t *testing.T, cwd, stdin string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.name=T", "-c", "user.email=t@example.com"}, args...)...)
	cmd.Dir, cmd.Stdin = cwd, strings.NewReader(stdin)
	for _, e := range os.Environ() {
		if !strings.HasPrefix(e, "GIT_DIR=") {
			cmd.Env = append(cmd.Env, e)
		}
	}
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v: %v", args, err)
	}
	return strings.TrimSpace(string(out))
}

func plWrite(t *testing.T, p, body string) {
	t.Helper()
	if os.MkdirAll(filepath.Dir(p), 0o755) != nil || os.WriteFile(p, []byte(body), 0o644) != nil {
		t.Fatalf("write %s", p)
	}
}

func plRead(p string) string { b, _ := os.ReadFile(p); return string(b) }

func plGone(p string) bool { _, err := os.Lstat(p); return errors.Is(err, os.ErrNotExist) }

// plMounted builds a sandbox: a committed sibling (boot profile, one category index, two pages
// under docs/, the links staged straight into the index) and a host mounting it through a hint.
func plMounted(t *testing.T, links map[string]string, rootPath string, files, agents map[string]string) (dir, host, sibling, pin string) {
	t.Helper()
	dir = t.TempDir()
	sibling = filepath.Join(dir, "sibling")
	agentsJSON := ""
	if agents != nil {
		b, _ := json.Marshal(agents)
		agentsJSON = `,"agents":` + string(b)
	}
	text := `{"leji":"1.0","name":"` + plName + `","rootPath":"` + rootPath + `","bootProfilePath":"meta/boot-profile.md",` +
		`"categories":{"domain":{"indexes":["docs/index/domain.md"]}},"owners":{"primary":{"name":"Sibling Owner"}}` + agentsJSON + "}"
	all := map[string]string{
		"leji.json": text + "\n", "meta/boot-profile.md": "# Boot\n", "docs/index/domain.md": "# Domain index\n",
		"docs/file.md": "# File\n", "docs/sub/page.md": "# Page\n",
	}
	for rel, body := range files {
		all[rel] = body
	}
	for rel, body := range all {
		plWrite(t, filepath.Join(sibling, filepath.FromSlash(rel)), body)
	}
	plGit(t, sibling, "", "init", "-q", "-b", "main")
	plGit(t, sibling, "", "add", "-A")
	plGit(t, sibling, "", "commit", "-q", "-m", "seed")
	for rel, target := range links {
		oid := plGit(t, sibling, target, "hash-object", "-w", "--stdin")
		plGit(t, sibling, "", "update-index", "--add", "--cacheinfo", "120000,"+oid+","+rel)
	}
	plGit(t, sibling, "", "commit", "-q", "--allow-empty", "-m", "links")
	pin = plGit(t, sibling, "", "rev-parse", "HEAD")
	host = filepath.Join(dir, "host")
	wd, _ := os.Getwd()
	if err := os.CopyFS(host, os.DirFS(filepath.Join(wd, "..", "..", "..", "..", "examples", "multi-repo", "core-context"))); err != nil {
		t.Fatal(err)
	}
	plSetMounts(t, host, func(mounts []any) []any {
		mounts[0].(map[string]any)["pin"] = pin
		return mounts
	}, map[string]any{plName: map[string]any{"repo": "../sibling"}})
	return dir, host, sibling, pin
}

// plSetMounts rewrites the host's declared mounts and its hint.
func plSetMounts(t *testing.T, host string, edit func([]any) []any, hint map[string]any) {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(plRead(filepath.Join(host, "leji.json"))), &m); err != nil {
		t.Fatal(err)
	}
	fed := m["federation"].(map[string]any)
	fed["mounts"] = edit(fed["mounts"].([]any))
	text, _ := json.MarshalIndent(m, "", "  ")
	plWrite(t, filepath.Join(host, "leji.json"), string(text)+"\n")
	text, _ = json.Marshal(map[string]any{"mounts": hint})
	plWrite(t, filepath.Join(host, ".leji", "mounts.local.json"), string(text)+"\n")
}

func plHydrate(t *testing.T, host string) []HydrateOutcome {
	t.Helper()
	r, err := HydrateMounts(host, manifest.LoadManifest(host).Manifest, HydrateOptions{})
	if err != nil {
		t.Fatalf("hydrate: %v", err)
	}
	return r.Outcomes
}

func plCacheEntry(host, pin string) string {
	identity, _ := NormalizeSource("https://github.com/acme/product-context")
	return filepath.Join(host, ".leji", "mounts", "cache", CacheKeyFor(identity, pin))
}

// plNames is dir's entries joined by commas, or "<missing>".
func plNames(dir string) string {
	entries, err := os.ReadDir(dir)
	names := []string{}
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if err != nil {
		return "<missing>"
	}
	return strings.Join(names, ",")
}

// plState is every entry under dir but skip, with a file's bytes or a link's target.
func plState(dir, skip string) string {
	var out []string
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || p == skip {
			return filepath.SkipDir
		}
		if target, lerr := os.Readlink(p); lerr == nil {
			out = append(out, p+" -> "+target)
		} else if info, _ := os.Lstat(p); info.Mode().IsRegular() {
			out = append(out, p+" "+info.Mode().String()+" "+plRead(p))
		}
		return nil
	})
	sort.Strings(out)
	return strings.Join(out, "\n")
}

func plExpect(t *testing.T, o HydrateOutcome, status, detail string) {
	t.Helper()
	if o.Status != status || o.Detail != detail {
		t.Fatalf("outcome = %q %q, want %q %q", o.Status, o.Detail, status, detail)
	}
}

func TestMountsTheProjectedLinkCasesAgreeWithTheSharedTable(t *testing.T) {
	wd, _ := os.Getwd()
	var file struct {
		Cases []struct {
			Name, Refusal   string
			Selected, Files []string
			Links           []struct{ Path, Target string }
		}
	}
	raw := plRead(filepath.Join(wd, "..", "..", "..", "..", "fixtures", "projection-links", "cases.json"))
	if err := json.Unmarshal([]byte(raw), &file); err != nil || len(file.Cases) == 0 {
		t.Fatalf("cases: %v", err)
	}
	for _, c := range file.Cases {
		links := []symlinkEntry{}
		for _, l := range c.Links {
			links = append(links, symlinkEntry{relPath: l.Path, target: l.Target})
		}
		// A null refusal decodes to "", which is this function's answer for none.
		if got := projectedLinkRefusal(c.Files, links, c.Selected); got != c.Refusal {
			t.Errorf("%s: got %q, want %q", c.Name, got, c.Refusal)
		}
	}
}

func TestMountsAChainOf255FollowedLinksIsAcceptedAnd256IsRefused(t *testing.T) {
	check := func(n int) string {
		chain := []symlinkEntry{{relPath: "docs/c" + strconv.Itoa(n), target: "end.md"}}
		for i := 0; i < n; i++ {
			chain = append(chain, symlinkEntry{relPath: "docs/c" + strconv.Itoa(i), target: "c" + strconv.Itoa(i+1)})
		}
		return projectedLinkRefusal([]string{"docs/end.md"}, chain, []string{"docs"})
	}
	if got, got2 := check(255), check(256); got != "" || got2 != "symlink docs/c0 escapes the projection" {
		t.Fatalf("255: %q, 256: %q", got, got2)
	}
}

func TestMountsALinkAtACacheFileNameIsRefusedAndNothingOutsideTheCacheChanges(t *testing.T) {
	plPosixOnly(t)
	for _, name := range []string{"complete", "metadata.json", "COMPLETE"} {
		dir, host, _, _ := plMounted(t, map[string]string{name: "docs/file.md"}, ".", nil, nil)
		before := plState(dir, filepath.Join(host, ".leji"))
		plExpect(t, plHydrate(t, host)[0], "error", "unsupported entry 120000 "+name+" in the pinned tree")
		if loc, err := LocateMount(host, manifest.LoadManifest(host).Manifest, plName); err != nil || loc.Present {
			t.Fatalf("%s: present after a refusal (%v)", name, err)
		}
		if plState(dir, filepath.Join(host, ".leji")) != before {
			t.Fatalf("%s: the sandbox outside .leji changed", name)
		}
	}
}

func TestMountsAProjectedLinkIsJudgedByWhereItResolves(t *testing.T) {
	plPosixOnly(t)
	_, host, _, pin := plMounted(t, map[string]string{"docs/esc.md": "sub/up/../../outside.md", "docs/sub/up": ".."}, "docs/", nil, nil)
	plExpect(t, plHydrate(t, host)[0], "error", "symlink docs/esc.md escapes the projection")
	if !plGone(filepath.Join(plCacheEntry(host, pin), "projection")) {
		t.Fatal("a projection was published")
	}
}

func TestMountsAPathBeneathALinkInAnotherLetterCaseIsRefused(t *testing.T) {
	plPosixOnly(t)
	_, host, _, _ := plMounted(t, map[string]string{"docs/Dl": "sub", "docs/dl/inner.md": "../file.md"}, "docs/", nil, nil)
	plExpect(t, plHydrate(t, host)[0], "error", "unsafe path in the pinned tree: docs/dl/inner.md")
}

func TestMountsTheCacheFileWriterCreatesAndRefusesANameWhereAnythingAlreadyStands(t *testing.T) {
	plPosixOnly(t)
	// Nothing there, a regular file (bytes and mode kept), a link, a dangling link, a directory: only the first is written.
	for _, c := range []struct {
		plant   string
		written bool
	}{{"", true}, {"file", false}, {"link", false}, {"dangling", false}, {"dir", false}} {
		d := t.TempDir()
		p := filepath.Join(d, "complete")
		plWrite(t, filepath.Join(d, "beside.txt"), "kept")
		switch c.plant {
		case "file":
			plWrite(t, p, "old")
			_ = os.Chmod(p, 0o600)
		case "link", "dangling":
			_ = os.Symlink(map[string]string{"link": "beside.txt", "dangling": "absent.txt"}[c.plant], p)
		case "dir":
			_ = os.Mkdir(p, 0o755)
		}
		ok, err := writeResolverFile(d, "complete", []byte("x"))
		info, _ := os.Lstat(p)
		target, _ := os.Readlink(p)
		if err != nil || ok != c.written || plRead(filepath.Join(d, "beside.txt")) != "kept" || !plGone(filepath.Join(d, "absent.txt")) ||
			c.written && plRead(p) != "x" || c.plant == "file" && (plRead(p) != "old" || info.Mode().Perm() != 0o600) ||
			c.plant == "link" && target != "beside.txt" || c.plant == "dir" && plNames(p) != "" {
			t.Fatalf("%q: written = %v (%v)", c.plant, ok, err)
		}
	}
}

func TestMountsTheExclusiveCreateReportsAnOccupiedNameAndFollowsNothing(t *testing.T) {
	plPosixOnly(t)
	d := t.TempDir()
	plWrite(t, filepath.Join(d, "beside.txt"), "kept")
	plWrite(t, filepath.Join(d, "regular"), "kept")
	_, _ = os.Symlink("beside.txt", filepath.Join(d, "to-file")), os.Symlink("absent.txt", filepath.Join(d, "to-nothing"))
	for _, name := range []string{"to-file", "to-nothing", "regular", "fresh"} {
		if ok, err := createResolverFileExclusive(filepath.Join(d, name), []byte("x")); ok != (name == "fresh") || err != nil {
			t.Fatalf("%s: created = %v (%v)", name, ok, err)
		}
	}
	target, _ := os.Readlink(filepath.Join(d, "to-file"))
	if plRead(filepath.Join(d, "beside.txt")) != "kept" || plRead(filepath.Join(d, "regular")) != "kept" || target != "beside.txt" || !plGone(filepath.Join(d, "absent.txt")) || plRead(filepath.Join(d, "fresh")) != "x" {
		t.Fatal("an occupied name changed, the dangling link's target was created, or the fresh name was not written")
	}
}

func TestMountsPublicationRefusesAnythingAtACacheFileName(t *testing.T) {
	plPosixOnly(t)
	for _, c := range [][2]string{{"metadata.json", "link"}, {"complete", "link"}, {"complete", "dir"}, {"metadata.json", "file"}} {
		root := t.TempDir()
		cacheDir := filepath.Join(root, "entry")
		staging := filepath.Join(cacheDir, ".staging")
		plWrite(t, filepath.Join(staging, "docs", "file.md"), "# File\n")
		plant := map[string]func(string) error{"link": func(p string) error { return os.Symlink("docs/file.md", p) }, "dir": func(p string) error { return os.Mkdir(p, 0o755) },
			"file": func(p string) error { return os.WriteFile(p, []byte("own\n"), 0o644) }}
		_ = plant[c[1]](filepath.Join(staging, c[0]))
		status, detail, err := publishCacheEntry(root, cacheDir, staging, []byte("{}\n"))
		if err != nil || status != "error" || detail != "the projection could not be published into the cache" {
			t.Fatalf("%v: %q %q %v", c, status, detail, err)
		}
		if names := plNames(cacheDir); names != "" {
			t.Fatalf("%v: left %v", c, names)
		}
	}
}

func TestMountsTheCacheEntrysOwnFilesAreWrittenOnlyThroughTheWriter(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "mounts.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	src := plRead("mounts.go")
	text := func(n ast.Node) string { return src[n.Pos()-file.FileStart : n.End()-file.FileStart] }
	writes := map[string]bool{"os.WriteFile": true, "os.OpenFile": true, "os.Create": true}
	var stray, written []string
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			if call, ok := n.(*ast.CallExpr); ok && len(call.Args) > 0 {
				helper := fn.Name.Name == "writeResolverFile" || fn.Name.Name == "createResolverFileExclusive"
				if a := text(call.Args[0]); writes[text(call.Fun)] && !helper && (strings.Contains(a, `"metadata.json"`) || strings.Contains(a, `"complete"`) || strings.Contains(a, "completeMarker")) {
					stray = append(stray, text(call))
				}
				if text(call.Fun) == "writeResolverFile" {
					written = append(written, fn.Name.Name+": "+text(call.Args[1]))
				}
			}
			return true
		})
	}
	want := `publishCacheEntry: "metadata.json",publishCacheEntry: "complete",VerifyProjection: "complete",VerifyProjection: "metadata.json"`
	if len(stray) != 0 || strings.Join(written, ",") != want {
		t.Fatalf("stray writes: %v\nwriter calls: %v", stray, written)
	}
}

func TestMountsALinkBesideADirectoryTheFilesystemFoldsOntoItsNameFailsExtraction(t *testing.T) {
	plPosixOnly(t)
	// A pair the case rule keeps apart and a case-insensitive filesystem may not.
	probe := t.TempDir()
	plWrite(t, filepath.Join(probe, "\u00e9"), "")
	if plGone(filepath.Join(probe, "\u00c9")) {
		t.Skip("this filesystem keeps \u00e9 and \u00c9 apart, so the shape cannot arise here")
	}
	_, host, _, pin := plMounted(t, map[string]string{"docs/\u00c9": "sub", "docs/\u00e9/inner.md": "../file.md"}, "docs/", nil, nil)
	if _, err := HydrateMounts(host, manifest.LoadManifest(host).Manifest, HydrateOptions{}); !errors.Is(err, os.ErrExist) {
		t.Fatalf("hydrate: %v, want the filesystem's exists error", err)
	}
	staging, _ := filepath.Glob(filepath.Join(plCacheEntry(host, pin), ".staging-*"))
	if len(staging) != 1 || plNames(filepath.Join(staging[0], "docs", "sub")) != "page.md" {
		t.Fatalf("staging %v", staging)
	}
}

func TestMountsProjectedLinksThatResolveInsideArePublishedVerbatimAndVerify(t *testing.T) {
	plPosixOnly(t)
	links := map[string]string{
		"docs/back.md": "dl/../file.md", "docs/chain.md": "via-dl.md", "docs/crit.md": "../meta/boot-profile.md",
		"docs/dangling.md": "sub/missing.md", "docs/dl": "sub/", "docs/notes.md": "notes:draft.md",
		"docs/self": ".", "docs/sub/up.md": "../file.md", "docs/via-dl.md": "dl/page.md",
	}
	_, host, _, pin := plMounted(t, links, "docs/", nil, nil)
	plExpect(t, plHydrate(t, host)[0], "hydrated", "")
	for rel, target := range links {
		if got, _ := os.Readlink(filepath.Join(plCacheEntry(host, pin), "projection", filepath.FromSlash(rel))); got != target {
			t.Fatalf("%s -> %q, want %q", rel, got, target)
		}
	}
	if loc, err := LocateMount(host, manifest.LoadManifest(host).Manifest, plName); err != nil || !loc.Verified {
		t.Fatalf("not verified: %+v %v", loc, err)
	}
	plExpect(t, plHydrate(t, host)[0], "cached", "")
}

func TestMountsLejiStatusReportsAProjectedLinkThatResolvesOutside(t *testing.T) {
	_, _, sibling, _ := plMounted(t, map[string]string{"docs/esc.md": "sub/up/../../outside.md", "docs/sub/up": ".."}, "docs/", nil, nil)
	if got := ComputeSelfProjection(sibling); got.State != "fail" || got.Detail != "symlink docs/esc.md escapes the projection" {
		t.Fatalf("projection = %+v", got)
	}
}

func TestMountsADirectoryAtACacheFileNameIsTheMountErrorAndTheRunGoesOn(t *testing.T) {
	_, host, sibling, pin := plMounted(t, nil, ".", map[string]string{"complete/held.md": "# Held\n"}, nil)
	// A second mount of the same repository at a later commit without the directory.
	plGit(t, sibling, "", "rm", "-r", "-q", "complete")
	plGit(t, sibling, "", "commit", "-q", "-m", "conforming")
	conforming := plGit(t, sibling, "", "rev-parse", "HEAD")
	plSetMounts(t, host, func(mounts []any) []any {
		second := maps.Clone(mounts[0].(map[string]any))
		second["name"], second["pin"] = "acme-second", conforming
		return append(mounts, second)
	}, map[string]any{plName: map[string]any{"repo": "../sibling"}, "acme-second": map[string]any{"repo": "../sibling"}})
	outcomes := append(plHydrate(t, host), HydrateOutcome{Status: "missing"}, HydrateOutcome{Status: "missing"})
	plExpect(t, outcomes[0], "error", "the projection could not be published into the cache")
	plExpect(t, outcomes[1], "hydrated", "")
	plExpect(t, outcomes[2], "missing", "") // exactly two outcomes
	if names := plNames(plCacheEntry(host, pin)); names != "" {
		t.Fatalf("left %v", names)
	}
}

func TestMountsADriveQualifiedLinkTargetIsRefusedBeforeExtraction(t *testing.T) {
	_, host, _, pin := plMounted(t, map[string]string{"docs/l.md": "C:/x"}, "docs/", nil, nil)
	o := plHydrate(t, host)[0]
	plExpect(t, o, "error", "unsafe symlink target in docs/l.md")
	if !o.ProjectionFailed || plNames(plCacheEntry(host, pin)) != "" {
		t.Fatalf("outcome = %+v", o)
	}
}

func TestMountsALinkThatStepsOutOfANameTheProjectionDoesNotCreateIsRefused(t *testing.T) {
	plPosixOnly(t)
	_, host, _, _ := plMounted(t, map[string]string{"docs/l.md": "missing/../file.md"}, "docs/", nil, nil)
	plExpect(t, plHydrate(t, host)[0], "error", "symlink docs/l.md escapes the projection")
}

func TestMountsALinkAtACacheFileNameIsRefusedEvenWhenTheClosureIsIncomplete(t *testing.T) {
	_, host, _, _ := plMounted(t, map[string]string{"complete": "docs/file.md"}, ".", nil, map[string]string{"core": "profiles/missing.md"})
	plExpect(t, plHydrate(t, host)[0], "error", "unsupported entry 120000 complete in the pinned tree")
}

func TestMountsTheCacheFileNameCasesAgreeWithTheSharedTable(t *testing.T) {
	wd, _ := os.Getwd()
	var file struct {
		Cases []struct{ Name, Mode, Path, Refusal string }
	}
	raw := plRead(filepath.Join(wd, "..", "..", "..", "..", "fixtures", "projection-links", "resolver-file-names.json"))
	if err := json.Unmarshal([]byte(raw), &file); err != nil || len(file.Cases) == 0 {
		t.Fatalf("cases: %v", err)
	}
	for _, c := range file.Cases {
		// A null refusal decodes to "", which is this function's answer for none.
		if got := resolverFileNameRefusal(c.Mode, c.Path); got != c.Refusal {
			t.Errorf("%s: got %q, want %q", c.Name, got, c.Refusal)
		}
	}
}

func TestMountsAFileAtTheCacheFileNameIsRefusedAndNothingIsPublished(t *testing.T) {
	for _, name := range []string{"metadata.json", "complete", "Metadata.JSON"} {
		_, host, _, pin := plMounted(t, nil, ".", map[string]string{name: "{ \"own\": true }\n"}, nil)
		o := plHydrate(t, host)[0]
		plExpect(t, o, "error", "unsupported entry 100644 "+name+" in the pinned tree")
		if loc, err := LocateMount(host, manifest.LoadManifest(host).Manifest, plName); err != nil || loc.Present || !o.ProjectionFailed {
			t.Fatalf("%s: present after a refusal, or not a projection failure (%v)", name, err)
		}
		if names := plNames(plCacheEntry(host, pin)); names != "" {
			t.Fatalf("%s: left %v", name, names)
		}
	}
}

func TestMountsAFileAtBothCacheFileNamesIsRefusedNamingTheFirstListedComplete(t *testing.T) {
	_, host, _, _ := plMounted(t, nil, ".", map[string]string{"metadata.json": "{}\n", "complete": "own\n"}, nil)
	plExpect(t, plHydrate(t, host)[0], "error", "unsupported entry 100644 complete in the pinned tree")
}

func TestMountsAFileAManifestPathPutsAtACacheFileNameIsRefused(t *testing.T) {
	_, host, _, _ := plMounted(t, nil, "docs/", map[string]string{"complete": "# Core\n"}, map[string]string{"core": "complete"})
	plExpect(t, plHydrate(t, host)[0], "error", "unsupported entry 100644 complete in the pinned tree")
}

func TestMountsFilesAtTheCacheFileNamesBelowTheTopArePublishedAsCommitted(t *testing.T) {
	files := map[string]string{"docs/metadata.json": "{ \"own\": true }\n", "docs/complete": "own\n", "metadata.json": "{ \"top\": true }\n"}
	_, host, _, pin := plMounted(t, nil, "docs/", files, nil)
	plExpect(t, plHydrate(t, host)[0], "hydrated", "")
	projection := filepath.Join(plCacheEntry(host, pin), "projection")
	for _, rel := range []string{"docs/metadata.json", "docs/complete"} {
		if got := plRead(filepath.Join(projection, filepath.FromSlash(rel))); got != files[rel] {
			t.Fatalf("%s = %q", rel, got)
		}
	}
	if plRead(filepath.Join(projection, "metadata.json")) == files["metadata.json"] {
		t.Fatal("the top-level file in no selection was projected")
	}
	if loc, err := LocateMount(host, manifest.LoadManifest(host).Manifest, plName); err != nil || !loc.Verified {
		t.Fatalf("not verified: %+v %v", loc, err)
	}
	plExpect(t, plHydrate(t, host)[0], "cached", "")
}

func TestMountsLejiStatusReportsAFileAtACacheFileName(t *testing.T) {
	_, _, sibling, _ := plMounted(t, nil, ".", map[string]string{"metadata.json": "{}\n"}, nil)
	if got := ComputeSelfProjection(sibling); got.State != "fail" || got.Detail != "unsupported entry 100644 metadata.json in the pinned tree" {
		t.Fatalf("projection = %+v", got)
	}
}

func TestMountsAFileAtACacheFileNameIsRefusedEvenWhenTheClosureIsIncomplete(t *testing.T) {
	_, host, _, _ := plMounted(t, nil, ".", map[string]string{"complete": "own\n"}, map[string]string{"core": "profiles/missing.md"})
	plExpect(t, plHydrate(t, host)[0], "error", "unsupported entry 100644 complete in the pinned tree")
}
