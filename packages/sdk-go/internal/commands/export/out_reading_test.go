package export

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// How `leji export --out` is read, by the two functions the export's switch hands an
// operand to: rootedOut for one with a root, relativeOut for one without. On Windows
// they give the path the Node and Python CLIs give, whose tables carry the same
// operands. Off Windows no operand has a volume, so they give what the plain reading
// always gave: Clean for an absolute operand and Join under the root for any other.

// outReading is the requested path the export's switch forms for a non-empty operand.
func outReading(rootAbs, outRel string) string {
	if filepath.IsAbs(outRel) || os.IsPathSeparator(outRel[0]) {
		return rootedOut(rootAbs, outRel)
	}
	return relativeOut(rootAbs, outRel)
}

func TestWindowsOutReadingGivesTheReferencePath(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only: these spellings are Windows paths")
	}
	const repo, share = `C:\repo`, `\\server\share\repo`
	// Root, operand, whether filepath.IsAbs takes it, and the path the export forms:
	// the operand set, then the neighbours whose reading follows from the same rules.
	for _, c := range []struct {
		root, op string
		abs      bool
		want     string
	}{
		{repo, `\x`, false, `C:\x`},
		{repo, `/x`, false, `C:\x`},
		{repo, `\repo\hop\..\site`, false, `C:\repo\site`},
		{repo, `C:x`, false, `C:\repo\x`},
		{repo, `c:x`, false, `c:\repo\x`},
		{repo, `D:x`, false, `D:x`},
		{repo, `\\server\share\x`, true, `\\server\share\x`},
		{repo, `C:\repo\x`, true, `C:\repo\x`},
		{repo, `C:/repo/x`, true, `C:\repo\x`},
		{repo, `\\?\C:\repo\x`, true, `\\?\C:\repo\x`},
		{repo, `C:`, false, repo},
		{repo, `C:.`, false, repo},
		{repo, `C:..\x`, false, `C:\x`},
		{repo, `\`, false, `C:\`},
		{repo, `\repo`, false, repo},
		{share, `\x`, false, `\\server\share\x`},
		{share, `C:x`, false, `C:x`},
		{share, `\repo\site`, false, `\\server\share\repo\site`},
	} {
		if got := filepath.IsAbs(c.op); got != c.abs {
			t.Errorf("filepath.IsAbs(%q) = %v, want %v", c.op, got, c.abs)
		}
		if got := outReading(c.root, c.op); got != c.want {
			t.Errorf("%q under %q: got %q, want %q", c.op, c.root, got, c.want)
		}
	}
}

func TestOutReadingOffWindowsTakesThePlainReading(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("off Windows only: there the Windows reading applies, and the Windows tests pin it")
	}
	const root = "/repo"
	// The Windows spellings, which name nothing special here, and a plain name.
	for _, op := range []string{
		`\x`, `/x`, `\repo\hop\..\site`, `C:x`, `c:x`, `D:x`, `\\server\share\x`, `C:\repo\x`,
		`C:/repo/x`, `\\?\C:\repo\x`, `x`, `hop\..\site`, `.`, `C:`, `C:.`, `C:..\x`,
		`C:hop\..\site`, `\`, `/repo/hop/../site`, `d:x`, `D:`, `D:..\x`, `D:\x`, `1:x`, `ab:c`,
		`\\x`, `//server/share/x`, `\??\C:\repo\x`, `\\.\C:\repo\x`, `C:\repo`, `site`,
	} {
		if filepath.IsAbs(op) {
			if got, want := rootedOut(root, op), filepath.Clean(op); got != want {
				t.Errorf("rootedOut(%q, %q) = %q, want %q", root, op, got, want)
			}
			continue
		}
		if os.IsPathSeparator(op[0]) {
			t.Errorf("%q starts with a separator but is not absolute", op)
		}
		if got, want := relativeOut(root, op), filepath.Join(root, op); got != want {
			t.Errorf("relativeOut(%q, %q) = %q, want %q", root, op, got, want)
		}
	}
}
