package fsx_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// One whole load of a leji.json that links into the private folder, with each read of the disk
// this package makes for it failing once, in turn. The loader's own reads are swept by its
// package's test, and the lookup in the layout package has its own: a test plants a failure
// only in the package that reads.
func TestLinkedManifestNoOneReadThatFailsLetsAWholeLoadThrough(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	text := `{"leji":"1.0","name":"n","rootPath":"docs/","bootProfilePath":"docs/boot-profile.md",` +
		`"categories":{"domain":{"indexes":["docs/domain.md"]}},"owners":{"primary":{"name":"T"}}}`
	for _, at := range []string{".leji/work/leji.json", "config/leji.json"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, at)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, at), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	at := filepath.Join(dir, manifest.Filename)
	if err := os.Symlink("config/leji.json", at); err != nil {
		t.Fatal(err)
	}
	if load := manifest.LoadManifest(dir); load.Manifest == nil {
		t.Fatalf("an ordinary link: %v", load.Findings)
	}
	made, failing := fsx.FailingReads(t)
	for _, target := range []string{".leji/work/leji.json", filepath.Join(dir, ".leji", "work", "leji.json")} {
		if err := os.Remove(at); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, at); err != nil {
			t.Fatal(err)
		}
		*made, *failing = 0, 0
		if manifest.LoadManifest(dir).Manifest != nil {
			t.Fatalf("%s: loaded", target)
		}
		reads := *made
		// The containment walk, the question's own walk and the one that spells the place.
		if reads < 15 {
			t.Fatalf("%s: %d reads", target, reads)
		}
		for nth := 1; nth <= reads; nth++ {
			*made, *failing = 0, nth
			if manifest.LoadManifest(dir).Manifest != nil {
				t.Errorf("%s, read %d of %d fails: loaded", target, nth, reads)
			}
		}
	}
}
