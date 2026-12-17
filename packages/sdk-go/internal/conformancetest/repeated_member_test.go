package conformancetest

// Mirrors the validate test of packages/sdk/test/repeated-member.test.ts: a manifest that
// names `categories` twice is validated on the last member, as JSON.parse and json.loads
// read it.

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/validate"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
)

func TestRepeatedMemberValidateReadsTheLastCategories(t *testing.T) {
	// copyTree makes the copy a git repository of its own, so validate adds no
	// git-required warning and the one finding left is the one this test is about.
	dir := copyTree(t, filepath.Join(repoRoot(t), "fixtures", "valid-minimal-core"))
	mp := filepath.Join(dir, "leji.json")
	raw, err := os.ReadFile(mp)
	if err != nil {
		t.Fatal(err)
	}
	// The earlier member maps domain and decisions; the last maps domain alone, which is
	// not enough to claim any conformance level.
	block := "  \"categories\": {\n    \"domain\": {\n      \"indexes\": [\n        \"docs/context/domain.md\"\n      ]\n    }\n  },\n"
	edited := strings.Replace(string(raw), `  "owners"`, block+`  "owners"`, 1)
	if edited == string(raw) {
		t.Fatal("the manifest has no owners member to insert before")
	}
	if err := os.WriteFile(mp, []byte(edited), 0o644); err != nil {
		t.Fatal(err)
	}
	r, err := validate.ValidateLayer(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	want := []findings.Finding{findings.New("categories-minimum", findings.Error,
		"a layer must map at least domain or system, plus decisions, to claim any conformance level", "leji.json")}
	if !reflect.DeepEqual(r.Findings, want) {
		t.Errorf("findings %+v; want %+v", r.Findings, want)
	}
}
