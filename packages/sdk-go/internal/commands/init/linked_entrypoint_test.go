package initcmd

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/detect"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/writeplan"
)

// `leji adopt --wire-adapters` never rewrites, through a link, a file that is not itself
// an agent entrypoint: it leaves the entrypoint, says so in one line, and does not claim
// the layer is core-conformant. The adopting run and the later run follow one rule.
//
// Mirrors packages/sdk/test/linked-entrypoint.test.ts.

const (
	leBoot     = "docs/boot-profile.md"
	leDocument = "# Our invariants\n\nEvery invoice is immutable.\n"
	leCopilot  = ".github/copilot-instructions.md"
	leDone     = "Every vendor entrypoint already redirects to the boot profile; nothing to wire."
)

// leLink is one link of a repository: its name and its target text.
type leLink struct{ at, target string }

// leRuns is one case for each run that wires.
func leRuns(t *testing.T, run func(t *testing.T, which string)) {
	for _, which := range []string{"adopting", "later"} {
		t.Run(which, func(t *testing.T) { run(t, which) })
	}
}

// leRepo is a repository as each run meets it: files and links alone for the adopting run,
// and beside a layer that already stands for the later one. A link takes the place of a file
// the layer has there.
func leRepo(t *testing.T, which string, files map[string]string, links ...leLink) string {
	t.Helper()
	dir := t.TempDir()
	if which == "later" {
		wlAdopt(t, AdoptOptions{Dir: dir, Yes: true})
	}
	for rel, text := range files {
		mustWrite(t, filepath.Join(dir, filepath.FromSlash(rel)), text)
	}
	for _, l := range links {
		at := filepath.Join(dir, filepath.FromSlash(l.at))
		if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(at); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		layoutLink(t, filepath.FromSlash(l.target), at, false)
	}
	return dir
}

// leTree is every entry under dir: a file by its bytes, a link by its target, and a folder.
func leTree(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(at string, entry fs.DirEntry, err error) error {
		if err != nil || at == dir {
			return err
		}
		rel, err := filepath.Rel(dir, at)
		if err != nil {
			return err
		}
		if entry.IsDir() {
			out[filepath.ToSlash(rel)+"/"] = "a folder"
			return nil
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			target, err := os.Readlink(at)
			out[filepath.ToSlash(rel)] = "-> " + filepath.ToSlash(target)
			return err
		}
		data, err := os.ReadFile(at)
		out[filepath.ToSlash(rel)] = string(data)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func leHolds(t *testing.T, now, before map[string]string) {
	t.Helper()
	for rel, was := range before {
		if got, ok := now[rel]; !ok || got != was {
			t.Fatalf("%s is not as it was: %q", rel, got)
		}
	}
}

func leWire(t *testing.T, dir string, dryRun bool) AdoptResult {
	t.Helper()
	return wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: dryRun})
}

func leLine(rel, document string) string {
	return rel + " leads through a link to " + document + ", so leji does not convert it. " +
		"To wire it, replace the link so that " + rel + " is a file of its own, then run leji adopt --wire-adapters in this repository."
}

func leNotYet(names ...string) string {
	verb := "do"
	if len(names) == 1 {
		verb = "does"
	}
	return "The layer is not yet core-conformant: " + strings.Join(names, ", ") + " " + verb + " not redirect to the boot profile."
}

// leErrorsAre checks that the layer fails validation only because these entrypoints do not
// redirect.
func leErrorsAre(t *testing.T, dir string, rels ...string) {
	t.Helper()
	var got []string
	for _, f := range wlErrors(validateLayer(t, dir, false).Findings) {
		got = append(got, f.Rule+" "+f.Path)
	}
	var want []string
	for _, rel := range rels {
		want = append(want, "vendor-adapter-redirect "+rel)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("errors:\ngot  %q\nwant %q", got, want)
	}
}

func leArchives(t *testing.T, dir string) []string {
	t.Helper()
	found, err := filepath.Glob(filepath.Join(dir, "docs", "governance", "imported-*"))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, at := range found {
		names = append(names, filepath.Base(at))
	}
	return names
}

// leLinkLines is the lines a run gives about entrypoints, without the ones about standing
// folders.
func leLinkLines(res AdoptResult) []string {
	var lines []string
	for _, line := range res.Notices {
		if strings.Contains(line, "leads through a link") {
			lines = append(lines, line)
		}
	}
	return lines
}

func leSame(t *testing.T, what string, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("%s:\ngot  %q\nwant %q", what, got, want)
	}
}

func leDraft(t *testing.T, res AdoptResult, want bool) {
	t.Helper()
	if res.Draft != want {
		t.Fatalf("draft is %v, want %v", res.Draft, want)
	}
}

// leDeclare lists rels in vendorAdapters.
func leDeclare(t *testing.T, dir string, rels ...string) {
	t.Helper()
	wlPut(t, dir, "leji.json", wlWithList(wlRead(t, dir, "leji.json"), rels...))
}

func leLinkIs(t *testing.T, dir, rel, target string) {
	t.Helper()
	got, err := os.Readlink(filepath.Join(dir, rel))
	if err != nil || filepath.ToSlash(got) != target {
		t.Fatalf("%s leads to %q (%v), want %q", rel, got, err, target)
	}
}

// --- an entrypoint that leads to a document is left ---

func TestLinkedEntrypointToADocumentIsLeft(t *testing.T) {
	cli := layoutCLI(t)
	invariants := "docs/system/invariants.md"
	// One the layer governs, where the layer stands first.
	governed := "docs/engineering/invariants.md"
	for _, c := range []struct {
		what, document string
		links          []leLink
		left           []string
	}{
		{"a link to a document", governed, []leLink{{"CLAUDE.md", governed}}, []string{"CLAUDE.md"}},
		{
			"a linked folder on the path", "shared/github/copilot-instructions.md",
			[]leLink{{".github", "shared/github"}},
			[]string{leCopilot},
		},
		{
			"a chain that ends at a document", invariants,
			[]leLink{{"notes.md", invariants}, {"CLAUDE.md", "notes.md"}},
			[]string{"CLAUDE.md"},
		},
		{
			"a chain through another entrypoint that is itself a link", invariants,
			[]leLink{{"GEMINI.md", invariants}, {"CLAUDE.md", "GEMINI.md"}},
			[]string{"CLAUDE.md", "GEMINI.md"},
		},
	} {
		t.Run(c.what, func(t *testing.T) {
			leRuns(t, func(t *testing.T, which string) {
				files := map[string]string{c.document: leDocument}
				var lines []string
				for _, rel := range c.left {
					lines = append(lines, leLine(rel, c.document))
				}
				for _, dryRun := range []bool{true, false} {
					dir := leRepo(t, which, files, c.links...)
					before := leTree(t, dir)
					res := leWire(t, dir, dryRun)
					leSame(t, "lines", leLinkLines(res), lines...)
					leSame(t, "wired", res.Wired)
					leSame(t, "left", res.LeftLinked, c.left...)
					leDraft(t, res, true)
					leSame(t, "vendorAdapters", res.Manifest.VendorAdapters)
					now := leTree(t, dir)
					leHolds(t, now, before)
					if dryRun || which == "later" {
						wlEqual(t, now, before, "nothing is written")
						leSame(t, "written", res.Written)
					} else {
						names := leArchives(t, dir)
						if len(names) != len(c.left) {
							t.Fatalf("archives: %q", names)
						}
						for _, name := range names {
							layoutHolds(t, wlRead(t, dir, "docs/governance/"+name), leDocument)
						}
					}
					if !dryRun {
						leErrorsAre(t, dir, c.left...)
					}

					args := []string{"adopt", "--dir", leRepo(t, which, files, c.links...), "--yes", "--wire-adapters"}
					if dryRun {
						args = append(args, "--dry-run")
					}
					code, out, errOut := cli(args...)
					if code != 0 {
						t.Fatalf("exit %d: %s", code, errOut)
					}
					for _, line := range lines {
						layoutCount(t, out, line+"\n", 1)
					}
					if printed := strings.Contains(out, leNotYet(c.left...)+"\n"); printed == dryRun {
						t.Fatalf("the closing sentence is printed: %v, in:\n%s", printed, out)
					}
					for _, claim := range []string{"Finish with", "should now be core-conformant", "already redirects"} {
						layoutLacks(t, out, claim)
					}
				}
			})
		})
	}
}

func TestLinkedEntrypointAStandingDeclarationStaysAndPermitsNothingThroughALink(t *testing.T) {
	// The second declared file is itself a link, so it is no entrypoint read through no link.
	dir := leRepo(t, "later", map[string]string{"docs/handbook.md": leDocument},
		leLink{"team.md", "docs/handbook.md"}, leLink{"CLAUDE.md", "team.md"})
	leDeclare(t, dir, "CLAUDE.md", "team.md")
	before := leTree(t, dir)
	res := leWire(t, dir, false)
	leSame(t, "notices", res.Notices, leLine("CLAUDE.md", "docs/handbook.md"))
	leSame(t, "vendorAdapters", res.Manifest.VendorAdapters, "CLAUDE.md", "team.md")
	wlEqual(t, leTree(t, dir), before, "nothing is written")
}

func TestLinkedEntrypointADocumentThatNamesTheBootProfileIsLeftAndTheLayerIsNoDraft(t *testing.T) {
	leRuns(t, func(t *testing.T, which string) {
		text := "# Handbook\n\nStart at " + leBoot + ".\n"
		dir := leRepo(t, which, map[string]string{"docs/handbook.md": text}, leLink{"CLAUDE.md", "docs/handbook.md"})
		res := leWire(t, dir, false)
		leSame(t, "notices", res.Notices, leLine("CLAUDE.md", "docs/handbook.md"))
		leSame(t, "left", res.LeftLinked, "CLAUDE.md")
		leDraft(t, res, false)
		wlEqual(t, wlRead(t, dir, "docs/handbook.md"), text, "the document")
		leErrorsAre(t, dir)
		closing := EnteringAdopted(res)
		layoutLacks(t, closing, "not yet core-conformant")
		layoutLacks(t, closing, "NOT yet")
		if which == "later" {
			wlEqual(t, closing, leDone, "the closing text")
		}
	})
}

func TestLinkedEntrypointADocumentThatIsAlreadyTheRedirectIsLeftWithNoLine(t *testing.T) {
	leRuns(t, func(t *testing.T, which string) {
		for _, text := range []string{detect.AdapterContent(leBoot), detect.ShortAdapterContent(leBoot)} {
			for _, dryRun := range []bool{true, false} {
				dir := leRepo(t, which, map[string]string{"team/pointer.md": text}, leLink{"CLAUDE.md", "team/pointer.md"})
				before := leTree(t, dir)
				res := leWire(t, dir, dryRun)
				leSame(t, "notices", res.Notices)
				leSame(t, "wired", res.Wired)
				leSame(t, "left", res.LeftLinked)
				leDraft(t, res, false)
				leSame(t, "vendorAdapters", res.Manifest.VendorAdapters)
				for _, entry := range res.Plan {
					if entry.Status == writeplan.Overwrite {
						t.Fatalf("a conversion is planned: %+v", entry)
					}
				}
				leSame(t, "archives", leArchives(t, dir))
				now := leTree(t, dir)
				leHolds(t, now, before)
				if dryRun || which == "later" {
					wlEqual(t, now, before, "nothing is written")
				}
				if which == "later" {
					wlEqual(t, EnteringAdopted(res), leDone, "the closing text")
				}
				if !dryRun {
					leErrorsAre(t, dir)
				}
			}
		}
	})
}

func TestLinkedEntrypointWithoutWireAdaptersTheAdoptingRunSaysNothingOfTheLink(t *testing.T) {
	dir := leRepo(t, "adopting", map[string]string{"docs/handbook.md": leDocument}, leLink{"CLAUDE.md", "docs/handbook.md"})
	res := wlAdopt(t, AdoptOptions{Dir: dir, Yes: true})
	leSame(t, "notices", res.Notices)
	leSame(t, "left", res.LeftLinked)
	leDraft(t, res, true)
	closing := EnteringAdopted(res)
	layoutHolds(t, closing, "Migrated CLAUDE.md into docs/governance/ (originals untouched); refine")
	layoutHolds(t, closing, "Finish with:\n\n   leji adopt --wire-adapters   #")
	if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true}); err == nil || !strings.Contains(err.Error(), "leji.json already exists here") {
		t.Fatalf("a later plain adopt: %v", err)
	}
	leSame(t, "notices", leWire(t, dir, false).Notices, leLine("CLAUDE.md", "docs/handbook.md"))
	wlEqual(t, wlRead(t, dir, "docs/handbook.md"), leDocument, "the document")
}

// --- a link to another entrypoint is converted ---

func TestLinkedEntrypointToAKnownEntrypointIsConverted(t *testing.T) {
	leRuns(t, func(t *testing.T, which string) {
		for _, text := range []string{"Ask before a deploy.\n", detect.ShortAdapterContent(leBoot), ""} {
			for _, links := range [][]leLink{
				{{"CLAUDE.md", "AGENTS.md"}},
				{{"hop.md", "AGENTS.md"}, {"CLAUDE.md", "hop.md"}},
			} {
				for _, dryRun := range []bool{true, false} {
					dir := leRepo(t, which, map[string]string{"AGENTS.md": text}, links...)
					res := leWire(t, dir, dryRun)
					leSame(t, "wired", res.Wired, "CLAUDE.md", "AGENTS.md")
					leSame(t, "notices", res.Notices)
					leSame(t, "left", res.LeftLinked)
					leDraft(t, res, false)
					leSame(t, "vendorAdapters", res.Manifest.VendorAdapters, "CLAUDE.md", "AGENTS.md")
					leLinkIs(t, dir, "CLAUDE.md", links[len(links)-1].target)
					if dryRun {
						wlEqual(t, wlRead(t, dir, "AGENTS.md"), text, "the entrypoint")
						continue
					}
					wlEqual(t, wlRead(t, dir, "AGENTS.md"), detect.AdapterContent(leBoot), "the entrypoint")
					want := 0
					if strings.HasPrefix(text, "Ask") {
						want = 2
					}
					wlEqual(t, len(leArchives(t, dir)), want, "archives")
					leErrorsAre(t, dir)
				}
			}
		}
	})
}

func TestLinkedEntrypointToADeclaredFileIsConverted(t *testing.T) {
	for _, c := range []struct{ declared, dryRun bool }{{true, true}, {true, false}, {false, true}, {false, false}} {
		declared := c.declared
		dir := leRepo(t, "later", map[string]string{"team/agents.md": "Ask first.\n"}, leLink{"CLAUDE.md", "team/agents.md"})
		if declared {
			leDeclare(t, dir, "team/agents.md")
		}
		before := leTree(t, dir)
		res := leWire(t, dir, c.dryRun)
		if c.dryRun {
			wlEqual(t, leTree(t, dir), before, "nothing is written")
			if declared {
				leSame(t, "wired", res.Wired, "CLAUDE.md")
				leSame(t, "notices", res.Notices)
				leSame(t, "vendorAdapters", res.Manifest.VendorAdapters, "team/agents.md", "CLAUDE.md")
			} else {
				leSame(t, "wired", res.Wired)
				leSame(t, "notices", res.Notices, leLine("CLAUDE.md", "team/agents.md"))
				leSame(t, "vendorAdapters", res.Manifest.VendorAdapters)
			}
			continue
		}
		if declared {
			leSame(t, "wired", res.Wired, "CLAUDE.md")
			leSame(t, "notices", res.Notices)
			wlEqual(t, wlRead(t, dir, "team/agents.md"), detect.AdapterContent(leBoot), "the entrypoint")
			leSame(t, "vendorAdapters", wlLoad(t, dir).VendorAdapters, "team/agents.md", "CLAUDE.md")
			leErrorsAre(t, dir)
			continue
		}
		leSame(t, "wired", res.Wired)
		leSame(t, "notices", res.Notices, leLine("CLAUDE.md", "team/agents.md"))
		wlEqual(t, wlRead(t, dir, "team/agents.md"), "Ask first.\n", "the document")
		leSame(t, "vendorAdapters", wlLoad(t, dir).VendorAdapters)
		leErrorsAre(t, dir, "CLAUDE.md")
	}
}

func TestLinkedEntrypointADeclaredFileThatCannotBeReadPermitsNothing(t *testing.T) {
	if runtime.GOOS == "windows" || os.Getuid() == 0 {
		t.Skip("this account reads any file")
	}
	dir := leRepo(t, "later", map[string]string{"docs/handbook.md": leDocument, "team/agents.md": ""}, leLink{"CLAUDE.md", "docs/handbook.md"})
	leDeclare(t, dir, "team/agents.md")
	if err := os.Chmod(filepath.Join(dir, "team", "agents.md"), 0); err != nil {
		t.Fatal(err)
	}
	leSame(t, "notices", leWire(t, dir, false).Notices, leLine("CLAUDE.md", "docs/handbook.md"))
	wlEqual(t, wlRead(t, dir, "docs/handbook.md"), leDocument, "the document")
}

func TestLinkedEntrypointADeclaredPathWithANullCharacterPermitsNothing(t *testing.T) {
	dir := leRepo(t, "later", map[string]string{"docs/handbook.md": leDocument}, leLink{"CLAUDE.md", "docs/handbook.md"})
	leDeclare(t, dir, "team\x00/agents.md")
	leSame(t, "notices", leWire(t, dir, false).Notices, leLine("CLAUDE.md", "docs/handbook.md"))
	wlEqual(t, wlRead(t, dir, "docs/handbook.md"), leDocument, "the document")
}

// leWireAsManifestChanges wires dir with leji.json holding then, or gone where that is
// empty, from right after its first load on, so the verified read that follows finds that.
func leWireAsManifestChanges(t *testing.T, dir, then string, dryRun bool) (AdoptResult, error) {
	t.Helper()
	defer func() { loadWiredLayer = manifest.LoadManifest }()
	changed := false
	loadWiredLayer = func(root string) manifest.Load {
		loaded := manifest.LoadManifest(root)
		changed = true
		if then != "" {
			wlPut(t, dir, "leji.json", then)
		} else if err := os.Remove(filepath.Join(dir, "leji.json")); err != nil {
			t.Error(err)
		}
		return loaded
	}
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: dryRun})
	if !changed {
		t.Fatal("the manifest did not change")
	}
	return res, err
}

func TestLinkedEntrypointOnlyTheVerifiedReadOfTheManifestSaysWhatIsDeclared(t *testing.T) {
	for _, verified := range []bool{true, false} {
		for _, dryRun := range []bool{true, false} {
			dir := leRepo(t, "later", map[string]string{"team/agents.md": leDocument}, leLink{"CLAUDE.md", "team/agents.md"})
			first := wlRead(t, dir, "leji.json")
			then := wlWithList(first, "team/agents.md")
			if !verified {
				first, then = then, first
			}
			wlPut(t, dir, "leji.json", first)
			res, err := leWireAsManifestChanges(t, dir, then, dryRun)
			if err != nil {
				t.Fatal(err)
			}
			document := leDocument
			// The returned manifest is the file's, or under --dry-run what the file would hold.
			if verified {
				leSame(t, "wired", res.Wired, "CLAUDE.md")
				leSame(t, "notices", res.Notices)
				leSame(t, "vendorAdapters", res.Manifest.VendorAdapters, "team/agents.md", "CLAUDE.md")
				if !dryRun {
					document = detect.AdapterContent(leBoot)
				}
			} else {
				leSame(t, "wired", res.Wired)
				leSame(t, "notices", res.Notices, leLine("CLAUDE.md", "team/agents.md"))
				leSame(t, "vendorAdapters", res.Manifest.VendorAdapters)
			}
			wlEqual(t, wlRead(t, dir, "team/agents.md"), document, "the file the link leads to")
			if dryRun {
				wlEqual(t, wlRead(t, dir, "leji.json"), then, "leji.json")
			} else {
				wlEqual(t, res.Manifest, wlLoad(t, dir), "the returned manifest")
			}
		}
	}
}

func TestLinkedEntrypointAManifestTheVerifiedReadFindsInvalidEndsTheRun(t *testing.T) {
	list := func(from, to string) func(string) string {
		return func(text string) string {
			return strings.Replace(wlWithList(text, "docs/handbook.md"), from, to, 1)
		}
	}
	for _, c := range []struct {
		name string
		edit func(string) string
	}{
		{"a declaration that is no relative path", list(`"docs/handbook.md"`, `"/docs/handbook.md"`)},
		{"a key in another letter case", list(`"vendorAdapters"`, `"VendorAdapters"`)},
		{"a declaration that is no list", list("[\n    \"docs/handbook.md\"\n  ]", `"docs/handbook.md"`)},
		{"a spec line this SDK does not read", func(text string) string {
			at := strings.Index(text, `"leji": "`) + len(`"leji": "`)
			return text[:at] + "99.0" + text[at+strings.Index(text[at:], `"`):]
		}},
		{"a text that is not JSON", func(text string) string { return text + "," }},
	} {
		t.Run(c.name, func(t *testing.T) {
			for _, links := range [][]leLink{{{"CLAUDE.md", "docs/handbook.md"}}, nil} {
				for _, dryRun := range []bool{true, false} {
					dir := leRepo(t, "later", map[string]string{"docs/handbook.md": leDocument}, links...)
					was := wlRead(t, dir, "leji.json")
					then := c.edit(was)
					if then == was {
						t.Fatal("the manifest was not edited")
					}
					want := leTree(t, dir)
					want["leji.json"] = then
					_, err := leWireAsManifestChanges(t, dir, then, dryRun)
					if err == nil || err.Error() != "leji.json is not a readable layer manifest; run `leji validate` for detail" {
						t.Fatalf("got %v", err)
					}
					wlEqual(t, leTree(t, dir), want, "nothing is written")
				}
			}
		})
	}
}

func TestLinkedEntrypointAManifestGoneByTheVerifiedReadEndsTheRun(t *testing.T) {
	linked := []leLink{{"CLAUDE.md", "docs/handbook.md"}}
	for _, c := range []struct {
		name  string
		files map[string]string
		links []leLink
	}{
		{"nothing to write", nil, nil},
		{"a document that is already the redirect", map[string]string{"docs/handbook.md": detect.AdapterContent(leBoot)}, linked},
		{"one to leave", map[string]string{"docs/handbook.md": leDocument}, linked},
		{"one to convert", map[string]string{"CLAUDE.md": "Ask before a deploy.\n"}, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			for _, dryRun := range []bool{true, false} {
				dir := leRepo(t, "later", c.files, c.links...)
				rest := leTree(t, dir)
				delete(rest, "leji.json")
				_, err := leWireAsManifestChanges(t, dir, "", dryRun)
				if want := `refusing to write through a symlink that escapes the target: "leji.json"`; err == nil || err.Error() != want {
					t.Fatalf("got %v, want %q", err, want)
				}
				wlEqual(t, leTree(t, dir), rest, "nothing is written")
			}
		})
	}
}

// The index step takes leji.json from no later load: a run that need not edit leji.json
// leaves standing what another program writes there after the verified read, and that text
// names another place for the index.
func TestLinkedEntrypointTheIndexFollowsTheVerifiedManifest(t *testing.T) {
	dir := leRepo(t, "later", map[string]string{"CLAUDE.md": "Ask before a deploy.\n"})
	leWire(t, dir, false)
	wlPut(t, dir, "CLAUDE.md", "Ask twice before a deploy.\n")
	const elsewhere = "docs/elsewhere.json"
	later := strings.Replace(wlRead(t, dir, "leji.json"), "{", "{\n  \"machine\": {\n    \"indexPath\": \""+elsewhere+"\"\n  },", 1)
	// The lookup of the archive's name comes after the verified read and before any write.
	original, changed := lstatName, false
	defer func() { lstatName = original }()
	lstatName = func(name string) (os.FileInfo, error) {
		if !changed && strings.Contains(filepath.Base(name), "imported-claude") {
			changed = true
			wlPut(t, dir, "leji.json", later)
		}
		return original(name)
	}
	res := leWire(t, dir, false)
	if !changed {
		t.Fatal("the manifest did not change")
	}
	wlEqual(t, wlRead(t, dir, "leji.json"), later, "leji.json, which the run need not edit")
	wlEqual(t, manifest.EffectiveIndexPath(wlLoad(t, dir)), elsewhere, "the place leji.json now names")
	leSame(t, "written", res.Written, "CLAUDE.md", "docs/context-index.json", "docs/governance/imported-claude-2.md")
	if _, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(elsewhere))); !os.IsNotExist(err) {
		t.Fatalf("the index was written by another load of leji.json: %v", err)
	}
}

func TestLinkedEntrypointTheContextRootAndTheBootProfileComeFromTheVerifiedRead(t *testing.T) {
	for _, dryRun := range []bool{true, false} {
		dir := leRepo(t, "later", map[string]string{"CLAUDE.md": "Ask before a deploy.\n"})
		then := wlRead(t, dir, "leji.json")
		first := strings.Replace(then, `"rootPath": "docs/"`, `"rootPath": "old/"`, 1)
		first = strings.Replace(first, `"bootProfilePath": "`+leBoot+`"`, `"bootProfilePath": "old/boot.md"`, 1)
		wlPut(t, dir, "leji.json", first)
		wlEqual(t, wlLoad(t, dir).RootPath+wlLoad(t, dir).BootProfilePath, "old/old/boot.md", "the first text")
		res, err := leWireAsManifestChanges(t, dir, then, dryRun)
		if err != nil {
			t.Fatal(err)
		}
		leSame(t, "paths", []string{res.DetectedRoot, res.Manifest.RootPath, res.Manifest.BootProfilePath}, "docs/", "docs/", leBoot)
		var planned []string
		for _, e := range res.Plan {
			planned = append(planned, e.Rel)
			if strings.HasPrefix(e.Rel, "old/") {
				t.Fatalf("the plan names %s", e.Rel)
			}
		}
		if !slices.Contains(planned, "docs/governance/imported-claude.md") {
			t.Fatalf("the plan: %q", planned)
		}
		if dryRun {
			continue
		}
		wlEqual(t, wlRead(t, dir, "CLAUDE.md"), detect.AdapterContent(leBoot), "the entrypoint")
		wlEqual(t, res.Manifest, wlLoad(t, dir), "the returned manifest")
		leErrorsAre(t, dir)
	}
}

func TestLinkedEntrypointAnArchiveFolderThatCannotBeReadIsNamedBeforeAnUneditableManifest(t *testing.T) {
	if runtime.GOOS == "windows" || os.Getuid() == 0 {
		t.Skip("this account reads any folder")
	}
	dir := leRepo(t, "later", map[string]string{"CLAUDE.md": "Ask before a deploy.\n", "docs/governance/kept.md": "# Kept\n"})
	wlPut(t, dir, "leji.json", strings.Replace(wlRead(t, dir, "leji.json"), "{", "{\n  \"rootPath\": \"docs/\",", 1))
	before := leTree(t, dir)
	folder := filepath.Join(dir, "docs", "governance")
	for _, dryRun := range []bool{true, false} {
		if err := os.Chmod(folder, 0); err != nil {
			t.Fatal(err)
		}
		_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: dryRun})
		if cerr := os.Chmod(folder, 0o755); cerr != nil {
			t.Fatal(cerr)
		}
		if !errors.Is(err, fs.ErrPermission) {
			t.Fatalf("got %v", err)
		}
		wlEqual(t, leTree(t, dir), before, "nothing is written")
	}
}

func TestLinkedEntrypointAManifestThatCannotBeEditedEndsTheRunWhereOneConvertsOrIsLeft(t *testing.T) {
	for _, c := range []struct {
		text              string
		declared, refused bool
	}{
		{leDocument, false, true},
		{detect.ShortAdapterContent(leBoot), true, true},
		{detect.ShortAdapterContent(leBoot), false, false},
		{detect.AdapterContent(leBoot), true, false},
	} {
		for _, dryRun := range []bool{true, false} {
			dir := leRepo(t, "later", map[string]string{"team/agents.md": c.text}, leLink{"CLAUDE.md", "team/agents.md"})
			if c.declared {
				leDeclare(t, dir, "team/agents.md")
			}
			wlPut(t, dir, "leji.json", strings.Replace(wlRead(t, dir, "leji.json"), "{", "{\n  \"rootPath\": \"docs/\",", 1))
			before := leTree(t, dir)
			res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: dryRun})
			if c.refused {
				want := `leji.json: the key "rootPath" appears more than once in the manifest root, so the manifest cannot be edited in place to record this run; nothing was written`
				if err == nil || err.Error() != want {
					t.Fatalf("got %v, want %q", err, want)
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				leSame(t, "notices", res.Notices)
				leSame(t, "wired", res.Wired)
				leSame(t, "left", res.LeftLinked)
				wlEqual(t, EnteringAdopted(res), leDone, "the closing text")
			}
			wlEqual(t, leTree(t, dir), before, "nothing is written")
		}
	}
}

// --- one run that leaves one and converts another ---

func TestLinkedEntrypointARunThatAlsoConvertsAPlainOneSaysOfEachWhatItDid(t *testing.T) {
	leRuns(t, func(t *testing.T, which string) {
		dir := leRepo(t, which, map[string]string{"docs/handbook.md": leDocument, "GEMINI.md": "Ask before a deploy.\n"},
			leLink{"CLAUDE.md", "docs/handbook.md"})
		res := leWire(t, dir, false)
		leSame(t, "wired", res.Wired, "GEMINI.md")
		leSame(t, "left", res.LeftLinked, "CLAUDE.md")
		leDraft(t, res, true)
		leSame(t, "notices", res.Notices, leLine("CLAUDE.md", "docs/handbook.md"))
		wlEqual(t, wlRead(t, dir, "docs/handbook.md"), leDocument, "the document")
		leLinkIs(t, dir, "CLAUDE.md", "docs/handbook.md")
		wlEqual(t, wlRead(t, dir, "GEMINI.md"), detect.AdapterContent(leBoot), "the entrypoint")
		leSame(t, "vendorAdapters", wlLoad(t, dir).VendorAdapters, "GEMINI.md")
		leErrorsAre(t, dir, "CLAUDE.md")
		closing := EnteringAdopted(res)
		if which == "later" {
			leSame(t, "archives", leArchives(t, dir), "imported-gemini.md")
			if !strings.HasPrefix(closing, "Wired GEMINI.md to redirect to "+leBoot+".\n") || !strings.HasSuffix(closing, "\n\n"+leNotYet("CLAUDE.md")) {
				t.Fatalf("the closing text:\n%s", closing)
			}
			layoutLacks(t, closing, "should now be core-conformant")
			return
		}
		leSame(t, "archives", leArchives(t, dir), "imported-claude.md", "imported-gemini.md")
		if !strings.HasSuffix(closing, "\n\nMigrated CLAUDE.md, GEMINI.md into docs/governance/ (originals untouched: CLAUDE.md); refine into the right categories.\n\n"+
			"This is an adoption draft: NOT yet core-conformant, because an existing vendor entrypoint\n"+
			"does not redirect to the boot profile (the spec requires it).\n"+leNotYet("CLAUDE.md")) {
			t.Fatalf("the closing text:\n%s", closing)
		}
	})
}

func TestLinkedEntrypointARunThatConvertsEveryOriginalSaysNoneIsUntouched(t *testing.T) {
	res := leWire(t, leRepo(t, "adopting", map[string]string{"CLAUDE.md": "Ask before a deploy.\n"}), false)
	if closing := EnteringAdopted(res); !strings.HasSuffix(closing, "\n\nMigrated CLAUDE.md into docs/governance/; refine into the right categories.") {
		t.Fatalf("the closing text:\n%s", closing)
	}
}

func TestLinkedEntrypointTheJSONDocumentCarriesNothingOfTheEntrypointLeft(t *testing.T) {
	cli := layoutCLI(t)
	keys := func(t *testing.T, dir string) []string {
		code, out, errOut := cli("adopt", "--dir", dir, "--yes", "--wire-adapters", "--json")
		if code != 0 {
			t.Fatalf("exit %d: %s", code, errOut)
		}
		layoutLacks(t, out+errOut, "leads through a link")
		layoutLacks(t, out+errOut, "not yet core-conformant")
		var document map[string]json.RawMessage
		if err := json.Unmarshal([]byte(out), &document); err != nil {
			t.Fatal(err)
		}
		var names []string
		for name := range document {
			names = append(names, name)
		}
		slices.Sort(names)
		return names
	}
	leRuns(t, func(t *testing.T, which string) {
		dir := leRepo(t, which, map[string]string{"docs/handbook.md": leDocument}, leLink{"CLAUDE.md", "docs/handbook.md"})
		leSame(t, "keys", keys(t, dir), keys(t, t.TempDir())...)
	})
}

// --- the context index and a document in one file ---

const (
	leIndex    = "docs/context-index.json"
	leHandbook = "docs/handbook.md"
)

// leOverADocument is the refusal where document, which rel leads to (CLAUDE.md where none is
// given), is at the index.
func leOverADocument(document string, rel ...string) string {
	rel = append(rel, "CLAUDE.md")
	return "wiring writes the context index to \"" + leIndex + "\", and the file there is \"" + document + "\", " +
		"the document \"" + rel[0] + "\" leads to through a link; " +
		"give the index or the document a file of its own and run again; nothing was written"
}

func leCannotTell(document string) string {
	return "wiring writes the context index to \"" + leIndex + "\", and leji could not tell whether the file there is \"" + document + "\", " +
		"the document \"CLAUDE.md\" leads to through a link; " +
		"check that both can be read and run again; nothing was written"
}

// lePlain is files, and an entrypoint to convert beside the one that is left.
func lePlain(files map[string]string) map[string]string {
	out := map[string]string{"GEMINI.md": "Ask before a deploy.\n"}
	for rel, text := range files {
		out[rel] = text
	}
	return out
}

// leHoldsTheIndex checks that the file at rel is the index a run generated after it
// archived GEMINI.md.
func leHoldsTheIndex(t *testing.T, dir, rel string) {
	t.Helper()
	var index struct {
		Generator any
		Entries   []struct{ Path string }
	}
	if err := json.Unmarshal([]byte(wlRead(t, dir, rel)), &index); err != nil {
		t.Fatalf("%s: %v", rel, err)
	}
	for _, entry := range index.Entries {
		if entry.Path == "docs/governance/imported-gemini.md" && index.Generator != nil {
			return
		}
	}
	t.Fatalf("%s holds no index of this run: %+v", rel, index)
}

func leStops(t *testing.T, dir, document string, dryRun bool) {
	t.Helper()
	_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: dryRun})
	if err == nil || err.Error() != leOverADocument(document) {
		t.Fatalf("got %v, want %q", err, leOverADocument(document))
	}
}

// leStopsBeforeItWrites checks that the run in dir, and its preview, stops with the one
// sentence and writes nothing.
func leStopsBeforeItWrites(t *testing.T, cli func(args ...string) (int, string, string), dir, document string) {
	t.Helper()
	before := leTree(t, dir)
	for _, dryRun := range []bool{true, false} {
		leStops(t, dir, document, dryRun)
		wlEqual(t, leTree(t, dir), before, "nothing is written")
		args := []string{"adopt", "--dir", dir, "--yes", "--wire-adapters"}
		if dryRun {
			args = append(args, "--dry-run")
		}
		code, out, errOut := cli(args...)
		wlEqual(t, code, 2, "the exit code")
		wlEqual(t, out, "", "standard output")
		wlEqual(t, errOut, "leji: "+leOverADocument(document)+"\n", "standard error")
		wlEqual(t, leTree(t, dir), before, "nothing is written")
	}
}

func TestLinkedEntrypointTheIndexWouldReplaceADocumentSoTheRunStops(t *testing.T) {
	cli := layoutCLI(t)
	changelog := "{\n  \"schemaVersion\": \"1.0\",\n  \"entries\": [\n    {\n      \"id\": \"one\",\n      \"date\": \"2026-01-01\",\n" +
		"      \"type\": \"added\",\n      \"summary\": \"Our first entry.\",\n      \"paths\": [\n        \"docs/handbook.md\"\n      ]\n    }\n  ]\n}\n"
	for _, c := range []struct {
		what, document, text string
		links                []leLink
	}{
		{"a text document", leHandbook, leDocument, []leLink{{leIndex, "handbook.md"}}},
		{"the context changelog", "docs/context-changelog.json", changelog, []leLink{{leIndex, "context-changelog.json"}}},
		{"a JSON file that holds entries alone", "team.json", "{\"entries\":[],\"notes\":\"Ours.\"}\n", []leLink{{leIndex, "../team.json"}}},
		{"a JSON file that names no generator", "team.json", "{\"generatedAt\":\"2026-01-01\",\"entries\":[]}\n", []leLink{{leIndex, "../team.json"}}},
		{"a JSON file that does not say when it was generated", "team.json", "{\"generator\":\"Ours.\",\"entries\":[]}\n", []leLink{{leIndex, "../team.json"}}},
		{
			"a file of the same members that is not UTF-8", "team.json",
			"{\"generator\":\"Ours.\",\"generatedAt\":\"2026-01-01\",\"entries\":[],\"notes\":\"caf\xe9\"}\n",
			[]leLink{{leIndex, "../team.json"}},
		},
		{"a document at the end of two links", leHandbook, leDocument, []leLink{{"docs/hop.json", "handbook.md"}, {leIndex, "hop.json"}}},
		{"a document at the index's own path", leIndex, leDocument, nil},
	} {
		t.Run(c.what, func(t *testing.T) {
			dir := leRepo(t, "later", lePlain(map[string]string{c.document: c.text}), append(c.links, leLink{"CLAUDE.md", c.document})...)
			leStopsBeforeItWrites(t, cli, dir, c.document)
		})
	}
	t.Run("a document whose name is spelled another way", func(t *testing.T) {
		composed, decomposed := "r\u00e9sum\u00e9.md", "re\u0301sume\u0301.md"
		document := "docs/" + composed
		dir := leRepo(t, "later", lePlain(map[string]string{document: leDocument}), leLink{leIndex, decomposed}, leLink{"CLAUDE.md", document})
		if _, err := os.Lstat(filepath.Join(dir, "docs", decomposed)); err != nil {
			t.Skip("this disk keeps the two spellings apart")
		}
		leStopsBeforeItWrites(t, cli, dir, document)
	})
	t.Run("a document by a hard link", func(t *testing.T) {
		dir := leRepo(t, "later", lePlain(map[string]string{leHandbook: leDocument}), leLink{"CLAUDE.md", leHandbook})
		if err := os.Remove(filepath.Join(dir, leIndex)); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(filepath.Join(dir, leHandbook), filepath.Join(dir, leIndex)); err != nil {
			t.Skip("this platform cannot make the link")
		}
		leStopsBeforeItWrites(t, cli, dir, leHandbook)
	})
}

// leFailsOnce makes the next lookup of abs in this package fail, of its file numbers where
// numbers, else of its place, and reports whether it was made. The lookups are put back.
func leFailsOnce(t *testing.T, abs string, numbers bool) func() bool {
	t.Helper()
	failed := false
	back := func() { lstatName, placeRoot = os.Lstat, fsx.PlacedUnderRoot }
	t.Cleanup(back)
	if numbers {
		lstatName = func(name string) (os.FileInfo, error) {
			if name == abs && !failed {
				failed = true
				return nil, &os.PathError{Op: "lstat", Path: name, Err: syscall.EIO}
			}
			return os.Lstat(name)
		}
	} else {
		placeRoot = func(root, at string) fsx.Placement {
			if at == abs && !failed {
				failed = true
				return fsx.Placement{Outcome: fsx.PlacedUnsettled}
			}
			return fsx.PlacedUnderRoot(root, at)
		}
	}
	return func() bool { back(); return failed }
}

func TestLinkedEntrypointAFailedLookupLeavesTheFileAtTheIndexOpenSoTheRunStops(t *testing.T) {
	const other = "docs/other.md"
	files := lePlain(map[string]string{leHandbook: leDocument, other: "Other.\n"})
	for _, c := range []struct {
		what, rel string
		numbers   bool
		links     []leLink
		want      string
	}{
		{"the place, the index at the document", leIndex, false, []leLink{{leIndex, "handbook.md"}}, leCannotTell(leHandbook)},
		{"the place, the index at another file", leIndex, false, []leLink{{leIndex, "other.md"}}, leCannotTell(leHandbook)},
		{"the document's file numbers, the index at the document", leHandbook, true, []leLink{{leIndex, "handbook.md"}}, leCannotTell(leHandbook)},
		{"the document's file numbers, the index at another file", leHandbook, true, []leLink{{leIndex, "other.md"}}, leCannotTell(leHandbook)},
		{
			"another document is shown to be at the index", leHandbook, true,
			[]leLink{{leIndex, "other.md"}, {leCopilot, "../docs/other.md"}}, leOverADocument(other, leCopilot),
		},
	} {
		t.Run(c.what, func(t *testing.T) {
			dir := leRepo(t, "later", files, append(c.links, leLink{"CLAUDE.md", leHandbook})...)
			real, err := filepath.EvalSymlinks(dir)
			if err != nil {
				t.Fatal(err)
			}
			before := leTree(t, dir)
			for _, dryRun := range []bool{true, false} {
				failed := leFailsOnce(t, filepath.Join(real, filepath.FromSlash(c.rel)), c.numbers)
				_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true, DryRun: dryRun})
				if !failed() {
					t.Fatal("the lookup that fails is not made")
				}
				if err == nil || err.Error() != c.want {
					t.Fatalf("got %v, want %q", err, c.want)
				}
				wlEqual(t, leTree(t, dir), before, "nothing is written")
			}
		})
	}
}

func TestLinkedEntrypointAnIndexPathThroughAClosedFolderStopsOnlyWhereADocumentCouldBeThere(t *testing.T) {
	cli := layoutCLI(t)
	for _, linked := range []bool{true, false} {
		links := []leLink{{leIndex, "../closed/index.json"}}
		if linked {
			links = append(links, leLink{"CLAUDE.md", leHandbook})
		}
		dir := leRepo(t, "later", lePlain(map[string]string{leHandbook: leDocument, "closed/index.json": "Ours.\n"}), links...)
		closed := filepath.Join(dir, "closed")
		mode := func(mode os.FileMode) {
			if err := os.Chmod(closed, mode); err != nil {
				t.Fatal(err)
			}
		}
		t.Cleanup(func() { _ = os.Chmod(closed, 0o755) })
		before := leTree(t, dir)
		for _, dryRun := range []bool{true, false} {
			mode(0)
			if _, err := os.Lstat(filepath.Join(closed, "index.json")); err == nil {
				t.Skip("this user or platform looks through a closed folder")
			}
			if linked {
				args := []string{"adopt", "--dir", dir, "--yes", "--wire-adapters"}
				if dryRun {
					args = append(args, "--dry-run")
				}
				code, out, errOut := cli(args...)
				wlEqual(t, []any{code, out, errOut}, []any{2, "", "leji: " + leCannotTell(leHandbook) + "\n"}, "the command")
			} else {
				res := leWire(t, dir, dryRun)
				leSame(t, "notices", res.Notices)
				leSame(t, "wired", res.Wired, "GEMINI.md")
			}
			mode(0o755)
			if linked || dryRun {
				wlEqual(t, leTree(t, dir), before, "nothing is written")
			}
		}
		if !linked {
			wlEqual(t, wlRead(t, dir, "GEMINI.md"), detect.AdapterContent(leBoot), "the entrypoint")
		}
		wlEqual(t, wlRead(t, dir, "closed/index.json"), "Ours.\n", "the file in the closed folder")
	}
}

func TestLinkedEntrypointAnIndexPathThatIsRefusedOrLeadsToNothingEndsNoRun(t *testing.T) {
	for _, c := range []struct{ what, target, declared string }{
		{"through a missing folder and ..", "nosuch/../other.md", ""},
		{"a loop", "context-index.json", ""},
		{"out of the repository", "../../outside.json", ""},
		{"below a file", "other.md/index.json", ""},
		{"a name longer than a disk takes", "", "docs/" + strings.Repeat("n", 300) + ".json"},
		{"a null character", "", "docs/a\x00b.json"},
	} {
		t.Run(c.what, func(t *testing.T) {
			dir := leRepo(t, "later", map[string]string{"GEMINI.md": "", leHandbook: leDocument, "docs/other.md": "Other.\n"}, leLink{"CLAUDE.md", leHandbook})
			if err := os.Remove(filepath.Join(dir, leIndex)); err != nil {
				t.Fatal(err)
			}
			if c.target != "" {
				layoutLink(t, filepath.FromSlash(c.target), filepath.Join(dir, leIndex), false)
			} else {
				var held map[string]any
				if err := json.Unmarshal([]byte(wlRead(t, dir, "leji.json")), &held); err != nil {
					t.Fatal(err)
				}
				machine, _ := held["machine"].(map[string]any)
				if machine == nil {
					machine = map[string]any{}
				}
				machine["indexPath"] = c.declared
				held["machine"] = machine
				text, err := json.MarshalIndent(held, "", "  ")
				if err != nil {
					t.Fatal(err)
				}
				mustWrite(t, filepath.Join(dir, "leji.json"), string(text)+"\n")
			}
			before := leTree(t, dir)
			leSame(t, "wired", leWire(t, dir, true).Wired, "GEMINI.md")
			wlEqual(t, leTree(t, dir), before, "nothing is written")
			res := leWire(t, dir, false)
			leSame(t, "notices", res.Notices, leLine("CLAUDE.md", leHandbook))
			leSame(t, "wired", res.Wired, "GEMINI.md")
			wlEqual(t, wlRead(t, dir, leHandbook), leDocument, "the document")
		})
	}
}

func TestLinkedEntrypointWhereTheIndexWouldReplaceNoDocumentTheRunGoesOn(t *testing.T) {
	old := "{\"generator\":\"an earlier one\",\"generatedAt\":\"2026-01-01T00:00:00Z\",\"entries\":[]}\n"
	for _, c := range []struct {
		what  string
		files map[string]string
		links []leLink
		// The entrypoint's document where a line names it, and where the index is after the run.
		document, index string
	}{
		{"a current index", nil, []leLink{{"CLAUDE.md", leIndex}}, leIndex, leIndex},
		{
			"a stale index", map[string]string{"shared/index.json": old},
			[]leLink{{leIndex, "../shared/index.json"}, {"CLAUDE.md", "shared/index.json"}},
			"shared/index.json", "shared/index.json",
		},
		{
			"an index that is a link to another file", map[string]string{leHandbook: leDocument, "docs/other.md": "Other.\n"},
			[]leLink{{leIndex, "other.md"}, {"CLAUDE.md", leHandbook}},
			leHandbook, "docs/other.md",
		},
		{
			"a document that is already the redirect", map[string]string{"team/pointer.md": detect.AdapterContent(leBoot)},
			[]leLink{{leIndex, "../team/pointer.md"}, {"CLAUDE.md", "team/pointer.md"}},
			"", "team/pointer.md",
		},
	} {
		t.Run(c.what, func(t *testing.T) {
			dir := leRepo(t, "later", lePlain(c.files), c.links...)
			before := leTree(t, dir)
			var lines []string
			if c.document != "" {
				lines = append(lines, leLine("CLAUDE.md", c.document))
			}
			leSame(t, "notices", leWire(t, dir, true).Notices, lines...)
			wlEqual(t, leTree(t, dir), before, "nothing is written")
			res := leWire(t, dir, false)
			leSame(t, "notices", res.Notices, lines...)
			leSame(t, "wired", res.Wired, "GEMINI.md")
			wlEqual(t, wlRead(t, dir, "GEMINI.md"), detect.AdapterContent(leBoot), "the entrypoint")
			leHoldsTheIndex(t, dir, c.index)
			for _, l := range c.links {
				leLinkIs(t, dir, l.at, l.target)
			}
			if c.document != "" && c.document != c.index {
				wlEqual(t, wlRead(t, dir, c.document), c.files[c.document], "the document")
			}
		})
	}
}

func TestLinkedEntrypointWhereNothingIsToConvertNoIndexIsWritten(t *testing.T) {
	dir := leRepo(t, "later", map[string]string{leHandbook: leDocument}, leLink{leIndex, "handbook.md"}, leLink{"CLAUDE.md", leHandbook})
	before := leTree(t, dir)
	for _, dryRun := range []bool{true, false} {
		res := leWire(t, dir, dryRun)
		leSame(t, "notices", res.Notices, leLine("CLAUDE.md", leHandbook))
		leSame(t, "wired", res.Wired)
		leSame(t, "written", res.Written)
		wlEqual(t, leTree(t, dir), before, "nothing is written")
	}
}

func TestLinkedEntrypointTheIndexOrTheDocumentGivenAFileOfItsOwnTheRunKeepsTheDocument(t *testing.T) {
	keeps := func(t *testing.T, dir, document string) {
		t.Helper()
		res := leWire(t, dir, false)
		leSame(t, "notices", res.Notices, leLine("CLAUDE.md", document))
		leSame(t, "wired", res.Wired, "GEMINI.md")
		wlEqual(t, wlRead(t, dir, document), leDocument, "the document")
		leHoldsTheIndex(t, dir, leIndex)
	}
	t.Run("the index", func(t *testing.T) {
		dir := leRepo(t, "later", lePlain(map[string]string{leHandbook: leDocument}), leLink{leIndex, "handbook.md"}, leLink{"CLAUDE.md", leHandbook})
		leStops(t, dir, leHandbook, false)
		if err := os.Remove(filepath.Join(dir, leIndex)); err != nil {
			t.Fatal(err)
		}
		keeps(t, dir, leHandbook)
	})
	t.Run("the document", func(t *testing.T) {
		dir := leRepo(t, "later", lePlain(map[string]string{leIndex: leDocument}), leLink{"CLAUDE.md", leIndex})
		leStops(t, dir, leIndex, false)
		mustRename(t, filepath.Join(dir, leIndex), filepath.Join(dir, "docs", "ours.md"))
		if err := os.Remove(filepath.Join(dir, "CLAUDE.md")); err != nil {
			t.Fatal(err)
		}
		layoutLink(t, filepath.FromSlash("docs/ours.md"), filepath.Join(dir, "CLAUDE.md"), false)
		keeps(t, dir, "docs/ours.md")
	})
}

// --- the advice ---

func TestLinkedEntrypointFollowingTheLineEndsInAValidLayer(t *testing.T) {
	leRuns(t, func(t *testing.T, which string) {
		for _, c := range []struct{ rel, document, target, at string }{
			{"CLAUDE.md", "docs/handbook.md", "docs/handbook.md", "CLAUDE.md"},
			{leCopilot, "shared/copilot-instructions.md", "shared", ".github"},
		} {
			dir := leRepo(t, which, map[string]string{c.document: leDocument}, leLink{c.at, c.target})
			leWire(t, dir, false)
			if err := os.Remove(filepath.Join(dir, c.at)); err != nil {
				t.Fatal(err)
			}
			mustWrite(t, filepath.Join(dir, filepath.FromSlash(c.rel)), "")
			res := leWire(t, dir, false)
			leSame(t, "wired", res.Wired, c.rel)
			leSame(t, "notices", res.Notices)
			leDraft(t, res, false)
			wlEqual(t, wlRead(t, dir, c.rel), detect.AdapterContent(leBoot), "the entrypoint")
			wlEqual(t, wlRead(t, dir, c.document), leDocument, "the document")
			leErrorsAre(t, dir)
			assertValidates(t, dir)
		}
	})
}

// --- the location changes between the read and the write ---

func TestLinkedEntrypointAConversionIsWrittenOnlyWhereItsOwnTextWasRead(t *testing.T) {
	files := map[string]string{"docs/handbook.md": leDocument, "AGENTS.md": "Agents.\n", "GEMINI.md": "Gemini.\n"}
	leRuns(t, func(t *testing.T, which string) {
		for _, c := range []struct{ first, then string }{
			{"AGENTS.md", "docs/handbook.md"},
			{"AGENTS.md", "GEMINI.md"},
			{"", "docs/handbook.md"},
		} {
			var links []leLink
			if c.first != "" {
				links = append(links, leLink{"CLAUDE.md", c.first})
			}
			dir := leRepo(t, which, files, links...)
			at := filepath.Join(dir, "CLAUDE.md")
			if c.first == "" {
				mustWrite(t, at, "Claude.\n")
			}
			// The lookup of the archive's name comes after every entrypoint was read and
			// before anything is written.
			original, moved := lstatName, false
			lstatName = func(name string) (os.FileInfo, error) {
				if !moved && strings.HasSuffix(name, "imported-claude.md") {
					moved = true
					if err := os.Remove(at); err != nil {
						t.Error(err)
					}
					if err := os.Symlink(filepath.FromSlash(c.then), at); err != nil {
						t.Error(err)
					}
				}
				return original(name)
			}
			_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
			lstatName = original
			if want := `refusing to write through a symlink that escapes the target: "CLAUDE.md"`; err == nil || err.Error() != want {
				t.Fatalf("%q to %q: %v, want %q", c.first, c.then, err, want)
			}
			if !moved {
				t.Fatal("the link did not move")
			}
			leHolds(t, leTree(t, dir), files)
			if !slices.Contains(leArchives(t, dir), "imported-claude.md") {
				t.Fatal("the run did not archive before it stopped")
			}
		}
	})
}

// --- letter case ---

// leTellsCaseApart reports whether dir holds two names that differ by letter case as two
// files.
func leTellsCaseApart(t *testing.T, dir string) bool {
	t.Helper()
	probe := filepath.Join(dir, "case-probe")
	mustWrite(t, probe, "")
	_, err := os.Lstat(filepath.Join(dir, "CASE-PROBE"))
	if rerr := os.Remove(probe); rerr != nil {
		t.Fatal(rerr)
	}
	return os.IsNotExist(err)
}

func TestLinkedEntrypointATeamsAgentsMdIsNotAGENTSMdWhereCaseTellsThemApart(t *testing.T) {
	if !leTellsCaseApart(t, t.TempDir()) {
		t.Skip("this filesystem folds letter case")
	}
	leRuns(t, func(t *testing.T, which string) {
		for _, beside := range []bool{true, false} {
			dir := leRepo(t, which, map[string]string{"agents.md": leDocument}, leLink{"CLAUDE.md", "agents.md"})
			var wired []string
			if beside {
				mustWrite(t, filepath.Join(dir, "AGENTS.md"), "Ask before a deploy.\n")
				wired = []string{"AGENTS.md"}
			} else if err := os.RemoveAll(filepath.Join(dir, "AGENTS.md")); err != nil {
				t.Fatal(err)
			}
			res := leWire(t, dir, false)
			leSame(t, "wired", res.Wired, wired...)
			leSame(t, "notices", res.Notices, leLine("CLAUDE.md", "agents.md"))
			wlEqual(t, wlRead(t, dir, "agents.md"), leDocument, "the document")
			leErrorsAre(t, dir, "CLAUDE.md")
		}
	})
}

func TestLinkedEntrypointStoredInAnotherCaseIsConvertedWhereCaseIsFolded(t *testing.T) {
	if leTellsCaseApart(t, t.TempDir()) {
		t.Skip("this filesystem tells letter case apart")
	}
	for _, linked := range []bool{false, true} {
		leRuns(t, func(t *testing.T, which string) {
			wired := []string{"CLAUDE.md"}
			var links []leLink
			if linked {
				wired = append(wired, "GEMINI.md")
				links = append(links, leLink{"GEMINI.md", "claude.md"})
			}
			dir := leRepo(t, which, map[string]string{"Claude.md": "Ask before a deploy.\n"}, links...)
			res := leWire(t, dir, false)
			leSame(t, "wired", res.Wired, wired...)
			leSame(t, "notices", res.Notices)
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			var stored []string
			for _, entry := range entries {
				if strings.EqualFold(entry.Name(), "CLAUDE.md") {
					stored = append(stored, entry.Name())
				}
			}
			leSame(t, "stored", stored, "Claude.md")
			wlEqual(t, wlRead(t, dir, "Claude.md"), detect.AdapterContent(leBoot), "the entrypoint")
			leErrorsAre(t, dir)
		})
	}
}

// --- Windows ---

func TestLinkedEntrypointAJunctionAtGithubIsALink(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("only Windows has junctions")
	}
	leRuns(t, func(t *testing.T, which string) {
		document := "shared/github/copilot-instructions.md"
		dir := leRepo(t, which, map[string]string{document: leDocument})
		junction := filepath.Join(dir, ".github")
		// The target's real path, its long names included: a junction stores an absolute path.
		real, err := filepath.EvalSymlinks(filepath.Join(dir, "shared", "github"))
		if err != nil {
			t.Fatal(err)
		}
		layoutLink(t, real, junction, true)
		stored, err := os.Readlink(junction)
		if err != nil {
			t.Fatal(err)
		}
		// Printed with whichever check below fails.
		t.Logf("the junction stores %s, and the real path is %s", stored, real)
		wlEqual(t, strings.TrimPrefix(strings.TrimPrefix(stored, `\\?\`), `\??\`), real, "the stored path")
		res := leWire(t, dir, false)
		wlEqual(t, wlRead(t, dir, document), leDocument, "the document")
		leLinkIs(t, dir, ".github", filepath.ToSlash(stored))
		leSame(t, "wired", res.Wired)
		leSame(t, "notices", res.Notices, leLine(leCopilot, document))
		leSame(t, "left", res.LeftLinked, leCopilot)
		leDraft(t, res, true)
		leErrorsAre(t, dir, leCopilot)
	})
}

func TestLinkedEntrypointAgentsMdAloneInACaseSensitiveWindowsFolder(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("only Windows sets letter case by folder")
	}
	for _, c := range []struct {
		which  string
		dryRun bool
	}{{"adopting", true}, {"adopting", false}, {"later", true}, {"later", false}} {
		dir := t.TempDir()
		if err := exec.Command("fsutil.exe", "file", "setCaseSensitiveInfo", dir, "enable").Run(); err != nil || !leTellsCaseApart(t, dir) {
			t.Skip("this machine cannot make a case-sensitive folder")
		}
		if c.which == "later" {
			wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, NoAgents: true})
		}
		mustWrite(t, filepath.Join(dir, "agents.md"), leDocument)
		layoutLink(t, "agents.md", filepath.Join(dir, "CLAUDE.md"), false)
		res := leWire(t, dir, c.dryRun)
		wlEqual(t, wlRead(t, dir, "agents.md"), leDocument, "the document")
		leSame(t, "wired", res.Wired)
		leSame(t, "notices", res.Notices, leLine("CLAUDE.md", "agents.md"))
		leLinkIs(t, dir, "CLAUDE.md", "agents.md")
	}
}
