package cli

// Mirrors packages/sdk/test/agent-bind.test.ts: the manifest edit `leji agent` makes, over
// the layouts in `fixtures/agent-bind/`. Each case holds the manifest (`input.json`), the
// binding and its outcome (`case.json`), and, where the edit is made, the exact bytes it
// leaves (`expected.json`). `stands` names a file the case needs in the repository.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"testing"

	initcmd "github.com/leji-org/leji/packages/sdk-go/internal/commands/init"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

func TestAgentBindFixtures(t *testing.T) {
	corpus := filepath.Join("..", "..", "..", "..", "fixtures", "agent-bind")
	cases, err := os.ReadDir(corpus)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name(), func(t *testing.T) {
			read := func(file string) string {
				b, err := os.ReadFile(filepath.Join(corpus, c.Name(), file))
				if err != nil {
					t.Fatal(err)
				}
				return string(b)
			}
			var spec struct{ Name, Profile, Stands, Outcome, Error string }
			if err := json.Unmarshal([]byte(read("case.json")), &spec); err != nil {
				t.Fatal(err)
			}
			input := read("input.json")
			expected, wantCode, wantErr := input, 0, ""
			switch spec.Outcome {
			case "bound":
				expected = read("expected.json")
				if out, changed, err := manifest.BindAgentInManifestText(input, spec.Name, spec.Profile); err != nil || !changed || out != expected {
					t.Fatalf("changed %v, err %v, got\n%s\nwant\n%s", changed, err, out, expected)
				}
				var doc map[string]any
				if err := json.Unmarshal([]byte(expected), &doc); err != nil {
					t.Fatal(err)
				}
				if got := doc["agents"].(map[string]any)[spec.Name]; got != spec.Profile {
					t.Fatalf("agents.%s = %v, want %s", spec.Name, got, spec.Profile)
				}
				if _, outside := doc[spec.Name]; outside {
					t.Fatal("the entry is outside the map")
				}
			case "error":
				wantCode, wantErr = 2, "leji: "+spec.Error+"\n"
			}
			if spec.Outcome != "error" {
				if out, changed, err := manifest.BindAgentInManifestText(expected, spec.Name, spec.Profile); err != nil || changed || out != expected {
					t.Fatalf("a bound name: changed %v, err %v, got\n%s", changed, err, out)
				}
			}

			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "leji.json"), []byte(input), 0o644); err != nil {
				t.Fatal(err)
			}
			if spec.Stands != "" {
				putFile(t, filepath.Join(dir, spec.Stands), "# A profile\n")
			}
			if code, _, errs := captureRun(t, []string{"agent", "--name", spec.Name, "--root", dir}); code != wantCode || errs != wantErr {
				t.Fatalf("exit %d, stderr %q; want %d, %q", code, errs, wantCode, wantErr)
			}
			after, err := os.ReadFile(filepath.Join(dir, "leji.json"))
			if err != nil {
				t.Fatal(err)
			}
			if string(after) != expected {
				t.Fatalf("leji.json holds\n%s\nwant\n%s", after, expected)
			}
			if left, _ := os.ReadDir(dir); spec.Outcome == "error" && len(left) != 1 {
				t.Fatalf("a refused command wrote %v", left)
			}
			if _, err := os.Lstat(filepath.Join(dir, spec.Profile)); spec.Stands != "" && !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("a second profile was written: %v", err)
			}
		})
	}
}

func TestAgentBindRefusesATrailingCommaAsJSON(t *testing.T) {
	for _, bound := range []string{"reviewer", "core"} {
		text := `{"agents": {"` + bound + `": "docs/agents/` + bound + `.md",}, "owners": {}}`
		_, changed, err := manifest.BindAgentInManifestText(text, "reviewer", "docs/agents/reviewer.md")
		var syntax *json.SyntaxError
		if changed || !errors.As(err, &syntax) {
			t.Errorf("%s bound: changed %v, err %v; want a JSON syntax error", bound, changed, err)
		}
	}
}

// What the command does before either write: a name bound to another file, the default
// path however it is spelled, and a manifest that is not valid UTF-8.

const (
	customProfile  = "docs/agents/custom-reviewer.md"
	defaultProfile = "docs/agents/reviewer.md"
	alreadyBound   = "agent \"reviewer\" already bound in leji.json; nothing to do.\n"
	notUTF8        = "leji.json is not valid UTF-8; nothing was written"
)

// putFile writes text at path, making its directory.
func putFile(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

// agentsLayer is a new context layer whose `leji.json` holds agents directly before
// `owners`.
func agentsLayer(t *testing.T, agents string) string {
	t.Helper()
	dir := t.TempDir()
	if code, _, errs := captureRun(t, []string{"init", "--yes", "--name", "demo", "--dir", dir}); code != 0 {
		t.Fatalf("init: exit %d, stderr %q", code, errs)
	}
	respell(t, dir, "  \"owners\":", "  \"agents\": "+agents+",\n  \"owners\":")
	return dir
}

// respell replaces old, which `leji.json` must hold, with new.
func respell(t *testing.T, dir, old, new string) {
	t.Helper()
	file := filepath.Join(dir, "leji.json")
	text, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(text), old) {
		t.Fatalf("leji.json does not hold %q:\n%s", old, text)
	}
	putFile(t, file, strings.Replace(string(text), old, new, 1))
}

func boundTo(rel string) string {
	quoted, _ := json.Marshal(rel)
	return `{ "reviewer": ` + string(quoted) + ` }`
}

// treeOf is every entry under dir: a link by its target, a file by its bytes.
func treeOf(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		held := ""
		switch {
		case d.Type()&fs.ModeSymlink != 0:
			held, err = os.Readlink(path)
		case d.Type().IsRegular():
			var b []byte
			b, err = os.ReadFile(path)
			held = string(b)
		}
		out[path] = held
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// refusesAgent runs both forms of the command: each exits 2 with message and writes
// nothing.
func refusesAgent(t *testing.T, dir, message string) {
	t.Helper()
	before := treeOf(t, dir)
	for _, flags := range [][]string{nil, {"--json"}} {
		code, out, errs := captureRun(t, append([]string{"agent", "--name", "reviewer", "--root", dir}, flags...))
		if code != 2 || out != "" || errs != "leji: "+message+"\n" {
			t.Fatalf("%v: exit %d, stdout %q, stderr %q; want 2 and %q", flags, code, out, errs, message)
		}
		if !reflect.DeepEqual(treeOf(t, dir), before) {
			t.Fatalf("%v: a refused command changed the tree", flags)
		}
	}
}

// needsClosedFiles skips a test where a file with no permissions can still be read.
func needsClosedFiles(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("the file stays readable here")
	}
}

func TestAgentBindANameBoundToAnotherFile(t *testing.T) {
	for name, agents := range map[string]string{
		"once":                            boundTo(customProfile),
		"twice, the last to another file": fmt.Sprintf(`{ "reviewer": %q, "reviewer": %q }`, defaultProfile, customProfile),
	} {
		t.Run(name, func(t *testing.T) {
			dir := agentsLayer(t, agents)
			core, err := os.ReadFile(filepath.Join(dir, "docs/agents/core.md"))
			if err != nil {
				t.Fatal(err)
			}
			putFile(t, filepath.Join(dir, customProfile), regexp.MustCompile(`(?m)^(id|role): core$`).ReplaceAllString(string(core), "$1: reviewer"))
			before := treeOf(t, dir)
			validCode, validated, _ := captureRun(t, []string{"validate", "--root", dir})
			if validCode != 0 {
				t.Fatalf("validate: exit %d\n%s", validCode, validated)
			}

			code, out, errs := captureRun(t, []string{"agent", "--name", "reviewer", "--root", dir})
			if want := customProfile + " already present\n" + alreadyBound; code != 0 || out != want || errs != "" {
				t.Errorf("exit %d, stdout %q, stderr %q; want 0, %q", code, out, errs, want)
			}
			code, out, errs = captureRun(t, []string{"agent", "--name", "reviewer", "--json", "--root", dir})
			var doc map[string]any
			if err := json.Unmarshal([]byte(out), &doc); err != nil {
				t.Fatal(err)
			}
			want := map[string]any{
				"command": "agent", "ok": true, "name": "reviewer", "role": "reviewer", "host": nil,
				"profile": customProfile, "created": map[string]any{"profile": false, "manifest": false},
			}
			if code != 0 || errs != "" || !reflect.DeepEqual(doc, want) {
				t.Errorf("--json: exit %d, stderr %q, got %v, want %v", code, errs, doc, want)
			}
			if !reflect.DeepEqual(treeOf(t, dir), before) {
				t.Error("the command changed the tree")
			}
			if code, out, _ := captureRun(t, []string{"validate", "--root", dir}); code != validCode || out != validated {
				t.Errorf("validate answers exit %d\n%s\nbefore, exit %d\n%s", code, out, validCode, validated)
			}
		})
	}
}

// noFileStands is the refusal of a bound path, given as JSON spells it.
func noFileStands(quoted string) string {
	return `leji.json binds agent "reviewer" to ` + quoted + `, where no readable file stands; nothing was written`
}

func TestAgentBindABoundFileThatDoesNotStandIsRefused(t *testing.T) {
	corpus, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "fixtures", "agent-bind"))
	if err != nil {
		t.Fatal(err)
	}
	link := func(target string) func(string) error {
		return func(at string) error { return os.Symlink(target, at) }
	}
	for name, c := range map[string]struct {
		rel, quoted string
		make        func(at string) error
	}{
		"missing":                                {customProfile, `"docs/agents/custom-reviewer.md"`, nil},
		"missing, in a path the message escapes": {"docs/agents/\u001b\u00e9.md", "\"docs/agents/\\u001b\u00e9.md\"", nil},
		"a null character in its path":           {"docs/agents/custom\u0000-reviewer.md", "\"docs/agents/custom\\u0000-reviewer.md\"", nil},
		"a directory":                            {customProfile, `"docs/agents/custom-reviewer.md"`, func(at string) error { return os.Mkdir(at, 0o755) }},
		"a link to nothing":                      {customProfile, `"docs/agents/custom-reviewer.md"`, link("never-created.md")},
		"a link out of the repository":           {customProfile, `"docs/agents/custom-reviewer.md"`, link(filepath.Join(corpus, "tabs", "case.json"))},
		"in the tool's own tree": {".leji/work/reviewer.md", `".leji/work/reviewer.md"`, func(at string) error {
			putFile(t, at, "")
			return nil
		}},
	} {
		t.Run(name, func(t *testing.T) {
			dir := agentsLayer(t, boundTo(c.rel))
			if c.make != nil {
				if err := c.make(filepath.Join(dir, c.rel)); err != nil {
					t.Fatal(err)
				}
			}
			refusesAgent(t, dir, noFileStands(c.quoted))
		})
	}
}

func TestAgentBindABoundFileThatCannotBeOpenedIsRefused(t *testing.T) {
	needsClosedFiles(t)
	dir := agentsLayer(t, boundTo(customProfile))
	at := filepath.Join(dir, customProfile)
	putFile(t, at, "")
	if err := os.Chmod(at, 0o000); err != nil {
		t.Fatal(err)
	}
	code, out, errs := captureRun(t, []string{"agent", "--name", "reviewer", "--root", dir})
	if want := "leji: " + noFileStands(`"docs/agents/custom-reviewer.md"`) + "\n"; code != 2 || out != "" || errs != want {
		t.Errorf("exit %d, stdout %q, stderr %q; want 2, %q", code, out, errs, want)
	}
	if _, err := os.Lstat(filepath.Join(dir, defaultProfile)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("a second profile was written: %v", err)
	}
}

func TestAgentBindARepeatedAgentsIsRefusedBeforeABindingToAnotherFileIsRead(t *testing.T) {
	dir := agentsLayer(t, "{},\n  \"agents\": "+boundTo(customProfile))
	putFile(t, filepath.Join(dir, customProfile), "")
	refusesAgent(t, dir, `leji.json: "agents" appears more than once; keep one and run leji agent again`)
}

func TestAgentBindTheDefaultPathHoweverItIsSpelled(t *testing.T) {
	for _, rel := range []string{"docs/agents/./reviewer.md", "docs//agents///reviewer.md", "docs/profiles/reviewer.md"} {
		t.Run(rel, func(t *testing.T) {
			dir := agentsLayer(t, boundTo(rel))
			if err := os.Symlink("agents", filepath.Join(dir, "docs/profiles")); err != nil {
				t.Fatal(err)
			}
			before := treeOf(t, dir)
			for _, want := range []string{"Wrote " + defaultProfile + "\n" + alreadyBound, defaultProfile + " already present\n" + alreadyBound} {
				if code, out, errs := captureRun(t, []string{"agent", "--name", "reviewer", "--root", dir}); code != 0 || out != want || errs != "" {
					t.Fatalf("exit %d, stdout %q, stderr %q; want 0, %q", code, out, errs, want)
				}
			}
			after := treeOf(t, dir)
			if after[filepath.Join(dir, defaultProfile)] == "" {
				t.Error("the missing profile was not written")
			}
			delete(after, filepath.Join(dir, defaultProfile))
			if !reflect.DeepEqual(after, before) {
				t.Error("the command changed more than the missing profile")
			}
		})
	}
}

// The default path spelled with a dot, under a profiles folder linked out of the
// repository: the refusal is the one that path has always had.
func TestAgentBindTheDefaultPathKeepsItsOwnRefusal(t *testing.T) {
	dir := agentsLayer(t, boundTo("docs/agents/./reviewer.md"))
	if err := os.RemoveAll(filepath.Join(dir, "docs/agents")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), filepath.Join(dir, "docs/agents")); err != nil {
		t.Fatal(err)
	}
	refusesAgent(t, dir, `refusing to write through a symlink that escapes the target: "docs/agents/reviewer.md"`)
}

func TestAgentBindAManifestThatIsNotUTF8IsRefused(t *testing.T) {
	for name, spoil := range map[string]func(t *testing.T, dir string){
		"inside a string":  func(t *testing.T, dir string) { respell(t, dir, `"demo"`, "\"de\xffmo\"") },
		"outside a string": func(t *testing.T, dir string) { respell(t, dir, `  "owners"`, "\xff \"owners\"") },
		"minified": func(t *testing.T, dir string) {
			text, err := os.ReadFile(filepath.Join(dir, "leji.json"))
			if err != nil {
				t.Fatal(err)
			}
			var small bytes.Buffer
			if err := json.Compact(&small, text); err != nil {
				t.Fatal(err)
			}
			putFile(t, filepath.Join(dir, "leji.json"), small.String())
			respell(t, dir, `"demo"`, "\"de\xffmo\"")
		},
		"a sequence cut short": func(t *testing.T, dir string) { respell(t, dir, "\n}\n", "\n}\n\xe2\x82") },
	} {
		for _, agents := range []string{"{}", boundTo(defaultProfile)} {
			t.Run(name+", agents "+agents, func(t *testing.T) {
				dir := agentsLayer(t, agents)
				spoil(t, dir)
				refusesAgent(t, dir, notUTF8)
			})
		}
	}
}

func TestAgentBindAddAgentFromCodeRefusesAManifestThatIsNotUTF8(t *testing.T) {
	dir := agentsLayer(t, "{}")
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatal(load.Findings)
	}
	respell(t, dir, `"demo"`, "\"de\xffmo\"")
	before := treeOf(t, dir)
	if _, err := initcmd.AddAgent(dir, load.Manifest, initcmd.AgentOptions{Name: "reviewer"}); err == nil || err.Error() != notUTF8 {
		t.Errorf("AddAgent: %v; want %q", err, notUTF8)
	}
	if !reflect.DeepEqual(treeOf(t, dir), before) {
		t.Error("a refused call changed the tree")
	}
}

func TestAgentBindAManifestThatIsNoReadableFileIsTheLoaders(t *testing.T) {
	for name, place := range map[string]func(at string) error{
		"a directory":       func(at string) error { return os.Mkdir(at, 0o755) },
		"a link to nothing": func(at string) error { return os.Symlink("never-created.json", at) },
	} {
		t.Run(name, func(t *testing.T) {
			dir := agentsLayer(t, "{}")
			at := filepath.Join(dir, "leji.json")
			if err := os.Remove(at); err != nil {
				t.Fatal(err)
			}
			if err := place(at); err != nil {
				t.Fatal(err)
			}
			code, out, errs := captureRun(t, []string{"agent", "--name", "reviewer", "--root", dir})
			if want := "error   manifest-missing leji.json: no leji.json at the repository root\n"; code != 1 || errs != "" || !strings.HasPrefix(out, want) {
				t.Errorf("exit %d, stdout %q, stderr %q; want 1, %q", code, out, errs, want)
			}
		})
	}
}

func TestAgentBindAManifestThatCannotBeOpenedEndsAsTheLoaderEnds(t *testing.T) {
	needsClosedFiles(t)
	dir := agentsLayer(t, "{}")
	if err := os.Chmod(filepath.Join(dir, "leji.json"), 0o000); err != nil {
		t.Fatal(err)
	}
	code, out, errs := captureRun(t, []string{"agent", "--name", "reviewer", "--root", dir})
	if wantCode, want, wantErrs := captureRun(t, []string{"validate", "--root", dir}); code != wantCode || out != want || errs != wantErrs {
		t.Errorf("exit %d, stdout %q, stderr %q; validate: %d, %q, %q", code, out, errs, wantCode, want, wantErrs)
	}
	if _, err := os.Lstat(filepath.Join(dir, defaultProfile)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("a profile was written: %v", err)
	}
}
