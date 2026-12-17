package validate_test

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
)

// The validate half of the index package's line-endings test, which cannot live there:
// this package imports that one.
func TestIndexCheckAndValidateGovernedDocumentsWithCRLFAreCurrentAgainstAnIndexWrittenFromLF(t *testing.T) {
	t.Run("every governed document with CRLF, the committed index", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.CopyFS(dir, withoutLeji{os.DirFS(filepath.Join(repoRoot2(t), "examples", "monorepo"))}); err != nil {
			t.Fatalf("copy example: %v", err)
		}
		raw, err := os.ReadFile(filepath.Join(dir, "docs", "context-index.json"))
		if err != nil {
			t.Fatal(err)
		}
		var index struct {
			Entries []struct {
				Path string `json:"path"`
			} `json:"entries"`
		}
		if err := json.Unmarshal(raw, &index); err != nil {
			t.Fatal(err)
		}
		// Every governed document as a checkout that converts line endings hands it back,
		// written as bytes, while the stored index stays the one written from LF.
		for _, e := range index.Entries {
			abs := filepath.Join(dir, filepath.FromSlash(e.Path))
			b, err := os.ReadFile(abs)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(abs, bytes.ReplaceAll(b, []byte("\n"), []byte("\r\n")), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		res := validateLayer(t, dir, false)
		for _, f := range res.Findings {
			if f.Rule == "index-stale" || f.Severity == findings.Error {
				t.Errorf("finding %s (%s): %s", f.Rule, f.Severity, f.Message)
			}
		}
	})
}
