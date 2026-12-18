package cli

import (
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	initcmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/init"
)

// The atomic writer through the commands and the onboarding guard: whatever a
// repository carries at a destination's `<target>.leji-tmp` is never followed, written,
// renamed or removed, and the command writes its file. Mirrors the reference's
// test/atomic-writer.test.ts; the writer's own tests are in internal/fsx.

const atomicWriterKeep = "KEEP\n"

// atomicWriterTempDir is a temp directory, resolved (macOS hands out /var -> /private/var).
func atomicWriterTempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

// atomicWriterTree is every entry under dir, recursively and sorted: a link's text, a
// directory, or a file's bytes and mode. Equal snapshots mean nothing under dir changed.
func atomicWriterTree(t *testing.T, dir string) []string {
	t.Helper()
	out := []string{}
	var walk func(rel string)
	walk = func(rel string) {
		entries, err := os.ReadDir(filepath.Join(dir, rel))
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			r := e.Name()
			if rel != "" {
				r = rel + "/" + e.Name()
			}
			abs := filepath.Join(dir, r)
			info, err := os.Lstat(abs)
			if err != nil {
				t.Fatal(err)
			}
			switch {
			case info.Mode()&fs.ModeSymlink != 0:
				text, err := os.Readlink(abs)
				if err != nil {
					t.Fatal(err)
				}
				out = append(out, r+" -> "+text)
			case info.IsDir():
				out = append(out, r+"/")
				walk(r)
			default:
				body, err := os.ReadFile(abs)
				if err != nil {
					t.Fatal(err)
				}
				out = append(out, fmt.Sprintf("%s = %s %o", r, strconv.Quote(string(body)), info.Mode().Perm()))
			}
		}
	}
	walk("")
	return out
}

func atomicWriterWrite(t *testing.T, abs, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func atomicWriterLink(t *testing.T, text, at string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(text, at); err != nil {
		t.Fatal(err)
	}
}

func atomicWriterListing(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

// --- the host, its source, and the CLI ----------------------------------------

const atomicWriterMount = "product-context"

// atomicWriterHosts is what the command tests share: the source the mount resolves to,
// built once per test, and the bytes each command writes on a plain host.
type atomicWriterHosts struct {
	sibling string
	written map[string][]byte
}

// atomicWriterNewHosts builds the `acme-sibling` recipe once. A `--fetch` run only
// reads it.
func atomicWriterNewHosts(t *testing.T) *atomicWriterHosts {
	t.Helper()
	sibling := filepath.Join(atomicWriterTempDir(t), "sibling")
	buildAcmeSibling(t, sibling)
	return &atomicWriterHosts{sibling: sibling, written: map[string][]byte{}}
}

// hostLayer is a committed host layer that mounts the sibling at `a`, resolvable
// through a hint, beside a directory of its own outside it.
func (h *atomicWriterHosts) hostLayer(t *testing.T) (parent, root string) {
	t.Helper()
	parent = atomicWriterTempDir(t)
	root = filepath.Join(parent, "host")
	copyFixture(t, "warn-update-pin", root)
	atomicWriterWrite(t, filepath.Join(root, "KEEP.md"), atomicWriterKeep)
	atomicWriterWrite(t, filepath.Join(root, "keepdir", "inside.md"), atomicWriterKeep)
	atomicWriterWrite(t, filepath.Join(parent, "away", "outside.md"), atomicWriterKeep)
	recipeGit(t, root, "init", "-q", "-b", "main", ".")
	// Git's automatic maintenance runs detached and writes under .git, so a fixture that is snapshotted turns it off.
	recipeGit(t, root, "config", "maintenance.auto", "false")
	recipeGit(t, root, "add", "-A")
	recipeGit(t, root, "commit", "-q", "-m", "seed")
	hint := `{"mounts":{"` + atomicWriterMount + `":{"repo":` + strconv.Quote(h.sibling) + "}}}\n"
	atomicWriterWrite(t, filepath.Join(root, ".leji", "mounts.local.json"), hint)
	return parent, root
}

// leji runs the CLI. The declared source is a locator no test may reach, so it is
// routed at git's own level to the sibling.
func (h *atomicWriterHosts) leji(t *testing.T, args []string) (code int, stdout, stderr string) {
	t.Helper()
	withSourceRoutedTo(t, h.sibling, func() { code, stdout, stderr = captureRun(t, args) })
	return code, stdout, stderr
}

// plainBytes is the bytes a command writes to its destination on a host with nothing
// at its temp sibling, from one run of its own.
func (h *atomicWriterHosts) plainBytes(t *testing.T, cmd atomicWriterCommand) []byte {
	t.Helper()
	if known, ok := h.written[cmd.name]; ok {
		return known
	}
	_, root := h.hostLayer(t)
	if code, out, errs := h.leji(t, cmd.args(root)); code != 0 {
		t.Fatalf("%s, plain: %d %s%s", cmd.name, code, out, errs)
	}
	body, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(cmd.dest)))
	if err != nil {
		t.Fatal(err)
	}
	h.written[cmd.name] = body
	return body
}

type atomicWriterCommand struct {
	name string
	// dest is the destination, relative to the root.
	dest string
	args func(root string) []string
	// line is the line stdout carries on success.
	line string
}

var atomicWriterCiDest = map[string]string{
	"github":   ".github/workflows/leji.yml",
	"gitlab":   ".gitlab-ci.yml",
	"circleci": ".circleci/config.yml",
	"azure":    ".azure-pipelines/leji.yml",
}

func atomicWriterCi(provider string) atomicWriterCommand {
	return atomicWriterCommand{
		name: "ci --provider " + provider,
		dest: atomicWriterCiDest[provider],
		args: func(root string) []string { return []string{"ci", "--root", root, "--provider", provider} },
		line: "Wrote " + atomicWriterCiDest[provider],
	}
}

var atomicWriterUpdatePin = atomicWriterCommand{
	name: "mounts update-pin " + atomicWriterMount + " --fetch",
	dest: "leji.json",
	args: func(root string) []string {
		return []string{"mounts", "update-pin", atomicWriterMount, "--fetch", "--root", root}
	},
	line: "Updated leji.json: " + atomicWriterMount + " pin " + oidA[:12] + " → " + oidB[:12],
}

// atomicWriterPlantTempLink plants a link at `<dest>.leji-tmp` naming target (relative
// to the root, or beside it).
func atomicWriterPlantTempLink(t *testing.T, root, dest, target string, outside bool) string {
	t.Helper()
	at := filepath.Join(root, filepath.FromSlash(dest)+".leji-tmp")
	named := filepath.Join(root, filepath.FromSlash(target))
	if outside {
		named = filepath.Join(root, "..", filepath.FromSlash(target))
	}
	text, err := filepath.Rel(filepath.Dir(at), named)
	if err != nil {
		t.Fatal(err)
	}
	atomicWriterLink(t, text, at)
	return at
}

// atomicWriterSnapshotOf is a link's named entry, as atomicWriterTree lists it: one
// file, or a directory's whole tree.
func atomicWriterSnapshotOf(t *testing.T, abs string) []string {
	t.Helper()
	info, err := os.Lstat(abs)
	if err != nil {
		t.Fatal(err)
	}
	if info.IsDir() {
		return atomicWriterTree(t, abs)
	}
	body, err := os.ReadFile(abs)
	if err != nil {
		t.Fatal(err)
	}
	return []string{string(body), fmt.Sprintf("%o", info.Mode().Perm())}
}

func atomicWriterReadlink(t *testing.T, at string) string {
	t.Helper()
	text, err := os.Readlink(at)
	if err != nil {
		t.Fatal(err)
	}
	return text
}

func atomicWriterLinkRow(t *testing.T, h *atomicWriterHosts, cmd atomicWriterCommand, target string, outside bool) {
	t.Helper()
	parent, root := h.hostLayer(t)
	at := atomicWriterPlantTempLink(t, root, cmd.dest, target, outside)
	text := atomicWriterReadlink(t, at)
	named := filepath.Join(root, filepath.FromSlash(target))
	if outside {
		named = filepath.Join(parent, filepath.FromSlash(target))
	}
	isDest := !outside && target == cmd.dest
	destDir := filepath.Dir(filepath.Join(root, filepath.FromSlash(cmd.dest)))
	listed := atomicWriterListing(t, destDir)
	before := atomicWriterSnapshotOf(t, named)
	expected := h.plainBytes(t, cmd)

	code, out, errs := h.leji(t, cmd.args(root))
	if code != 0 {
		t.Fatalf("exit 0, got %d (%s%s)", code, out, errs)
	}
	if !slices.Contains(strings.Split(out, "\n"), cmd.line) {
		t.Fatalf("stdout carries %q (%s)", cmd.line, out)
	}
	if body, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(cmd.dest))); err != nil || !bytes.Equal(body, expected) {
		t.Fatalf("the destination is written, got %q (%v)", body, err)
	}
	want := listed
	if !slices.Contains(want, filepath.Base(cmd.dest)) {
		want = append(slices.Clone(want), filepath.Base(cmd.dest))
	}
	slices.Sort(want)
	if got := atomicWriterListing(t, destDir); !slices.Equal(got, want) {
		t.Fatalf("nothing new in the destination's directory but the destination: got %q, want %q", got, want)
	}
	if got := atomicWriterReadlink(t, at); got != text {
		t.Fatalf("the link is unchanged: got %q, want %q", got, text)
	}
	// The link to the destination names the file the command rewrites, and still does.
	if isDest {
		return
	}
	now := atomicWriterSnapshotOf(t, named)
	if cmd.name == atomicWriterUpdatePin.name && target == ".git" {
		// `--fetch` adds the objects and refs it retains to the repository its store
		// resolves to, here the host's own: every entry `.git` held is still there, unchanged.
		if info, err := os.Lstat(named); err != nil || !info.IsDir() {
			t.Fatalf(".git is still a directory (%v)", err)
		}
		var gone []string
		for _, line := range before {
			if !slices.Contains(now, line) {
				gone = append(gone, line)
			}
		}
		if len(gone) != 0 {
			t.Fatalf("nothing in .git is removed or changed: %q", gone)
		}
	} else if !slices.Equal(now, before) {
		t.Fatalf("the link's target is unchanged:\n got %q\nwant %q", now, before)
	}
}

// Mirrors atomic-writer.test.ts "leji ci and leji mounts update-pin leave a link's
// target as it was".
func TestAtomicWriterLejiCiAndLejiMountsUpdatePinLeaveALinksTargetAsItWas(t *testing.T) {
	h := atomicWriterNewHosts(t)
	kinds := []struct{ name, target string }{
		{"a committed file", "KEEP.md"},
		{"a committed directory", "keepdir"},
		{".git/HEAD", ".git/HEAD"},
		{".git", ".git"},
		{"leji.json", "leji.json"},
	}
	for _, cmd := range []atomicWriterCommand{atomicWriterCi("github"), atomicWriterUpdatePin} {
		for _, kind := range kinds {
			// A link to update-pin's own destination: the link stands, and the manifest it
			// names is rewritten.
			name := cmd.name + ", a link to " + kind.name
			if cmd.name == atomicWriterUpdatePin.name && kind.target == "leji.json" {
				name = "pin: " + name
			}
			t.Run(name, func(t *testing.T) { atomicWriterLinkRow(t, h, cmd, kind.target, false) })
		}
	}
	// A link out of the repository, for each provider: left as it is, and the file written.
	for _, provider := range []string{"github", "gitlab", "circleci", "azure"} {
		t.Run("ci --provider "+provider+", a link out of the repository", func(t *testing.T) {
			atomicWriterLinkRow(t, h, atomicWriterCi(provider), "away/outside.md", true)
		})
	}
}

// Mirrors atomic-writer.test.ts "a failed write through ci or update-pin leaves the
// linked file in place".
func TestAtomicWriterAFailedWriteThroughCiOrUpdatePinLeavesTheLinkedFileInPlace(t *testing.T) {
	h := atomicWriterNewHosts(t)
	for _, row := range []struct {
		cmd            atomicWriterCommand
		target, stderr string
	}{
		{atomicWriterUpdatePin, "leji.json", "leji: injected write failure"},
		{atomicWriterCi("github"), "KEEP.md", `leji: cannot write "` + atomicWriterCiDest["github"] + `"`},
	} {
		t.Run(row.cmd.name+", a link to "+row.target+", the write failing", func(t *testing.T) {
			_, root := h.hostLayer(t)
			at := atomicWriterPlantTempLink(t, root, row.cmd.dest, row.target, false)
			text := atomicWriterReadlink(t, at)
			destDir := filepath.Dir(filepath.Join(root, filepath.FromSlash(row.cmd.dest)))
			listed := atomicWriterListing(t, destDir)
			before, err := os.ReadFile(filepath.Join(root, row.target))
			if err != nil {
				t.Fatal(err)
			}
			t.Setenv("LEJI_TEST_FAIL_RENAME", "1")
			code, out, errs := h.leji(t, row.cmd.args(root))
			if code != 2 {
				t.Fatalf("exit 2, got %d (%s%s)", code, out, errs)
			}
			if !slices.Contains(strings.Split(errs, "\n"), row.stderr) {
				t.Fatalf("stderr carries %q (%s)", row.stderr, errs)
			}
			if body, err := os.ReadFile(filepath.Join(root, row.target)); err != nil || !bytes.Equal(body, before) {
				t.Fatalf("the linked file is byte-identical, got %q (%v)", body, err)
			}
			if got := atomicWriterReadlink(t, at); got != text {
				t.Fatalf("the link stands: got %q, want %q", got, text)
			}
			if got := atomicWriterListing(t, destDir); !slices.Equal(got, listed) {
				t.Fatalf("nothing else is left: got %q, want %q", got, listed)
			}
		})
	}
}

// --- the onboarding guard, and the role rule's row through the guard ----------

// Mirrors atomic-writer.test.ts "the onboarding guard's two writes leave a link's
// target as it was".
func TestAtomicWriterTheOnboardingGuardsTwoWritesLeaveALinksTargetAsItWas(t *testing.T) {
	const script = ".leji/work/hooks/approval-guard.mjs"
	const settings = ".claude/settings.json"
	for _, linked := range []bool{true, false} {
		name := "pin: nothing at either"
		if linked {
			name = "a link at each <destination>.leji-tmp"
		}
		t.Run(name, func(t *testing.T) {
			root := atomicWriterTempDir(t)
			atomicWriterWrite(t, filepath.Join(root, "KEEP.md"), atomicWriterKeep)
			atomicWriterWrite(t, filepath.Join(root, "keepdir", "inside.md"), atomicWriterKeep)
			if linked {
				atomicWriterPlantTempLink(t, root, script, "KEEP.md", false)
				atomicWriterPlantTempLink(t, root, settings, "keepdir/inside.md", false)
			}
			if action, err := initcmd.EnsureApprovalGuard(root, "docs/"); err != nil || action != "installed" {
				t.Fatalf("installed, got %q (%v)", action, err)
			}
			for _, rel := range []string{script, settings} {
				abs := filepath.Join(root, filepath.FromSlash(rel))
				if info, err := os.Lstat(abs); err != nil || !info.Mode().IsRegular() {
					t.Fatalf("%s is written (%v)", rel, err)
				}
				want := []string{filepath.Base(rel)}
				if linked {
					want = append(want, filepath.Base(rel)+".leji-tmp")
				}
				slices.Sort(want)
				if got := atomicWriterListing(t, filepath.Dir(abs)); !slices.Equal(got, want) {
					t.Fatalf("no other entry beside %s: got %q, want %q", rel, got, want)
				}
			}
			for _, rel := range []string{"KEEP.md", "keepdir/inside.md"} {
				if body, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel))); err != nil || string(body) != atomicWriterKeep {
					t.Fatalf("%s is unchanged, got %q (%v)", rel, body, err)
				}
			}
		})
	}
}

// Mirrors atomic-writer.test.ts "the atomic writer judges each write by the role rule",
// its row through the guard. Its other rows are in internal/fsx.
func TestAtomicWriterJudgesEachWriteByTheRoleRule(t *testing.T) {
	t.Run("pin: the guard's script, a link resolving to its own role's root, through ensureApprovalGuard", func(t *testing.T) {
		root := atomicWriterTempDir(t)
		atomicWriterLink(t, "../../work", filepath.Join(root, ".leji", "work", "hooks", "approval-guard.mjs"))
		before := atomicWriterTree(t, root)
		_, err := initcmd.EnsureApprovalGuard(root, "docs/")
		if err == nil || err.Error() != `cannot write ".leji/work/hooks/approval-guard.mjs"` {
			t.Fatalf(`cannot write ".leji/work/hooks/approval-guard.mjs", got %v`, err)
		}
		if got := atomicWriterTree(t, root); !slices.Equal(got, before) {
			t.Fatalf("nothing changed:\n got %q\nwant %q", got, before)
		}
	})
}
