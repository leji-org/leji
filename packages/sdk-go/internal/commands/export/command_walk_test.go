package export

import (
	"crypto/sha256"
	"encoding/hex"
	"go/ast"
	"go/parser"
	gotoken "go/token"
	"go/types"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/viewer"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

// Every command that hands an in-repository path to a resolver resolves it by the
// containment walk, from the root the command judged, and acts on the location the walk
// returns. Each export site is driven here under a root reached through a link, with a
// link in the repository that climbs out of it, enters outside/, steps back and names a
// target inside again. Each case runs twice, with outside/ present and with it removed,
// and the outcome is the same both times: what stands outside the layer root decides
// nothing. Where the export writes, the whole fixture is compared before and after.

// linked is the fixture: base/ holding the layer repo/, a link via -> repo that every
// command is given as its root, and outside/ with one file in it.
type linked struct {
	base, R, via, outside string
}

// linkedLayer copies the example layer (or makes an empty repository when from is
// empty) under a fresh base/, links via to it, and plants outside/.
func linkedLayer(t *testing.T, from string) linked {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	l := linked{base: base, R: filepath.Join(base, "repo"), via: filepath.Join(base, "via"), outside: filepath.Join(base, "outside")}
	if from == "" {
		if err := os.Mkdir(l.R, 0o755); err != nil {
			t.Fatal(err)
		}
	} else if err := os.CopyFS(l.R, withoutLeji{os.DirFS(from)}); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("repo", l.via); err != nil {
		t.Skipf("symbolic links are not available here: %v", err)
	}
	writeUnder(t, l.outside, "sentinel.txt", "outside the repository\n")
	return l
}

// exampleLayer is the example layer the reference's own walk tests copy.
func exampleLayer(t *testing.T) linked {
	t.Helper()
	wd, _ := os.Getwd()
	return linkedLayer(t, filepath.Join(wd, "..", "..", "..", "..", "..", "examples", "monorepo"))
}

// outAndBack plants a link at rel in the repository whose text climbs out of it, enters
// outside/, steps back and names target in the repository again.
func outAndBack(t *testing.T, R, rel, target string) {
	t.Helper()
	abs := filepath.Join(R, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	text := strings.Repeat("../", strings.Count(rel, "/")+1) + "outside/../repo/" + target
	if err := os.Symlink(filepath.FromSlash(text), abs); err != nil {
		t.Fatal(err)
	}
}

// sameInBoth runs check on a fresh fixture with outside/ present, then on another with
// it removed, and requires the expected answer from both.
func sameInBoth[T any](t *testing.T, fresh func(t *testing.T) linked, check func(l linked) T, want T, what string) {
	t.Helper()
	present := fresh(t)
	got := check(present)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s, with outside/ present: got %#v, want %#v", what, got, want)
	}
	absent := fresh(t)
	if err := os.RemoveAll(absent.outside); err != nil {
		t.Fatal(err)
	}
	got = check(absent)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s, with outside/ removed: got %#v, want %#v", what, got, want)
	}
}

// treeOf is every path under dir with its kind and bytes, links by their text,
// following nothing, so a write anywhere in the fixture (inside or outside) shows.
func treeOf(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	err := filepath.WalkDir(dir, func(abs string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, abs)
		rel = filepath.ToSlash(rel)
		switch {
		case rel == ".":
		case d.Type()&fs.ModeSymlink != 0:
			target, _ := os.Readlink(abs)
			out = append(out, rel+" -> "+filepath.ToSlash(target))
		case d.IsDir():
			out = append(out, rel+"/")
		default:
			body, rerr := os.ReadFile(abs)
			if rerr != nil {
				return rerr
			}
			sum := sha256.Sum256(body)
			out = append(out, rel+" "+hex.EncodeToString(sum[:]))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func manifestOf(t *testing.T, root string) *manifest.Manifest {
	t.Helper()
	m := manifest.LoadManifest(root).Manifest
	if m == nil {
		t.Fatal("the fixture has a manifest")
	}
	return m
}

// outcome is one export over the fixture: the refusal's reason ("" when it wrote),
// whether the fixture's tree moved, inside or outside, and whether .leji/viewer exists.
type outcome struct {
	Reason  string
	Changed bool
	Viewer  bool
}

func exportOutcome(t *testing.T, l linked, out string, m *manifest.Manifest) outcome {
	t.Helper()
	if m == nil {
		m = manifestOf(t, l.via)
	}
	before := treeOf(t, l.base)
	_, err := BuildViewer(l.via, m, out, Options{})
	_, statErr := os.Lstat(filepath.Join(l.R, ".leji", "viewer"))
	return outcome{Reason: refusalReason(err), Changed: !slices.Equal(before, treeOf(t, l.base)), Viewer: statErr == nil}
}

// refusalReason is the refusal's reason, without the path it names.
func refusalReason(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	switch {
	case strings.Contains(msg, "resolves outside the repository"):
		return "outside"
	case strings.Contains(msg, "cannot be resolved"):
		return "unresolvable"
	case strings.Contains(msg, "(private)"):
		return "private"
	case strings.Contains(msg, "neither empty nor a previous viewer export"):
		return "occupied"
	}
	return msg
}

// outsideTree is the fixture's tree outside the repository, which no run may change.
func outsideTree(t *testing.T, l linked) []string {
	return slices.DeleteFunc(treeOf(t, l.base), func(line string) bool {
		return strings.HasPrefix(line, "repo/") || strings.HasPrefix(line, "repo ")
	})
}

func exists(abs string) bool {
	_, err := os.Lstat(abs)
	return err == nil
}

func TestCommandWalkExportDefaultOutputLinkedOutAndBackIsRefusedAndNothingIsWritten(t *testing.T) {
	plant := func(t *testing.T) linked {
		l := exampleLayer(t)
		writeUnder(t, l.R, "published/index.html", exportMarker+"-->\n")
		writeUnder(t, l.R, "published/stale.txt", "from a previous export\n")
		outAndBack(t, l.R, ".leji/dist", "published")
		return l
	}
	sameInBoth(t, plant, func(l linked) outcome { return exportOutcome(t, l, "", nil) },
		outcome{Reason: "outside"}, "the default output")
}

func TestCommandWalkExportParentOfTheOutputPathLinkedOutAndBackIsRefusedAndNothingIsWritten(t *testing.T) {
	plant := func(t *testing.T) linked {
		l := exampleLayer(t)
		if err := os.Mkdir(filepath.Join(l.R, "landing"), 0o755); err != nil {
			t.Fatal(err)
		}
		outAndBack(t, l.R, "via-out", "landing")
		return l
	}
	sameInBoth(t, plant, func(l linked) outcome { return exportOutcome(t, l, "via-out/site", nil) },
		outcome{Reason: "outside"}, "--out via-out/site")
}

func TestCommandWalkExportAbsoluteOutSpelledThroughTheReceivedRootIsWritten(t *testing.T) {
	l := exampleLayer(t)
	outside := outsideTree(t, l)
	if o := exportOutcome(t, l, filepath.Join(l.via, "site"), nil); o.Reason != "" {
		t.Fatalf("refused: %s", o.Reason)
	}
	if !exists(filepath.Join(l.R, "site", "index.html")) {
		t.Fatal("the export is at repo/site")
	}
	if !slices.Equal(outsideTree(t, l), outside) {
		t.Fatal("nothing is written outside the repository")
	}
}

func TestCommandWalkExportRelativeOutClimbingBackInByTheReceivedRootNameIsWritten(t *testing.T) {
	l := exampleLayer(t)
	outside := outsideTree(t, l)
	if o := exportOutcome(t, l, filepath.Join("..", "via", "site"), nil); o.Reason != "" {
		t.Fatalf("refused: %s", o.Reason)
	}
	if !exists(filepath.Join(l.R, "site", "index.html")) {
		t.Fatal("the export is at repo/site")
	}
	if !slices.Equal(outsideTree(t, l), outside) {
		t.Fatal("nothing is written outside the repository")
	}
}

func TestCommandWalkExportDotDotAfterALinkInARelativeOutCancelsTheNameBeforeIt(t *testing.T) {
	l := exampleLayer(t)
	if err := os.MkdirAll(filepath.Join(l.R, "storage", "deep"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("storage", "deep"), filepath.Join(l.R, "hop")); err != nil {
		t.Fatal(err)
	}
	if o := exportOutcome(t, l, "hop/../site", nil); o.Reason != "" {
		t.Fatalf("refused: %s", o.Reason)
	}
	if !exists(filepath.Join(l.R, "site", "index.html")) {
		t.Fatal("the export is at repo/site")
	}
	if got := treeOf(t, filepath.Join(l.R, "storage")); !slices.Equal(got, []string{"deep/"}) {
		t.Fatalf("nothing is written under repo/storage: %v", got)
	}
}

func TestCommandWalkExportDotDotAfterARegularFileInARelativeOutCancelsTheNameBeforeIt(t *testing.T) {
	l := exampleLayer(t)
	writeUnder(t, l.R, "plain.txt", "a regular file\n")
	if o := exportOutcome(t, l, "plain.txt/../site2", nil); o.Reason != "" {
		t.Fatalf("refused: %s", o.Reason)
	}
	if !exists(filepath.Join(l.R, "site2", "index.html")) {
		t.Fatal("the export is at repo/site2")
	}
}

func TestCommandWalkExportOutputPathThroughALoopCannotBeResolvedAndNothingIsWritten(t *testing.T) {
	l := exampleLayer(t)
	if err := os.Symlink("loop-b", filepath.Join(l.R, "loop-a")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("loop-a", filepath.Join(l.R, "loop-b")); err != nil {
		t.Fatal(err)
	}
	got := exportOutcome(t, l, filepath.Join(l.via, "loop-a", "site"), nil)
	if want := (outcome{Reason: "unresolvable"}); got != want {
		t.Fatalf("got %#v, want %#v", got, want)
	}
}

func TestCommandWalkExportTheOutputPathIsRefusedBeforeGenerationOnALayerWithAnError(t *testing.T) {
	l := exampleLayer(t)
	if err := os.Remove(filepath.Join(l.R, "docs", "context", "system.md")); err != nil {
		t.Fatal(err)
	}
	gen, err := viewer.GenerateViewer(l.R, manifestOf(t, l.R))
	if err != nil || !findings.HasErrors(gen.Findings) {
		t.Fatalf("the fixture has an error finding at generation (%v)", err)
	}
	if err := os.RemoveAll(filepath.Join(l.R, ".leji")); err != nil {
		t.Fatal(err)
	}
	got := exportOutcome(t, l, ".leji/work", nil)
	if got.Reason != "private" || got.Viewer {
		t.Fatalf("got %#v, want the private refusal and no .leji/viewer", got)
	}
}

func TestCommandWalkExportTrailingSeparatorOnOutOverARegularFileIsTheOccupiedTarget(t *testing.T) {
	l := exampleLayer(t)
	writeUnder(t, l.R, "notes.md", "a regular file\n")
	got := exportOutcome(t, l, "notes.md/", nil)
	if got.Reason != "occupied" || got.Changed {
		t.Fatalf("got %#v, want the occupied refusal and nothing written", got)
	}
}

// stderrOf runs fn with the process's standard error captured.
func stderrOf(t *testing.T, fn func()) string {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	saved := os.Stderr
	os.Stderr = w
	done := make(chan string)
	go func() {
		body, _ := io.ReadAll(r)
		done <- string(body)
	}()
	defer func() { os.Stderr = saved }()
	fn()
	_ = w.Close()
	os.Stderr = saved
	return <-done
}

func TestCommandWalkExportBoundaryNoticeLeavesAContentLinkByWayOfOutsideOutSilently(t *testing.T) {
	plant := func(t *testing.T) linked {
		l := exampleLayer(t)
		writeUnder(t, l.R, ".leji/work/notes.md", "# work\n")
		outAndBack(t, l.R, "docs/work-notes.md", ".leji/work/notes.md")
		return l
	}
	type notice struct{ Notice, Exported bool }
	sameInBoth(t, plant, func(l linked) notice {
		said := stderrOf(t, func() { exportOutcome(t, l, "site", nil) })
		return notice{
			Notice:   strings.Contains(said, "work-notes.md"),
			Exported: exists(filepath.Join(l.R, "site", "content", "work-notes.md")),
		}
	}, notice{}, "the boundary notice")
}

// The overview lies under the context root, so generation reports it outside the layer
// root first and the export stops there, with nothing exported: the content walk is not
// reached from a context root that leaves the repository.
func TestCommandWalkExportContentRootLinkedOutAndBackExportsNothing(t *testing.T) {
	plant := func(t *testing.T) linked {
		l := exampleLayer(t)
		outAndBack(t, l.R, "ctx", "docs")
		return l
	}
	type exported struct {
		Wrote  bool
		Errors []string
		Site   bool
	}
	sameInBoth(t, plant, func(l linked) exported {
		m := manifestOf(t, l.via)
		m.RootPath = "ctx/"
		r, err := BuildViewer(l.via, m, "site", Options{})
		if err != nil {
			t.Fatalf("export: %v", err)
		}
		var errs []string
		for _, f := range r.Findings {
			if f.Severity == findings.Error {
				errs = append(errs, f.Message)
			}
		}
		return exported{Wrote: r.Wrote, Errors: errs, Site: exists(filepath.Join(l.R, "site"))}
	}, exported{Errors: []string{"overview.md resolves outside the layer root"}}, "the content root")
}

func TestCommandWalkExportCarriedSourceUnderADirectoryLinkedOutAndBackIsNotOpened(t *testing.T) {
	plant := func(t *testing.T) linked {
		l := exampleLayer(t)
		outAndBack(t, l.R, "docs/linked-dir", "docs/domain")
		return l
	}
	// The site is a closure in BuildViewer; this is the open it builds, on the walk.
	sameInBoth(t, plant, func(l linked) bool {
		src, err := fsx.OpenVerifiedSourceUnderRoot(l.R, filepath.Join(l.R, "docs", "linked-dir", "glossary.md"),
			func(string) bool { return true })
		if err != nil {
			t.Fatal(err)
		}
		if src.File != nil {
			_ = src.File.Close()
		}
		return src.File == nil
	}, true, "the verified open on the walk")
}

func TestCommandWalkExportChromeTreeEntryLinkedOutAndBackIsNotExported(t *testing.T) {
	plant := func(t *testing.T) linked {
		l := exampleLayer(t)
		writeUnder(t, l.R, "decoy/extra.js", "// not generated\n")
		return l
	}
	type chrome struct {
		Reason string
		Extra  bool
	}
	sameInBoth(t, plant, func(l linked) chrome {
		m := manifestOf(t, l.via)
		if _, err := viewer.GenerateViewer(l.via, m); err != nil {
			t.Fatal(err)
		}
		outAndBack(t, l.R, ".leji/viewer/assets/extra", "decoy")
		o := exportOutcome(t, l, "site", m)
		return chrome{Reason: o.Reason, Extra: exists(filepath.Join(l.R, "site", "assets", "extra"))}
	}, chrome{}, "the chrome tree")
}

func TestCommandWalkExportAnInheritingProfilePageIsWrittenUnderTheExportContent(t *testing.T) {
	// A guard: the page is judged by the walk from the root and kept under the export's
	// own content location, never by a resolution of the export's directory.
	l := exampleLayer(t)
	if o := exportOutcome(t, l, "site", nil); o.Reason != "" {
		t.Fatalf("refused: %s", o.Reason)
	}
	if !exists(filepath.Join(l.R, "site", "content", "agents", "thought-partner.md")) {
		t.Fatal("the profile page is in the export")
	}
}

// The three-way form hands the resolved root to two calls, so they run one walk only if
// the location form, handed that root, resolves it to itself.
func TestCommandWalkTheLocationFormHandsTheResolvedRootBackUnchangedUnderALinkedRoot(t *testing.T) {
	l := exampleLayer(t)
	if got, ok := fsx.ResolvedUnderRoot(l.R, l.R); !ok || got != l.R {
		t.Fatalf("ResolvedUnderRoot(R, R) = %q, %v", got, ok)
	}
	if got, ok := fsx.ResolvedUnderRoot(l.via, l.via); !ok || got != l.R {
		t.Fatalf("ResolvedUnderRoot(via, via) = %q, %v", got, ok)
	}
	upper := strings.ToUpper(l.via)
	if _, err := os.Lstat(upper); upper == l.via || err != nil {
		return // a case-sensitive volume
	}
	// A case-insensitive volume, with the root given in another letter case.
	R := fsx.GuardRoot(upper)
	if R != l.R {
		t.Fatalf("GuardRoot(upper) = %q, want %q", R, l.R)
	}
	if got, ok := fsx.ResolvedUnderRoot(R, R); !ok || got != l.R {
		t.Fatalf("ResolvedUnderRoot(R, R) = %q, %v", got, ok)
	}
	if got, ok := fsx.ResolvedUnderRoot(upper, upper); !ok || got != l.R {
		t.Fatalf("ResolvedUnderRoot(upper, upper) = %q, %v", got, ok)
	}
}

// --- the source audit ---------------------------------------------------------

// Go's commands call os directly, and fsx reads the filesystem through package variables
// only its own tests can rebind, so no recorder sees a command's calls. The audit stands
// in: every resolution then enters fsx through an entry that walks from a root.

// moduleSources is every production source file of this module outside fsx, parsed.
func moduleSources(t *testing.T) map[string]*ast.File {
	t.Helper()
	wd, _ := os.Getwd()
	module := filepath.Join(wd, "..", "..", "..")
	fset := gotoken.NewFileSet()
	out := map[string]*ast.File{}
	err := filepath.WalkDir(module, func(abs string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(module, abs)
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			if rel == "internal/fsx" || (rel != "." && strings.HasPrefix(d.Name(), ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			return nil
		}
		file, perr := parser.ParseFile(fset, abs, nil, 0)
		if perr != nil {
			return perr
		}
		out[rel] = file
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(out) < 20 {
		t.Fatalf("the audit found only %d source files", len(out))
	}
	return out
}

// packageCalls is every call of pkg.Name in file, with the function it sits in.
func packageCalls(file *ast.File, pkg string, each func(name, enclosing string, call *ast.CallExpr)) {
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			if x, ok := sel.X.(*ast.Ident); ok && x.Name == pkg {
				each(sel.Sel.Name, fn.Name.Name, call)
			}
			return true
		})
	}
}

func TestCommandWalkSourceAuditNoRootlessOrNativeResolutionOutsideTheWalk(t *testing.T) {
	sources := moduleSources(t)
	var found []string
	for rel, file := range sources {
		packageCalls(file, "filepath", func(name, enclosing string, _ *ast.CallExpr) {
			if name == "EvalSymlinks" {
				found = append(found, rel+": "+enclosing+" calls filepath.EvalSymlinks")
			}
		})
		packageCalls(file, "fsx", func(name, enclosing string, _ *ast.CallExpr) {
			if name == "ResolvedPath" || name == "ResolvedPathUnder" || name == "OpenVerifiedSource" {
				found = append(found, rel+": "+enclosing+" calls fsx."+name)
			}
		})
	}
	sort.Strings(found)
	if len(found) > 0 {
		t.Fatalf("root-less or native resolutions outside the walk:\n  %s", strings.Join(found, "\n  "))
	}
}

func TestCommandWalkSourceAuditEveryRootCarryingEntryIsHandedTheJudgedRoot(t *testing.T) {
	// The root-carrying entries: every exported fsx function whose first parameter is a
	// root, the root's own resolution excepted.
	wd, _ := os.Getwd()
	fsxDir := filepath.Join(wd, "..", "..", "fsx")
	entries, err := os.ReadDir(fsxDir)
	if err != nil {
		t.Fatal(err)
	}
	carrying := map[string]bool{}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		file, err := parser.ParseFile(gotoken.NewFileSet(), filepath.Join(fsxDir, e.Name()), nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Recv != nil || !fn.Name.IsExported() || fn.Name.Name == "GuardRoot" {
				continue
			}
			params := fn.Type.Params.List
			if len(params) == 0 || len(params[0].Names) == 0 {
				continue
			}
			if first := params[0].Names[0].Name; first == "root" || first == "rootAbs" {
				carrying[fn.Name.Name] = true
			}
		}
	}
	if !carrying["ResolvedUnderRoot"] || !carrying["GuardedWrite"] || !carrying["OpenVerifiedSourceUnderRoot"] {
		t.Fatalf("the entries were not found: %v", carrying)
	}
	allowed := map[string]bool{"root": true, "rootAbs": true, "rootReal": true, "resolvedRoot": true}
	sources := moduleSources(t)
	var handed []string
	for rel, file := range sources {
		packageCalls(file, "fsx", func(name, enclosing string, call *ast.CallExpr) {
			if !carrying[name] || len(call.Args) == 0 {
				return
			}
			arg := types.ExprString(call.Args[0])
			if allowed[arg] || strings.HasPrefix(arg, "fsx.GuardRoot(") {
				return
			}
			// The one exception: git's own directories, handed as the root to ask whether a
			// hook target is per-clone state. Git does not carry them in a commit.
			if rel == "internal/commands/init/init.go" && (arg == "gitDir" || arg == "commonDir") {
				return
			}
			handed = append(handed, rel+": "+enclosing+" hands "+arg+" to fsx."+name)
		})
	}
	sort.Strings(handed)
	if len(handed) > 0 {
		t.Fatalf("root-carrying entries handed another root:\n  %s", strings.Join(handed, "\n  "))
	}
}
