package conformancetest

// The profile set (spec/boot-profile.md): every profile under `agentProfilesPath` and
// every file the `agents` map names. Conformance's core-profile item, validate's
// `profile-required` and freshness each read the whole set (mirrors
// packages/sdk/test/profile-set.test.ts).

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/conformance"
	"github.com/leji-org/leji/packages/sdk-go/internal/commands/freshness"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
)

const (
	profileSetCore      = "docs/roles/core.md"
	profileSetInDir     = "docs/agents/core.md"
	profileSetNoProfile = "no valid agent profile found"
	profileSetNoCore    = `no valid profile declares role "core"`
)

// profileSetLayer is a copy of a shared fixture, with its core profile bound from core
// where core is not empty, and any further role and path pairs bound beside it.
func profileSetLayer(t *testing.T, fixture, core string, more ...string) string {
	t.Helper()
	root := filepath.Join(t.TempDir(), "layer")
	if err := os.CopyFS(root, os.DirFS(filepath.Join(fixturesDir(t), fixture))); err != nil {
		t.Fatal(err)
	}
	if core == "" {
		return root
	}
	file := filepath.Join(root, "leji.json")
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	agents := m["agents"].(map[string]any)
	agents["core"] = core
	for i := 0; i < len(more); i += 2 {
		agents[more[i]] = more[i+1]
	}
	if data, err = json.MarshalIndent(m, "", "  "); err != nil {
		t.Fatal(err)
	}
	horizonWrite(t, root, "leji.json", string(data)+"\n")
	return root
}

// profileSetNeedsLinks skips a test where the system refuses to make a symbolic link.
func profileSetNeedsLinks(t *testing.T) {
	t.Helper()
	if !horizonMeasureCapabilities(t).symlinks {
		t.Skip(horizonSkip["symlinks"])
	}
}

func profileSetLink(t *testing.T, root, rel, target string) {
	t.Helper()
	at := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, at); err != nil {
		t.Fatal(err)
	}
}

// profileSetMoveCore moves the fixture's core profile.
func profileSetMoveCore(t *testing.T, root, to string) {
	t.Helper()
	target := filepath.Join(root, to)
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(root, profileSetCore), target); err != nil {
		t.Fatal(err)
	}
}

// profileSetLinkCore moves the fixture's core profile, leaving a link to it at the
// bound path.
func profileSetLinkCore(t *testing.T, root, to string) {
	t.Helper()
	profileSetMoveCore(t, root, to)
	bound := filepath.Join(root, profileSetCore)
	rel, err := filepath.Rel(filepath.Dir(bound), filepath.Join(root, to))
	if err != nil {
		t.Fatal(err)
	}
	profileSetLink(t, root, profileSetCore, rel)
}

// profileSetExpire gives a profile a review horizon that has passed.
func profileSetExpire(t *testing.T, root, rel string) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(root, rel))
	if err != nil {
		t.Fatal(err)
	}
	horizonWrite(t, root, rel, strings.Replace(string(data), "\nrole: ",
		"\nfreshness:\n  reviewAfter: 2020-01-01\nrole: ", 1))
}

// profileSetWantCore checks the core-profile item: an empty detail is a pass.
func profileSetWantCore(t *testing.T, root, detail string) {
	t.Helper()
	res, err := conformance.Report(root, false)
	if err != nil {
		t.Fatal(err)
	}
	status := conformance.Fail
	if detail == "" {
		status = conformance.Pass
	}
	for _, item := range res.Items {
		if item.ID == "agent-profiles" {
			if item.Status != status || item.Detail != detail {
				t.Errorf("agent-profiles is %s (%s), want %s (%s)", item.Status, item.Detail, status, detail)
			}
			return
		}
	}
	t.Error("no agent-profiles item")
}

// profileSetWantErrors checks validate's errors, each as its rule and path.
func profileSetWantErrors(t *testing.T, root string, want ...string) {
	t.Helper()
	got := []string{}
	for _, f := range horizonValidate(t, root) {
		if f.Severity == findings.Error {
			got = append(got, f.Rule+" "+f.Path)
		}
	}
	if len(got) != len(want) || (len(want) > 0 && !reflect.DeepEqual(got, want)) {
		t.Errorf("errors %q, want %q", got, want)
	}
}

// profileSetWantFreshness checks the fixture's report with one horizon added: the
// fixture's one document declares a horizon of its own, so the count is two.
func profileSetWantFreshness(t *testing.T, root, path string) {
	t.Helper()
	report := freshness.FreshnessReport(root, horizonManifest(t, root), false)
	want := []freshness.Item{{Path: path, ReviewAfter: "2020-01-01"}}
	if report.Declared != 2 || !reflect.DeepEqual(report.Expired, want) {
		t.Errorf("declared %d, expired %+v, want 2 and %+v", report.Declared, report.Expired, want)
	}
}

func TestProfileSetConformanceCountsACoreProfileBoundOutsideTheDirectory(t *testing.T) {
	for fixture, detail := range map[string]string{
		"valid-profile-core-bound-outside": "",
		"valid-profile-core-bound-only":    "",
		"invalid-governed-no-core-profile": profileSetNoCore,
		"invalid-governed-no-profile":      profileSetNoProfile,
	} {
		t.Run(fixture, func(t *testing.T) {
			profileSetWantCore(t, profileSetLayer(t, fixture, ""), detail)
		})
	}
}

func TestProfileSetBoundCoreThatIsNotValidDoesNotCount(t *testing.T) {
	root := profileSetLayer(t, "valid-profile-core-bound-outside", "")
	horizonWrite(t, root, profileSetCore, "---\nrole: core\n---\n\n# Core\n")
	profileSetWantCore(t, root, profileSetNoCore)
}

func TestProfileSetCoreBoundThroughALinkInsideTheRootCounts(t *testing.T) {
	profileSetNeedsLinks(t)
	root := profileSetLayer(t, "valid-profile-core-bound-only", "")
	profileSetLinkCore(t, root, "docs/shared/core.md")
	profileSetWantCore(t, root, "")
	profileSetWantErrors(t, root)
}

func TestProfileSetCoreBoundAsALinkInTheDirectoryCountsForEveryReader(t *testing.T) {
	profileSetNeedsLinks(t)
	root := profileSetLayer(t, "valid-profile-core-bound-only", profileSetInDir)
	profileSetLink(t, root, profileSetInDir, "../roles/core.md")
	profileSetExpire(t, root, profileSetCore)
	profileSetWantCore(t, root, "")
	profileSetWantErrors(t, root)
	profileSetWantFreshness(t, root, profileSetInDir)
}

func TestProfileSetLinkInTheDirectoryToAProfileTheSetHoldsAddsNothing(t *testing.T) {
	profileSetNeedsLinks(t)
	const fixture = "valid-profile-core-bound-outside"
	t.Run("to another profile in the directory", func(t *testing.T) {
		root := profileSetLayer(t, fixture, profileSetInDir)
		profileSetMoveCore(t, root, "docs/agents/base.md")
		profileSetLink(t, root, profileSetInDir, "base.md")
		profileSetExpire(t, root, "docs/agents/base.md")
		// The reviewer's base stays one profile.
		profileSetWantErrors(t, root)
		profileSetWantFreshness(t, root, "docs/agents/base.md")
	})
	t.Run("to a profile bound outside it", func(t *testing.T) {
		root := profileSetLayer(t, fixture, profileSetCore, "base", profileSetInDir)
		profileSetLink(t, root, profileSetInDir, "../roles/core.md")
		profileSetExpire(t, root, profileSetCore)
		profileSetWantErrors(t, root)
		profileSetWantFreshness(t, root, profileSetCore)
	})
	// The first path names the file, whatever the order of the map.
	t.Run("two links to one file", func(t *testing.T) {
		root := profileSetLayer(t, fixture, "docs/agents/a.md", "base", "docs/agents/b.md")
		profileSetLink(t, root, "docs/agents/a.md", "../roles/core.md")
		profileSetLink(t, root, "docs/agents/b.md", "../roles/core.md")
		profileSetExpire(t, root, profileSetCore)
		profileSetWantErrors(t, root)
		profileSetWantFreshness(t, root, "docs/agents/a.md")
	})
}

// The reviewer inherits the profile, so a silent refusal would leave the reviewer
// unresolved.
func TestProfileSetValidateReportsABoundLinkInTheDirectoryThatIsNotValid(t *testing.T) {
	profileSetNeedsLinks(t)
	root := profileSetLayer(t, "valid-profile-core-bound-outside", profileSetInDir)
	horizonWrite(t, root, profileSetCore, horizonProfile("core", `"2020-13-45"`))
	profileSetLink(t, root, profileSetInDir, "../roles/core.md")
	profileSetWantErrors(t, root, "profile-frontmatter "+profileSetInDir)
	profileSetWantCore(t, root, profileSetNoCore)
}

func TestProfileSetBoundCoreThatLeavesTheRootOrIsMissingDoesNotCount(t *testing.T) {
	for fixture, detail := range map[string]string{
		"valid-profile-core-bound-outside": profileSetNoCore,
		"valid-profile-core-bound-only":    profileSetNoProfile,
	} {
		check := func(t *testing.T, root, rule string) {
			t.Helper()
			profileSetWantCore(t, root, detail)
			fs := horizonValidate(t, root)
			if len(horizonAt(fs, rule)) == 0 {
				t.Errorf("no %s finding in %+v", rule, fs)
			}
			if required := len(horizonAt(fs, "profile-required")) > 0; required != (detail == profileSetNoProfile) {
				t.Errorf("profile-required reported: %v", required)
			}
		}
		t.Run(fixture+"/link out of the root", func(t *testing.T) {
			profileSetNeedsLinks(t)
			root := profileSetLayer(t, fixture, "")
			profileSetLinkCore(t, root, "../core.md")
			check(t, root, "path-escapes-root")
		})
		t.Run(fixture+"/link in the directory out of the root", func(t *testing.T) {
			profileSetNeedsLinks(t)
			root := profileSetLayer(t, fixture, profileSetInDir)
			profileSetMoveCore(t, root, "../core.md")
			profileSetLink(t, root, profileSetInDir, "../../../core.md")
			check(t, root, "path-escapes-root")
		})
		t.Run(fixture+"/missing file", func(t *testing.T) {
			check(t, profileSetLayer(t, fixture, "docs/roles/absent.md"), "missing-declared-file")
			check(t, profileSetLayer(t, fixture, "docs/agents/absent.md"), "missing-declared-file")
		})
	}
}

func TestProfileSetFreshnessReportsAProfileBoundOutsideEveryCategory(t *testing.T) {
	root := profileSetLayer(t, "valid-profile-core-bound-outside", "")
	profileSetExpire(t, root, profileSetCore)
	profileSetWantFreshness(t, root, profileSetCore)
}

func TestProfileSetFreshnessReportsABoundCategoryDocumentOnce(t *testing.T) {
	root := profileSetLayer(t, "valid-profile-core-bound-outside", "docs/domain/core.md")
	profileSetMoveCore(t, root, "docs/domain/core.md")
	profileSetExpire(t, root, "docs/domain/core.md")
	profileSetWantFreshness(t, root, "docs/domain/core.md")
}

// The binding is a link to a category document, which the category pass names, or to a
// profile in the directory, where the first path in order names the file.
func TestProfileSetFreshnessReportsAFileThatTwoPathsReachOnce(t *testing.T) {
	profileSetNeedsLinks(t)
	for _, target := range []string{"docs/domain/core.md", "docs/agents/core.md"} {
		t.Run(target, func(t *testing.T) {
			root := profileSetLayer(t, "valid-profile-core-bound-outside", "")
			profileSetLinkCore(t, root, target)
			profileSetExpire(t, root, target)
			profileSetWantFreshness(t, root, target)
		})
	}
}

func TestProfileSetFreshnessReportsAFileThatTwoCategoryPathsReachOnce(t *testing.T) {
	profileSetNeedsLinks(t)
	root := profileSetLayer(t, "valid-profile-core-bound-outside", "docs/links/b.md")
	profileSetLink(t, root, "docs/links/a.md", "../roles/core.md")
	profileSetLink(t, root, "docs/links/b.md", "../roles/core.md")
	horizonWrite(t, root, "docs/context/domain.md", "# Domain context\n\n```leji-index\n- path: docs/domain/\n"+
		"- path: docs/links/a.md\n- path: docs/links/b.md\n```\n")
	profileSetExpire(t, root, profileSetCore)
	profileSetWantFreshness(t, root, "docs/links/a.md")
}

func TestProfileSetFreshnessLeavesOutABoundProfileThatCannotBeRead(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("a file with mode 000 is still readable here")
	}
	root := profileSetLayer(t, "valid-profile-core-bound-outside", "")
	profileSetExpire(t, root, profileSetCore)
	if err := os.Chmod(filepath.Join(root, profileSetCore), 0); err != nil {
		t.Fatal(err)
	}
	report := freshness.FreshnessReport(root, horizonManifest(t, root), false)
	if report.Declared != 1 || len(report.Expired) != 0 {
		t.Errorf("declared %d, expired %+v, want 1 and none", report.Declared, report.Expired)
	}
}

func TestProfileSetFreshnessLeavesOutABoundPathWithANullCharacter(t *testing.T) {
	for _, bad := range []string{"docs/agents/bad\x00.md", "docs/roles/bad\x00.md"} {
		root := profileSetLayer(t, "valid-profile-core-bound-outside", profileSetCore, "bad", bad)
		profileSetExpire(t, root, profileSetCore)
		profileSetWantFreshness(t, root, profileSetCore)
	}
}
