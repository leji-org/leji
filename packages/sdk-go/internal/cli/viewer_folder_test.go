package cli

import (
	"bytes"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// Generating the viewer writes in `.leji/viewer/` and in no other folder, whatever links
// stand in the repository. A viewer folder that is somewhere else ends the run before a
// byte is written; a link below it that leads out keeps that one file from being written.
// Each refusal is read by its rule and its whole message, and the tree is compared before
// and after. The Node and Python CLIs run the same cases.

// viewerFolderCommands is every command that generates the viewer and ends, the export to
// the folder an earlier export stands in among them.
var viewerFolderCommands = [][]string{
	{"viewer"}, {"viewer", "build", "--out", "site"}, {"export", "--out", "site"},
}

// viewerFolderRun is one command under --json: its exit code and its error findings.
func viewerFolderRun(t *testing.T, dir string, args ...string) (int, []map[string]any) {
	t.Helper()
	code, payload, _ := runJSON(t, append(slices.Clone(args), "--json", "--root", dir))
	errors := []map[string]any{}
	for _, f := range findingsOf(payload) {
		if f["severity"] == "error" {
			errors = append(errors, f)
		}
	}
	return code, errors
}

// viewerFolderGenerates requires a viewer command that ends well.
func viewerFolderGenerates(t *testing.T, dir string, args ...string) {
	t.Helper()
	if code, errors := viewerFolderRun(t, dir, args...); code != 0 || len(errors) != 0 {
		t.Fatalf("%v: exit %d, %v", args, code, errors)
	}
}

func viewerFolderPut(t *testing.T, dir, rel, body string) {
	t.Helper()
	at := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(at, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func viewerFolderLink(t *testing.T, dir, rel, target string) {
	t.Helper()
	at := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.FromSlash(target), at); err != nil {
		t.Fatal(err)
	}
}

func viewerFolderMkdir(t *testing.T, at string) {
	t.Helper()
	if err := os.MkdirAll(at, 0o755); err != nil {
		t.Fatal(err)
	}
}

// viewerFolderLayer is a layer with an earlier export at `site`, a folder `team/` with
// pages of its own, and no `.leji/`.
func viewerFolderLayer(t *testing.T) string {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "repo")
	copyFixture(t, "valid-unified-leji-fresh", dir)
	viewerFolderGenerates(t, dir, "export", "--out", "site")
	if err := os.RemoveAll(filepath.Join(dir, ".leji")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "docs", "overview.md")); err != nil {
		t.Fatal(err)
	}
	viewerFolderPut(t, dir, "site/content/earlier.md", "from the earlier export\n")
	viewerFolderPut(t, dir, "team/index.html", "a page of the team\n")
	viewerFolderPut(t, dir, "team/viewer/index.html", "another page of the team\n")
	return dir
}

func viewerFolderRefused(why string) []map[string]any {
	return []map[string]any{{
		"rule": "viewer-target-refused", "severity": "error", "path": ".leji/viewer",
		"message": "refusing to generate the viewer: .leji/viewer/ " + why + "; remove the symlink",
	}}
}

// viewerFolderTree is every entry at and under root by its slash-separated name below it:
// a link by its target, a file by its bytes.
func viewerFolderTree(t *testing.T, root string) map[string]string {
	t.Helper()
	tree := map[string]string{}
	for at, held := range treeOf(t, root) {
		tree[filepath.ToSlash(strings.TrimPrefix(strings.TrimPrefix(at, root), string(filepath.Separator)))] = held
	}
	return tree
}

// viewerFolderSame requires two trees to be one, and names the entries that differ.
func viewerFolderSame(t *testing.T, got, want map[string]string, what string) {
	t.Helper()
	differ := []string{}
	for name, held := range want {
		if now, stands := got[name]; !stands || now != held {
			differ = append(differ, name)
		}
	}
	for name := range got {
		if _, stood := want[name]; !stood {
			differ = append(differ, name)
		}
	}
	if len(differ) > 0 {
		slices.Sort(differ)
		t.Fatalf("%s: these entries differ: %q", what, differ)
	}
}

// viewerFolderRefuses runs every command over dir and requires each to exit 1 with these
// errors and to leave what tree reads as it was.
func viewerFolderRefuses(t *testing.T, dir string, want []map[string]any, tree func() map[string]string) {
	t.Helper()
	before := tree()
	for _, args := range viewerFolderCommands {
		code, errors := viewerFolderRun(t, dir, args...)
		slices.SortFunc(errors, func(a, b map[string]any) int {
			return strings.Compare(a["path"].(string), b["path"].(string))
		})
		if code != 1 || !reflect.DeepEqual(errors, want) {
			t.Fatalf("%v: exit %d\n got %v\nwant %v", args, code, errors, want)
		}
		viewerFolderSame(t, tree(), before, strings.Join(args, " ")+": the tree as it was")
	}
}

func TestViewerFolderLinkedElsewhereIsRefusedAndNothingIsWritten(t *testing.T) {
	for _, c := range []struct {
		name  string
		plant func(t *testing.T, dir string)
	}{
		{"a folder with a page of its own", func(t *testing.T, dir string) {
			viewerFolderLink(t, dir, ".leji/viewer", "../team")
		}},
		{"an empty folder", func(t *testing.T, dir string) {
			viewerFolderMkdir(t, filepath.Join(dir, "empty"))
			viewerFolderLink(t, dir, ".leji/viewer", "../empty")
		}},
		{"a folder, through two links", func(t *testing.T, dir string) {
			viewerFolderLink(t, dir, "hop", "team")
			viewerFolderLink(t, dir, ".leji/viewer", "../hop")
		}},
		{"nothing, inside the repository", func(t *testing.T, dir string) {
			viewerFolderLink(t, dir, ".leji/viewer", "../nowhere")
		}},
		{"a folder that holds viewer/, .leji itself being the link", func(t *testing.T, dir string) {
			viewerFolderLink(t, dir, ".leji", "team")
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := viewerFolderLayer(t)
			c.plant(t, dir)
			viewerFolderRefuses(t, dir, viewerFolderRefused("resolves outside .leji/viewer/"),
				func() map[string]string { return viewerFolderTree(t, dir) })
		})
	}
}

func TestViewerFolderNoServerStartsForOneThatIsSomewhereElse(t *testing.T) {
	dir := viewerFolderLayer(t)
	viewerFolderLink(t, dir, ".leji/viewer", "../team")
	before := viewerFolderTree(t, dir)
	var output bytes.Buffer
	ended := pipeRun{
		args: []string{"viewer", "serve", "--port", "0", "--root", dir}, dir: dir, stdout: &output, stderr: &output,
	}.start(t).wait(t)
	want := "error   viewer-target-refused .leji/viewer: " +
		viewerFolderRefused("resolves outside .leji/viewer/")[0]["message"].(string) + "\nfailed (1 error, 0 warnings)\n"
	if ended.code != 1 || output.String() != want {
		t.Fatalf("exit %d\n got %q\nwant %q", ended.code, output.String(), want)
	}
	viewerFolderSame(t, viewerFolderTree(t, dir), before, "the tree as it was")
}

// viewerFolderOutside is the error of a generated file whose place is outside the viewer
// folder.
func viewerFolderOutside(rel string) map[string]any {
	return map[string]any{
		"rule": "artifact-parse", "severity": "error", "path": rel,
		"message": "viewer path " + rel + " resolves outside .leji/viewer/",
	}
}

// besideTheViewer is the tree without `.leji/` and without the page the viewer may add to
// the content.
func besideTheViewer(t *testing.T, dir string) map[string]string {
	t.Helper()
	tree := viewerFolderTree(t, dir)
	maps.DeleteFunc(tree, func(rel, _ string) bool {
		return rel == ".leji" || strings.HasPrefix(rel, ".leji/") || rel == "docs/overview.md"
	})
	return tree
}

func TestViewerFolderALinkedAssetsFolderOutsideItGetsNoAsset(t *testing.T) {
	plain := viewerFolderLayer(t)
	viewerFolderGenerates(t, plain, "viewer")
	entries, err := os.ReadDir(filepath.Join(plain, ".leji", "viewer", "assets"))
	if err != nil {
		t.Fatal(err)
	}
	var want []map[string]any
	for _, e := range entries {
		want = append(want, viewerFolderOutside(".leji/viewer/assets/"+e.Name()))
	}
	dir := viewerFolderLayer(t)
	viewerFolderPut(t, dir, "team/docsify.min.js", "a script of the team\n")
	viewerFolderLink(t, dir, ".leji/viewer/assets", "../../team")
	viewerFolderRefuses(t, dir, want, func() map[string]string { return besideTheViewer(t, dir) })
}

func TestViewerFolderAGeneratedFileLinkedOutsideItIsNotWritten(t *testing.T) {
	for _, target := range []string{"team/index.html", "team/new.html"} {
		t.Run(target, func(t *testing.T) {
			dir := viewerFolderLayer(t)
			viewerFolderLink(t, dir, ".leji/viewer/index.html", "../../"+target)
			viewerFolderRefuses(t, dir, []map[string]any{viewerFolderOutside(".leji/viewer/index.html")},
				func() map[string]string { return besideTheViewer(t, dir) })
		})
	}
}

func TestViewerFolderAFirstRunASecondOneAndLinksInsideItAreGenerated(t *testing.T) {
	plain := viewerFolderLayer(t)
	viewerFolderGenerates(t, plain, "viewer")
	first := viewerFolderTree(t, plain)
	viewerFolderGenerates(t, plain, "viewer")
	viewerFolderSame(t, viewerFolderTree(t, plain), first, "the tree of the first run after the second")

	dir := viewerFolderLayer(t)
	linked, generated := filepath.Join(dir, ".leji", "viewer"), filepath.Join(plain, ".leji", "viewer")
	viewerFolderPut(t, dir, ".leji/viewer/alternate.html", "an earlier page\n")
	viewerFolderMkdir(t, filepath.Join(linked, "vendor"))
	viewerFolderLink(t, dir, ".leji/viewer/index.html", "alternate.html")
	viewerFolderLink(t, dir, ".leji/viewer/_sidebar.md", "sidebar.md")
	viewerFolderLink(t, dir, ".leji/viewer/assets", "vendor")
	viewerFolderGenerates(t, dir, "viewer")
	for name, end := range map[string]string{
		"index.html": "alternate.html", "_sidebar.md": "sidebar.md", "assets": "vendor",
	} {
		if text, err := os.Readlink(filepath.Join(linked, name)); err != nil || text != end {
			t.Fatalf("%s is no longer the link: %q, %v", name, text, err)
		}
		viewerFolderSame(t, viewerFolderTree(t, filepath.Join(linked, end)),
			viewerFolderTree(t, filepath.Join(generated, name)), end+" holds what "+name+" generates")
	}
}

func TestViewerFolderTheThreeOtherRefusalsKeepTheirWords(t *testing.T) {
	for _, c := range [][2]string{
		{"resolves outside the repository", "../../away"},
		{"cannot be resolved (permission or I/O error)", "viewer"},
		{"resolves into .leji/work (private)", "work/chrome"},
	} {
		t.Run(c[0], func(t *testing.T) {
			dir := viewerFolderLayer(t)
			viewerFolderMkdir(t, filepath.Join(filepath.Dir(dir), "away"))
			viewerFolderPut(t, dir, ".leji/work/chrome/index.html", "a private page\n")
			viewerFolderLink(t, dir, ".leji/viewer", c[1])
			viewerFolderRefuses(t, dir, viewerFolderRefused(c[0]),
				func() map[string]string { return viewerFolderTree(t, filepath.Dir(dir)) })
		})
	}
}
