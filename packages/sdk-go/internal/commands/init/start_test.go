package initcmd

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/detect"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

var errExit = errors.New("exit status 1")

const bootPromptStr = "Read ./docs/boot-profile.md, follow it, and tell me when you're ready."

// bootLayer creates a minimal layer dir with a boot profile and matching manifest.
func bootLayer(t *testing.T) (string, *manifest.Manifest) {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "docs"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "docs", "boot-profile.md"), []byte("# boot\n"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	return dir, &manifest.Manifest{RootPath: "docs/", BootProfilePath: "docs/boot-profile.md"}
}

func TestEnterLayerSingleHostLaunchesDirectly(t *testing.T) {
	dir, m := bootLayer(t)
	hio, launches, cwds := fakeIOWithCwd("", cleanExit)
	out := &strings.Builder{}
	outcome, err := EnterLayer(StartOptions{Root: dir, Manifest: m, Detected: []detect.DetectedHost{claudeHost}, Interactive: true}, hio, out)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if outcome != StartLaunched {
		t.Fatalf("outcome = %q, want launched", outcome)
	}
	// A single host launches without asking.
	if strings.Contains(out.String(), "Detected coding agents") {
		t.Fatalf("single host should not prompt, out: %q", out.String())
	}
	if len(*launches) != 1 || (*launches)[0] != "claude "+bootPromptStr {
		t.Fatalf("launches = %v", *launches)
	}
	wantCwd, _ := filepath.Abs(dir)
	if (*cwds)[0] != wantCwd {
		t.Fatalf("cwd = %q, want layer root %q", (*cwds)[0], wantCwd)
	}
}

func TestEnterLayerMultipleHostsAsksThenLaunches(t *testing.T) {
	dir, m := bootLayer(t)
	hio, launches := fakeIO("2", cleanExit)
	outcome, err := EnterLayer(StartOptions{Root: dir, Manifest: m, Detected: []detect.DetectedHost{claudeHost, codexHost}, Interactive: true}, hio, &strings.Builder{})
	if err != nil || outcome != StartLaunched {
		t.Fatalf("outcome=%q err=%v", outcome, err)
	}
	if len(*launches) != 1 || (*launches)[0] != "codex "+bootPromptStr {
		t.Fatalf("launches = %v", *launches)
	}
}

func TestEnterLayerFallsBack(t *testing.T) {
	dir, m := bootLayer(t)
	cases := []struct {
		name        string
		detected    []detect.DetectedHost
		interactive bool
		answer      string
	}{
		{"directory-only host", []detect.DetectedHost{cursorHost}, true, "y"},
		{"single host non-interactive", []detect.DetectedHost{claudeHost}, false, "y"},
		{"multiple hosts non-interactive", []detect.DetectedHost{claudeHost, codexHost}, false, "2"},
		{"no host", nil, true, "y"},
	}
	for _, tc := range cases {
		hio, launches := fakeIO(tc.answer, cleanExit)
		outcome, err := EnterLayer(StartOptions{Root: dir, Manifest: m, Detected: tc.detected, Interactive: tc.interactive}, hio, &strings.Builder{})
		if err != nil || outcome != StartFallback {
			t.Fatalf("%s: outcome=%q err=%v", tc.name, outcome, err)
		}
		if len(*launches) != 0 {
			t.Fatalf("%s: should not launch, got %v", tc.name, *launches)
		}
	}
}

func TestEnterLayerBootMissing(t *testing.T) {
	dir := t.TempDir() // no docs/boot-profile.md
	m := &manifest.Manifest{RootPath: "docs/", BootProfilePath: "docs/boot-profile.md"}
	hio, _ := fakeIO("y", cleanExit)
	outcome, err := EnterLayer(StartOptions{Root: dir, Manifest: m, Detected: []detect.DetectedHost{claudeHost}, Interactive: true}, hio, &strings.Builder{})
	if err != nil || outcome != StartBootMissing {
		t.Fatalf("outcome=%q err=%v, want boot-missing", outcome, err)
	}
}

func TestEnterLayerBootUnsafePath(t *testing.T) {
	dir, _ := bootLayer(t)
	m := &manifest.Manifest{RootPath: "docs/", BootProfilePath: "../escape.md"}
	hio, _ := fakeIO("y", cleanExit)
	outcome, _ := EnterLayer(StartOptions{Root: dir, Manifest: m, Detected: []detect.DetectedHost{claudeHost}, Interactive: true}, hio, &strings.Builder{})
	if outcome != StartBootMissing {
		t.Fatalf("unsafe boot path should be boot-missing, got %q", outcome)
	}
}

func TestEnterLayerAgentForcesLaunchableHost(t *testing.T) {
	dir, m := bootLayer(t)
	hio, launches := fakeIO("y", cleanExit)
	// No detected hosts: --agent forces codex regardless.
	outcome, err := EnterLayer(StartOptions{Root: dir, Manifest: m, Detected: nil, Agent: "codex", Interactive: true}, hio, &strings.Builder{})
	if err != nil || outcome != StartLaunched {
		t.Fatalf("outcome=%q err=%v", outcome, err)
	}
	if len(*launches) != 1 || (*launches)[0] != "codex "+bootPromptStr {
		t.Fatalf("launches = %v", *launches)
	}
}

func TestEnterLayerAgentRejectsNonLaunchable(t *testing.T) {
	dir, m := bootLayer(t)
	hio, _ := fakeIO("y", cleanExit)
	_, err := EnterLayer(StartOptions{Root: dir, Manifest: m, Detected: nil, Agent: "gemini", Interactive: true}, hio, &strings.Builder{})
	if err == nil || !strings.Contains(err.Error(), "launchable host") {
		t.Fatalf("expected launchable-host usage error, got %v", err)
	}
	// An unknown agent is likewise a usage error.
	if _, err := EnterLayer(StartOptions{Root: dir, Manifest: m, Agent: "nope", Interactive: true}, hio, &strings.Builder{}); err == nil {
		t.Fatal("unknown agent should error")
	}
}

func TestEnterLayerLaunchFailureFallsBack(t *testing.T) {
	dir, m := bootLayer(t)
	hio, launches := fakeIO("", LaunchResult{Started: true, Err: errExit})
	outcome, err := EnterLayer(StartOptions{Root: dir, Manifest: m, Detected: []detect.DetectedHost{claudeHost}, Interactive: true}, hio, &strings.Builder{})
	if err != nil || outcome != StartFallback {
		t.Fatalf("outcome=%q err=%v, want fallback", outcome, err)
	}
	if len(*launches) != 1 {
		t.Fatalf("a launch should have been attempted, got %v", *launches)
	}
}

func TestTheLibrarysLaunchLineIsUnchangedWithoutALinePrinter(t *testing.T) {
	dir, m := bootLayer(t)
	var launches []string
	hio := &HandoffIO{
		ReadLine: func(_, _ string) string { return "" },
		Launch: func(bin, promptArg, _ string, hostArgs []string) LaunchResult {
			launches = append(launches, strings.Join(append(append([]string{bin}, hostArgs...), promptArg), "|"))
			return cleanExit
		},
	}
	out := &strings.Builder{}
	outcome, err := EnterLayer(StartOptions{
		Root: dir, Manifest: m, Detected: []detect.DetectedHost{claudeHost}, Interactive: true, HostArgs: []string{"--chrome"},
	}, hio, out)
	if err != nil || outcome != StartLaunched {
		t.Fatalf("outcome=%q err=%v", outcome, err)
	}
	if want := "\nStarting Claude Code: claude --chrome \"" + bootPromptStr + "\"\n\n"; out.String() != want {
		t.Fatalf("out %q, want %q", out.String(), want)
	}
	if !reflect.DeepEqual(launches, []string{"claude|--chrome|" + bootPromptStr}) {
		t.Fatalf("launches %q", launches)
	}
}

// --- the printed commands' quoting ---

func promptFor(name string) string {
	return "Read ./" + name + ", follow it, and tell me when you're ready."
}

// quotingShellName holds a command substitution, a backtick pair, a double quote and a
// single quote.
const quotingShellName = "docs/a$(touch marker)b`touch marker`c\"d'e.md"

// quotingPasteArgs are a trailing backslash, and a single quote, a double quote, a `;`
// and a command substitution.
var quotingPasteArgs = []string{"--model", "opus", `x\`, `a'b"c; $(touch marker)`}

// quotingTable is each word, its printed form where the platform is not Windows, and
// its printed form on Windows.
var quotingTable = [][3]string{
	{promptFor("docs/boot-profile.md"), `"` + promptFor("docs/boot-profile.md") + `"`, `"` + promptFor("docs/boot-profile.md") + `"`},
	{promptFor("docs/a%b&c'd.md"), `"` + promptFor("docs/a%b&c'd.md") + `"`, `"` + promptFor("docs/a%b&c'd.md") + `"`},
	{promptFor("docs/a!b.md"), `'Read ./docs/a!b.md, follow it, and tell me when you'\''re ready.'`, `"` + promptFor("docs/a!b.md") + `"`},
	{promptFor("docs/a\u201cb.md"), `"` + promptFor("docs/a\u201cb.md") + `"`, "\"Read ./docs/a`\u201cb.md, follow it, and tell me when you're ready.\""},
	{promptFor("docs/a$b.md"), `'Read ./docs/a$b.md, follow it, and tell me when you'\''re ready.'`, "\"Read ./docs/a`$b.md, follow it, and tell me when you're ready.\""},
	{
		promptFor(quotingShellName),
		`'Read ./docs/a$(touch marker)b` + "`touch marker`" + `c"d'\''e.md, follow it, and tell me when you'\''re ready.'`,
		"\"Read ./docs/a`$(touch marker)b``touch marker``c\"\"d'e.md, follow it, and tell me when you're ready.\"",
	},
	{"--chrome", "--chrome", "--chrome"},
	{"opus", "opus", "opus"},
	{"--model", "--model", "--model"},
	{"--model=gpt-5.1", "--model=gpt-5.1", `"--model=gpt-5.1"`},
	{"=x", `"=x"`, `"=x"`},
	{"", `""`, `""`},
	{"a b", `"a b"`, `"a b"`},
	{"a,b", `"a,b"`, `"a,b"`},
	{"@x", `"@x"`, `"@x"`},
	{`a\b`, `"a\b"`, `"a\b"`},
	{`x\`, `'x'\\''`, `"x\"`},
	{`a\'b`, `'a'\\''\''b'`, `"a\'b"`},
	{"!x", `'!x'`, `"!x"`},
	{`a'b"c; $(touch marker)`, `'a'\''b"c; $(touch marker)'`, "\"a'b\"\"c; `$(touch marker)\""},
	{`x\u007fy`, `"x\u007fy"`, `"x\u007fy"`},
}

func TestTheQuotingEachPlatformsFormPassesEachWordAsOneArgument(t *testing.T) {
	for _, row := range quotingTable {
		if got := quoteArgument(row[0], false); got != row[1] {
			t.Errorf("%q not Windows: %q, want %q", row[0], got, row[1])
		}
		if got := quoteArgument(row[0], true); got != row[2] {
			t.Errorf("%q Windows: %q, want %q", row[0], got, row[2])
		}
	}
	// The Windows form, run by PowerShell where it starts a program with each argument
	// as given: off Windows, or on Windows from PowerShell 7.3, for a program it starts
	// directly rather than as a batch file.
	t.Run("the PowerShell run", func(t *testing.T) {
		command := []string{"-NoProfile", "-NonInteractive", "-Command"}
		probe, err := exec.Command("pwsh", append(command, "$PSVersionTable.PSVersion.ToString()")...).Output()
		if err != nil {
			t.Skip("pwsh is not on PATH")
		}
		version := strings.TrimSpace(string(probe))
		if runtime.GOOS == "windows" {
			var major, minor int
			fmt.Sscanf(version, "%d.%d", &major, &minor)
			if major < 7 || (major == 7 && minor < 3) {
				t.Skipf("pwsh %s rebuilds a command line that does not keep each argument as given", version)
			}
			t.Skipf("pwsh %s: the suite writes no stub host that PowerShell starts directly on Windows", version)
		}
		t.Logf("pwsh %s", version)
		hosts := t.TempDir()
		log := filepath.Join(t.TempDir(), "args")
		stub := "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\" >> '" + log + "'; done\n"
		if err := os.WriteFile(filepath.Join(hosts, "claude"), []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
		work := t.TempDir()
		received := func(words []string) []string {
			os.Remove(log)
			line := []string{"claude"}
			for _, w := range words {
				line = append(line, quoteArgument(w, true))
			}
			cmd := exec.Command("pwsh", append(command, strings.Join(line, " "))...)
			cmd.Dir = work
			cmd.Env = append(os.Environ(), "PATH="+hosts+string(os.PathListSeparator)+os.Getenv("PATH"))
			if b, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("pwsh %s: %v\n%s", version, err, b)
			}
			got, _ := os.ReadFile(log)
			return strings.Split(strings.TrimSuffix(string(got), "\n"), "\n")
		}
		words := append(append([]string{}, quotingPasteArgs...), promptFor(quotingShellName))
		if got := received(words); !reflect.DeepEqual(got, words) {
			t.Fatalf("pwsh %s: %q", version, got)
		}
		if entries, _ := os.ReadDir(work); len(entries) != 0 {
			t.Fatalf("something besides the host ran: %v", entries)
		}
		asTyped := []string{"--chrome", "--model=opus-4", "-p", "opus", "0x10", "1e3", "a:b", "-a:b", "a/b", "a+b", "a=b"}
		if got := received(asTyped); !reflect.DeepEqual(got, asTyped) {
			t.Fatalf("pwsh %s: %q", version, got)
		}
	})
}
