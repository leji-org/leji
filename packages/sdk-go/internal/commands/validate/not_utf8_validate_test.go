package validate

// A governed document can hold bytes that are not UTF-8. The link gate and the two
// profile checks read it as the reference SDK does: each maximal invalid sequence becomes
// one U+FFFD in the text taken from it. Mirrors the link-gate, actor and agents-map cases
// of packages/sdk/test/not-utf8-documents.test.ts, in the package because the checks are
// unexported. Every such byte is a \x escape.

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/layer"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// notUtf8R is U+FFFD, written as its UTF-8 bytes.
const notUtf8R = "\xef\xbf\xbd"

// notUtf8Layer is a copy of the example context layer with files written over it (by
// links_test.go's writeLinkDoc) and the manifest's text edited, under the test's own
// temporary root, with TMPDIR inside that root so nothing lands beside other suites' files.
func notUtf8Layer(t *testing.T, files map[string]string, editManifest func(string) string) (string, *manifest.Manifest) {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", base)
	wd, _ := os.Getwd()
	root := filepath.Join(base, "layer")
	if err := os.CopyFS(root, notUtf8WithoutLeji{os.DirFS(filepath.Join(wd, "..", "..", "..", "..", "..", "examples", "monorepo"))}); err != nil {
		t.Fatal(err)
	}
	for rel, text := range files {
		writeLinkDoc(t, root, rel, text)
	}
	if editManifest != nil {
		data, _ := os.ReadFile(filepath.Join(root, "leji.json"))
		writeLinkDoc(t, root, "leji.json", editManifest(string(data)))
	}
	load := manifest.LoadManifest(root)
	if load.Manifest == nil {
		t.Fatalf("manifest: %v", load.Findings)
	}
	return root, load.Manifest
}

// notUtf8WithoutLeji hides every entry named .leji. A local `leji view` leaves its
// gitignored viewer build in the working tree, and a test copy that carried it would
// change what the checks see.
type notUtf8WithoutLeji struct{ fs.FS }

func (f notUtf8WithoutLeji) ReadDir(name string) ([]fs.DirEntry, error) {
	entries, err := fs.ReadDir(f.FS, name)
	return slices.DeleteFunc(entries, func(e fs.DirEntry) bool { return e.Name() == ".leji" }), err
}

// ReadLink and Lstat pass through, so a symlink in the source copies as a symlink.
func (f notUtf8WithoutLeji) ReadLink(name string) (string, error)   { return fs.ReadLink(f.FS, name) }
func (f notUtf8WithoutLeji) Lstat(name string) (fs.FileInfo, error) { return fs.Lstat(f.FS, name) }

func notUtf8Partner(t *testing.T) string {
	t.Helper()
	wd, _ := os.Getwd()
	data, err := os.ReadFile(filepath.Join(wd, "..", "..", "..", "..", "..", "examples", "monorepo", "docs", "agents", "thought-partner.md"))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Replace(string(data), "Independent second opinion", "Independent second \xe9 opinion", 1)
}

func TestNotUtf8CheckLinksLooksATargetUpByItsDecodedSpelling(t *testing.T) {
	unresolved := "./mis" + notUtf8R + "sing.md"
	for _, target := range [][2]string{{"9B", "\x9b"}, {"E2-80", "\xe2\x80"}} {
		for _, present := range []bool{true, false} {
			t.Run(target[0]+map[bool]string{true: " present", false: " absent"}[present], func(t *testing.T) {
				files := map[string]string{"docs/domain/bytes.md": "# Bytes\n\n[x](./mis" + target[1] + "sing.md)\n"}
				if present {
					files["docs/domain/mis"+notUtf8R+"sing.md"] = "# Present\n"
				}
				root, m := notUtf8Layer(t, files, nil)
				var fs []findings.Finding
				checkLinks(root, m, &fs)
				var got []string
				for _, f := range fs {
					if !utf8.ValidString(f.Message) || !utf8.ValidString(f.Construct) {
						t.Errorf("a finding holds a byte that is not UTF-8: %q", f.Message)
					}
					got = append(got, fmt.Sprintf("%s %s %d %s %s", f.Rule, f.Path, f.Line, f.Message, f.Construct))
				}
				var want []string
				if !present {
					want = []string{"link-unresolved docs/domain/bytes.md 3 link target \"" + unresolved + "\" does not resolve " + unresolved}
				}
				if !slices.Equal(got, want) {
					t.Errorf("findings %q; want %q", got, want)
				}
			})
		}
	}
}

func TestNotUtf8CheckActorsReadsTheInvocationOfAProfileWithUFFFDInItsPurpose(t *testing.T) {
	const partner = "docs/agents/thought-partner.md"
	root, m := notUtf8Layer(t, map[string]string{partner: notUtf8Partner(t)}, func(s string) string {
		return strings.Replace(s, `"agents": {`, `"actors": {"codex": {"roles": ["thought-partner"], `+
			`"commands": {"thought-partner": "codex exec <prompt>"}}}, "agents": {`, 1)
	})
	var fs []findings.Finding
	checkActors(root, m, &fs)
	want := `role "thought-partner" is actor-backed, but its profile also declares invocation; declare the command in one place`
	if len(fs) != 1 || fs[0].Rule != "actor-profile-invocation" || fs[0].Path != partner || fs[0].Message != want {
		t.Errorf("findings %+v; want one actor-profile-invocation on %s", fs, partner)
	}
	for _, p := range layer.ScanAgentProfiles(root, m) {
		if p.RelPath == partner && len(p.Findings) != 0 {
			t.Errorf("the profile scan reported %+v", p.Findings)
		}
	}
}

func TestNotUtf8CheckAgentsMapOnABoundProfileOutsideTheProfilesDirectory(t *testing.T) {
	const review = "docs/domain/review.md"
	lists := "requiredRead:\n  - docs/boot-profile.md\nmustAskWhen:\n  - the change would alter a recorded decision\n"
	missing := "(root) is missing required property "
	for _, c := range []struct {
		name, purpose, lists, body string
		want                       []string
	}{
		{"frontmatter", "Reads a \xe9 change.", lists, "", nil},
		{"body", "Reads a change.", lists, " \xff", nil},
		{"without two lists", "Reads a \xe9 change.", "", "", []string{missing + `"mustAskWhen"`, missing + `"requiredRead"`}},
	} {
		t.Run(c.name, func(t *testing.T) {
			text := "---\nid: reviewer\nname: Reviewer\nrole: reviewer\npurpose: " + c.purpose + "\n" + c.lists +
				"---\n\n# Reviewer\n\nReads a change before it lands." + c.body + "\n"
			root, m := notUtf8Layer(t, map[string]string{review: text}, func(s string) string {
				return strings.Replace(s, `"agents": {`, `"agents": {"reviewer": "`+review+`", `, 1)
			})
			var fs []findings.Finding
			checkAgentsMap(root, m, &fs)
			var got []string
			for _, f := range fs {
				if f.Rule != "profile-frontmatter" || f.Path != review {
					t.Errorf("finding %+v", f)
				}
				got = append(got, f.Message)
			}
			slices.Sort(got)
			if !slices.Equal(got, c.want) {
				t.Errorf("messages %q; want %q", got, c.want)
			}
		})
	}
}
