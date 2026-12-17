package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"testing"
	"time"
)

// syncBuffer is a buffer the child's stream is copied into while the test reads it.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// `leji viewer serve` in a child process (pipe_test.go's), its standard output and
// standard error on pipes the test reads while the server runs. Under --json a reader of
// standard output has the whole document while the server runs, and nothing after it:
// the serving line, which gives the address, is on standard error. Without --json the
// serving line is on standard output. No order between the two streams is asserted.
func TestViewerServeWhatEachStreamHoldsWhileServing(t *testing.T) {
	serving := regexp.MustCompile(`viewer → http://localhost:\d+/`)
	for _, c := range []struct {
		name   string
		asJSON bool
	}{
		{"--json: standard output is the whole document while serving, the serving line on standard error", true},
		{"without --json: the serving line on standard output", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := copyExample(t)
			manifestPath := filepath.Join(dir, "leji.json")
			var m map[string]any
			if raw, err := os.ReadFile(manifestPath); err != nil || json.Unmarshal(raw, &m) != nil {
				t.Fatalf("read %s: %v", manifestPath, err)
			}
			viewer, _ := m["viewer"].(map[string]any)
			if viewer == nil {
				viewer = map[string]any{}
			}
			viewer["mermaid"] = false
			m["viewer"] = viewer
			if raw, err := json.Marshal(m); err != nil || os.WriteFile(manifestPath, raw, 0o644) != nil {
				t.Fatalf("write %s: %v", manifestPath, err)
			}
			args := []string{"viewer", "serve", "--port", "0", "--root", dir}
			if c.asJSON {
				args = append(args, "--json")
			}
			var stdout, stderr syncBuffer
			child := pipeRun{args: args, dir: dir, stdout: &stdout, stderr: &stderr}.start(t)
			defer child.cancel()
			exited := make(chan struct{})
			go func() { _ = child.cmd.Wait(); close(exited) }()
			running := func() bool {
				select {
				case <-exited:
					return false
				default:
					return true
				}
			}
			defer func() {
				if running() {
					_ = child.cmd.Process.Kill()
				}
				<-exited
			}()
			until := func(ready func() bool, d time.Duration) bool {
				for end := time.Now().Add(d); !ready(); time.Sleep(20 * time.Millisecond) {
					if time.Now().After(end) {
						return false
					}
				}
				return true
			}
			var document map[string]any
			whole := func() bool { return json.Unmarshal([]byte(stdout.String()), &document) == nil }

			if !until(func() bool { return serving.MatchString(stdout.String() + stderr.String()) }, 20*time.Second) {
				t.Fatalf("the server never reported serving\nstdout:\n%s\nstderr:\n%s", stdout.String(), stderr.String())
			}
			if !running() {
				t.Fatal("the server is not running")
			}
			if c.asJSON {
				ok := until(func() bool { return whole() && document["command"] == "viewer" }, 5*time.Second)
				if !running() {
					t.Fatal("the server stopped before standard output was read")
				}
				if !ok {
					t.Fatalf("standard output is not one JSON document while the server runs:\n%s", stdout.String())
				}
				if !serving.MatchString(stderr.String()) {
					t.Fatalf("standard error does not hold the serving line:\n%s", stderr.String())
				}
			} else if !serving.MatchString(stdout.String()) || stderr.String() != "" {
				t.Fatalf("stdout:\n%s\nstderr:\n%s", stdout.String(), stderr.String())
			}
			served := stdout.String()

			// An interrupt where the platform delivers one, a kill otherwise.
			if err := child.cmd.Process.Signal(os.Interrupt); err != nil {
				_ = child.cmd.Process.Kill()
			}
			select {
			case <-exited:
			case <-time.After(10 * time.Second):
				_ = child.cmd.Process.Kill()
				<-exited
			}
			if c.asJSON {
				// Read to its end, standard output is still that document and nothing after it.
				if stdout.String() != served {
					t.Fatalf("standard output after the server ended:\n%s", stdout.String())
				}
			}
		})
	}
}

// The serving line names the viewer's title, a value from leji.json: text output writes
// its control characters as escapes, on standard output, and on standard error under
// --json, where standard output is still one JSON document.
func TestTheServingLineAViewerTitleHoldingControlCharactersPrintsThemAsEscapes(t *testing.T) {
	serving := regexp.MustCompile(`(?m)^Acme\\u001b\[2J\\u007f\\u009b viewer → http://localhost:\d+/ {3}\(Ctrl\+C to stop\)$`)
	controlButLineFeed := regexp.MustCompile("[\u0000-\u0009\u000b-\u001f\u007f-\u009f]")
	ready := regexp.MustCompile(`viewer → http`)
	for _, asJSON := range []bool{false, true} {
		dir := copyExample(t)
		manifestPath := filepath.Join(dir, "leji.json")
		var m map[string]any
		if raw, err := os.ReadFile(manifestPath); err != nil || json.Unmarshal(raw, &m) != nil {
			t.Fatalf("read %s: %v", manifestPath, err)
		}
		viewer, _ := m["viewer"].(map[string]any)
		if viewer == nil {
			viewer = map[string]any{}
		}
		viewer["mermaid"] = false
		viewer["title"] = "Acme\x1b[2J\x7f\u009b"
		m["viewer"] = viewer
		if raw, err := json.Marshal(m); err != nil || os.WriteFile(manifestPath, raw, 0o644) != nil {
			t.Fatalf("write %s: %v", manifestPath, err)
		}
		args := []string{"viewer", "serve", "--port", "0", "--root", dir}
		if asJSON {
			args = append(args, "--json")
		}
		var stdout, stderr syncBuffer
		child := pipeRun{args: args, dir: dir, stdout: &stdout, stderr: &stderr}.start(t)
		exited := make(chan struct{})
		go func() { _ = child.cmd.Wait(); close(exited) }()
		reported := func() string {
			if asJSON {
				return stderr.String()
			}
			return stdout.String()
		}
		for end := time.Now().Add(20 * time.Second); !ready.MatchString(reported()) && time.Now().Before(end); {
			select {
			case <-exited:
				end = time.Now()
			case <-time.After(20 * time.Millisecond):
			}
		}
		// An interrupt where the platform delivers one, a kill otherwise.
		if err := child.cmd.Process.Signal(os.Interrupt); err != nil {
			_ = child.cmd.Process.Kill()
		}
		select {
		case <-exited:
		case <-time.After(10 * time.Second):
			_ = child.cmd.Process.Kill()
			<-exited
		}
		child.cancel()
		if !serving.MatchString(reported()) {
			t.Fatalf("--json %t\nstdout:\n%s\nstderr:\n%s", asJSON, stdout.String(), stderr.String())
		}
		if held := controlButLineFeed.FindString(stdout.String() + stderr.String()); held != "" {
			t.Fatalf("--json %t: the output holds %q", asJSON, held)
		}
		if asJSON {
			var document map[string]any
			if err := json.Unmarshal([]byte(stdout.String()), &document); err != nil || document["command"] != "viewer" {
				t.Fatalf("standard output is not the viewer's JSON document: %v\n%s", err, stdout.String())
			}
		}
	}
}
