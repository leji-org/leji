package initcmd

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/indexfile"
)

// --- a context root a leji-index entry can name (the Node and Python suites hold the same rows) ---

type indexRootCase struct {
	root   string
	admits bool
}

func rootsWith(admits bool, roots ...string) []indexRootCase {
	out := make([]indexRootCase, 0, len(roots))
	for _, root := range roots {
		out = append(out, indexRootCase{root, admits})
	}
	return out
}

// indexRootCases are context roots as init holds them, after the prompt's trim and
// closing slash, each with whether init takes it.
var indexRootCases = slices.Concat(
	// A "#" no space or tab precedes, inner and closing spaces and tabs, characters other
	// than space and tab that a runtime calls whitespace, and characters YAML or markdown
	// give a meaning: an entry names each of these.
	rootsWith(true, "k00/", "k01 docs/", "k02\tdocs/", "k03#1/", "k04# 1/", "#k05/", "# k06/", "k07/#x/", "k08 /", "k09\t/"),
	rootsWith(true, "k10\u00a0#1/", "k11\u3000#1/", "k12\u0085#1/", "\u00a0k13/", "\ufeffk14/"),
	rootsWith(true, "&k15/", "k16: 1/", `"k17"/`, "it's k18/", "```k19/", "\u6587\u6863k20/"),
	// A space or a tab immediately before a "#", wherever it falls: the entry's path ends there.
	rootsWith(false, "k21 #1/", "k22\t#1/", "k23 #/", "k24/b #c/", "k25  #1/", "k26 #1 #2/", "k27 \t#1/", " #k30/"),
	// Line characters other than a line feed, which the grammar reads as path content.
	rootsWith(true, "k33\rx/", "k34\u2028x/", "k35\u2029x/", "k36\u000bx/", "k37\u000cx/", "k38\u0085x/", "k39\u001cx/"),
)

// readersPart holds a carriage return alone, U+2028 and U+2029: the grammar splits lines
// on a line feed only, so these are path content and the rule admits them, but the three
// SDKs' index readers do not read an entry holding one alike. These rows hold the rule's
// verdict and stay out of the reader check.
var readersPart = map[string]bool{"k33\rx/": true, "k34\u2028x/": true, "k35\u2029x/": true}

// Mirrors units.test.ts "a context root is refused when no leji-index entry can name a
// path under it".
func TestIndexCanNameRootRefusesARootNoLejiIndexEntryCanName(t *testing.T) {
	if len(indexRootCases) != 36 {
		t.Fatalf("the table holds %d rows, want 36", len(indexRootCases))
	}
	for _, c := range indexRootCases {
		if got := indexCanNameRoot(c.root); got != c.admits {
			t.Fatalf("%q: indexCanNameRoot = %v, want %v", c.root, got, c.admits)
		}
		if readersPart[c.root] {
			continue
		}
		// The entry init writes under the root, read back by this SDK's own index reader.
		entry := fsx.JoinUnderRoot(c.root, "domain/")
		parsed := indexfile.Parse("```leji-index\n- path: " + entry + "\n```\n")
		readBack := len(parsed.Errors) == 0 && len(parsed.Entries) == 1 && parsed.Entries[0].Path == entry
		if readBack != c.admits {
			t.Fatalf("%q: the reader reads the entry back: %v, want %v", c.root, readBack, c.admits)
		}
	}
}

// --- a context root no index entry can name ---

// initInNewDir runs `leji init` into a directory that does not exist yet, the context
// root answered at the prompt: whether the directory was created, and the error.
func initInNewDir(t *testing.T, root string, dryRun bool) (bool, error) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "repo")
	answers := []string{"demo-context", "A demo layer.", root, "Jo", "jo@acme.example", "y", "y", "y", "y", "y"}
	in := strings.NewReader(strings.Join(answers, "\n") + "\n")
	_, err := InitLayer(Options{Dir: dir, DryRun: dryRun, In: in, Out: io.Discard})
	_, statErr := os.Stat(dir)
	return !errors.Is(statErr, fs.ErrNotExist), err
}

// Mirrors cli.test.ts "init: a context root no index entry can name is refused before
// anything is written". The `leji: ` prefix and the exit code are the CLI's, which
// parity compares. `--json` is a flag of the CLI and reaches no option here: the CLI
// prints this error and exits before it reads `--json`.
func TestInitAContextRootNoIndexEntryCanNameIsRefusedBeforeAnythingIsWritten(t *testing.T) {
	// The root is written as a JSON string, so a tab shows as \t.
	for _, row := range []struct {
		root   string
		dryRun bool
		want   string
	}{
		{"ctx #1", false, `context root "ctx #1/" is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab`},
		{"ctx\t#1", false, `context root "ctx\t#1/" is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab`},
		{"a/b #c", false, `context root "a/b #c/" is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab`},
		{"ctx #1", true, `context root "ctx #1/" is not a path a leji-index entry can name: an entry's path ends at a "#" that follows a space or a tab`},
	} {
		created, err := initInNewDir(t, row.root, row.dryRun)
		if err == nil || err.Error() != row.want {
			t.Fatalf("%q (dry run %v): error %v, want %q", row.root, row.dryRun, err, row.want)
		}
		if created {
			t.Fatalf("%q (dry run %v): the target directory was created", row.root, row.dryRun)
		}
	}
}

// Mirrors cli.test.ts "init: a root that is unsafe and cannot be named keeps the path
// refusal".
func TestInitARootThatIsUnsafeAndCannotBeNamedKeepsThePathRefusal(t *testing.T) {
	created, err := initInNewDir(t, "../x #1", false)
	want := `context root "../x #1/" is not a safe relative path: path "../x #1" escapes the layer root via ".."`
	if err == nil || err.Error() != want {
		t.Fatalf("error %v, want %q", err, want)
	}
	if created {
		t.Fatal("the target directory was created")
	}
}

// Mirrors cli.test.ts 'init: a "#" that begins no comment is part of the root'.
func TestInitAHashThatBeginsNoCommentIsPartOfTheRoot(t *testing.T) {
	for _, root := range []string{"ctx#1", "my docs"} {
		dir := initWithRoot(t, root, true)
		assertPlainIndexLines(t, dir, root)
		for _, f := range validateLayer(t, dir, false).Findings {
			if f.Severity == findings.Error {
				t.Fatalf("%q: validate error: %+v", root, f)
			}
		}
	}
}
