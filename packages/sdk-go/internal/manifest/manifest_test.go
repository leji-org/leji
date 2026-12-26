package manifest

import (
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func writeManifest(t *testing.T, body string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, Filename), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

const validManifest = `{
  "leji": "1.0",
  "name": "acme-billing-context",
  "rootPath": "docs/",
  "bootProfilePath": "docs/boot-profile.md",
  "categories": { "domain": { "indexes": ["docs/context/domain.md"] } },
  "machine": {
    "indexPath": "docs/context-index.json",
    "changelogPath": "docs/context-changelog.json",
    "agentProfilesPath": "docs/agents/",
    "decisionRecordsPath": "docs/decisions/"
  },
  "owners": { "primary": { "name": "Jo Lee", "contact": "jo@acme.example" } },
  "conformance": { "claimedLevel": "indexed", "claimedAt": "2026-06-10" }
}`

func hasRule(t *testing.T, dir, rule string) bool {
	t.Helper()
	for _, f := range LoadManifest(dir).Findings {
		if f.Rule == rule {
			return true
		}
	}
	return false
}

func TestLoadManifestMissing(t *testing.T) {
	dir := t.TempDir()
	res := LoadManifest(dir)
	if res.Manifest != nil {
		t.Fatalf("expected nil manifest when file missing")
	}
	if !hasRule(t, dir, "manifest-missing") {
		t.Fatalf("expected manifest-missing finding, got %#v", res.Findings)
	}
}

func TestLoadManifestInvalidJSON(t *testing.T) {
	dir := writeManifest(t, "{ not valid json")
	res := LoadManifest(dir)
	if res.Manifest != nil {
		t.Fatalf("expected nil manifest on parse error")
	}
	if !hasRule(t, dir, "manifest-parse") {
		t.Fatalf("expected manifest-parse finding, got %#v", res.Findings)
	}
}

func TestLoadManifestUnsupportedLine(t *testing.T) {
	// A well-formed spec line that this SDK does not support short-circuits to
	// a manifest-line finding before schema validation.
	dir := writeManifest(t, `{
  "leji": "2.0",
  "name": "x",
  "rootPath": "docs/",
  "bootProfilePath": "docs/boot-profile.md",
  "categories": { "domain": { "indexes": ["docs/context/domain.md"] } },
  "owners": { "primary": { "name": "Jo" } }
}`)
	res := LoadManifest(dir)
	if res.Manifest != nil {
		t.Fatalf("expected nil manifest for unsupported line")
	}
	if !hasRule(t, dir, "manifest-line") {
		t.Fatalf("expected manifest-line finding, got %#v", res.Findings)
	}
}

func TestLoadManifestSchemaViolation(t *testing.T) {
	// Missing required fields (owners, bootProfilePath) trips schema validation.
	dir := writeManifest(t, `{ "leji": "1.0", "name": "x", "rootPath": "docs/", "categories": {} }`)
	res := LoadManifest(dir)
	if res.Manifest != nil {
		t.Fatalf("expected nil manifest on schema failure")
	}
	if !hasRule(t, dir, "manifest-schema") {
		t.Fatalf("expected manifest-schema finding, got %#v", res.Findings)
	}
}

func TestLoadManifestValid(t *testing.T) {
	dir := writeManifest(t, validManifest)
	res := LoadManifest(dir)
	if res.Manifest == nil {
		t.Fatalf("expected manifest to load, findings: %#v", res.Findings)
	}
	if len(res.Findings) != 0 {
		t.Fatalf("valid manifest should yield no findings, got %#v", res.Findings)
	}
	m := res.Manifest
	if m.Name != "acme-billing-context" {
		t.Fatalf("name = %q", m.Name)
	}
	if m.BootProfilePath != "docs/boot-profile.md" {
		t.Fatalf("bootProfilePath = %q", m.BootProfilePath)
	}
	if m.Machine == nil || m.Machine.AgentProfilesPath != "docs/agents/" {
		t.Fatalf("machine not decoded: %#v", m.Machine)
	}
}

func TestMachineEntries(t *testing.T) {
	m := &Manifest{Machine: &Machine{
		IndexPath:           "docs/context-index.json",
		ChangelogPath:       "docs/context-changelog.json",
		AgentProfilesPath:   "docs/agents/",
		DecisionRecordsPath: "docs/decisions/",
	}}
	got := m.MachineEntries()
	want := [][2]string{
		{"indexPath", "docs/context-index.json"},
		{"changelogPath", "docs/context-changelog.json"},
		{"agentProfilesPath", "docs/agents/"},
		{"decisionRecordsPath", "docs/decisions/"},
	}
	if len(got) != len(want) {
		t.Fatalf("entries len %d want %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("entry %d = %v want %v", i, got[i], want[i])
		}
	}
}

func TestMachineEntriesSkipsEmptyAndNil(t *testing.T) {
	if (&Manifest{}).MachineEntries() != nil {
		t.Fatalf("nil machine should yield nil entries")
	}
	m := &Manifest{Machine: &Machine{IndexPath: "docs/i.json"}}
	got := m.MachineEntries()
	if len(got) != 1 || got[0] != [2]string{"indexPath", "docs/i.json"} {
		t.Fatalf("expected only indexPath, got %v", got)
	}
}

func TestClaimedLevel(t *testing.T) {
	if got := ClaimedLevel(&Manifest{}); got != "core" {
		t.Fatalf("absent conformance should be core, got %q", got)
	}
	if got := ClaimedLevel(&Manifest{Conformance: &Conformance{}}); got != "core" {
		t.Fatalf("empty claimedLevel should be core, got %q", got)
	}
	m := &Manifest{Conformance: &Conformance{ClaimedLevel: "governed"}}
	if got := ClaimedLevel(m); got != "governed" {
		t.Fatalf("claimedLevel = %q want governed", got)
	}
}

func TestLevelAtLeast(t *testing.T) {
	cases := []struct {
		level, threshold string
		want             bool
	}{
		{"core", "core", true},
		{"indexed", "core", true},
		{"core", "indexed", false},
		{"federated", "governed", true},
		{"governed", "federated", false},
	}
	for _, c := range cases {
		if got := LevelAtLeast(c.level, c.threshold); got != c.want {
			t.Fatalf("LevelAtLeast(%q,%q)=%v want %v", c.level, c.threshold, got, c.want)
		}
	}
}

func TestMappedCategoriesCanonicalOrder(t *testing.T) {
	// Insertion order in the map is deliberately scrambled; output must follow
	// CategoryIDs canonical order and skip absent categories.
	m := &Manifest{Categories: map[string]CategoryMapping{
		"decisions": {},
		"domain":    {},
		"practice":  {},
	}}
	got := m.MappedCategories()
	want := []string{"domain", "practice", "decisions"}
	if len(got) != len(want) {
		t.Fatalf("mapped len %d want %d (%v)", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("mapped[%d] = %q want %q", i, got[i], want[i])
		}
	}
}

// linkedManifestFinding is the one finding for the manifest of dir, or "" when it loads.
func linkedManifestFinding(t *testing.T, dir string) string {
	t.Helper()
	load := LoadManifest(dir)
	if load.Manifest != nil {
		return ""
	}
	if len(load.Findings) != 1 || load.Findings[0].Rule != "manifest-parse" {
		t.Fatalf("one manifest-parse, got %v", load.Findings)
	}
	return load.Findings[0].Message
}

// linkedManifest is a repository whose leji.json is a link to its manifest at rel.
func linkedManifest(t *testing.T, rel string) string {
	t.Helper()
	dir := writeManifest(t, validManifest)
	at := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, Filename), at); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.FromSlash(rel), filepath.Join(dir, Filename)); err != nil {
		t.Fatal(err)
	}
	return dir
}

const unplaced = "the place of leji.json could not be checked"

// failLookups makes this package's lookup number nth, from 1, of the entry called name fail,
// or every one where nth is 0. It alone is planted: that a place counts as private where the
// lookup under the question fails is the layout package's own test, and, on macOS, the test
// of a folder the disk does not answer for.
func failLookups(t *testing.T, name string, nth int) {
	t.Helper()
	real := os.Lstat
	t.Cleanup(func() { lstat = real })
	made := 0
	lstat = func(p string) (fs.FileInfo, error) {
		if filepath.Base(p) == name {
			if made++; nth == 0 || made == nth {
				return nil, errors.New("planted")
			}
		}
		return real(p)
	}
}

// .leji is looked up before the place is asked for and after it, and one failure of the two
// is enough: neither place is then called private, and neither is read.
func TestLinkedManifestALookupThatFailsIsSaidSo(t *testing.T) {
	private := linkedManifest(t, ".leji/work/leji.json")
	ordinary := linkedManifest(t, "config/leji.json")
	plain := writeManifest(t, validManifest)
	for _, c := range []struct {
		what, dir, failing string
		nth                int
		want               string
	}{
		{"a private place", private, "", 0, "leji.json leads into leji's private folder"},
		{"a private place, the first lookup of .leji fails", private, ".leji", 1, unplaced},
		{"a private place, the second fails", private, ".leji", 2, unplaced},
		{"an ordinary place", ordinary, "", 0, ""},
		{"an ordinary place, the first lookup of .leji fails", ordinary, ".leji", 1, unplaced},
		{"an ordinary place, the second fails", ordinary, ".leji", 2, unplaced},
		{"no lookup of leji.json", ordinary, Filename, 0, unplaced},
		{"no link", plain, ".leji", 0, ""},
		{"no link, and no lookup of leji.json", plain, Filename, 0, unplaced},
	} {
		failLookups(t, c.failing, c.nth)
		if got := linkedManifestFinding(t, c.dir); got != c.want {
			t.Errorf("%s: %q, want %q", c.what, got, c.want)
		}
	}
}

// Each read this package makes itself fails once, in turn. The reads under the question are the
// fsx package's, and their failures its own test.
func TestLinkedManifestNoOneReadThatFailsLetsALinkIntoThePrivateFolderThrough(t *testing.T) {
	dir := linkedManifest(t, ".leji/work/leji.json")
	realLstat, realIsDir := lstat, isDir
	t.Cleanup(func() { lstat, isDir = realLstat, realIsDir })
	made, failing := 0, 0
	lstat = func(p string) (fs.FileInfo, error) {
		if made++; made == failing {
			return nil, errors.New("planted")
		}
		return realLstat(p)
	}
	isDir = func(p string) bool {
		made++
		return made != failing && realIsDir(p)
	}
	if got := linkedManifestFinding(t, dir); got == "" {
		t.Fatal("loaded")
	}
	reads := made
	if reads < 4 {
		t.Fatalf("%d reads", reads)
	}
	for failing = 1; failing <= reads; failing++ {
		made = 0
		if got := linkedManifestFinding(t, dir); got == "" {
			t.Errorf("read %d fails: loaded", failing)
		}
	}
}

// The file is read by the cleaned path, so a root typed through a name whose `..` the system
// cannot pass is judged as the folder it reads from.
func TestLinkedManifestARootIsJudgedByThePathItIsReadBy(t *testing.T) {
	private := linkedManifest(t, ".leji/work/leji.json")
	ordinary := linkedManifest(t, "config/leji.json")
	plain := writeManifest(t, validManifest)
	for _, dir := range []string{private, ordinary, plain} {
		if err := os.WriteFile(filepath.Join(dir, "afile"), []byte("x\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("nowhere", filepath.Join(dir, "lnk")); err != nil {
			t.Fatal(err)
		}
		want := ""
		if dir == private {
			want = "leji.json leads into leji's private folder"
		}
		for _, tail := range []string{"/nosuch/..", "/afile/..", "/lnk/.."} {
			if got := linkedManifestFinding(t, dir+tail); got != want {
				t.Errorf("%s: %q, want %q", tail, got, want)
			}
		}
	}
}

// A link with no place to judge, one that leaves the root or closes a loop, is refused by the
// question too, whoever asks it.
func TestLinkedManifestALinkWithNoPlaceToJudgeIsRefused(t *testing.T) {
	dir := writeManifest(t, validManifest)
	for _, target := range []string{Filename, filepath.Join(t.TempDir(), Filename)} {
		if err := os.Remove(filepath.Join(dir, Filename)); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(dir, Filename)); err != nil {
			t.Fatal(err)
		}
		if got := linkedManifestRefusal(dir); got != unplaced {
			t.Errorf("%s: %q, want %q", target, got, unplaced)
		}
	}
}

// A plain manifest stored under another letter case is no link, so it is not asked where it
// is either: it loads where the disk takes the two names for one, and is missing elsewhere.
func TestLinkedManifestAPlainFileUnderAnotherLetterCaseIsNotAsked(t *testing.T) {
	dir := writeManifest(t, validManifest)
	at := filepath.Join(dir, Filename)
	if err := os.Rename(at, filepath.Join(dir, "LEJI.JSON")); err != nil {
		t.Fatal(err)
	}
	_, err := os.Stat(at)
	failLookups(t, ".leji", 0)
	load := LoadManifest(dir)
	if err == nil {
		if load.Manifest == nil {
			t.Errorf("one name for the disk: %v", load.Findings)
		}
	} else if load.Manifest != nil || len(load.Findings) != 1 || load.Findings[0].Rule != "manifest-missing" {
		t.Errorf("two names for the disk: want one manifest-missing, got %v", load.Findings)
	}
}

func TestLinkedManifestALinkIsRefusedWhereTheDiskDoesNotAnswerForThePrivateFolder(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS only: an access list there can refuse the lookup of one entry")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root: no access list refuses a lookup")
	}
	closed := func(dir string) string {
		at := filepath.Join(dir, ".leji")
		if err := os.MkdirAll(at, 0o755); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("/bin/chmod", "+a", "everyone deny readattr,readsecurity", at).CombinedOutput(); err != nil {
			t.Fatalf("chmod +a: %v\n%s", err, out)
		}
		t.Cleanup(func() { _ = exec.Command("/bin/chmod", "-N", at).Run() })
		if _, err := os.Lstat(at); err == nil {
			t.Fatal("the lookup still answers")
		}
		return dir
	}
	if got := linkedManifestFinding(t, closed(linkedManifest(t, "config/leji.json"))); got != unplaced {
		t.Errorf("a link: %q, want %q", got, unplaced)
	}
	if got := linkedManifestFinding(t, closed(writeManifest(t, validManifest))); got != "" {
		t.Errorf("a file that is no link: %q", got)
	}
}
