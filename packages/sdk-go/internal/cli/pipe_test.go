package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The tests below run the CLI in a child process: this test binary, started again to
// run TestPipeChild alone, which ends the process with Run's status exactly as main
// does. The child's standard output, or standard error, is a pipe this file makes with
// os.Pipe, so the test is its reader and can close it early, as `head -c 100` does.
// Every child runs with a PATH holding only the test's own stub directory, so no git
// and no package manager on the machine is reachable, and is ended at a deadline.
const (
	pipeChildArgs     = "LEJI_PIPE_TEST_ARGS"
	pipeChildDeadline = 30 * time.Second
)

// TestPipeChild is the child: outside one it returns at once.
func TestPipeChild(t *testing.T) {
	raw, ok := os.LookupEnv(pipeChildArgs)
	if !ok {
		return
	}
	var args []string
	if err := json.Unmarshal([]byte(raw), &args); err != nil {
		t.Fatal(err)
	}
	os.Exit(Run(args))
}

// pipeRun is one child: its arguments, directory, PATH and standard streams. A nil
// stream is the null device, as os/exec makes it.
type pipeRun struct {
	args   []string
	dir    string
	path   string
	stdin  io.Reader
	stdout io.Writer
	stderr io.Writer
}

type pipeEnded struct {
	code  int
	state string
}

func (e pipeEnded) bySIGPIPE() bool { return e.state == "signal: broken pipe" }

// pipeChild is a started child, bounded by its context's deadline.
type pipeChild struct {
	cmd    *exec.Cmd
	ctx    context.Context
	cancel context.CancelFunc
}

// start starts the child; wait ends it. Between the two the caller closes its copy of
// a pipe's write end and reads, or closes the read end.
func (p pipeRun) start(t *testing.T) pipeChild {
	t.Helper()
	raw, err := json.Marshal(p.args)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), pipeChildDeadline)
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestPipeChild$")
	cmd.Dir = p.dir
	path := p.path
	if path == "" {
		path = t.TempDir()
	}
	cmd.Env = []string{pipeChildArgs + "=" + string(raw), "PATH=" + path, "HOME=" + t.TempDir(), "NO_COLOR=1"}
	for _, name := range []string{"TMPDIR", "SYSTEMROOT", "TEMP", "TMP"} {
		if v, ok := os.LookupEnv(name); ok {
			cmd.Env = append(cmd.Env, name+"="+v)
		}
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = p.stdin, p.stdout, p.stderr
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	return pipeChild{cmd: cmd, ctx: ctx, cancel: cancel}
}

// wait fails the test when the deadline, not the CLI, ended the child.
func (c pipeChild) wait(t *testing.T) pipeEnded {
	t.Helper()
	defer c.cancel()
	werr := c.cmd.Wait()
	if c.ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("the CLI was killed at the %v deadline", pipeChildDeadline)
	}
	if _, exited := werr.(*exec.ExitError); werr != nil && !exited {
		t.Fatal(werr)
	}
	return pipeEnded{code: c.cmd.ProcessState.ExitCode(), state: c.cmd.ProcessState.String()}
}

// pipeOut runs the child with standard output on a pipe and hands the read end to
// reader, which owns it. With no reader the read end is closed before the child
// starts, so the reader has gone before the child can write anything.
func pipeOut(t *testing.T, p pipeRun, reader func(r *os.File)) (pipeEnded, string) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	if reader == nil {
		r.Close()
	}
	var stderr bytes.Buffer
	p.stdout, p.stderr = w, &stderr
	child := p.start(t)
	w.Close()
	if reader != nil {
		reader(r)
	}
	return child.wait(t), stderr.String()
}

// pipeErrGone runs the child with standard error on a pipe whose reader has gone.
func pipeErrGone(t *testing.T, p pipeRun) (pipeEnded, string) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	r.Close()
	var stdout bytes.Buffer
	if p.stdout == nil {
		p.stdout = &stdout
	}
	p.stderr = w
	child := p.start(t)
	w.Close()
	return child.wait(t), stdout.String()
}

func pipeReadAll(into *[]byte) func(r *os.File) {
	return func(r *os.File) {
		defer r.Close()
		b, _ := io.ReadAll(r)
		*into = b
	}
}

// pipeCloseAfter reads n bytes and closes the pipe, as `head -c n` does. With n zero
// it is no reader at all, so pipeOut closes the pipe before the child starts: a reader
// closed only after the start could still take a short report the child had already
// written.
func pipeCloseAfter(n int) func(r *os.File) {
	if n == 0 {
		return nil
	}
	return func(r *os.File) {
		defer r.Close()
		io.ReadFull(r, make([]byte, n))
	}
}

// pipeFixture is a scaffolded context layer. With big, its `validate --json` report is
// past any pipe's buffer: 3,000 entries the core profile requires and the context layer
// does not have, each a warning, so the command returns 0. withError adds one profile
// whose id is a number, an error, so the command returns 1.
func pipeFixture(t *testing.T, big, withError bool) string {
	t.Helper()
	dir := t.TempDir()
	var out []byte
	if got, stderr := pipeOut(t, pipeRun{args: []string{"init", "--yes", "--name", "pipe-fixture"}, dir: dir}, pipeReadAll(&out)); got.code != 0 {
		t.Fatalf("scaffolding the fixture: %s\n%s", got.state, stderr)
	}
	if big {
		core := filepath.Join(dir, "docs", "agents", "core.md")
		text, err := os.ReadFile(core)
		if err != nil {
			t.Fatal(err)
		}
		const line = "requiredRead:\n"
		if !strings.Contains(string(text), line) {
			t.Fatalf("%s has no requiredRead line", core)
		}
		var entries strings.Builder
		for i := 0; i < 3000; i++ {
			fmt.Fprintf(&entries, "  - docs/%s%d.md\n", strings.Repeat("a", 180), i)
		}
		if err := os.WriteFile(core, []byte(strings.Replace(string(text), line, line+entries.String(), 1)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if withError {
		profile := "---\nid: 123\nname: P\nrole: p\npurpose: probe.\nrequiredRead:\n  - docs/boot-profile.md\n---\n\n# P\n"
		if err := os.WriteFile(filepath.Join(dir, "docs", "agents", "p.md"), []byte(profile), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// pipeStubs writes one stub program per name into a directory of its own, each
// recording its argv in the returned log, and returns the directory. POSIX only.
func pipeStubs(t *testing.T, names ...string) (dir, log string) {
	t.Helper()
	dir = t.TempDir()
	log = filepath.Join(t.TempDir(), "ran.log")
	for _, name := range names {
		body := "#!/bin/sh\necho \"" + name + " $*\" >> '" + log + "'\n"
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return dir, log
}

// pipeAnswering is standard input for a run that must count as interactive: on
// darwin and linux a pseudo-terminal answering every question with line; on Windows
// the null device, which the CLI's terminal test there counts as a terminal (a
// character device) and which answers every question with an empty line.
func pipeAnswering(t *testing.T, line string) io.Reader {
	t.Helper()
	if runtime.GOOS == "windows" {
		return nil
	}
	master, slave, err := openPTY()
	if err != nil {
		t.Skipf("no pseudo-terminal: %v", err)
	}
	t.Cleanup(func() {
		slave.Close()
		master.Close()
	})
	if _, err := master.Write([]byte(strings.Repeat(line+"\n", 16))); err != nil {
		t.Fatalf("answer the terminal: %v", err)
	}
	return slave
}

// pipeEndedAtTheQuestion is the ending of a run whose question could not be shown:
// by SIGPIPE where the platform has it, else status 2 with the write's error.
func pipeEndedAtTheQuestion(t *testing.T, got pipeEnded, stderr string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		if got.code != 2 || !strings.HasPrefix(stderr, "leji: write ") {
			t.Errorf("%s, standard error %q; want the run ended at the question it could not show, with status 2 and the write's error", got.state, stderr)
		}
		return
	}
	if !got.bySIGPIPE() {
		t.Errorf("%s, standard error %q; want the run ended at the question it could not show, by SIGPIPE", got.state, stderr)
	}
}

func TestAReaderThatClosesThePipeEarlyLeavesTheExitStatusAsTheCommandReturnedIt(t *testing.T) {
	for _, c := range []struct {
		name      string
		withError bool
		want      int
	}{
		{"a report of warnings", false, 0},
		{"a report with an error", true, 1},
	} {
		dir := pipeFixture(t, true, c.withError)
		for _, n := range []int{100, 0} {
			got, stderr := pipeOut(t, pipeRun{args: []string{"validate", "--json"}, dir: dir}, pipeCloseAfter(n))
			if got.code != c.want || stderr != "" {
				t.Errorf("%s, reader closed after %d bytes: %s, standard error %q; want exit status %d and nothing printed", c.name, n, got.state, stderr, c.want)
			}
		}
	}
}

func TestAReportUnderThePipesBufferEndsTheSameWay(t *testing.T) {
	dir := pipeFixture(t, false, false)
	for _, n := range []int{100, 0} {
		got, stderr := pipeOut(t, pipeRun{args: []string{"validate", "--json"}, dir: dir}, pipeCloseAfter(n))
		if got.code != 0 || stderr != "" {
			t.Errorf("reader closed after %d bytes: %s, standard error %q; want exit status 0 and nothing printed", n, got.state, stderr)
		}
	}
}

func TestAReaderThatReadsToTheEndGetsEveryByteAFileGets(t *testing.T) {
	dir := pipeFixture(t, true, true)
	var piped []byte
	got, stderr := pipeOut(t, pipeRun{args: []string{"validate", "--json"}, dir: dir}, pipeReadAll(&piped))
	path := filepath.Join(t.TempDir(), "report.json")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	var fileErr bytes.Buffer
	filedEnd := pipeRun{args: []string{"validate", "--json"}, dir: dir, stdout: file, stderr: &fileErr}.start(t).wait(t)
	file.Close()
	filed, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got.code != 1 || filedEnd.code != 1 || stderr != "" || fileErr.Len() != 0 {
		t.Errorf("pipe: %s, standard error %q; file: %s, standard error %q; want exit status 1 from both and nothing on standard error", got.state, stderr, filedEnd.state, fileErr.String())
	}
	if len(filed) < 1<<20 || !bytes.Equal(piped, filed) {
		t.Errorf("the pipe received %d bytes and the file %d; want the same bytes, at least 1 MiB", len(piped), len(filed))
	}
}

func TestStandardErrorClosedEarlyLeavesTheExitStatus(t *testing.T) {
	got, stdout := pipeErrGone(t, pipeRun{args: []string{"nosuch"}, dir: t.TempDir()})
	if got.code != 2 || stdout != "" {
		t.Errorf("%s, standard output %q; want exit status 2 and nothing on standard output", got.state, stdout)
	}
}

// A run that would ask, refused before its first question, is a run that asks nothing:
// its own status stands when standard error's reader has gone.
func TestARefusalBeforeAnyQuestionKeepsItsStatus(t *testing.T) {
	existing := t.TempDir()
	if err := os.WriteFile(filepath.Join(existing, "leji.json"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, _ := pipeErrGone(t, pipeRun{args: []string{"init", "--name", "pipe-fixture"}, dir: existing, stdin: strings.NewReader("")}); got.code != 2 {
		t.Errorf("init over an existing leji.json: %s; want exit status 2", got.state)
	}
	noBoot := pipeFixture(t, false, false)
	if err := os.Remove(filepath.Join(noBoot, "docs", "boot-profile.md")); err != nil {
		t.Fatal(err)
	}
	if got, _ := pipeErrGone(t, pipeRun{args: []string{"start"}, dir: noBoot, stdin: pipeAnswering(t, "")}); got.code != 1 {
		t.Errorf("start with its boot profile missing: %s; want exit status 1", got.state)
	}
}

func TestInitTakesNoAnswerToAQuestionItCouldNotShow(t *testing.T) {
	dir := t.TempDir()
	// An empty line for every question: each would take the question's default.
	got, stderr := pipeOut(t, pipeRun{args: []string{"init", "--name", "pipe-fixture"}, dir: dir, stdin: strings.NewReader(strings.Repeat("\n", 20))}, pipeCloseAfter(0))
	pipeEndedAtTheQuestion(t, got, stderr)
	if _, err := os.Stat(filepath.Join(dir, "leji.json")); err == nil {
		t.Error("the run wrote its scaffold on answers to questions it could not show")
	}
}

// pipeCloseAt runs init with standard input and standard output on pipes. The first
// answered answers are given ahead; the reader reads until the question whose text
// holds shown has been written whole, closes the pipe, and only then answers that
// question, so the next one is written to a reader that has gone. Standard input stays
// open, with no further answer, until the run ends: a run that wrote the next question
// unseen and read on would wait there for an answer, and the deadline would end it.
// So the test holds the next question's own site, whatever a later question does.
func pipeCloseAt(t *testing.T, dir, shown string, answered int) (pipeEnded, string, string) {
	t.Helper()
	inR, inW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	// Closed only once the run has ended, however the test ends.
	defer inW.Close()
	outR, outW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := inW.WriteString(strings.Repeat("\n", answered)); err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	child := pipeRun{args: []string{"init", "--name", "pipe-fixture"}, dir: dir, stdin: inR, stdout: outW, stderr: &stderr}.start(t)
	inR.Close()
	outW.Close()
	// The child's deadline ends the read too: once it is killed, the pipe reads as ended.
	var seen []byte
	buf := make([]byte, 4096)
	for !(bytes.Contains(seen, []byte(shown)) && bytes.HasSuffix(seen, []byte(": "))) {
		n, rerr := outR.Read(buf)
		seen = append(seen, buf[:n]...)
		if rerr != nil {
			break
		}
	}
	outR.Close()
	// The run may have ended already, which the caller's assertions report.
	_, _ = inW.WriteString("\n")
	return child.wait(t), stderr.String(), string(seen)
}

func TestInitTakesNoAnswerToASecondQuestionItCouldNotShow(t *testing.T) {
	dir := t.TempDir()
	// The first question is shown and answered; the reader leaves before the second.
	got, stderr, seen := pipeCloseAt(t, dir, "Layer name", 0)
	if !strings.Contains(seen, "Layer name") {
		t.Fatalf("the first question was not shown: %q", seen)
	}
	pipeEndedAtTheQuestion(t, got, stderr)
	if _, err := os.Stat(filepath.Join(dir, "leji.json")); err == nil {
		t.Error("the run wrote its scaffold on answers to questions it could not show")
	}
}

func TestInitTakesNoAnswerToAYesNoQuestionItCouldNotShow(t *testing.T) {
	dir := t.TempDir()
	// The five text questions are shown and answered; the reader leaves before the first
	// yes or no question, whose empty answer would be its default.
	got, stderr, seen := pipeCloseAt(t, dir, "Primary owner (contact)", 4)
	if !strings.Contains(seen, "Primary owner (contact)") {
		t.Fatalf("the text questions were not shown: %q", seen)
	}
	pipeEndedAtTheQuestion(t, got, stderr)
	if _, err := os.Stat(filepath.Join(dir, "leji.json")); err == nil {
		t.Error("the run wrote its scaffold on answers to questions it could not show")
	}
}

func TestAdoptTakesNoAnswerToAQuestionItCouldNotShow(t *testing.T) {
	dir := t.TempDir()
	for name, text := range map[string]string{
		"package.json":      "{\n  \"name\": \"probe\",\n  \"version\": \"1.0.0\"\n}\n",
		"package-lock.json": "{\n  \"name\": \"probe\",\n  \"version\": \"1.0.0\",\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	path, log := "", ""
	if runtime.GOOS != "windows" {
		path, log = pipeStubs(t, "npm")
	}
	// The first question is the package manager's offer, which a typed yes would run.
	got, stderr := pipeOut(t, pipeRun{args: []string{"adopt"}, dir: dir, path: path, stdin: pipeAnswering(t, "y")}, pipeCloseAfter(0))
	pipeEndedAtTheQuestion(t, got, stderr)
	if log != "" {
		if ran, err := os.ReadFile(log); err == nil {
			t.Errorf("the package manager ran on an answer to a question the run could not show: %q", ran)
		}
	}
}

func TestStartTakesNoAnswerToAQuestionItCouldNotShow(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("start asks only once an agent host is on the PATH, and this file writes its stub hosts as shell scripts")
	}
	dir := pipeFixture(t, false, false)
	path, log := pipeStubs(t, "claude", "codex")
	// Two hosts, so the first question is which one to launch; every answer picks the first.
	got, stderr := pipeOut(t, pipeRun{args: []string{"start"}, dir: dir, path: path, stdin: pipeAnswering(t, "1")}, pipeCloseAfter(0))
	pipeEndedAtTheQuestion(t, got, stderr)
	if ran, err := os.ReadFile(log); err == nil && strings.Contains(string(ran), "boot-profile") {
		t.Errorf("an agent was launched on an answer to a question the run could not show: %q", ran)
	}
}

// A question whose write fails for any reason, not only a closed pipe, takes no
// answer: here standard output is a file open for reading only, on every platform.
// The run ends with status 2 whatever standard error is, a pipe whose reader has gone
// included, where the error cannot be shown and writing it must not end the run by
// SIGPIPE.
func TestAQuestionThatCannotBeWrittenTakesNoAnswer(t *testing.T) {
	dir := t.TempDir()
	readOnly := filepath.Join(t.TempDir(), "read-only")
	if err := os.WriteFile(readOnly, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := os.Open(readOnly)
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	var stderr bytes.Buffer
	got := pipeRun{args: []string{"init", "--name", "pipe-fixture"}, dir: dir, stdin: strings.NewReader(strings.Repeat("\n", 20)), stdout: out, stderr: &stderr}.start(t).wait(t)
	if got.code != 2 || !strings.HasPrefix(stderr.String(), "leji: write ") {
		t.Errorf("%s, standard error %q; want the run ended at its first question with status 2 and the write's error", got.state, stderr.String())
	}
	if _, err := os.Stat(filepath.Join(dir, "leji.json")); err == nil {
		t.Error("the run wrote its scaffold on answers to questions it could not show")
	}
	dir = t.TempDir()
	got, _ = pipeErrGone(t, pipeRun{args: []string{"init", "--name", "pipe-fixture"}, dir: dir, stdin: strings.NewReader(strings.Repeat("\n", 20)), stdout: out})
	if got.code != 2 {
		t.Errorf("standard error's reader gone: %s; want the run ended at its first question with status 2", got.state)
	}
	if _, err := os.Stat(filepath.Join(dir, "leji.json")); err == nil {
		t.Error("standard error's reader gone: the run wrote its scaffold on answers to questions it could not show")
	}
}

// A stream socket nobody connects fails every write with ENOTCONN, as the socket pair
// a Node program gives a child sometimes does when its reader closes early. No signal
// ends the run for that error and no caller reads it, so the command finishes with its
// own exit status and nothing on standard error.
func TestAStreamSocketNobodyConnectsLeavesTheExitStatus(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX: a Unix stream socket as the child's standard output")
	}
	fd, err := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	sock := os.NewFile(uintptr(fd), "a socket nobody connects")
	defer sock.Close()
	if _, err := syscall.Write(fd, []byte("x")); err != syscall.ENOTCONN {
		t.Fatalf("a write to the socket: %v; want ENOTCONN", err)
	}
	dir := pipeFixture(t, false, true)
	var stderr bytes.Buffer
	got := pipeRun{args: []string{"validate"}, dir: dir, stdout: sock, stderr: &stderr}.start(t).wait(t)
	if got.code != 1 || stderr.Len() != 0 {
		t.Errorf("%s, standard error %q; want exit status 1 and nothing printed", got.state, stderr.String())
	}
}
