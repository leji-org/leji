package initcmd

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/detect"
)

// adopt --wire-adapters decides which vendor entrypoints to convert from the bytes
// its verified read returned, the same bytes it archives. The first three cases
// change the file between that read and the decision, and the decision must still
// follow what was read: a second look at the file by pathname would overwrite an
// entrypoint whose new content was never archived, write back one that was removed,
// or leave one whose content was archived. The fourth changes nothing: CLAUDE.md is a
// link whose target spelling the containment walk resolves, and where the kernel
// refuses that spelling, a second read by pathname fails and would convert an
// entrypoint whose verified bytes are already the redirect.
//
// The change is made by a stand-in for git. adopt asks git for the owner's name
// after its verified read and before it decides, so that call is where the file
// changes, with no hook in the command itself.
//
// Its limits, stated so that a green run is not read as more than it shows. In the
// three cases that change the file, a second read placed before the owner-name lookup
// agrees with the verified one, and passes.
// If the lookup moves above the verified read, the two cases that change the content
// fail on Migrated, naming the moved premise, but the removal case does not notice.
// If the lookup moves below the decision, those three cases pass without proving anything,
// since the file then changes after the decision. The fourth case shows a second read
// only where the kernel refuses the spelling; where it resolves it, the case passes
// either way.
func TestAdoptWireAdaptersDecidesFromTheBytesItsVerifiedReadReturned(t *testing.T) {
	skipWithoutPosixModes(t)
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	redirect := detect.AdapterContent("docs/boot-profile.md")
	const notes = "Never deploy on Fridays.\n"
	// The stand-in acts on the owner-name lookup alone (`git -C <dir> config --get
	// user.name`), as STUB_MODE says, and exits 1 on every call, which adopt reads as no
	// configured value.
	stub := "#!/bin/sh\n" +
		"if [ \"$3 $4 $5\" = \"config --get user.name\" ]; then\n" +
		"  if [ \"$STUB_MODE\" = replace ]; then cp \"$STUB_REPLACEMENT\" \"$STUB_VENDOR_FILE\"; fi\n" +
		"  if [ \"$STUB_MODE\" = remove ]; then rm \"$STUB_VENDOR_FILE\"; fi\n" +
		"fi\n" +
		"exit 1\n"
	// One string, not filepath.Join, which would clean the ".." away and leave a plain
	// link to real.md: the missing component before ".." is the shape under test.
	const linkTarget = "missing/../real.md"
	for _, c := range []struct {
		name     string
		read     string   // what the verified read finds
		mode     string   // what the stand-in does to CLAUDE.md: replace, remove or leave
		after    string   // the replacement, for replace
		link     bool     // CLAUDE.md is a link to linkTarget, and read is real.md's content
		migrated []string // the archive, decided from what was read
		wired    []string // the conversion, which must be decided from the same bytes
	}{
		{name: "a redirect that becomes instructions is not overwritten", read: redirect, mode: "replace", after: notes},
		{name: "a redirect that is removed is not written back", read: redirect, mode: "remove"},
		{name: "instructions that become a redirect are still converted", read: notes, mode: "replace", after: redirect, migrated: []string{"CLAUDE.md"}, wired: []string{"CLAUDE.md"}},
		{name: "a link the containment walk resolves is decided from the verified bytes", read: redirect, mode: "leave", link: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			vendorFile := filepath.Join(dir, "CLAUDE.md")
			realFile := filepath.Join(dir, "real.md")
			if c.link {
				if err := os.WriteFile(realFile, []byte(c.read), 0o644); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(linkTarget, vendorFile); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(vendorFile, []byte(c.read), 0o644); err != nil {
				t.Fatal(err)
			}
			binDir := t.TempDir()
			if err := os.WriteFile(filepath.Join(binDir, "git"), []byte(stub), 0o755); err != nil {
				t.Fatal(err)
			}
			replacement := filepath.Join(binDir, "replacement")
			if err := os.WriteFile(replacement, []byte(c.after), 0o644); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
			t.Setenv("STUB_VENDOR_FILE", vendorFile)
			t.Setenv("STUB_REPLACEMENT", replacement)
			t.Setenv("STUB_MODE", c.mode)

			res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, DryRun: true, WireAdapters: true})
			if err != nil {
				t.Fatalf("adopt --dry-run --wire-adapters: %v", err)
			}
			// The premise, both halves: the file is what the stand-in left, and the
			// verified read came before any change. A dry run writes nothing, so what
			// stands at the path now is what the stand-in left.
			switch {
			case c.mode == "remove":
				if _, lerr := os.Lstat(vendorFile); !os.IsNotExist(lerr) {
					t.Fatalf("the stand-in git did not remove CLAUDE.md during the run (lstat error: %v)", lerr)
				}
			case c.link:
				// The kernel may refuse to read through the link, so its target and
				// real.md are checked apart.
				target, lerr := os.Readlink(vendorFile)
				now, rerr := os.ReadFile(realFile)
				if lerr != nil || target != linkTarget || rerr != nil || string(now) != c.read {
					t.Fatalf("the link or real.md is not as written: %q, %v; %q, %v", target, lerr, now, rerr)
				}
			default:
				now, rerr := os.ReadFile(vendorFile)
				if rerr != nil || string(now) != c.after {
					t.Fatalf("the stand-in git did not change CLAUDE.md during the run: %q, %v", now, rerr)
				}
			}
			if !slices.Equal(res.Migrated, c.migrated) {
				t.Fatalf("Migrated = %v, want %v: the verified read no longer comes before the git call this test changes the file in", res.Migrated, c.migrated)
			}
			if !slices.Equal(res.Wired, c.wired) {
				t.Fatalf("Wired = %v, want %v: the conversion was not decided from the bytes the verified read returned", res.Wired, c.wired)
			}
		})
	}
}
