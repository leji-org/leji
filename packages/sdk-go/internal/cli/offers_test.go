package cli

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// adoptOnATerminal runs `adopt` in a repository npm manages, in a child whose standard
// input is a pseudo-terminal and whose standard output is a pipe, the PATH a stub npm
// that logs. Each time a question's hint appears, answer is written to the terminal.
// It returns how the child ended, what it wrote, and whether the stub ran.
func adoptOnATerminal(t *testing.T, answer string) (pipeEnded, string, bool) {
	t.Helper()
	dir := t.TempDir()
	for name, text := range map[string]string{
		"package.json":      "{\n  \"name\": \"probe\",\n  \"version\": \"1.0.0\"\n}\n",
		"package-lock.json": "{\n  \"name\": \"probe\",\n  \"version\": \"1.0.0\",\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	path, log := pipeStubs(t, "npm")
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
	child := pipeRun{args: []string{"adopt"}, dir: dir, path: path, stdin: slave, stdout: w, stderr: w}.start(t)
	slave.Close()
	w.Close()
	// The terminal echoes what is written to it; nothing reads that but this.
	go io.Copy(io.Discard, master)
	chunks := make(chan []byte)
	go func() {
		defer close(chunks)
		buf := make([]byte, 4096)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				chunks <- append([]byte(nil), buf[:n]...)
			}
			if err != nil {
				return
			}
		}
	}()
	var seen bytes.Buffer
	answered := 0
	deadline := time.After(pipeChildDeadline)
read:
	for {
		select {
		case chunk, open := <-chunks:
			if !open {
				break read
			}
			seen.Write(chunk)
			if n := strings.Count(seen.String(), "]: "); n > answered {
				answered = n
				if _, err := master.Write([]byte(answer)); err != nil {
					t.Fatalf("answer the terminal: %v", err)
				}
			}
		case <-deadline:
			child.cmd.Process.Kill()
			child.wait(t)
			t.Fatalf("adopt was killed at the %v deadline; read: %q", pipeChildDeadline, seen.String())
		}
	}
	got := child.wait(t)
	_, err = os.Stat(log)
	return got, seen.String(), err == nil
}

func TestAdoptAtATerminalRunsTheAddOnlyOnATypedYes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stub npm is a shell script, and the terminal is a POSIX pseudo-terminal")
	}
	// An empty line, then the terminal's end-of-file character, then a typed yes.
	for _, c := range []struct{ label, answer string }{{"empty", "\n"}, {"end", "\x04"}, {"yes", "y\n"}} {
		got, out, ran := adoptOnATerminal(t, c.answer)
		if got.code != 0 {
			t.Errorf("%s: %s\n%s", c.label, got.state, out)
		}
		if c.label == "yes" {
			if !ran {
				t.Errorf("%s: the add did not run:\n%s", c.label, out)
			}
			continue
		}
		if ran {
			t.Errorf("%s: the add ran:\n%s", c.label, out)
		}
		for _, want := range []string{"Run it now? [y/N]: ", "Skipped; declare it later with:"} {
			if !strings.Contains(out, want) {
				t.Errorf("%s: missing %q in:\n%s", c.label, want, out)
			}
		}
	}
}
