package initcmd

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/validate"
	"github.com/leji-org/leji/packages/sdk-go/internal/detect"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/writeplan"
)

func gitInit(t *testing.T, dir string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		return
	}
	cmd := exec.Command("git", "init", "-q")
	cmd.Dir = dir
	if err := cmd.Run(); err != nil {
		t.Fatalf("git init: %v", err)
	}
}

// gitCommitAll commits dir clean; the dirty-tree guard refuses an uncommitted tree.
func gitCommitAll(t *testing.T, dir string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		return
	}
	add := exec.Command("git", "add", "-A")
	add.Dir = dir
	if err := add.Run(); err != nil {
		t.Fatalf("git add: %v", err)
	}
	commit := exec.Command("git", "-c", "user.name=T", "-c", "user.email=t@e.com", "commit", "-q", "-m", "seed")
	commit.Dir = dir
	if err := commit.Run(); err != nil {
		t.Fatalf("git commit: %v", err)
	}
}

// adopt writes the portable AGENTS.md pointer only when absent.
func TestAdoptWritesPortableAgentsPointerWhenAbsent(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.MkdirAll(filepath.Join(dir, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "docs", "README.md"), []byte("# Docs\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if !contains(res.Written, "AGENTS.md") {
		t.Fatalf("written should include AGENTS.md, got %v", res.Written)
	}
	body, err := os.ReadFile(filepath.Join(dir, "AGENTS.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n" {
		t.Fatalf("AGENTS.md content = %q", body)
	}
}

// adopt --no-agents skips the pointer; an existing AGENTS.md keeps the migrate flow.
func TestAdoptNoAgentsAndExistingAgentsFile(t *testing.T) {
	skipDir := t.TempDir()
	gitInit(t, skipDir)
	skipped, err := AdoptLayer(AdoptOptions{Dir: skipDir, Yes: true, NoAgents: true})
	if err != nil {
		t.Fatalf("adopt --no-agents: %v", err)
	}
	if contains(skipped.Written, "AGENTS.md") {
		t.Fatalf("AGENTS.md should not be written, got %v", skipped.Written)
	}
	if _, statErr := os.Stat(filepath.Join(skipDir, "AGENTS.md")); !os.IsNotExist(statErr) {
		t.Fatalf("AGENTS.md should not exist, stat err: %v", statErr)
	}

	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "AGENTS.md"), []byte("Team instructions here.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}
	// Present file: content migrated, original untouched, no pointer overwrite.
	if contains(res.Written, "AGENTS.md") {
		t.Fatalf("AGENTS.md should not be written, got %v", res.Written)
	}
	if len(res.Migrated) != 1 || res.Migrated[0] != "AGENTS.md" {
		t.Fatalf("migrated = %v, want [AGENTS.md]", res.Migrated)
	}
	body, err := os.ReadFile(filepath.Join(dir, "AGENTS.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "Team instructions here.\n" {
		t.Fatalf("existing AGENTS.md was modified: %q", body)
	}
}

func TestAdoptReusesDocsRootAndMigrates(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.MkdirAll(filepath.Join(dir, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "docs", "README.md"), []byte("# Docs\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("Always run tests. Use 3-space indent.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)

	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if res.DetectedRoot != "docs/" {
		t.Fatalf("detectedRoot = %q, want docs/", res.DetectedRoot)
	}
	if len(res.Migrated) != 1 || res.Migrated[0] != "CLAUDE.md" {
		t.Fatalf("migrated = %v, want [CLAUDE.md]", res.Migrated)
	}
	if !res.Draft {
		t.Fatal("a non-redirecting vendor file should make it a draft")
	}

	body, err := os.ReadFile(filepath.Join(dir, "CLAUDE.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "Always run tests. Use 3-space indent.\n" {
		t.Fatalf("original CLAUDE.md was modified: %q", body)
	}
	imported := filepath.Join(dir, "docs", "governance", "imported-claude.md")
	ib, err := os.ReadFile(imported)
	if err != nil {
		t.Fatalf("migrated file not written: %v", err)
	}
	if !strings.Contains(string(ib), "Always run tests") {
		t.Fatalf("migrated content missing: %q", ib)
	}
	if _, err := os.Stat(filepath.Join(dir, "docs", "decisions", "0002-adopt-existing-agent-context.md")); err != nil {
		t.Fatalf("adopt-existing decision not written: %v", err)
	}

	// Non-redirecting entrypoint makes validate error.
	v := validateLayer(t, dir, false)
	found := false
	for _, f := range v.Findings {
		if f.Rule == "vendor-adapter-redirect" && f.Severity == findings.Error {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected a vendor-adapter-redirect error, got %+v", v.Findings)
	}
}

// Mirrors onboarding.test.ts "init and adopt --dir: the owner is the git identity of the
// repository set up, not of the one the command runs in".
func TestInitAndAdoptDirOwnerIsTheGitIdentityOfTheRepositorySetUp(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not on PATH")
	}
	inner := manifest.Owner{Name: "Inner", Contact: "inner@example.invalid"}
	global := manifest.Owner{Name: "Global Owner", Contact: "global@example.invalid"}
	home := t.TempDir()
	mustWrite(t, filepath.Join(home, "gitconfig"), "[user]\n\tname = Global Owner\n\temail = global@example.invalid\n")
	t.Setenv("HOME", home)
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(home, "gitconfig"))
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")

	initYes := func(dir string) error {
		_, err := InitLayer(Options{Dir: dir, Yes: true, Name: "inner"})
		return err
	}
	// Every question answered with its default.
	initAsked := func(dir string) error {
		_, err := InitLayer(Options{Dir: dir, Name: "inner", In: strings.NewReader(strings.Repeat("\n", 20)), Out: io.Discard})
		return err
	}
	adoptYes := func(dir string) error {
		_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
		return err
	}
	for _, c := range []struct {
		name   string
		run    func(dir string) error
		target string
		owner  manifest.Owner
	}{
		{"init --yes", initYes, "B", inner},
		{"init", initAsked, "B", inner},
		{"adopt --yes", adoptYes, "B", inner},
		// Directories the command makes: under the repository, and under none.
		{"init --yes, a missing directory in the repository", initYes, "B/new/sub", inner},
		{"adopt --yes, a missing directory in the repository", adoptYes, "B/new/sub", inner},
		{"init --yes, a missing directory in no repository", initYes, "missing/sub", global},
		{"adopt --yes, a missing directory in no repository", adoptYes, "missing/sub", global},
	} {
		t.Run(c.name, func(t *testing.T) {
			top := t.TempDir()
			for _, r := range [][3]string{{"A", "Outer", "outer@example.invalid"}, {"B", inner.Name, inner.Contact}} {
				dir := filepath.Join(top, r[0])
				if err := os.Mkdir(dir, 0o755); err != nil {
					t.Fatal(err)
				}
				gitInit(t, dir)
				gitConfigAt(t, dir, "user.name", r[1])
				gitConfigAt(t, dir, "user.email", r[2])
			}
			t.Chdir(filepath.Join(top, "A"))
			root := filepath.Join(top, filepath.FromSlash(c.target))
			if err := c.run(root); err != nil {
				t.Fatal(err)
			}
			load := manifest.LoadManifest(root)
			if load.Manifest == nil {
				t.Fatal("manifest did not load")
			}
			if got := load.Manifest.Owners.Primary; got != c.owner {
				t.Fatalf("owners.primary = %+v, want %+v", got, c.owner)
			}
			for _, rel := range []string{"docs/agents/core.md", "docs/decisions/0001-adopt-leji.md"} {
				if body := readFile(t, filepath.Join(root, filepath.FromSlash(rel))); !strings.Contains(body, c.owner.Name) {
					t.Fatalf("%s does not name %s:\n%s", rel, c.owner.Name, body)
				}
			}
		})
	}
}

// Mirrors onboarding.test.ts "adopt: the owner's name from git is written the same way in
// both decision records".
func TestAdoptTheOwnersNameFromGitIsWrittenTheSameWayInBothDecisionRecords(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not on PATH")
	}
	// Written plain, `- @jane` does not parse: `@` cannot start a plain YAML scalar.
	dir := t.TempDir()
	gitInit(t, dir)
	config := exec.Command("git", "config", "user.name", "@jane")
	config.Dir = dir
	if err := config.Run(); err != nil {
		t.Fatalf("git config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("Always run tests. Use 3-space indent.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)

	if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("adopt: %v", err)
	}

	for _, record := range []string{"0001-adopt-leji.md", "0002-adopt-existing-agent-context.md"} {
		body, err := os.ReadFile(filepath.Join(dir, "docs", "decisions", record))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(body), "\ndeciders:\n  - \"@jane\"\n---\n") {
			t.Fatalf("%s:\n%s", record, body)
		}
	}
	for _, f := range validateLayer(t, dir, false).Findings {
		if f.Rule == "decision-frontmatter" {
			t.Fatalf("decision-frontmatter: %+v", f)
		}
	}
}

func TestAdoptWireAdaptersConvertsAndValidates(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("Always run tests.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)

	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
	if err != nil {
		t.Fatalf("adopt --wire-adapters: %v", err)
	}
	if res.Draft {
		t.Fatal("wire-adapters should not leave a draft")
	}
	body, err := os.ReadFile(filepath.Join(dir, "CLAUDE.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "docs/boot-profile.md") {
		t.Fatalf("entrypoint not converted to a redirect: %q", body)
	}
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatal("manifest did not load")
	}
	if len(load.Manifest.VendorAdapters) != 1 || load.Manifest.VendorAdapters[0] != "CLAUDE.md" {
		t.Fatalf("vendorAdapters = %v, want [CLAUDE.md]", load.Manifest.VendorAdapters)
	}
	v := validateLayer(t, dir, false)
	errCount := 0
	for _, f := range v.Findings {
		if f.Severity == findings.Error {
			errCount++
		}
	}
	if errCount != 0 {
		t.Fatalf("expected no errors, got %d: %+v", errCount, v.Findings)
	}
}

func TestAdoptDryRunShowsOverwriteWritesNothing(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, DryRun: true, WireAdapters: true})
	if err != nil {
		t.Fatalf("adopt --dry-run: %v", err)
	}
	if len(res.Written) != 0 {
		t.Fatalf("dry-run wrote files: %v", res.Written)
	}
	if _, err := os.Stat(filepath.Join(dir, "leji.json")); err == nil {
		t.Fatal("dry-run creates no manifest")
	}
	var entry *writeplan.PlanEntry
	for i := range res.Plan {
		if res.Plan[i].Rel == "CLAUDE.md" {
			entry = &res.Plan[i]
		}
	}
	if entry == nil || entry.Status != writeplan.Overwrite {
		t.Fatalf("CLAUDE.md should be overwrite, got %+v", entry)
	}
}

func TestAdoptWireAdaptersMigratesMixedFile(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	// Mixed file: shares the boot-path line but adds real instructions, so its
	// trimmed content isn't byte-identical to the canonical redirect and the
	// whole file is migrated.
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"),
		[]byte("Read docs/boot-profile.md first. Never deploy on Fridays.\nAlways run the full test suite before committing.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
	if err != nil {
		t.Fatalf("adopt --wire-adapters: %v", err)
	}
	if !contains(res.Migrated, "CLAUDE.md") {
		t.Fatalf("mixed file should be migrated, not silently overwritten; migrated = %v", res.Migrated)
	}
	imported, err := os.ReadFile(filepath.Join(dir, "docs", "governance", "imported-claude.md"))
	if err != nil {
		t.Fatalf("imported governance doc not written: %v", err)
	}
	if !strings.Contains(string(imported), "Never deploy on Fridays") {
		t.Fatalf("same-line instructions not preserved in the layer: %q", imported)
	}
	if !strings.Contains(string(imported), "Always run the full test suite") {
		t.Fatalf("next-line instructions not preserved in the layer: %q", imported)
	}
	body, err := os.ReadFile(filepath.Join(dir, "CLAUDE.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "docs/boot-profile.md") {
		t.Fatalf("entrypoint not converted to a redirect: %q", body)
	}
}

// A file already the canonical redirect is left alone (nothing to preserve).
func TestAdoptWireAdaptersSkipsCanonicalRedirect(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"),
		[]byte(detect.AdapterContent("docs/boot-profile.md")), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
	if err != nil {
		t.Fatalf("adopt --wire-adapters: %v", err)
	}
	if contains(res.Migrated, "CLAUDE.md") {
		t.Fatalf("a file already the canonical redirect must not be migrated; migrated = %v", res.Migrated)
	}
}

func TestAdoptRefusesWhenLayerExists(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("init: %v", err)
	}
	_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err == nil {
		t.Fatal("expected an error when a layer already exists")
	}
	if !strings.Contains(err.Error(), "already has a Leji layer") {
		t.Fatalf("expected 'already has a Leji layer', got: %v", err)
	}
}

// validateErrCount is the number of error-severity findings a layer validates with.
func validateErrCount(t *testing.T, dir string) int {
	t.Helper()
	n := 0
	for _, f := range validateLayer(t, dir, false).Findings {
		if f.Severity == findings.Error {
			n++
		}
	}
	return n
}

// `adopt --yes` then the `adopt --wire-adapters` it prints reaches a clean layer.
func TestAdoptThenPrintedWireAdaptersReachesCleanLayer(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("# Claude instructions\n\nNever deploy on Fridays.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)

	adopted, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if !adopted.Draft {
		t.Fatal("a non-redirecting vendor file should leave an adoption draft")
	}
	if !strings.Contains(EnteringAdopted(adopted), "leji adopt --wire-adapters") {
		t.Fatal("the draft should print the finishing command")
	}

	// The command it printed has to run against the layer it just created.
	wired, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
	if err != nil {
		t.Fatalf("adopt --wire-adapters: %v", err)
	}
	if !wired.WiredOnly {
		t.Fatal("expected a wire-only run")
	}
	if len(wired.Wired) != 1 || wired.Wired[0] != "CLAUDE.md" {
		t.Fatalf("Wired = %v", wired.Wired)
	}
	// The content was archived on the first pass, so wiring re-archives nothing.
	if len(wired.Migrated) != 0 {
		t.Fatalf("Migrated = %v, want none", wired.Migrated)
	}
	if _, statErr := os.Stat(filepath.Join(dir, "docs", "governance", "imported-claude-2.md")); !os.IsNotExist(statErr) {
		t.Fatalf("a duplicate archive was written: %v", statErr)
	}
	body, err := os.ReadFile(filepath.Join(dir, "CLAUDE.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n" {
		t.Fatalf("CLAUDE.md = %q", body)
	}
	if n := validateErrCount(t, dir); n != 0 {
		t.Fatalf("expected a clean layer, got %d errors", n)
	}

	// Idempotent: everything already redirects, so there is nothing left to wire.
	again, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
	if err != nil {
		t.Fatalf("re-wire: %v", err)
	}
	if len(again.Wired) != 0 || len(again.Written) != 0 {
		t.Fatalf("re-wire wrote %v / wired %v", again.Written, again.Wired)
	}
	if !strings.Contains(EnteringAdopted(again), "already redirects to the boot profile") {
		t.Fatalf("re-wire report = %q", EnteringAdopted(again))
	}
}

// adopt --wire-adapters archives a vendor file edited since adoption before
// overwriting it.
func TestWireAdaptersArchivesVendorFileEditedSinceAdoption(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("original instructions\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)
	if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("hand-written rules added after adoption\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	wired, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
	if err != nil {
		t.Fatalf("adopt --wire-adapters: %v", err)
	}
	if len(wired.Migrated) != 1 || wired.Migrated[0] != "CLAUDE.md" {
		t.Fatalf("Migrated = %v, want the newer content archived", wired.Migrated)
	}
	newer, err := os.ReadFile(filepath.Join(dir, "docs", "governance", "imported-claude-2.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(newer), "hand-written rules added after adoption") {
		t.Fatalf("imported-claude-2.md = %q", newer)
	}
	older, err := os.ReadFile(filepath.Join(dir, "docs", "governance", "imported-claude.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(older), "original") {
		t.Fatalf("imported-claude.md = %q", older)
	}
	if n := validateErrCount(t, dir); n != 0 {
		t.Fatalf("expected a clean layer, got %d errors", n)
	}
}

// Mirrors onboarding.test.ts "adopt --wire-adapters skips an archive that differs from
// the vendor file only in CRLF line endings". A checkout that converts line endings
// gives both the vendor file and its archive CRLF. The two are compared with each CRLF
// read as LF on both sides, and nothing else, so any other difference still archives
// the vendor file again.
func TestWireAdaptersSkipsAnArchiveThatDiffersOnlyInCRLFLineEndings(t *testing.T) {
	toCRLF := func(s string) string { return strings.ReplaceAll(s, "\n", "\r\n") }
	same := func(s string) string { return s }
	one := []string{"imported-claude.md"}
	two := []string{"imported-claude-2.md", "imported-claude.md"}
	const vendor = "first rule\nsecond rule\n"
	for _, row := range []struct {
		name                string
		claudeAs, archiveAs func(string) string
		archives            []string
	}{
		{"both CRLF on every line", toCRLF, toCRLF, one},
		{"CLAUDE.md CRLF, the archive LF", toCRLF, same, one},
		{"CLAUDE.md LF, the archive CRLF", same, toCRLF, one},
		{"both CRLF, the archive with one line added", toCRLF, func(a string) string { return toCRLF(a + "a line added\n") }, two},
		{"both CRLF, a CR inside a line of the archive content", toCRLF, func(a string) string {
			return toCRLF(strings.Replace(a, "first rule", "first\r rule", 1))
		}, two},
		{"both CR CR LF on every line", func(c string) string { return strings.ReplaceAll(c, "\n", "\r\r\n") },
			func(a string) string { return strings.ReplaceAll(a, "\n", "\r\r\n") }, two},
	} {
		t.Run(row.name, func(t *testing.T) {
			dir := t.TempDir()
			gitInit(t, dir)
			claude := filepath.Join(dir, "CLAUDE.md")
			if err := os.WriteFile(claude, []byte(vendor), 0o644); err != nil {
				t.Fatal(err)
			}
			gitCommitAll(t, dir)
			if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true}); err != nil {
				t.Fatalf("adopt: %v", err)
			}
			gov := filepath.Join(dir, "docs", "governance")
			archive := filepath.Join(gov, "imported-claude.md")
			written, err := os.ReadFile(archive)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(claude, []byte(row.claudeAs(vendor)), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(archive, []byte(row.archiveAs(string(written))), 0o644); err != nil {
				t.Fatal(err)
			}

			wired, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
			if err != nil {
				t.Fatalf("adopt --wire-adapters: %v", err)
			}
			entries, err := os.ReadDir(gov)
			if err != nil {
				t.Fatal(err)
			}
			var archives []string
			for _, e := range entries {
				if strings.HasPrefix(e.Name(), "imported-") {
					archives = append(archives, e.Name())
				}
			}
			if strings.Join(archives, ",") != strings.Join(row.archives, ",") {
				t.Fatalf("archives %v, want %v", archives, row.archives)
			}
			redirect := "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n"
			if got, _ := os.ReadFile(claude); string(got) != redirect {
				t.Fatalf("CLAUDE.md = %q, want the redirect", got)
			}
			// The command's exit status is its error findings: a skipped archive leaves none.
			if len(row.archives) == 1 {
				for _, f := range wired.Findings {
					if f.Severity == findings.Error {
						t.Fatalf("an error finding: %+v", f)
					}
				}
			}
		})
	}
}

// adopt refuses an existing layer unless --wire-adapters asked for the wiring.
func TestAdoptRefusesExistingLayerWithoutWireAdapters(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# repo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)
	if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("adopt: %v", err)
	}
	_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err == nil || !strings.Contains(err.Error(), "already has a Leji layer") {
		t.Fatalf("err = %v, want the existing-layer refusal", err)
	}
}

// --- scaffolded files name the paths the layer declares -----------------------
// The helpers sit with the agent cases in onboarding_test.go.

// Mirrors onboarding.test.ts "adopt: over a taken boot-profile name, the core profile
// lists the boot profile the manifest declares".
func TestAdoptOverATakenBootProfileNameCoreProfileListsTheDeclaredBootProfile(t *testing.T) {
	dir := committedTree(t, takenNames())

	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}

	if res.Manifest.BootProfilePath != "docs/leji-boot-profile.md" {
		t.Fatalf("bootProfilePath = %q", res.Manifest.BootProfilePath)
	}
	if got := machineOf(res.Manifest).AgentProfilesPath; got != "docs/agent-profiles/" {
		t.Fatalf("agentProfilesPath = %q", got)
	}
	wantEntries(t, requiredReadOf(t, filepath.Join(dir, "docs", "agent-profiles", "core.md")),
		"docs/leji-boot-profile.md", "docs/governance/")
	if got := readText(t, filepath.Join(dir, "docs", "boot-profile.md")); got != olderBoot {
		t.Fatalf("the older boot document changed: %q", got)
	}
}

// Mirrors onboarding.test.ts "adopt: over taken profiles-directory and index names, the
// boot profile names the paths the manifest declares".
func TestAdoptOverTakenProfilesDirectoryAndIndexNamesBootProfileNamesTheDeclaredPaths(t *testing.T) {
	team := takenNames()
	team["docs/context/notes.md"] = "# Context notes\n"
	team["docs/context-index.json"] = "{}\n"
	team["docs/context-changelog.json"] = "{}\n"
	dir := committedTree(t, team)

	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}

	machine := machineOf(res.Manifest)
	if machine.AgentProfilesPath != "docs/agent-profiles/" || machine.IndexPath != "docs/leji-context-index.json" {
		t.Fatalf("machine = %+v", machine)
	}
	boot := readText(t, filepath.Join(dir, filepath.FromSlash(res.Manifest.BootProfilePath)))
	for span, want := range map[string]int{
		"`docs/agent-profiles/`":         1,
		"`docs/leji-context-index.json`": 3,
		"`docs/agents/`":                 0,
		"`docs/context-index.json`":      0,
	} {
		if got := strings.Count(boot, span); got != want {
			t.Fatalf("the boot profile names %s %d times, want %d", span, got, want)
		}
	}
	for rel, body := range team {
		if got := readText(t, filepath.Join(dir, filepath.FromSlash(rel))); got != body {
			t.Fatalf("%s changed: %q", rel, got)
		}
	}
}

// Mirrors onboarding.test.ts "adopt: on free names, the boot profile is the one it always wrote".
func TestAdoptOnFreeNamesBootProfileIsTheOneItAlwaysWrote(t *testing.T) {
	dir := committedTree(t, map[string]string{"docs/README.md": "# Docs\n"})

	if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("adopt: %v", err)
	}

	if got := sha256Of(t, filepath.Join(dir, "docs", "boot-profile.md")); got != "6c8114e3a0c5de01dbff098c00286262a82ae84ec5f88578850debfe4f4b1962" {
		t.Fatalf("boot profile sha256 = %s", got)
	}
	wantEntries(t, requiredReadOf(t, agentsFile(dir, "core.md")), "docs/boot-profile.md", "docs/governance/")
}

// Mirrors onboarding.test.ts "adopt --wire-adapters: a vendor file that redirects to the
// older boot file is migrated and rewired to the chosen one".
func TestAdoptWireAdaptersMigratesAndRewiresARedirectToTheOlderBootFile(t *testing.T) {
	older := detect.AdapterContent("docs/boot-profile.md")
	dir := committedTree(t, map[string]string{"docs/boot-profile.md": olderBoot, "CLAUDE.md": older})

	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
	if err != nil {
		t.Fatalf("adopt --wire-adapters: %v", err)
	}

	if len(res.Migrated) != 1 || res.Migrated[0] != "CLAUDE.md" {
		t.Fatalf("Migrated = %v, want [CLAUDE.md]", res.Migrated)
	}
	if imported := readText(t, filepath.Join(dir, "docs", "governance", "imported-claude.md")); !strings.Contains(imported, strings.TrimSpace(older)) {
		t.Fatalf("the archive does not hold the old redirect: %q", imported)
	}
	if got := readText(t, filepath.Join(dir, "CLAUDE.md")); got != detect.AdapterContent("docs/leji-boot-profile.md") {
		t.Fatalf("CLAUDE.md = %q", got)
	}
	if got := manifest.LoadManifest(dir).Manifest.VendorAdapters; len(got) != 1 || got[0] != "CLAUDE.md" {
		t.Fatalf("vendorAdapters = %v, want [CLAUDE.md]", got)
	}
	if n := validateErrCount(t, dir); n != 0 {
		t.Fatalf("expected no error, got %d", n)
	}
}

// Mirrors onboarding.test.ts "adopt --yes: a vendor file that redirects to the older boot
// file makes an adoption draft".
func TestAdoptYesARedirectToTheOlderBootFileMakesAnAdoptionDraft(t *testing.T) {
	older := detect.AdapterContent("docs/boot-profile.md")
	dir := committedTree(t, map[string]string{"docs/boot-profile.md": olderBoot, "CLAUDE.md": older})

	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}

	if !res.Draft {
		t.Fatal("Draft = false, want true")
	}
	if len(res.Migrated) != 1 || res.Migrated[0] != "CLAUDE.md" {
		t.Fatalf("Migrated = %v, want [CLAUDE.md]", res.Migrated)
	}
	if got := readText(t, filepath.Join(dir, "CLAUDE.md")); got != older {
		t.Fatalf("CLAUDE.md changed: %q", got)
	}
}

// Mirrors onboarding.test.ts "adopt: a vendor file that already redirects to the chosen
// boot profile is left alone".
func TestAdoptLeavesAVendorFileAlreadyRedirectingToTheChosenBootProfileAlone(t *testing.T) {
	chosen := detect.AdapterContent("docs/leji-boot-profile.md")
	for _, wireAdapters := range []bool{false, true} {
		dir := committedTree(t, map[string]string{"docs/boot-profile.md": olderBoot, "CLAUDE.md": chosen})

		res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, WireAdapters: wireAdapters})
		if err != nil {
			t.Fatalf("adopt (wireAdapters: %v): %v", wireAdapters, err)
		}

		if len(res.Migrated) != 0 {
			t.Fatalf("wireAdapters: %v: Migrated = %v, want none", wireAdapters, res.Migrated)
		}
		if _, serr := os.Lstat(filepath.Join(dir, "docs", "governance", "imported-claude.md")); serr == nil {
			t.Fatalf("wireAdapters: %v: nothing should be archived", wireAdapters)
		}
		if got := readText(t, filepath.Join(dir, "CLAUDE.md")); got != chosen {
			t.Fatalf("wireAdapters: %v: CLAUDE.md changed: %q", wireAdapters, got)
		}
		if wireAdapters {
			if got := manifest.LoadManifest(dir).Manifest.VendorAdapters; len(got) != 0 {
				t.Fatalf("vendorAdapters = %v, want none", got)
			}
		} else if res.Draft {
			t.Fatal("Draft = true, want false")
		}
	}
}

// --- gate helpers -------------------------------------------------------------
// These commands now carry an error channel, because an operational read failure on
// an allowed path propagates instead of being swallowed (the reference throws it).
// A test that does not construct such a failure asserts there is none.

func validateLayer(t *testing.T, root string, content bool) validate.Result {
	t.Helper()
	res, err := validate.ValidateLayer(root, content)
	if err != nil {
		t.Fatalf("ValidateLayer(%s): %v", root, err)
	}
	return res
}
