package initcmd

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/badge"
	"github.com/leji-org/leji/packages/sdk-go/internal/ecosystem"
	"github.com/leji-org/leji/packages/sdk-go/internal/lejiignore"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
)

func goldensDir(t *testing.T) string {
	t.Helper()
	wd, _ := os.Getwd()
	return filepath.Join(wd, "..", "..", "..", "..", "..", "fixtures", "ci-goldens")
}

func golden(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(goldensDir(t), name))
	if err != nil {
		t.Fatalf("golden %s: %v", name, err)
	}
	return string(data)
}

var ciRel = map[string]string{
	"github":   CIWorkflowPath,
	"gitlab":   GitlabCIPath,
	"circleci": CircleCIConfigPath,
	"azure":    AzurePipelinePath,
}

// Every generated variant matches its committed bytes: the goldens are the byte
// oracle for what an adopter's pipeline runs, shared with the reference.
func TestCiVariantsMatchGoldens(t *testing.T) {
	variants := CiVariants()
	if len(variants) != len(CIProviders)*12 {
		t.Fatalf("expected nine local managers plus three fallbacks per provider, got %d", len(variants))
	}
	for _, v := range variants {
		if want := golden(t, v.Provider+"-"+v.Key+".yml"); v.Bytes != want {
			t.Errorf("%s/%s bytes differ\n--- want ---\n%s\n--- got ---\n%s", v.Provider, v.Key, want, v.Bytes)
		}
	}
}

// The hook bodies match, for every runner.
func TestHookGoldens(t *testing.T) {
	for _, manager := range []string{"npm", "pnpm", "yarn", "bun", "uv", "poetry", "pdm", "pipenv", "go"} {
		argv := ecosystem.ManagerRunnerArgv(manager)
		if got := HookBody(argv); got != golden(t, "hook-"+manager+".sh") {
			t.Errorf("hook-%s.sh differs:\n%s", manager, got)
		}
		if got := HuskyBlock(argv); got != golden(t, "husky-"+manager+".sh") {
			t.Errorf("husky-%s.sh differs:\n%s", manager, got)
		}
	}
	if got := HookBody([]string{"leji"}); got != golden(t, "hook-fallback.sh") {
		t.Errorf("hook-fallback.sh differs:\n%s", got)
	}
	if got := HuskyBlock([]string{"leji"}); got != golden(t, "husky-fallback.sh") {
		t.Errorf("husky-fallback.sh differs:\n%s", got)
	}
}

// Mirrors ci-generation.test.ts "ci goldens: no text leji generates for a comparison
// holds a carriage return". A file is recognized with each CRLF read as LF, which keeps
// every file recognized today recognized only while no text it is compared with holds
// a CR of its own.
func TestCiGoldensNoTextLejiGeneratesForAComparisonHoldsACarriageReturn(t *testing.T) {
	type text struct{ what, body string }
	var texts []text
	for _, v := range CiVariants() {
		texts = append(texts, text{v.Provider + "/" + v.Key, v.Bytes})
	}
	entries, err := os.ReadDir(goldensDir(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		texts = append(texts, text{e.Name(), golden(t, e.Name())})
	}
	for _, level := range manifest.ConformanceLevels {
		texts = append(texts, text{"the " + level + " badge", badge.Render(level)})
	}
	texts = append(texts, text{".leji/.gitignore", lejiignore.Content})
	// The archive's own lines, around a vendor file that holds no CR.
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "CLAUDE.md"), "first rule\nsecond rule\n")
	if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("AdoptLayer: %v", err)
	}
	texts = append(texts, text{"the migration doc", readFile(t, filepath.Join(dir, "docs", "governance", "imported-claude.md"))})
	for _, x := range texts {
		if strings.Contains(x.body, "\r") {
			t.Errorf("%s holds a carriage return", x.what)
		}
	}
}

// Every argv element is single-quoted for sh, with the one legal escape, and the
// scalar shim is gone.
func TestShQuoteAndHookShape(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"pnpm", "'pnpm'"},
		{"we'ird", `'we'\''ird'`},
		{"a b", "'a b'"},
		{"x$HOME", "'x$HOME'"},
	} {
		if got := ShQuote(c.in); got != c.want {
			t.Errorf("ShQuote(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	body := HookBody([]string{"weird bin", "quo'te", "$HOME", "`cmd`", "*"})
	if !strings.Contains(body, `'weird bin' 'quo'\''te' '$HOME' '`+"`cmd`"+`' '*' validate || exit 1`) {
		t.Errorf("hostile runner not quoted:\n%s", body)
	}
	if !strings.Contains(body, "echo 'leji: stored index is stale; run `leji index` and stage the result.' >&2") {
		t.Errorf("the stale-index message keeps its own shell quoting:\n%s", body)
	}
	for _, argv := range [][]string{{"leji"}, {"pnpm", "exec", "leji"}, {"go", "tool", "leji"}} {
		for _, gone := range []string{"node_modules", "LEJI=", "$LEJI"} {
			if strings.Contains(HookBody(argv), gone) || strings.Contains(HuskyBlock(argv), gone) {
				t.Errorf("the shim is gone; found %q", gone)
			}
		}
	}
}

func plantRoot(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for rel, body := range files {
		writeFile(t, filepath.Join(dir, rel), body)
	}
	return dir
}

var declaredPkg = "{\n  \"name\": \"demo\",\n  \"devDependencies\": { \"@leji-org/leji\": \"^1\" }\n}\n"

// A declared, lock-evidenced repository gets its own manager job, at every provider.
func TestCiTableLocalJobs(t *testing.T) {
	roots := map[string]map[string]string{
		"pnpm": {"package.json": declaredPkg, "pnpm-lock.yaml": ""},
		"npm":  {"package.json": declaredPkg, "package-lock.json": ""},
		"uv":   {"pyproject.toml": "[project]\nname = \"d\"\nversion = \"0\"\ndependencies = [\"leji\"]\n", "uv.lock": ""},
		"go":   {"go.mod": "module example.com/d\n\ngo 1.24.0\n\ntool github.com/leji-org/leji/packages/sdk-go/cmd/leji\n"},
	}
	for manager, files := range roots {
		for _, provider := range CIProviders {
			dir := plantRoot(t, files)
			r, err := EnsureCiWorkflow(dir, provider, nil)
			if err != nil {
				t.Fatalf("%s/%s: %v", manager, provider, err)
			}
			if r.Action != "created" {
				t.Errorf("%s/%s: action %q, want created", manager, provider, r.Action)
			}
			got := readFile(t, filepath.Join(dir, ciRel[provider]))
			if want := golden(t, provider+"-"+manager+"-local.yml"); got != want {
				t.Errorf("%s/%s bytes differ:\n%s", manager, provider, got)
			}
		}
	}
}

// local needs BOTH the declaration and the lock evidence, and every other state
// falls back to a job that needs no manifest.
func TestCiTableFallbacks(t *testing.T) {
	cases := []struct {
		files map[string]string
		key   string
	}{
		{map[string]string{"package.json": declaredPkg}, "node-fallback"},
		{map[string]string{"package.json": "{\"name\":\"demo\"}\n", "package-lock.json": ""}, "node-fallback"},
		{map[string]string{"package.json": "{}\n", "package-lock.json": "", "yarn.lock": ""}, "node-fallback"},
		{map[string]string{"package.json": "{\"packageManager\":\"hermit@1.0.0\"}\n"}, "node-fallback"},
		{map[string]string{"pyproject.toml": "[project]\nname = \"d\"\nversion = \"0\"\n"}, "python-fallback"},
		{map[string]string{"requirements.txt": "requests\n"}, "python-fallback"},
		{map[string]string{"go.mod": "module example.com/d\n\ngo 1.23\n"}, "go-fallback"},
		{map[string]string{"go.mod": "module example.com/d\n\ngo 1.24.0\n"}, "go-fallback"},
		{map[string]string{"package.json": "{}\n", "pyproject.toml": "[project]\nname=\"d\"\nversion=\"0\"\n"}, "node-fallback"},
	}
	for _, c := range cases {
		dir := plantRoot(t, c.files)
		if _, err := EnsureCiWorkflow(dir, "github", nil); err != nil {
			t.Fatalf("%v: %v", c.files, err)
		}
		if got := readFile(t, filepath.Join(dir, CIWorkflowPath)); got != golden(t, "github-"+c.key+".yml") {
			t.Errorf("expected %s:\n%s", c.key, got)
		}
	}
}

// The bootstrap disclosure appears exactly once, only where a tool is unpinned.
func TestCiUnpinnedDisclosure(t *testing.T) {
	for _, v := range CiVariants() {
		hits := 0
		for _, line := range strings.Split(v.Bytes, "\n") {
			if strings.Contains(line, "is installed unpinned here") {
				hits++
			}
		}
		wants := strings.HasPrefix(v.Key, "poetry-local") || strings.HasPrefix(v.Key, "pdm-local") ||
			strings.HasPrefix(v.Key, "pipenv-local") || (v.Key == "uv-local" && v.Provider != "github")
		want := 0
		if wants {
			want = 1
		}
		if hits != want {
			t.Errorf("%s/%s: %d disclosure lines, want %d", v.Provider, v.Key, hits, want)
		}
	}
	if !strings.Contains(golden(t, "github-uv-local.yml"), "astral-sh/setup-uv@v10.2.0") ||
		strings.Contains(golden(t, "github-uv-local.yml"), "pip install uv") {
		t.Error("uv on GitHub uses its own setup action")
	}
	if !strings.Contains(golden(t, "gitlab-uv-local.yml"), "pip install uv && uv sync --locked") {
		t.Error("uv elsewhere is pip-installed")
	}
}

// The marker names the generator version on every whole file, and never inside the
// GitLab block.
func TestCiMarker(t *testing.T) {
	for _, v := range CiVariants() {
		if v.Provider == "gitlab" {
			if strings.Contains(v.Bytes, "generated by leji ci (managed)") {
				t.Errorf("the GitLab block keeps its own markers: %s", v.Key)
			}
			if !strings.HasPrefix(v.Bytes, "# >>> leji ci (managed) >>>\n") {
				t.Errorf("gitlab/%s missing its block marker", v.Key)
			}
			continue
		}
		if !strings.HasPrefix(v.Bytes, CIMarker+"\n") {
			t.Errorf("%s/%s missing the ownership marker", v.Provider, v.Key)
		}
	}
}

// earlierGoJobs names what earlier releases wrote for a Go job. The Azure job has not
// changed since 1.4.0, so its earlier file is the one 1.3.x wrote.
func earlierGoJobs(provider, key string) []string {
	switch provider {
	case "azure":
		return []string{"legacy-1.3-azure-fallback.yml"}
	case "github":
		return []string{"legacy-1.4-github-" + key + ".yml", "legacy-1.5.2-github-" + key + ".yml"}
	default:
		return []string{"legacy-1.4-" + provider + "-" + key + ".yml"}
	}
}

// Ownership: a Go job an earlier release wrote is refreshed, at every provider.
func TestCiOwnershipRefreshesAnEarlierGoJob(t *testing.T) {
	for key, files := range map[string]map[string]string{
		"go-local":    {"go.mod": "module example.com/d\n\ngo 1.24.0\n\ntool github.com/leji-org/leji/packages/sdk-go/cmd/leji\n"},
		"go-fallback": {"go.mod": "module example.com/d\n\ngo 1.24.0\n"},
	} {
		for _, provider := range CIProviders {
			current := golden(t, provider+"-"+key+".yml")
			for _, name := range earlierGoJobs(provider, key) {
				earlier := golden(t, name)
				digest := sha256.Sum256([]byte(earlier))
				if provider != "gitlab" && !slices.Contains(knownGenerated[provider], hex.EncodeToString(digest[:])) {
					t.Errorf("%s is not registered", name)
				}
				dir := plantRoot(t, files)
				abs := filepath.Join(dir, ciRel[provider])
				writeFile(t, abs, earlier)
				r, err := EnsureCiWorkflow(dir, provider, nil)
				if err != nil {
					t.Fatal(err)
				}
				if r.Action != "updated" {
					t.Errorf("%s: action %q, want updated", name, r.Action)
				}
				if got := readFile(t, abs); got != current {
					t.Errorf("%s: not refreshed to the current job:\n%s", name, got)
				}
			}
		}
	}
}

// Ownership: a file generated by an EARLIER release is upgraded, a re-run is
// unchanged, a manager change is rewritten, and an edited or foreign file is left
// alone with a snippet.
func TestCiOwnership(t *testing.T) {
	pnpm := map[string]string{"package.json": declaredPkg, "pnpm-lock.yaml": ""}
	for _, provider := range []string{"github", "circleci", "azure"} {
		for _, earlier := range []string{
			"legacy-1.3-" + provider + "-local.yml",
			"legacy-1.3-" + provider + "-fallback.yml",
			"legacy-1.4-" + provider + "-node-fallback.yml",
		} {
			dir := plantRoot(t, pnpm)
			abs := filepath.Join(dir, ciRel[provider])
			writeFile(t, abs, golden(t, earlier))
			r, err := EnsureCiWorkflow(dir, provider, nil)
			if err != nil {
				t.Fatal(err)
			}
			if r.Action != "updated" {
				t.Errorf("%s: action %q, want updated", earlier, r.Action)
			}
			if got := readFile(t, abs); got != golden(t, provider+"-pnpm-local.yml") {
				t.Errorf("%s: not upgraded to the current job", earlier)
			}
		}
	}

	for _, provider := range CIProviders {
		dir := plantRoot(t, map[string]string{
			"pyproject.toml": "[project]\nname = \"d\"\nversion = \"0\"\ndependencies = [\"leji\"]\n",
			"uv.lock":        "",
		})
		if r, _ := EnsureCiWorkflow(dir, provider, nil); r.Action != "created" {
			t.Fatalf("%s: first run should create", provider)
		}
		after := readFile(t, filepath.Join(dir, ciRel[provider]))
		r, err := EnsureCiWorkflow(dir, provider, nil)
		if err != nil {
			t.Fatal(err)
		}
		if r.Action != "unchanged" {
			t.Errorf("%s: re-run action %q, want unchanged", provider, r.Action)
		}
		if readFile(t, filepath.Join(dir, ciRel[provider])) != after {
			t.Errorf("%s: re-run is byte-identical", provider)
		}
	}

	// A file this generator wrote for a different manager: still leji's.
	change := plantRoot(t, pnpm)
	writeFile(t, filepath.Join(change, CIWorkflowPath), golden(t, "github-npm-local.yml"))
	if r, _ := EnsureCiWorkflow(change, "github", nil); r.Action != "updated" {
		t.Error("a manager change rewrites the job leji owns")
	}
	if got := readFile(t, filepath.Join(change, CIWorkflowPath)); got != golden(t, "github-pnpm-local.yml") {
		t.Error("the manager change lands the pnpm job")
	}

	for _, provider := range []string{"github", "circleci", "azure"} {
		// The edit is the opt-out, whether the file came from this release or an earlier one.
		for _, base := range []string{provider + "-pnpm-local.yml", "legacy-1.4-" + provider + "-node-fallback.yml"} {
			edited := plantRoot(t, pnpm)
			mine := golden(t, base) + "      - run: echo mine\n"
			writeFile(t, filepath.Join(edited, ciRel[provider]), mine)
			r, err := EnsureCiWorkflow(edited, provider, nil)
			if err != nil {
				t.Fatal(err)
			}
			if r.Action != "manual" || r.Snippet == "" {
				t.Errorf("%s: an edited generated file is manual with a snippet", base)
			}
			if readFile(t, filepath.Join(edited, ciRel[provider])) != mine {
				t.Errorf("%s: the edit is the opt-out and is honored", base)
			}
		}

		foreign := plantRoot(t, pnpm)
		writeFile(t, filepath.Join(foreign, ciRel[provider]), "name: someone-elses-pipeline\n")
		if r, _ := EnsureCiWorkflow(foreign, provider, nil); r.Action != "manual" {
			t.Errorf("%s: a foreign file is manual", provider)
		}
		if readFile(t, filepath.Join(foreign, ciRel[provider])) != "name: someone-elses-pipeline\n" {
			t.Errorf("%s: a foreign file is untouched", provider)
		}
	}
}

// The line-ending spellings a file leji wrote can be handed back in. A checkout that
// converts line endings gives every line CRLF; the others pin what is not a CRLF pair.
func crlf(text string) string            { return strings.ReplaceAll(text, "\n", "\r\n") }
func crlfOnFirstLine(text string) string { return strings.Replace(text, "\n", "\r\n", 1) }
func crCrLf(text string) string          { return strings.ReplaceAll(text, "\n", "\r\r\n") }
func crForLastLf(text string) string     { return text[:len(text)-1] + "\r" }
func crInsideSecondLine(text string) string {
	at := strings.Index(text, "\n") + 3
	return text[:at] + "\r" + text[at:]
}

const addedLine = "      - run: echo mine\n"

// Mirrors ci-generation.test.ts "ci ownership: a whole file that is generated text but
// for CRLF line endings is recognized". Recognition reads each CRLF in the file as LF,
// and only that: a lone CR, CR CR LF, an added line or a byte that is not UTF-8 is an
// edit, and is left alone.
func TestCiWholeFileThatIsGeneratedTextButForCRLFLineEndingsIsRecognized(t *testing.T) {
	wholeFile := []string{"github", "circleci", "azure"}
	for i, provider := range wholeFile {
		current := golden(t, provider+"-pnpm-local.yml")
		earlier13 := golden(t, "legacy-1.3-"+provider+"-local.yml")
		earlier14 := golden(t, "legacy-1.4-"+provider+"-node-fallback.yml")
		other := wholeFile[(i+1)%len(wholeFile)]
		for _, row := range []struct{ name, before, action, reason string }{
			{"current, CRLF on every line", crlf(current), "unchanged", ""},
			{"current, CRLF on the first line only", crlfOnFirstLine(current), "unchanged", ""},
			{"the 1.3 file, CRLF on every line", crlf(earlier13), "updated", ""},
			{"the 1.4 file, CRLF on every line", crlf(earlier14), "updated", ""},
			{"current, a CR inside the second line", crInsideSecondLine(current), "manual", "edited"},
			{"current, a CR in place of the last LF", crForLastLf(current), "manual", "edited"},
			{"current, CR CR LF on every line", crCrLf(current), "manual", "edited"},
			{"current, CRLF on every line, one line added", crlf(current + addedLine), "manual", "edited"},
			{"the 1.3 file, CRLF on every line, one line added", crlf(earlier13 + addedLine), "manual", "foreign"},
			{"the " + other + " 1.3 file, CRLF on every line", crlf(golden(t, "legacy-1.3-"+other+"-local.yml")), "manual", "foreign"},
			{"current, CRLF on every line, then a line that is not UTF-8", crlf(current) + "# \xff\r\n", "manual", "edited"},
		} {
			t.Run(provider+": "+row.name, func(t *testing.T) {
				dir := plantRoot(t, map[string]string{"package.json": declaredPkg, "pnpm-lock.yaml": ""})
				abs := filepath.Join(dir, ciRel[provider])
				writeFile(t, abs, row.before)
				r, err := EnsureCiWorkflow(dir, provider, nil)
				if err != nil {
					t.Fatal(err)
				}
				if r.Action != row.action || r.Reason != row.reason {
					t.Fatalf("action %q reason %q, want %q %q", r.Action, r.Reason, row.action, row.reason)
				}
				want := row.before
				if row.action == "updated" {
					want = current
				}
				if got := readFile(t, abs); got != want {
					t.Fatalf("bytes %q, want %q", got, want)
				}
			})
		}
	}
}

// The legacy registry is scoped to its own provider: the same bytes are leji's at
// one path and somebody else's at another.
func TestCiOwnershipIsProviderScoped(t *testing.T) {
	pnpm := map[string]string{"package.json": declaredPkg, "pnpm-lock.yaml": ""}
	cross := []struct{ provider, foreign string }{
		{"github", "legacy-1.3-circleci-local.yml"},
		{"github", "legacy-1.3-azure-fallback.yml"},
		{"circleci", "legacy-1.3-github-local.yml"},
		{"circleci", "legacy-1.3-azure-local.yml"},
		{"azure", "legacy-1.3-github-fallback.yml"},
		{"azure", "legacy-1.3-circleci-fallback.yml"},
	}
	for _, c := range cross {
		dir := plantRoot(t, pnpm)
		bytes := golden(t, c.foreign)
		writeFile(t, filepath.Join(dir, ciRel[c.provider]), bytes)
		r, err := EnsureCiWorkflow(dir, c.provider, nil)
		if err != nil {
			t.Fatal(err)
		}
		if r.Action != "manual" {
			t.Errorf("%s at the %s path is foreign, got %q", c.foreign, c.provider, r.Action)
		}
		if readFile(t, filepath.Join(dir, ciRel[c.provider])) != bytes {
			t.Errorf("%s: left untouched", c.provider)
		}
	}
	for _, provider := range []string{"github", "circleci", "azure"} {
		dir := plantRoot(t, pnpm)
		writeFile(t, filepath.Join(dir, ciRel[provider]), golden(t, "legacy-1.3-"+provider+"-local.yml"))
		if r, _ := EnsureCiWorkflow(dir, provider, nil); r.Action != "updated" {
			t.Errorf("%s: its own legacy bytes are still recognized", provider)
		}
	}
}

// GitLab still owns only its marked block.
func TestGitlabOwnsOnlyItsBlock(t *testing.T) {
	dir := plantRoot(t, map[string]string{"package.json": declaredPkg, "pnpm-lock.yaml": ""})
	abs := filepath.Join(dir, GitlabCIPath)
	writeFile(t, abs, "stages:\n  - test\n")
	if r, _ := EnsureCiWorkflow(dir, "gitlab", nil); r.Action != "updated" {
		t.Fatal("the block is merged into an existing config")
	}
	merged := readFile(t, abs)
	if !strings.HasPrefix(merged, "stages:\n  - test\n") {
		t.Error("the surrounding config is preserved")
	}
	if !strings.Contains(merged, golden(t, "gitlab-pnpm-local.yml")) {
		t.Error("the managed block is exact")
	}
}

const (
	glStart = "# >>> leji ci (managed) >>>\n"
	glEnd   = "# <<< leji ci (managed) <<<\n"
	// glStale is a block an older run left: the markers around a job no longer current.
	glStale = glStart + "leji-validate:\n  image: node:18\n" + glEnd
)

// gitlabRun merges into the planted .gitlab-ci.yml and fails on an error.
func gitlabRun(t *testing.T, dir string, report *ecosystem.Report) string {
	t.Helper()
	r, err := EnsureCiWorkflow(dir, "gitlab", report)
	if err != nil {
		t.Fatal(err)
	}
	return r.Action
}

// Mirrors ci-generation.test.ts "ci ownership: GitLab keeps the lines after a start
// marker that has no end marker".
func TestGitlabKeepsLinesAfterAStrayStartMarker(t *testing.T) {
	dir := plantRoot(t, map[string]string{"package.json": declaredPkg, "pnpm-lock.yaml": ""})
	abs := filepath.Join(dir, GitlabCIPath)
	block := golden(t, "gitlab-pnpm-local.yml")
	team := "stages:\n  - test\n" + glStart + "lint:\n  script: make lint\n"
	// (a) No block at all: the stray marker and the team's job are kept, the block appended.
	writeFile(t, abs, team)
	if a := gitlabRun(t, dir, nil); a != "updated" {
		t.Fatalf("(a) first call %q, want updated", a)
	}
	if got := readFile(t, abs); got != team+"\n"+block {
		t.Fatalf("(a) bytes:\n%s", got)
	}
	if a := gitlabRun(t, dir, nil); a != "unchanged" {
		t.Fatalf("(a) second call %q, want unchanged", a)
	}
	// (b) A stale block after them: the block opens at its own start marker.
	writeFile(t, abs, team+glStale)
	if a := gitlabRun(t, dir, nil); a != "updated" {
		t.Fatalf("(b) first call %q, want updated", a)
	}
	if got := readFile(t, abs); got != team+block {
		t.Fatalf("(b) bytes:\n%s", got)
	}
	if a := gitlabRun(t, dir, nil); a != "unchanged" {
		t.Fatalf("(b) second call %q, want unchanged", a)
	}
}

// notUTF8 is a comment line whose bytes are not UTF-8.
const notUTF8 = "# caf\xe9 \xff\n"

// Mirrors ci-generation.test.ts "ci ownership: GitLab keeps the bytes of a file that
// is not UTF-8".
func TestGitlabKeepsTheBytesOfAFileThatIsNotUTF8(t *testing.T) {
	dir := plantRoot(t, map[string]string{"package.json": declaredPkg, "pnpm-lock.yaml": ""})
	abs := filepath.Join(dir, GitlabCIPath)
	block := golden(t, "gitlab-pnpm-local.yml")
	valid := "stages:\n  - test\n# café ✓\n"
	for _, row := range []struct{ name, before, after string }{
		{"no block, a trailing line feed", "stages:\n  - test\n" + notUTF8, "stages:\n  - test\n" + notUTF8 + "\n" + block},
		{"no block, no trailing line feed, last byte 0xe9", "stages:\n  - test\n# caf\xe9", "stages:\n  - test\n# caf\xe9\n\n" + block},
		{"a stale block between two such lines", "# one \xe9\n" + glStale + "# two \xff\n", "# one \xe9\n" + block + "# two \xff\n"},
		{"a valid UTF-8 team line with non-ASCII characters", valid, valid + "\n" + block},
		// The replaced block takes the file's only such byte with it.
		{
			"a stale block holding the only such byte",
			"before: 1\n" + glStart + "leji-validate:\n  image: node:18 # \xe9\n" + glEnd + "after: 2\n",
			"before: 1\n" + block + "after: 2\n",
		},
	} {
		t.Run(row.name, func(t *testing.T) {
			writeFile(t, abs, row.before)
			if a := gitlabRun(t, dir, nil); a != "updated" {
				t.Fatalf("first call %q, want updated", a)
			}
			if got := readFile(t, abs); got != row.after {
				t.Fatalf("bytes %q, want %q", got, row.after)
			}
			if a := gitlabRun(t, dir, nil); a != "unchanged" {
				t.Fatalf("second call %q, want unchanged", a)
			}
			if got := readFile(t, abs); got != row.after {
				t.Fatalf("second call bytes %q, want %q", got, row.after)
			}
		})
	}
}

// Mirrors ci-generation.test.ts "ci ownership: GitLab leaves a current block with CRLF
// line endings as it is". The merge is judged on the file with each CRLF read as LF;
// what it writes, when it writes, is still the merge of the bytes as read.
func TestGitlabLeavesACurrentBlockWithCRLFLineEndingsAsItIs(t *testing.T) {
	block := golden(t, "gitlab-pnpm-local.yml")
	teamLines := "stages:\n  - test\n"
	team := teamLines + "\n" + block
	withLineInBlock := strings.Replace(team, glStart, glStart+"  # mine\n", 1)
	for _, row := range []struct{ name, before, action, after string }{
		{"the block, CRLF on every line", crlf(block), "unchanged", ""},
		{"the block, CRLF on the first line only", crlfOnFirstLine(block), "unchanged", ""},
		{"a team file, CRLF on every line", crlf(team), "unchanged", ""},
		{"the team lines with CRLF, the block with LF", crlf(teamLines+"\n") + block, "unchanged", ""},
		{"the block, a CR inside the second line", crInsideSecondLine(block), "updated", block},
		{"the block, a CR in place of the last LF", crForLastLf(block), "updated", block},
		{"the block, CR CR LF on every line", crCrLf(block), "updated", block},
		{"a team file, CRLF on every line, one line added inside the block", crlf(withLineInBlock), "updated", crlf(teamLines+"\n") + block},
		{"the team lines with CRLF and no block", crlf(teamLines), "updated", crlf(teamLines) + "\n" + block},
	} {
		t.Run(row.name, func(t *testing.T) {
			dir := plantRoot(t, map[string]string{"package.json": declaredPkg, "pnpm-lock.yaml": ""})
			abs := filepath.Join(dir, GitlabCIPath)
			writeFile(t, abs, row.before)
			if a := gitlabRun(t, dir, nil); a != row.action {
				t.Fatalf("action %q, want %q", a, row.action)
			}
			want := row.after
			if want == "" {
				want = row.before
			}
			if got := readFile(t, abs); got != want {
				t.Fatalf("bytes %q, want %q", got, want)
			}
		})
	}
}

// Mirrors ci-generation.test.ts "ci ownership: a whole file that is not UTF-8 is left
// alone with its reason".
func TestWholeFileThatIsNotUTF8IsLeftAloneWithItsReason(t *testing.T) {
	for _, provider := range []string{"github", "circleci", "azure"} {
		for _, c := range []struct{ text, reason string }{
			{"name: someone-elses-pipeline\n" + notUTF8, "foreign"},
			{golden(t, provider+"-pnpm-local.yml") + notUTF8, "edited"},
		} {
			t.Run(provider+", "+c.reason, func(t *testing.T) {
				dir := plantRoot(t, map[string]string{"package.json": declaredPkg, "pnpm-lock.yaml": ""})
				abs := filepath.Join(dir, ciRel[provider])
				writeFile(t, abs, c.text)
				r, err := EnsureCiWorkflow(dir, provider, nil)
				if err != nil {
					t.Fatal(err)
				}
				if r.Action != "manual" || r.Reason != c.reason || r.Snippet == "" {
					t.Fatalf("action %q reason %q snippet %t, want manual %s with a snippet", r.Action, r.Reason, r.Snippet != "", c.reason)
				}
				if readFile(t, abs) != c.text {
					t.Fatal("the file was touched")
				}
			})
		}
	}
}

// blocksOf is this test's own reading of the span rule over a layout of start-marker
// (S), end-marker (E) and team (T) lines: the first start marker, the first end marker
// after it, and back to the last start marker before that end.
func blocksOf(layout string) [][2]int {
	var found [][2]int
	from := 0
	for {
		s := strings.IndexByte(layout[from:], 'S')
		if s == -1 {
			return found
		}
		s += from
		e := strings.IndexByte(layout[s:], 'E')
		if e == -1 {
			return found
		}
		e += s
		found = append(found, [2]int{strings.LastIndexByte(layout[:e], 'S'), e})
		from = e + 1
	}
}

// Mirrors ci-generation.test.ts "ci ownership: GitLab keeps every team line across
// duplicate blocks".
func TestGitlabKeepsEveryTeamLineAcrossDuplicateBlocks(t *testing.T) {
	dir := plantRoot(t, map[string]string{"package.json": declaredPkg, "pnpm-lock.yaml": ""})
	abs := filepath.Join(dir, GitlabCIPath)
	block := golden(t, "gitlab-pnpm-local.yml")
	// The pinned case: a start marker left between two blocks, and a team job after it.
	writeFile(t, abs, "stages:\n  - test\n"+block+glStart+glStale+"lint:\n  script: make lint\n"+glEnd)
	if a := gitlabRun(t, dir, nil); a != "updated" {
		t.Fatalf("pinned first call %q, want updated", a)
	}
	if got := readFile(t, abs); got != "stages:\n  - test\n"+block+"lint:\n  script: make lint\n"+glEnd {
		t.Fatalf("pinned bytes:\n%s", got)
	}
	if a := gitlabRun(t, dir, nil); a != "unchanged" {
		t.Fatalf("pinned second call %q, want unchanged", a)
	}

	// Every layout of up to eight start-marker, end-marker and team lines that holds two
	// or more blocks: every team line outside the input's blocks is kept, in order, and
	// the second and third calls change nothing.
	report := ecosystem.Detect(dir)
	line := func(c byte, i int) string {
		switch c {
		case 'S':
			return glStart
		case 'E':
			return glEnd
		}
		return "team" + string(rune('0'+i)) + ": x\n"
	}
	layouts := 0
	var visit func(layout string)
	visit = func(layout string) {
		if blocks := blocksOf(layout); len(blocks) >= 2 {
			layouts++
			var input strings.Builder
			var kept []string
			for i := 0; i < len(layout); i++ {
				input.WriteString(line(layout[i], i))
				inside := false
				for _, b := range blocks {
					if i > b[0] && i < b[1] {
						inside = true
					}
				}
				if layout[i] == 'T' && !inside {
					kept = append(kept, line('T', i))
				}
			}
			writeFile(t, abs, input.String())
			for call := 1; call <= 3; call++ {
				if a := gitlabRun(t, dir, &report); call > 1 && a != "unchanged" {
					t.Fatalf("%s: call %d is %q", layout, call, a)
				}
				now := readFile(t, abs)
				at := 0
				for _, k := range kept {
					found := strings.Index(now[at:], k)
					if found == -1 {
						t.Fatalf("%s: %q lost after call %d", layout, strings.TrimSpace(k), call)
					}
					at += found + len(k)
				}
			}
		}
		if len(layout) < 8 {
			for _, c := range "SET" {
				visit(layout + string(c))
			}
		}
	}
	visit("")
	if layouts != 2161 {
		t.Fatalf("layouts %d, want 2161", layouts)
	}
}

// The hook carries the repository's own runner, and a re-run is idempotent.
func TestEnsureLocalHookUsesTheDetectedRunner(t *testing.T) {
	dir := gitInitRepo(t)
	writeFile(t, filepath.Join(dir, "package.json"), declaredPkg)
	writeFile(t, filepath.Join(dir, "pnpm-lock.yaml"), "")
	r, err := EnsureLocalHook(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if r.Action != "created" {
		t.Fatalf("action %q, want created", r.Action)
	}
	if got := readFile(t, filepath.Join(dir, r.Path)); got != golden(t, "hook-pnpm.sh") {
		t.Errorf("the hook is the pnpm golden:\n%s", got)
	}
	if again, _ := EnsureLocalHook(dir, nil); again.Action != "unchanged" {
		t.Errorf("re-run action %q, want unchanged", again.Action)
	}
}

const (
	hkStart = "# >>> leji hooks (managed) >>>\n"
	hkEnd   = "# <<< leji hooks (managed) <<<\n"
)

// hookRun runs EnsureLocalHook with the plain `leji` runner and fails on an error.
func hookRun(t *testing.T, dir string) HookResult {
	t.Helper()
	r, err := EnsureLocalHook(dir, []string{"leji"})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// Mirrors ci-generation.test.ts "hook: a start marker with no end marker keeps the lines
// after it".
func TestEnsureLocalHookKeepsLinesAfterAStrayStartMarker(t *testing.T) {
	dir := gitInitRepo(t)
	setHooksPath(t, dir, "githooks")
	hook := filepath.Join(dir, "githooks", "pre-commit")
	writeFile(t, hook, "#!/bin/sh\n"+hkStart+"echo mine\n")
	if r := hookRun(t, dir); r.Action != "updated" || r.Managed != "block" {
		t.Fatalf("first run %q/%q, want updated/block", r.Action, r.Managed)
	}
	if got := readFile(t, hook); got != "#!/bin/sh\n"+golden(t, "husky-fallback.sh")+"\n"+hkStart+"echo mine\n" {
		t.Fatalf("bytes:\n%s", got)
	}
	if r := hookRun(t, dir); r.Action != "unchanged" {
		t.Fatalf("second run %q, want unchanged", r.Action)
	}
}

// Mirrors ci-generation.test.ts "hook: duplicate blocks around a team line keep it".
func TestEnsureLocalHookDuplicateBlocksKeepTheTeamLine(t *testing.T) {
	dir := gitInitRepo(t)
	setHooksPath(t, dir, "githooks")
	hook := filepath.Join(dir, "githooks", "pre-commit")
	block := golden(t, "husky-fallback.sh")
	writeFile(t, hook, "#!/bin/sh\n"+block+hkStart+golden(t, "husky-pnpm.sh")+"echo mine\n"+hkEnd)
	if r := hookRun(t, dir); r.Action != "updated" {
		t.Fatalf("first run %q, want updated", r.Action)
	}
	if got := readFile(t, hook); got != "#!/bin/sh\n"+block+"echo mine\n"+hkEnd {
		t.Fatalf("bytes:\n%s", got)
	}
	if r := hookRun(t, dir); r.Action != "unchanged" {
		t.Fatalf("second run %q, want unchanged", r.Action)
	}
}
