package cli

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	initcmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/init"
)

// briefAnswering runs command over dir at a terminal, with a stand-in for the agent: yes to
// the approval guard, and Enter, the default, to every other question. It gives the exit
// status, what the command printed and the file the stand-in's calls are in.
func briefAnswering(t *testing.T, command, dir string) (code int, printed, log string) {
	t.Helper()
	path, log := pipeStubs(t, "claude")
	master, slave, err := openPTY()
	if err != nil {
		t.Skipf("no pseudo-terminal: %v", err)
	}
	defer master.Close()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	child := pipeRun{args: []string{command, "--dir", dir, "--agent", "claude"}, path: path, stdin: slave, stdout: w, stderr: w}.start(t)
	slave.Close()
	w.Close()
	// The terminal echoes what is written to it; nothing reads that but this.
	go io.Copy(io.Discard, master)
	// The child is ended at its deadline, which closes the pipe.
	var seen bytes.Buffer
	buf := make([]byte, 4096)
	for asked := 0; ; {
		n, rerr := r.Read(buf)
		seen.Write(buf[:n])
		if rerr != nil {
			break
		}
		if !strings.HasSuffix(seen.String(), ": ") {
			continue
		}
		answer := "\n"
		if strings.Contains(seen.String()[asked:], "onboarding guard") {
			answer = "y\n"
		}
		asked = seen.Len()
		if _, err := master.Write([]byte(answer)); err != nil {
			t.Fatalf("answer the terminal: %v", err)
		}
	}
	return child.wait(t).code, seen.String(), log
}

// Where a brief stands from an earlier run, the agent and the approval guard are given the
// brief this run wrote. It is a case of the scaffold layout suite, run here because the
// questions are asked at a terminal only.
//
// Mirrors packages/sdk/test/scaffold-layout.test.ts.
func TestScaffoldLayoutTheAgentAndTheGuardAreGivenThisRunsBrief(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in for the agent is a shell script")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("the guard is a Node script")
	}
	const second = ".leji/work/onboarding-brief-2.md"
	for _, command := range []string{"init", "adopt"} {
		t.Run(command, func(t *testing.T) {
			dir := t.TempDir()
			brief := filepath.Join(dir, filepath.FromSlash(initcmd.BriefPath))
			if err := os.MkdirAll(filepath.Dir(brief), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(brief, []byte("An earlier brief.\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			// The earlier run's guard, which names the earlier brief: this run rewrites it.
			if _, err := initcmd.EnsureApprovalGuard(dir, "docs/"); err != nil {
				t.Fatal(err)
			}
			code, seen, log := briefAnswering(t, command, dir)
			if code != 0 {
				t.Fatalf("exit %d\n%s", code, seen)
			}

			ran, err := os.ReadFile(log)
			if err != nil {
				t.Fatalf("%v\n%s", err, seen)
			}
			calls := strings.Split(strings.TrimSpace(string(ran)), "\n")
			if got, want := calls[len(calls)-1], "claude Read ./"+second+" and follow it."; got != want {
				t.Fatalf("the agent was given %q, want %q", got, want)
			}
			guarded := func() int {
				cmd := exec.Command(node, filepath.Join(dir, ".leji", "work", "hooks", "approval-guard.mjs"))
				cmd.Env = append(os.Environ(), "CLAUDE_PROJECT_DIR="+dir)
				cmd.Stdin = strings.NewReader("{}")
				_ = cmd.Run()
				return cmd.ProcessState.ExitCode()
			}
			if got := guarded(); got != 2 {
				t.Fatalf("the question waits for the proposal: exit %d", got)
			}
			if err := os.Remove(filepath.Join(dir, filepath.FromSlash(second))); err != nil {
				t.Fatal(err)
			}
			if got := guarded(); got != 0 {
				t.Fatalf("the guard ends with this run's brief, though the earlier one stands: exit %d", got)
			}
			if kept, err := os.ReadFile(brief); err != nil || string(kept) != "An earlier brief.\n" {
				t.Fatalf("the earlier brief: %q, %v", kept, err)
			}
		})
	}
}

// A guard's script that leads through a link to a brief is not written: the brief keeps its
// bytes, and the run says why.
func TestScaffoldLayoutTheGuardIsNotWrittenOverABrief(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a link needs a privilege here")
	}
	const second = ".leji/work/onboarding-brief-2.md"
	for _, command := range []string{"init", "adopt"} {
		for _, to := range []string{"../onboarding-brief.md", "../onboarding-brief-2.md", "the path that was typed"} {
			t.Run(command+" "+to, func(t *testing.T) {
				dir := t.TempDir()
				above := filepath.Join(t.TempDir(), "above")
				if err := os.Symlink(filepath.Dir(dir), above); err != nil {
					t.Fatal(err)
				}
				typed, target := filepath.Join(above, filepath.Base(dir)), to
				if !strings.HasPrefix(to, "..") {
					target = filepath.Join(typed, initcmd.BriefPath)
				}
				brief := filepath.Join(dir, initcmd.BriefPath)
				guard := filepath.Join(dir, ".leji", "work", "hooks", "approval-guard.mjs")
				if err := os.MkdirAll(filepath.Dir(guard), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(brief, []byte("An earlier brief.\n"), 0o644); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(target, guard); err != nil {
					t.Fatal(err)
				}
				var plan bytes.Buffer
				preview := pipeRun{args: []string{command, "--dir", typed, "--yes", "--dry-run"}, stdout: &plan, stderr: &plan}.start(t).wait(t)
				if preview.code != 0 || !strings.Contains(plan.String(), "   create      "+second+"\n") {
					t.Fatalf("%s\n%s", preview.state, plan.String())
				}
				code, seen, _ := briefAnswering(t, command, typed)
				const want = "leji: refusing to write through a symlink that leads to an onboarding brief: \".leji/work/hooks/approval-guard.mjs\"\n"
				if code != 2 || !strings.HasSuffix(seen, want) {
					t.Fatalf("exit %d\n%s", code, seen)
				}
				if kept, err := os.ReadFile(brief); err != nil || string(kept) != "An earlier brief.\n" {
					t.Fatalf("the earlier brief: %q, %v", kept, err)
				}
				if own, err := os.ReadFile(filepath.Join(dir, second)); err != nil || !strings.Contains(string(own), "this brief (`"+second+"`)") {
					t.Fatalf("this run's brief: %q, %v", own, err)
				}
				if got, err := os.Readlink(guard); err != nil || got != target {
					t.Fatalf("the link: %q, %v", got, err)
				}
				if _, err := os.Lstat(filepath.Join(dir, ".claude", "settings.json")); err == nil {
					t.Fatal("the settings were written")
				}
			})
		}
	}
}

// Settings that hold the guard already need no write, so an earlier brief that links to them
// is no reason to refuse it: they keep their bytes and the agent is given this run's brief.
func TestScaffoldLayoutSettingsThatHoldTheGuardAreNoReasonToRefuseIt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a link needs a privilege here")
	}
	const second = ".leji/work/onboarding-brief-2.md"
	for _, command := range []string{"init", "adopt"} {
		t.Run(command, func(t *testing.T) {
			dir := t.TempDir()
			settings := filepath.Join(dir, ".claude", "settings.json")
			// The earlier run's guard; its settings are the file the earlier brief links to.
			if _, err := initcmd.EnsureApprovalGuard(dir, "docs/"); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("../../.claude/settings.json", filepath.Join(dir, initcmd.BriefPath)); err != nil {
				t.Fatal(err)
			}
			held, err := os.ReadFile(settings)
			if err != nil {
				t.Fatal(err)
			}
			before, err := os.Lstat(settings)
			if err != nil {
				t.Fatal(err)
			}
			code, seen, log := briefAnswering(t, command, dir)
			if code != 0 || !strings.Contains(seen, "Onboarding guard already present in this repository; refreshed the script.\n") {
				t.Fatalf("exit %d\n%s", code, seen)
			}
			if now, err := os.ReadFile(settings); err != nil || !bytes.Equal(now, held) {
				t.Fatalf("the settings: %q, %v", now, err)
			}
			if after, err := os.Lstat(settings); err != nil || !os.SameFile(before, after) {
				t.Fatalf("the settings were written: %v", err)
			}
			if to, err := os.Readlink(filepath.Join(dir, initcmd.BriefPath)); err != nil || to != "../../.claude/settings.json" {
				t.Fatalf("the earlier brief: %q, %v", to, err)
			}
			script, err := os.ReadFile(filepath.Join(dir, ".leji", "work", "hooks", "approval-guard.mjs"))
			if err != nil || !strings.Contains(string(script), "'onboarding-brief-2.md'") {
				t.Fatalf("the script is not this run's: %v\n%s", err, script)
			}
			ran, err := os.ReadFile(log)
			if err != nil {
				t.Fatalf("%v\n%s", err, seen)
			}
			calls := strings.Split(strings.TrimSpace(string(ran)), "\n")
			if got, want := calls[len(calls)-1], "claude Read ./"+second+" and follow it."; got != want {
				t.Fatalf("the agent was given %q, want %q", got, want)
			}
		})
	}
}
