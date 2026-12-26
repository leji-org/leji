package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// A layer scaffolded by a released CLI keeps reading as it did for that release. The
// layers under fixtures/scaffold-1.5.3/ were written by the published 1.5.3, and
// recorded.json holds what that same CLI printed over each of them. Mirrors the
// reference's test/released-scaffold.test.ts.
func TestReleasedScaffoldReadsAsRecorded(t *testing.T) {
	family := fixture(t, "scaffold-1.5.3")
	data, err := os.ReadFile(filepath.Join(family, "recorded.json"))
	if err != nil {
		t.Fatal(err)
	}
	// Maps, not structs: a struct field matches a key in any letter case, and leaves a
	// missing one at its zero value.
	var recorded any
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(&recorded); err != nil || !json.Valid(data) {
		t.Fatalf("recorded.json is not one JSON value: %v", err)
	}
	for _, layer := range []string{"init", "init-solo", "adopt"} {
		t.Run(layer, func(t *testing.T) {
			dir := t.TempDir()
			copyTree(t, filepath.Join(family, layer), dir)
			if err := os.Rename(filepath.Join(dir, ".leji-seed"), filepath.Join(dir, ".leji")); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(filepath.Join(dir, ".leji", "gitignore"), filepath.Join(dir, ".leji", ".gitignore")); err != nil {
				t.Fatal(err)
			}
			if out, err := exec.Command("git", "-C", dir, "init", "-q").CombinedOutput(); err != nil {
				t.Fatalf("git init: %v: %s", err, out)
			}
			for _, command := range []string{"validate --json", "index --check"} {
				want := recorded
				for _, key := range []string{"layers", layer, "output", command} {
					object, _ := want.(map[string]any)
					want = object[key]
				}
				code, stdout, stderr := captureRun(t, append(strings.Split(command, " "), "--root", dir))
				got := map[string]any{"exit": json.Number(strconv.Itoa(code)), "stdout": stdout, "stderr": stderr}
				if !reflect.DeepEqual(any(got), want) {
					t.Errorf("leji %s:\ngot  %q\nwant %q", command, got, want)
				}
			}
		})
	}
}
