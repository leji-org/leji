package initcmd

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/leji-org/leji/packages/sdk-go/internal/schemas"
)

// A context layer that one version set up and another wires. fixtures/wired-1.5.3/ holds
// the layers, and what `leji adopt --yes --wire-adapters` of the released 1.5.3 left of
// each, in a checkout with LF and in one with CRLF.
//
// Mirrors packages/sdk/test/across-versions.test.ts.

const (
	acrossTopics         = "topics/"
	acrossGuardrailsPage = "docs/context/guardrails.md"
	acrossIndex          = "docs/context-index.json"
)

// acrossWired is what 1.5.3 left of one layer: the files it wrote, and those of them that
// hold other text where the checkout has CRLF.
type acrossWired struct {
	Layer string
	Adds  string
	Files map[string]string
	CRLF  map[string]string
}

type acrossRecord struct {
	Entrypoints map[string]string
	Layers      map[string]struct {
		Over    string
		Without []string
		Files   map[string]string
	}
	Wired []acrossWired
}

func acrossRecorded(t *testing.T) acrossRecord {
	t.Helper()
	var record acrossRecord
	text := readText(t, filepath.Join(filepath.Dir(wlReleased), "wired-1.5.3", "recorded.json"))
	if err := json.Unmarshal([]byte(text), &record); err != nil {
		t.Fatal(err)
	}
	return record
}

// cases are the recorded layers that have topic pages, or those 1.5.3 set up.
func (r acrossRecord) cases(t *testing.T, topics bool, want int) []acrossWired {
	t.Helper()
	var cases []acrossWired
	for _, wired := range r.Wired {
		if strings.HasPrefix(wired.Layer, acrossTopics) == topics {
			cases = append(cases, wired)
		}
	}
	layoutEqual(t, len(cases), want, "the recorded cases")
	return cases
}

// acrossFilesIn is every file under dir with its text, but git's own and leji's private
// folder, which no checkout has.
func acrossFilesIn(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(abs string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dir, abs)
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if rel == ".git" || rel == ".leji" || rel == ".leji-seed" {
				return filepath.SkipDir
			}
			return nil
		}
		text, err := os.ReadFile(abs)
		out[filepath.ToSlash(rel)] = string(text)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func acrossPut(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for rel, text := range files {
		mustWrite(t, filepath.Join(dir, filepath.FromSlash(rel)), text)
	}
}

// acrossOver is base with files put over it.
func acrossOver(base, files map[string]string) map[string]string {
	out := map[string]string{}
	for _, from := range []map[string]string{base, files} {
		for rel, text := range from {
			out[rel] = text
		}
	}
	return out
}

// layerFiles is the files of a recorded layer: its own, over those of the layer it is told
// apart from.
func (r acrossRecord) layerFiles(t *testing.T, id string) map[string]string {
	t.Helper()
	layer, ok := r.Layers[id]
	if !ok {
		return acrossFilesIn(t, filepath.Join(filepath.Dir(wlReleased), filepath.FromSlash(id)))
	}
	base := map[string]string{}
	if layer.Over != "" {
		base = r.layerFiles(t, layer.Over)
	}
	files := acrossOver(base, layer.Files)
	for _, rel := range layer.Without {
		delete(files, rel)
	}
	return files
}

// checkout is a checkout of the layer, with the entrypoint a team added to it.
func (r acrossRecord) checkout(t *testing.T, wired acrossWired, eol string) string {
	t.Helper()
	files := r.layerFiles(t, wired.Layer)
	if wired.Adds != "" {
		files[wired.Adds] = r.Entrypoints[wired.Adds]
	}
	if eol == "CRLF" {
		for rel, text := range files {
			files[rel] = strings.ReplaceAll(text, "\n", "\r\n")
		}
	}
	dir := wlRepo(t)
	acrossPut(t, dir, files)
	return dir
}

// ends is the files 1.5.3 wrote over that checkout.
func (w acrossWired) ends(eol string) map[string]string {
	if eol == "CRLF" {
		return acrossOver(w.Files, w.CRLF)
	}
	return w.Files
}

// acrossIndexed is what these tests read of an index.
type acrossIndexed struct {
	GeneratedAt string
	Generator   struct{ Version string }
	Entries     []struct{ Path, ContentHash string }
}

func acrossReadIndex(t *testing.T, files map[string]string) acrossIndexed {
	t.Helper()
	var index acrossIndexed
	if err := json.Unmarshal([]byte(files[acrossIndex]), &index); err != nil {
		t.Fatal(err)
	}
	return index
}

// acrossByThisVersion is the files with the recorded index under the version that runs
// here, whose own name an index carries.
func acrossByThisVersion(t *testing.T, files map[string]string) map[string]string {
	t.Helper()
	layoutEqual(t, acrossReadIndex(t, files).Generator.Version, "1.5.3", "the recorded index")
	index := strings.Replace(files[acrossIndex], `"version": "1.5.3"`, `"version": "`+schemas.SDKVersion+`"`, 1)
	return acrossOver(files, map[string]string{acrossIndex: index})
}

// endsHere is what this version leaves of a checkout: the files as 1.5.3 left them, and its
// own version in the index where the wire step writes one.
func (w acrossWired) endsHere(t *testing.T, before map[string]string, eol string) map[string]string {
	t.Helper()
	files := acrossOver(before, w.ends(eol))
	if _, written := w.Files[acrossIndex]; written {
		return acrossByThisVersion(t, files)
	}
	return files
}

var acrossDates = regexp.MustCompile(`"(generatedAt|lastModified)": "[^"]*"`)

// acrossUndated is the files without the dates of the run that wrote the index.
func acrossUndated(files map[string]string) map[string]string {
	index := acrossDates.ReplaceAllString(files[acrossIndex], `"$1": ""`)
	return acrossOver(files, map[string]string{acrossIndex: index})
}

func acrossArchives(files map[string]string) []string {
	var archives []string
	for rel := range files {
		if strings.HasPrefix(rel, "docs/governance/imported-") {
			archives = append(archives, rel)
		}
	}
	slices.Sort(archives)
	return archives
}

// acrossAssertWired: one archive for each entrypoint, in the index; one governance page;
// both checks pass.
func acrossAssertWired(t *testing.T, dir string, wired acrossWired) {
	t.Helper()
	files := acrossFilesIn(t, dir)
	var want []string
	if strings.Contains(wired.Layer, "/adopt") {
		want = append(want, layoutArchive)
	}
	if wired.Adds != "" {
		want = append(want, wlArchive)
	}
	layoutEqual(t, acrossArchives(files), want, "the archives")
	for _, rel := range want {
		layoutEqual(t, wlStoredCategory(t, dir, rel, acrossIndex), "governance", rel)
	}
	page := wlIndex
	if strings.HasPrefix(wired.Layer, acrossTopics) {
		page = acrossGuardrailsPage
	}
	var pages []string
	for rel := range files {
		if strings.HasPrefix(rel, "docs/context/governance") || strings.HasPrefix(rel, "docs/context/guardrails") {
			pages = append(pages, rel)
		}
	}
	layoutEqual(t, pages, []string{page}, "the governance pages")
	m := wlLoad(t, dir)
	layoutEqual(t, m.Categories["governance"].Indexes, []string{page}, "the governance category")
	layoutEqual(t, len(m.VendorAdapters), len(want), "the listed entrypoints")
	layoutValid(t, dir)
}

// acrossEols is one case for each kind of checkout.
func acrossEols(t *testing.T, run func(t *testing.T, eol string)) {
	for _, eol := range []string{"LF", "CRLF"} {
		t.Run(eol, func(t *testing.T) { run(t, eol) })
	}
}

func TestAcrossVersionsALayer153SetUpIsWiredAs153WiresIt(t *testing.T) {
	record := acrossRecorded(t)
	acrossEols(t, func(t *testing.T, eol string) {
		for _, wired := range record.cases(t, false, 6) {
			dir := record.checkout(t, wired, eol)
			want := wired.endsHere(t, acrossFilesIn(t, dir), eol)
			wlWire(t, dir)
			layoutEqual(t, acrossUndated(acrossFilesIn(t, dir)), acrossUndated(want), wired.Layer)
			acrossAssertWired(t, dir, wired)
		}
	})
}

func TestAcrossVersionsAWireStep153LeftAfterItsArchiveOrItsPageIsFinishedAs153FinishesIt(t *testing.T) {
	record := acrossRecorded(t)
	acrossEols(t, func(t *testing.T, eol string) {
		finished := 0
		for _, wired := range record.cases(t, false, 6) {
			if wired.Adds == "" {
				continue
			}
			// A layer 1.5.3 adopted has its governance page, so its wire step writes none.
			stops := [][]string{{wlArchive}}
			_, page := wired.Files[wlIndex]
			layoutEqual(t, page, !strings.Contains(wired.Layer, "/adopt"), wired.Layer)
			if page {
				stops = append(stops, []string{wlArchive, wlIndex})
			}
			for _, written := range stops {
				dir := record.checkout(t, wired, eol)
				want := wired.endsHere(t, acrossFilesIn(t, dir), eol)
				for _, rel := range written {
					acrossPut(t, dir, map[string]string{rel: wired.ends(eol)[rel]})
				}
				wlWire(t, dir)
				layoutEqual(t, acrossUndated(acrossFilesIn(t, dir)), acrossUndated(want), wired.Layer)
				acrossAssertWired(t, dir, wired)
				finished++
			}
		}
		layoutEqual(t, finished, 6, "the runs finished")
	})
}

func TestAcrossVersionsALayerWithTopicPagesThat153WiredPassesItsChecks(t *testing.T) {
	record := acrossRecorded(t)
	acrossEols(t, func(t *testing.T, eol string) {
		for _, wired := range record.cases(t, true, 6) {
			dir := record.checkout(t, wired, eol)
			page := layoutRead(t, dir, acrossGuardrailsPage)
			acrossPut(t, dir, wired.ends(eol))
			left := acrossFilesIn(t, dir)
			layoutEqual(t, acrossReadIndex(t, left).Generator.Version, "1.5.3", "the recorded index stands")
			layoutEqual(t, left[acrossGuardrailsPage], page, "the Guardrails page")
			acrossAssertWired(t, dir, wired)
			layoutEqual(t, len(wlWire(t, dir).Wired), 0, "the entrypoints left to wire")
			layoutEqual(t, acrossFilesIn(t, dir), left, "a second wire step changes nothing")
		}
	})
}

var acrossTime = regexp.MustCompile(`("generatedAt": "[0-9-]{10})T[0-9:.]+Z"`)

// acrossBetweenRuns is the files of a new layer without what tells two runs apart, and
// nothing else: each of the run's days where a file holds it, the time in the index's
// generatedAt, and the hash the index holds of a document with such a day, once it is seen
// to be that document's. A file that holds what stands for one of them here would pass for a
// file that holds a date.
func acrossBetweenRuns(t *testing.T, files map[string]string, days ...string) map[string]string {
	t.Helper()
	for rel, text := range files {
		for _, mark := range []string{"<day>", "<time>", "<hash>"} {
			if strings.Contains(text, mark) {
				t.Errorf("%s holds %s", rel, mark)
			}
		}
	}
	index := files[acrossIndex]
	for _, entry := range acrossReadIndex(t, files).Entries {
		text := files[entry.Path]
		sum := sha256.Sum256([]byte(text))
		layoutEqual(t, entry.ContentHash, "sha256:"+hex.EncodeToString(sum[:])[:16], entry.Path)
		if slices.ContainsFunc(days, func(day string) bool { return strings.Contains(text, day) }) {
			index = strings.Replace(index, entry.ContentHash, "<hash>", 1)
		}
	}
	out := acrossOver(files, map[string]string{acrossIndex: acrossTime.ReplaceAllString(index, `${1}T<time>"`)})
	for rel, text := range out {
		for _, day := range days {
			text = strings.ReplaceAll(text, day, "<day>")
		}
		out[rel] = text
	}
	return out
}

func TestAcrossVersionsANewLayerIsFileForFileTheOne153WasRunOver(t *testing.T) {
	record := acrossRecorded(t)
	today := func() string { return time.Now().UTC().Format(time.DateOnly) }
	compared := 0
	for id := range record.Layers {
		if !strings.HasPrefix(id, acrossTopics) {
			continue
		}
		compared++
		t.Run(id, func(t *testing.T) {
			// The folder and the git identity of the recorded run, which name the layer and
			// its owner.
			home := t.TempDir()
			dir, command, mode := filepath.Join(home, "acme-billing"), "init", "team"
			if err := os.Mkdir(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			// Git here reads the settings and the ignore list of an empty home, not the user's.
			settings := filepath.Join(home, "gitconfig")
			mustWrite(t, settings, "")
			git := func(args ...string) {
				t.Helper()
				cmd := exec.Command("git", args...)
				cmd.Dir = dir
				cmd.Env = append(os.Environ(), "HOME="+home, "XDG_CONFIG_HOME="+home,
					"GIT_CONFIG_GLOBAL="+settings, "GIT_CONFIG_NOSYSTEM=1")
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("git %v: %v %s", args, err, out)
				}
			}
			git("init", "-q")
			git("config", "user.name", "Acme Platform Team")
			git("config", "user.email", "platform@acme.example")
			git("config", "maintenance.auto", "false")
			if strings.HasSuffix(id, "-solo") {
				mode = "solo"
			}
			if strings.Contains(id, "/adopt") {
				command = "adopt"
				acrossPut(t, dir, map[string]string{"AGENTS.md": record.Entrypoints["AGENTS.md"]})
				git("add", "-A")
				git("commit", "-qm", "start")
			}
			before := today()
			layoutMust(t, command, dir, mode, false)
			got := acrossBetweenRuns(t, acrossFilesIn(t, dir), before, today())
			want := record.layerFiles(t, id)
			recordedDay := acrossReadIndex(t, want).GeneratedAt[:len(time.DateOnly)]
			layoutEqual(t, got, acrossBetweenRuns(t, acrossByThisVersion(t, want), recordedDay), id)
		})
	}
	layoutEqual(t, compared, 4, "the layers compared")
}
