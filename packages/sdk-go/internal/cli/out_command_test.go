package cli

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

// `leji export --out` through the CLI on Windows, for the spellings of an output path
// that the Windows path rules read differently from POSIX: rooted with no drive,
// drive-relative, forward-slashed, with a namespace prefix, on a share, and through the
// root as the command received it. The root is given through a junction, so a spelling
// through the received root is rebased onto the resolved one. Every case is refused
// before anything is written, and the refusal says where the path landed: a directory
// that holds a file is the occupied target, a path that leaves the root is outside it,
// and the root itself is the usage refusal. The Node and Python CLIs run the same cases.

const (
	outKeep     = "a file the export did not write\n"
	outOccupied = "the target exists and is neither empty nor a previous viewer export; " +
		"remove it or pick another --out"
	outOutside = "it resolves outside the repository; every write stays inside the repository root, " +
		"so copy the exported folder to your host instead"
	outUnresolved = "the output path cannot be resolved (permission or I/O error)"
	outRoot       = "--out must be a path inside the repository, and must not be the repository root, the " +
		"context root, inside the context root, or a directory containing the context root"
)

// outCase is one `--out`, the refusal it expects, and a path the refused export must
// not have made, when there is one.
type outCase struct {
	name, op, reason, absent string
}

// outJunction makes a Windows junction at link to target. One that cannot be made
// fails the test: a skip here would pass the selection with nothing run.
func outJunction(t *testing.T, target, link string) {
	t.Helper()
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J %s %s: %v\n%s", link, target, err, out)
	}
}

func TestWindowsOutCommandGivesTheReferenceOutcome(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only: these spellings are Windows paths")
	}
	// The fixture: T\base\repo holding the layer and occupied\keep.txt, and the junction
	// T\base\via to it, which every command is given as its root. T is spelled as the
	// walk resolves it, so nothing on it is a link or a short name.
	T, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`^[A-Za-z]:\\`).MatchString(T) {
		t.Fatalf("the temporary directory is on a drive: %s", T)
	}
	R := filepath.Join(T, "base", "repo")
	copyFixture(t, "valid-unified-leji-fresh", R)
	if err := os.Mkdir(filepath.Join(R, "occupied"), 0o755); err != nil {
		t.Fatal(err)
	}
	keep := filepath.Join(R, "occupied", "keep.txt")
	if err := os.WriteFile(keep, []byte(outKeep), 0o644); err != nil {
		t.Fatal(err)
	}
	Rv := filepath.Join(T, "base", "via")
	outJunction(t, R, Rv)
	t.Logf("R: %s", R)

	X := T[:2]
	Y := "C:"
	if strings.EqualFold(X, "C:") {
		Y = "D:"
	}
	other := strings.ToUpper(X)
	if other == X {
		other = strings.ToLower(X)
	}
	nonce := make([]byte, 4)
	if _, err := rand.Read(nonce); err != nil {
		t.Fatal(err)
	}
	n := hex.EncodeToString(nonce)
	rooted := func(p string) string { return p[2:] }
	forward := func(p string) string { return strings.ReplaceAll(p, `\`, "/") }
	away := filepath.Join(T, "base", "out-"+n)
	otherDrive := Y + "out-" + n
	// Where the walk reads it: against that drive's own working directory.
	otherDriveAt, err := filepath.Abs(otherDrive)
	if err != nil {
		t.Fatal(err)
	}

	cases := []outCase{
		{"rooted, through the received root", rooted(Rv) + `\occupied`, outOccupied, ""},
		{"rooted, forward slashes", forward(rooted(Rv) + `\occupied`), outOccupied, ""},
		{"rooted, with a step back", rooted(Rv) + `\hop\..\occupied`, outOccupied, ""},
		{"rooted, through the resolved root", rooted(R) + `\occupied`, outOccupied, ""},
		{"drive-relative, the root's drive", X + "occupied", outOccupied, ""},
		{"drive-relative, the root's drive in the other case", other + "occupied", outOccupied, ""},
		{"absolute, through the received root", Rv + `\occupied`, outOccupied, ""},
		{"absolute, forward slashes", forward(Rv + `\occupied`), outOccupied, ""},
		{"a namespace prefix on the resolved root", `\\?\` + R + `\occupied`, outOccupied, ""},
		{"relative, no drive", "occupied", outOccupied, ""},
		{"relative, with a dot and a step back", `.\hop\..\occupied`, outOccupied, ""},
		{"absolute, through the resolved root", R + `\occupied`, outOccupied, ""},
		{"drive-relative, climbing out and back by the received root's name", X + `..\via\occupied`, outOccupied, ""},
		{"rooted, outside the root", rooted(away), outOutside, away},
		{"rooted, forward slashes, outside the root", forward(rooted(away)), outOutside, away},
		{"drive-relative, another drive", otherDrive, outOutside, otherDriveAt},
		// Decided by its volume as text. The host is under a reserved name, so nothing is
		// made there, and it is not looked up afterwards either.
		{"a share", `\\leji-no-such-host.invalid\share\out-` + n, outOutside, ""},
		// A namespace prefix is not a spelling of the received root, so it is not rebased.
		{"a namespace prefix on the received root", `\\?\` + Rv + `\occupied`, outOutside, ""},
		{"rooted, the received root", rooted(Rv), outRoot, ""},
	}
	// A name ending in a dot or a space is refused, also where a step back drops it. The
	// folders stand, each an entry of its own that only a path taken as written opens.
	for _, name := range []string{"hop.", "hop "} {
		folder := `\\?\` + R + `\` + name
		if err := os.Mkdir(folder, 0o755); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(folder) })
	}
	site := filepath.Join(R, "site")
	for _, c := range [][2]string{
		{"at the end, a dot", "site."},
		{"at the end, a space", "site "},
		{"dropped by a step back, a dot", "hop./../site"},
		{"dropped by a step back, a space", "hop /../site"},
		{"dropped by a step back, backslashes", `hop.\..\site`},
		{"absolute, through the received root, a dot", Rv + `\hop.\..\site`},
		{"absolute, through the resolved root, a dot", R + `\hop.\..\site`},
		{"rooted, a dot", rooted(Rv) + `\hop.\..\site`},
		{"drive-relative, the root's drive, a dot", X + `hop.\..\site`},
	} {
		cases = append(cases, outCase{c[0], c[1], outUnresolved, site})
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			code, _, stderr := captureRun(t, []string{"export", "--root", Rv, "--out", c.op})
			if code != 2 {
				t.Errorf("exit %d, want 2", code)
			}
			if want := `leji: refusing to build the viewer into "` + c.op + `": ` + c.reason + "\n"; stderr != want {
				t.Errorf("standard error:\n got %q\nwant %q", stderr, want)
			}
			if got, err := os.ReadFile(keep); err != nil || string(got) != outKeep {
				t.Errorf("keep.txt: %q, %v", got, err)
			}
			if _, err := os.Lstat(filepath.Join(R, ".leji", "viewer")); !os.IsNotExist(err) {
				t.Errorf("the viewer chrome was regenerated under the root: %v", err)
			}
			if c.absent != "" {
				if _, err := os.Lstat(c.absent); !os.IsNotExist(err) {
					t.Errorf("%s was made: %v", c.absent, err)
				}
			}
		})
	}
}
