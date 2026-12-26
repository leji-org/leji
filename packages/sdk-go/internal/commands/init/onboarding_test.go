package initcmd

import (
	"bytes"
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

	"github.com/leji-org/leji/packages/sdk-go/internal/commands/indexgen"
	"github.com/leji-org/leji/packages/sdk-go/internal/findings"
	"github.com/leji-org/leji/packages/sdk-go/internal/frontmatter"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/writeplan"
)

// init --dry-run writes nothing; the plan creates the brief and marks an
// existing vendor file wont-modify.
func TestInitDryRunWritesNothing(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("some existing agent config\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := InitLayer(Options{Dir: dir, Yes: true, DryRun: true})
	if err != nil {
		t.Fatalf("dry-run init: %v", err)
	}
	if !res.DryRun {
		t.Fatal("result.DryRun should be true")
	}
	if len(res.Written) != 0 {
		t.Fatalf("dry-run wrote files: %v", res.Written)
	}
	if _, err := os.Stat(filepath.Join(dir, "leji.json")); err == nil {
		t.Fatal("dry-run creates no manifest")
	}

	var creates []string
	for _, e := range res.Plan {
		if e.Status == writeplan.Create {
			creates = append(creates, e.Rel)
		}
	}
	if !contains(creates, "leji.json") {
		t.Fatalf("plan should create leji.json, got %v", creates)
	}
	if !contains(creates, ".leji/work/onboarding-brief.md") {
		t.Fatalf("plan should create the brief, got %v", creates)
	}
	var vendor *writeplan.PlanEntry
	for i := range res.Plan {
		if res.Plan[i].Rel == "CLAUDE.md" {
			vendor = &res.Plan[i]
		}
	}
	if vendor == nil || vendor.Status != writeplan.WontModify {
		t.Fatalf("existing CLAUDE.md should be wont-modify, got %+v", vendor)
	}
}

// init writes the onboarding brief under a dot-dir, excluded from the index.
func TestInitWritesBriefExcludedFromIndex(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true, Level: "indexed", Name: "acme-context"}); err != nil {
		t.Fatalf("init: %v", err)
	}
	brief := filepath.Join(dir, ".leji", "work", "onboarding-brief.md")
	if _, err := os.Stat(brief); err != nil {
		t.Fatalf("brief not written: %v", err)
	}
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatal("manifest did not load")
	}
	res, err := indexgen.WriteIndex(dir, load.Manifest)
	if err != nil {
		t.Fatalf("writeIndex: %v", err)
	}
	for _, e := range res.Index.Entries {
		if strings.Contains(e.Path, ".leji") {
			t.Fatalf("transient brief appears in the index: %s", e.Path)
		}
	}
}

// validate --content warns on a fresh scaffold but never errors.
func TestValidateContentWarnsOnFreshScaffold(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("init: %v", err)
	}
	res := validateLayer(t, dir, true)
	rules := map[string]bool{}
	errors := 0
	for _, f := range res.Findings {
		rules[f.Rule] = true
		if f.Severity == findings.Error {
			errors++
		}
	}
	for _, want := range []string{"content-identity", "content-placeholder", "content-thin"} {
		if !rules[want] {
			t.Fatalf("expected %s, got rules %v", want, rules)
		}
	}
	if errors != 0 {
		t.Fatalf("content findings must be warning-only; got %d errors", errors)
	}
}

// validate without --content does not emit content findings.
func TestValidateWithoutContentNoContentFindings(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("init: %v", err)
	}
	res := validateLayer(t, dir, false)
	for _, f := range res.Findings {
		if strings.HasPrefix(f.Rule, "content-") {
			t.Fatalf("unexpected content finding without --content: %s", f.Rule)
		}
	}
}

func TestPopulatedLayerPassesContentLint(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("init: %v", err)
	}
	boot := strings.Join([]string{
		"# Boot Profile",
		"",
		"## Identity",
		"",
		"Acme is a B2B invoicing platform in production since 2024.",
		"",
		"## Loading",
		"",
		"- docs/engineering/invariants.md: the rules every change lives with",
		"",
		"## Posture",
		"",
		"- Proceed without asking: doc fixes.",
		"- Stop and ask: settlement math.",
		"- Never: bypass the ledger.",
		"",
		"## Maintenance",
		"",
		"Append to docs/decisions when you change this layer.",
		"",
	}, "\n")
	mustWrite(t, filepath.Join(dir, "docs", "boot-profile.md"), boot)
	mustWrite(t, filepath.Join(dir, "docs", "product", "glossary.md"),
		"---\nsummary: terms\n---\n\n# Glossary\n\n- Invoice: a request for payment.\n- Credit note: reduces an invoice.\n- Settlement: matching funds to invoices.\n")
	mustWrite(t, filepath.Join(dir, "docs", "engineering", "invariants.md"),
		"---\nsummary: rules\n---\n\n# System Invariants\n\n- Money is integer minor units.\n- Invoices are immutable once sent.\n- The ledger is the source of truth.\n")
	mustWrite(t, filepath.Join(dir, "docs", "work", "conventions.md"),
		"---\nsummary: habits\n---\n\n# Conventions\n\n- Name a migration by its date.\n- Ship behind a flag.\n- One change per pull request.\n")
	mustWrite(t, filepath.Join(dir, "docs", "governance", "operating-rules.md"),
		"---\nsummary: gates\n---\n\n# Operating Rules\n\n- An agent may fix a document.\n- A person approves a deploy.\n- A person approves a refund.\n")

	res := validateLayer(t, dir, true)
	for _, f := range res.Findings {
		if strings.HasPrefix(f.Rule, "content-") {
			var got []string
			for _, ff := range res.Findings {
				got = append(got, ff.Rule)
			}
			t.Fatalf("expected no content findings, got: %s", strings.Join(got, ", "))
		}
	}
}

// init --agent scaffolds a clean layer without creating or declaring any vendor
// adapter.
func TestInitAgentWiresRedirect(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true, Agent: "claude-code"})
	if err != nil {
		t.Fatalf("init --agent: %v", err)
	}
	if contains(res.Written, "CLAUDE.md") {
		t.Fatalf("init --agent must not create a vendor adapter, written: %v", res.Written)
	}
	if _, statErr := os.Stat(filepath.Join(dir, "CLAUDE.md")); !os.IsNotExist(statErr) {
		t.Fatalf("CLAUDE.md should not exist, stat err: %v", statErr)
	}
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatal("manifest did not load")
	}
	if len(load.Manifest.VendorAdapters) != 0 {
		t.Fatalf("vendorAdapters should be empty, got %v", load.Manifest.VendorAdapters)
	}
	if _, err := exec.LookPath("git"); err == nil {
		cmd := exec.Command("git", "init", "-q")
		cmd.Dir = dir
		if err := cmd.Run(); err != nil {
			t.Fatalf("git init: %v", err)
		}
	}
	v := validateLayer(t, dir, false)
	errCount := 0
	for _, f := range v.Findings {
		if f.Severity == findings.Error {
			errCount++
		}
	}
	if errCount != 0 {
		t.Fatalf("expected no errors, got %d: %+v", errCount, v.Findings)
	}
}

// init --agent never overwrites an existing entrypoint.
func TestInitAgentNeverOverwrites(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "CLAUDE.md"), []byte("my own config\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := InitLayer(Options{Dir: dir, Yes: true, Agent: "claude-code"})
	if err != nil {
		t.Fatalf("init --agent: %v", err)
	}
	if contains(res.Written, "CLAUDE.md") {
		t.Fatalf("CLAUDE.md should not be (re)written, written: %v", res.Written)
	}
	body, err := os.ReadFile(filepath.Join(dir, "CLAUDE.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "my own config\n" {
		t.Fatalf("existing entrypoint was modified: %q", body)
	}
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatal("manifest did not load")
	}
	if len(load.Manifest.VendorAdapters) != 0 {
		t.Fatalf("vendorAdapters should be empty, got %v", load.Manifest.VendorAdapters)
	}
}

// --agent names the handoff host, so an unknown value is a usage error naming the
// accepted set, the way --mode and --level reject theirs. It is checked before any
// filesystem work, so the directory is left untouched.
func TestInitAgentRejectsUnlaunchableHost(t *testing.T) {
	dir := t.TempDir()
	_, err := InitLayer(Options{Dir: dir, Yes: true, Agent: "frobnicate"})
	if err == nil {
		t.Fatal("init --agent frobnicate should have errored")
	}
	want := `--agent must be a launchable host (claude-code, codex); got "frobnicate"`
	if err.Error() != want {
		t.Fatalf("error = %q, want %q", err.Error(), want)
	}
	if _, statErr := os.Stat(filepath.Join(dir, "leji.json")); !os.IsNotExist(statErr) {
		t.Fatalf("nothing should have been written, stat err: %v", statErr)
	}
}

// init writes the portable AGENTS.md pointer by default and validates clean.
func TestInitWritesPortableAgentsPointer(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("init: %v", err)
	}
	if !contains(res.Written, "AGENTS.md") {
		t.Fatalf("written should include AGENTS.md, got %v", res.Written)
	}
	body, err := os.ReadFile(filepath.Join(dir, "AGENTS.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n" {
		t.Fatalf("AGENTS.md content = %q", body)
	}
	// The pointer is the well-known portable adapter; no manifest declaration needed.
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatal("manifest did not load")
	}
	if len(load.Manifest.VendorAdapters) != 0 {
		t.Fatalf("vendorAdapters should be empty, got %v", load.Manifest.VendorAdapters)
	}
	gitInit(t, dir)
	v := validateLayer(t, dir, false)
	errCount := 0
	for _, f := range v.Findings {
		if f.Severity == findings.Error {
			errCount++
		}
	}
	if errCount != 0 {
		t.Fatalf("expected no errors, got %d: %+v", errCount, v.Findings)
	}
}

// init --no-agents skips the portable AGENTS.md pointer.
func TestInitNoAgentsSkipsPortablePointer(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true, NoAgents: true})
	if err != nil {
		t.Fatalf("init: %v", err)
	}
	if contains(res.Written, "AGENTS.md") {
		t.Fatalf("AGENTS.md should not be written, got %v", res.Written)
	}
	if _, statErr := os.Stat(filepath.Join(dir, "AGENTS.md")); !os.IsNotExist(statErr) {
		t.Fatalf("AGENTS.md should not exist, stat err: %v", statErr)
	}
}

// init never touches an existing AGENTS.md (stays leave-as-is).
func TestInitNeverTouchesExistingAgentsFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "AGENTS.md"), []byte("my own instructions\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := InitLayer(Options{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("init: %v", err)
	}
	if contains(res.Written, "AGENTS.md") {
		t.Fatalf("AGENTS.md should not be written, got %v", res.Written)
	}
	body, err := os.ReadFile(filepath.Join(dir, "AGENTS.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "my own instructions\n" {
		t.Fatalf("existing AGENTS.md was modified: %q", body)
	}
	var entry *writeplan.PlanEntry
	for i := range res.Plan {
		if res.Plan[i].Rel == "AGENTS.md" {
			entry = &res.Plan[i]
		}
	}
	if entry == nil || entry.Status != writeplan.WontModify {
		t.Fatalf("existing AGENTS.md should be wont-modify in the plan, got %+v", entry)
	}
}

// --agent selects the handoff host and nothing else: no vendor entrypoint file, no
// `vendorAdapters` manifest key. Only the portable AGENTS.md pointer is written.
func TestInitAgentCreatesNoVendorAdapter(t *testing.T) {
	dir := t.TempDir()
	if _, err := exec.LookPath("git"); err == nil {
		cmd := exec.Command("git", "init", "-q")
		cmd.Dir = dir
		if err := cmd.Run(); err != nil {
			t.Fatalf("git init: %v", err)
		}
	}
	res, err := InitLayer(Options{Dir: dir, Yes: true, Agent: "claude-code"})
	if err != nil {
		t.Fatalf("init --agent claude-code: %v", err)
	}
	if contains(res.Written, "CLAUDE.md") {
		t.Fatalf("vendor adapter must not be created, written: %v", res.Written)
	}
	if _, statErr := os.Stat(filepath.Join(dir, "CLAUDE.md")); !os.IsNotExist(statErr) {
		t.Fatalf("CLAUDE.md should not exist, stat err: %v", statErr)
	}
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatal("manifest did not load")
	}
	if len(load.Manifest.VendorAdapters) != 0 {
		t.Fatalf("vendorAdapters should be empty, got %v", load.Manifest.VendorAdapters)
	}
	v := validateLayer(t, dir, false)
	errCount := 0
	for _, f := range v.Findings {
		if f.Severity == findings.Error {
			errCount++
		}
	}
	if errCount != 0 {
		t.Fatalf("expected no errors, got %d: %+v", errCount, v.Findings)
	}
}

// init does not write a CI workflow (that is `leji ci`).
func TestInitDoesNotWriteCiWorkflow(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("init: %v", err)
	}
	if contains(res.Written, ".github/workflows/leji.yml") {
		t.Fatalf("init no longer creates CI; use leji ci. written: %v", res.Written)
	}
	if _, err := os.Stat(filepath.Join(dir, ".github", "workflows", "leji.yml")); !os.IsNotExist(err) {
		t.Fatalf("workflow should not exist, stat err: %v", err)
	}
}

func mustWrite(t *testing.T, abs, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// agent wires a named reviewer (profile + binding) into a clean layer, creating
// no vendor adapter.
func TestAgentWiresNamedReviewer(t *testing.T) {
	dir := t.TempDir()
	if _, err := exec.LookPath("git"); err == nil {
		cmd := exec.Command("git", "init", "-q")
		cmd.Dir = dir
		if err := cmd.Run(); err != nil {
			t.Fatalf("git init: %v", err)
		}
	}
	if _, err := InitLayer(Options{Dir: dir, Yes: true, Agent: "claude-code"}); err != nil {
		t.Fatalf("init --agent: %v", err)
	}
	load := manifest.LoadManifest(dir)
	res, err := AddAgent(dir, load.Manifest, AgentOptions{Host: "codex", Name: "reviewer"})
	if err != nil {
		t.Fatalf("AddAgent: %v", err)
	}
	if !res.ProfileCreated || !res.ManifestChanged {
		t.Fatalf("expected profile + manifest created, got %+v", res)
	}
	if res.HostID != "codex" {
		t.Fatalf("expected host codex, got %q", res.HostID)
	}
	load = manifest.LoadManifest(dir)
	if load.Manifest.Agents["reviewer"] != "docs/agents/reviewer.md" {
		t.Fatalf("agents.reviewer = %q, want docs/agents/reviewer.md", load.Manifest.Agents["reviewer"])
	}
	if len(load.Manifest.VendorAdapters) != 0 {
		t.Fatalf("agent must not create vendor adapters, got %v", load.Manifest.VendorAdapters)
	}
	// The AGENTS.md on disk is init's portable pointer (default-on), not
	// addAgent's work.
	pointer, err := os.ReadFile(filepath.Join(dir, "AGENTS.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(pointer) != "Read ./docs/boot-profile.md first. It is the canonical context entrypoint for this repository. If this conversation begins with a summary of earlier work, read that file's 'Resuming from a summary' section before any other step.\n" {
		t.Fatalf("AGENTS.md should be init's portable pointer, got %q", pointer)
	}
	body, err := os.ReadFile(filepath.Join(dir, "docs", "agents", "reviewer.md"))
	if err != nil {
		t.Fatal(err)
	}
	reviewer := string(body)
	if !strings.Contains(reviewer, "\nid: reviewer\n") || !strings.Contains(reviewer, "\nrole: reviewer\n") || !strings.Contains(reviewer, "\nhost: codex\n") {
		t.Fatalf("reviewer profile missing id/role/host:\n%s", reviewer)
	}
	v := validateLayer(t, dir, false)
	errCount := 0
	for _, f := range v.Findings {
		if f.Severity == findings.Error {
			errCount++
		}
	}
	if errCount != 0 {
		t.Fatalf("expected no errors, got %d: %+v", errCount, v.Findings)
	}
}

// agent with no --host binds a resident agent: profile with no host: frontmatter
// line, bound in the agents map, no vendor file.
func TestAgentBindsResidentWithoutHost(t *testing.T) {
	dir := t.TempDir()
	if _, err := exec.LookPath("git"); err == nil {
		cmd := exec.Command("git", "init", "-q")
		cmd.Dir = dir
		_ = cmd.Run()
	}
	if _, err := InitLayer(Options{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("init: %v", err)
	}
	m := manifest.LoadManifest(dir).Manifest
	res, err := AddAgent(dir, m, AgentOptions{Name: "reviewer"})
	if err != nil {
		t.Fatalf("AddAgent: %v", err)
	}
	if !res.ProfileCreated || !res.ManifestChanged {
		t.Fatalf("expected profile + manifest created, got %+v", res)
	}
	if res.HostID != "" {
		t.Fatalf("resident agent should have no host, got %q", res.HostID)
	}
	load := manifest.LoadManifest(dir)
	if load.Manifest.Agents["reviewer"] != "docs/agents/reviewer.md" {
		t.Fatalf("agents.reviewer = %q, want docs/agents/reviewer.md", load.Manifest.Agents["reviewer"])
	}
	if len(load.Manifest.VendorAdapters) != 0 {
		t.Fatalf("resident agent must not create vendor adapters, got %v", load.Manifest.VendorAdapters)
	}
	body, err := os.ReadFile(filepath.Join(dir, "docs", "agents", "reviewer.md"))
	if err != nil {
		t.Fatal(err)
	}
	reviewer := string(body)
	if strings.Contains(reviewer, "\nhost:") {
		t.Fatalf("resident profile must not pin a host:\n%s", reviewer)
	}
	if strings.Contains(reviewer, "(host ") {
		t.Fatalf("resident profile prose must not mention a host:\n%s", reviewer)
	}
	if !strings.Contains(reviewer, "\nid: reviewer\n") || !strings.Contains(reviewer, "\nrole: reviewer\n") {
		t.Fatalf("resident profile missing id/role:\n%s", reviewer)
	}
}

// agent is idempotent: a second run with the same args changes nothing.
func TestAgentIsIdempotent(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("init: %v", err)
	}
	m := manifest.LoadManifest(dir).Manifest
	if _, err := AddAgent(dir, m, AgentOptions{Host: "codex", Name: "reviewer"}); err != nil {
		t.Fatalf("AddAgent: %v", err)
	}
	after, err := os.ReadFile(filepath.Join(dir, "leji.json"))
	if err != nil {
		t.Fatal(err)
	}
	res2, err := AddAgent(dir, m, AgentOptions{Host: "codex", Name: "reviewer"})
	if err != nil {
		t.Fatalf("AddAgent second: %v", err)
	}
	if res2.ProfileCreated || res2.ManifestChanged {
		t.Fatalf("expected nothing created on second run, got %+v", res2)
	}
	again, err := os.ReadFile(filepath.Join(dir, "leji.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(again) {
		t.Fatalf("leji.json changed on idempotent run:\n%s\n---\n%s", after, again)
	}
}

// agent appends a second binding without disturbing the first.
func TestAgentAppendsSecondBinding(t *testing.T) {
	dir := t.TempDir()
	if _, err := exec.LookPath("git"); err == nil {
		cmd := exec.Command("git", "init", "-q")
		cmd.Dir = dir
		_ = cmd.Run()
	}
	if _, err := InitLayer(Options{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("init: %v", err)
	}
	if _, err := AddAgent(dir, manifest.LoadManifest(dir).Manifest, AgentOptions{Host: "codex", Name: "reviewer"}); err != nil {
		t.Fatalf("AddAgent reviewer: %v", err)
	}
	if _, err := AddAgent(dir, manifest.LoadManifest(dir).Manifest, AgentOptions{Host: "claude-code", Name: "thought-partner", Role: "advisor"}); err != nil {
		t.Fatalf("AddAgent thought-partner: %v", err)
	}
	load := manifest.LoadManifest(dir)
	if load.Manifest.Agents["reviewer"] != "docs/agents/reviewer.md" {
		t.Fatalf("agents.reviewer = %q", load.Manifest.Agents["reviewer"])
	}
	if load.Manifest.Agents["thought-partner"] != "docs/agents/thought-partner.md" {
		t.Fatalf("agents.thought-partner = %q", load.Manifest.Agents["thought-partner"])
	}
	body, err := os.ReadFile(filepath.Join(dir, "docs", "agents", "thought-partner.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "\nrole: advisor\n") {
		t.Fatalf("thought-partner profile missing role: advisor:\n%s", body)
	}
	v := validateLayer(t, dir, false)
	for _, f := range v.Findings {
		if f.Severity == findings.Error {
			t.Fatalf("expected no errors: %+v", v.Findings)
		}
	}
}

// agent rejects an unknown host and a non-kebab name.
func TestAgentRejectsUnknownHostAndBadName(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("init: %v", err)
	}
	if _, err := AddAgent(dir, res.Manifest, AgentOptions{Host: "frobnicate", Name: "reviewer"}); err == nil || !strings.Contains(err.Error(), "unknown host") {
		t.Fatalf("expected 'unknown host' error, got: %v", err)
	}
	if _, err := AddAgent(dir, res.Manifest, AgentOptions{Host: "codex", Name: "Bad Name"}); err == nil || !strings.Contains(err.Error(), "lowercase letters") {
		t.Fatalf("expected 'lowercase letters' error, got: %v", err)
	}
}

// Mirrors onboarding.test.ts "leji agent: a name or a role YAML resolves is written
// double-quoted, and the layer validates".
func TestAgentANameOrARoleYAMLResolvesIsDoubleQuotedAndTheLayerValidates(t *testing.T) {
	// Written plain, `id: 123` is a number and `role: true` a boolean, where the schema
	// wants strings.
	layer, fresh := t.TempDir(), t.TempDir()
	for _, dir := range []string{layer, fresh} {
		gitInit(t, dir)
		if _, err := InitLayer(Options{Dir: dir, Yes: true}); err != nil {
			t.Fatalf("init: %v", err)
		}
	}
	for _, c := range []struct{ dir, name, role, head string }{
		{layer, "123", "", "id: \"123\"\nname: \"123\"\nrole: reviewer\n"},
		{layer, "null", "", "id: \"null\"\nname: \"null\"\nrole: reviewer\n"},
		{layer, "porter", "true", "id: porter\nname: porter\nrole: \"true\"\n"},
		{fresh, "123", "true", "id: \"123\"\nname: \"123\"\nrole: \"true\"\n"},
	} {
		if _, err := AddAgent(c.dir, manifest.LoadManifest(c.dir).Manifest, AgentOptions{Name: c.name, Role: c.role}); err != nil {
			t.Fatalf("AddAgent %s: %v", c.name, err)
		}
		profile := readText(t, filepath.Join(c.dir, "docs", "agents", c.name+".md"))
		if !strings.HasPrefix(profile, "---\n"+c.head+"inherits: core\n") {
			t.Fatalf("the profile for %q opens:\n%s", c.name, profile)
		}
		if !strings.Contains(profile, "\n# "+c.name+"\n") {
			t.Fatalf("the profile for %q has no heading # %s:\n%s", c.name, c.name, profile)
		}
		if got := manifest.LoadManifest(c.dir).Manifest.Agents[c.name]; got != "docs/agents/"+c.name+".md" {
			t.Fatalf("agents[%q] = %q", c.name, got)
		}
	}
	for _, dir := range []string{layer, fresh} {
		for _, f := range validateLayer(t, dir, false).Findings {
			if f.Severity == findings.Error {
				t.Fatalf("validate error: %+v", f)
			}
		}
	}
}

const manifestNoAgents = `{
  "leji": "1.0",
  "categories": {},
  "owners": {
    "primary": { "name": "x" }
  }
}
`

// BindAgentInManifestText creates the agents map in schema position.
func TestBindAgentCreatesMap(t *testing.T) {
	out, changed, err := manifest.BindAgentInManifestText(manifestNoAgents, "reviewer", "docs/agents/reviewer.md")
	if err != nil {
		t.Fatal(err)
	}
	if !changed {
		t.Fatal("expected changed=true")
	}
	want := `{
  "leji": "1.0",
  "categories": {},
  "agents": {
    "reviewer": "docs/agents/reviewer.md"
  },
  "owners": {
    "primary": { "name": "x" }
  }
}
`
	if out != want {
		t.Fatalf("mismatch:\n%s", out)
	}
}

// BindAgentInManifestText prepends a second agent and is idempotent.
func TestBindAgentPrependsAndIdempotent(t *testing.T) {
	one, _, _ := manifest.BindAgentInManifestText(manifestNoAgents, "reviewer", "docs/agents/reviewer.md")
	two, changed, _ := manifest.BindAgentInManifestText(one, "thought-partner", "docs/agents/thought-partner.md")
	if !changed {
		t.Fatal("expected changed=true")
	}
	if !strings.Contains(two, `"agents": {`+"\n"+`    "thought-partner": "docs/agents/thought-partner.md",`+"\n"+`    "reviewer": "docs/agents/reviewer.md"`+"\n"+`  },`) {
		t.Fatalf("second agent not prepended:\n%s", two)
	}
	again, changedAgain, _ := manifest.BindAgentInManifestText(two, "reviewer", "docs/agents/reviewer.md")
	if changedAgain {
		t.Fatal("expected changed=false on already-bound name")
	}
	if again != two {
		t.Fatal("idempotent bind altered text")
	}
}

// boundPorter is the `agents.porter` value of a manifest text, failing when it does not parse.
func boundPorter(t *testing.T, text string) string {
	t.Helper()
	var m struct {
		Agents map[string]string `json:"agents"`
	}
	if err := json.Unmarshal([]byte(text), &m); err != nil {
		t.Fatalf("the manifest does not parse: %v\n%s", err, text)
	}
	return m.Agents["porter"]
}

// Mirrors units.test.ts "bindAgentInManifestText writes the name and the path as JSON
// strings".
func TestBindAgentWritesTheNameAndThePathAsJSONStrings(t *testing.T) {
	// A path holding `"` is written as a JSON string, so it cannot end the spliced string
	// early and leave a manifest that does not parse. Both branches: the map created, and
	// an entry prepended.
	quoted := `docs/my "roles"/porter.md`
	one, _, _ := manifest.BindAgentInManifestText(manifestNoAgents, "reviewer", "docs/agents/reviewer.md")
	for _, c := range []struct{ text, line string }{
		{manifestNoAgents, `    "porter": "docs/my \"roles\"/porter.md"`},
		{one, `    "porter": "docs/my \"roles\"/porter.md",`},
	} {
		out, _, err := manifest.BindAgentInManifestText(c.text, "porter", quoted)
		if err != nil {
			t.Fatal(err)
		}
		if got := boundPorter(t, out); got != quoted {
			t.Fatalf("agents.porter = %q, want %q", got, quoted)
		}
		if !slices.Contains(strings.Split(out, "\n"), c.line) {
			t.Fatalf("no line %q in:\n%s", c.line, out)
		}
	}
	// A tab takes JSON's short escape; a line separator and a letter beyond ASCII are
	// written as themselves, as the JSON encoder writes them.
	unusual := "docs/a\tb\u2028c\u00e9/porter.md"
	out, _, err := manifest.BindAgentInManifestText(manifestNoAgents, "porter", unusual)
	if err != nil {
		t.Fatal(err)
	}
	if got := boundPorter(t, out); got != unusual {
		t.Fatalf("agents.porter = %q, want %q", got, unusual)
	}
	if line := `    "porter": "docs/a\tb` + "\u2028c\u00e9" + `/porter.md"`; !slices.Contains(strings.Split(out, "\n"), line) {
		t.Fatalf("no line %q in:\n%s", line, out)
	}
}

// --- a scaffolded path as one YAML scalar (the Node and Python suites hold the same rows) ---

// yamlScalarCases is each string, and the scalar a profile's `requiredRead` entry writes
// it as.
func yamlScalarCases() [][2]string {
	var rows [][2]string
	asGiven := func(ss ...string) {
		for _, s := range ss {
			rows = append(rows, [2]string{s, s})
		}
	}
	quoted := func(ss ...string) {
		for _, s := range ss {
			rows = append(rows, [2]string{s, `"` + s + `"`})
		}
	}
	asGiven("docs/boot-profile.md", "boot-profile.md", "my docs/governance/", "it's ctx/boot-profile.md")
	asGiven("c#/x.md", "a:b/x.md", `a "b" c/x.md`, "a&b/[c]/{d}/x.md", `a\b/x.md`)
	asGiven("-docs/x.md", "~/x.md", "123/", "true/x.md", "2001-01-01/")
	asGiven("\u6587\u6863/x.md", "a\u00a0#b/x.md", "a\ufeffb/x.md")
	asGiven("core", "README", "yes", "on", "2001-01-01", "nan", "0X1F", "1:60", "-x", "---")
	quoted("ctx #1/boot-profile.md", "ctx: 1/governance/")
	for _, c := range []string{",", "[", "]", "{", "}", "#", "&", "*", "!", "|", ">", "'", "%", "@", "`"} {
		quoted(c + "ctx/x.md")
	}
	rows = append(rows, [2]string{`"ctx"/x.md`, `"\"ctx\"/x.md"`})
	quoted(" ctx/x.md", "ctx/x.md ", "ctx/x:")
	quoted("- ctx/x.md", "? ctx/x.md", ": ctx/x.md", "-", "?", ":")
	rows = append(rows,
		[2]string{` a\b/x.md`, `" a\\b/x.md"`},
		[2]string{"a\tb/x.md", `"a\u0009b/x.md"`},
		[2]string{"a\nb/x.md", `"a\u000ab/x.md"`},
		[2]string{"a\u0085b/x.md", `"a\u0085b/x.md"`},
		[2]string{"a\u007fb/x.md", `"a\u007fb/x.md"`},
		[2]string{"a\u2028b/x.md", `"a\u2028b/x.md"`},
		[2]string{"a\rb", `"a\u000db"`},
		[2]string{"a\u2029b", `"a\u2029b"`},
	)
	quoted("true", "False", "null", "NULL", "~", "")
	quoted("123", "-1", "08", "0o17", "0x1F", "-0x1F", "0b101", "1_000")
	quoted("1.5", ".5", "1e3", "1.0e+3", ".inf", "-.inf", ".NaN", "1:30", "190:20:30.15")
	quoted("<<", "=")
	return rows
}

// Mirrors units.test.ts "a scaffolded path is written plain when it reads back plain, and
// double-quoted when it does not".
func TestAScaffoldedPathIsWrittenPlainWhenItReadsBackPlainAndDoubleQuotedWhenItDoesNot(t *testing.T) {
	rows := yamlScalarCases()
	if len(rows) != 87 {
		t.Fatalf("the table holds %d rows, want 87", len(rows))
	}
	for _, row := range rows {
		s, scalar := row[0], row[1]
		if got := yamlScalar(s); got != scalar {
			t.Errorf("yamlScalar(%q) = %q, want %q", s, got, scalar)
		}
		fm := frontmatter.Parse("---\nrequiredRead:\n  - " + scalar + "\n---\n")
		if fm.Error != "" {
			t.Errorf("%q: %s", s, fm.Error)
			continue
		}
		entries, _ := fm.Data["requiredRead"].([]any)
		if len(fm.Data) != 1 || len(entries) != 1 || entries[0] != s {
			t.Errorf("%q read back as %#v", s, fm.Data)
		}
	}
}

// --- a scaffolded name as one YAML scalar (the Node and Python suites hold the same rows) ---

// yamlNameCases is each string, and the scalar a decision record's decider or a
// profile's `name` writes it as.
func yamlNameCases() [][2]string {
	var rows [][2]string
	asGiven := func(ss ...string) {
		for _, s := range ss {
			rows = append(rows, [2]string{s, s})
		}
	}
	quoted := func(ss ...string) {
		for _, s := range ss {
			rows = append(rows, [2]string{s, `"` + s + `"`})
		}
	}
	asGiven("Jane Doe", "jane", "O'Brien", "Jane Doe, PhD", "J. Doe", `Jane "JD" Doe`, "Jane & John",
		"Jane <jane@example.invalid>", "<named owner>")
	asGiven("x:y", "x#y", "-Jane", "?Jane", ":Jane", "---", "~Jane", "A$$AP", `a\b`, "\u6587\u6863", "Jane\u00a0Doe")
	asGiven("porter", "thought-partner", "core", "README", "1-2", "v1", "2nd", "3M", "123 Main", "2001-01-01", "12-30")
	asGiven("yes", "Yes", "no", "on", "off", "y", "n", "nil", "None", "NaN", "inf", "nULL", "tRUE", "~~")
	asGiven("1.5.2", "1e", "0x", "0xg", "0o8", "0b12", "-0o17", "0X1F", "1:60", "0:30", "01:30", ".", "...", "+",
		"-.nan", ".iNf", "<", "<<<", "==")
	quoted("@jane", "#1 Dev", "Jane Doe #1", "Dr. Jane: PhD", "Jane:")
	quoted("- Jane", "? Jane", ": Jane", "-", "?", ":")
	for _, c := range []string{",", "[", "]", "{", "}", "#", "&", "*", "!", "|", ">", "'", "%", "@", "`"} {
		quoted(c + "Jane")
	}
	rows = append(rows, [2]string{`"Jane"`, `"\"Jane\""`})
	quoted(" Jane", "Jane ")
	rows = append(rows,
		[2]string{"Ja\tne", `"Ja\u0009ne"`},
		[2]string{"Ja\u0085ne", `"Ja\u0085ne"`},
		[2]string{"Ja\u2028ne", `"Ja\u2028ne"`},
	)
	quoted("~", "null", "Null", "NULL", "true", "True", "TRUE", "false", "False", "FALSE")
	quoted("0", "123", "-1", "+1", "007", "08", "99999999999999999999", "0o17", "0x1f", "0x1F")
	quoted("1.5", "1.", ".5", "-.5", "1e3", "1E3", "1e-3", "1.5e3", "1e999", ".inf", "-.inf", "+.INF", ".nan", ".NaN")
	quoted("0b11", "-0b11", "017", "1_000", "0_", "-0x1f", "0x1_f", "1:30", "12:30:45", "-1:30", "1_0.5", "1._",
		".5_", "1:30.5", "0:30.", "0b_", "0x_")
	quoted("<<", "=")
	quoted("")
	return rows
}

// Mirrors units.test.ts "a scaffolded name is written plain when it reads back plain, and
// double-quoted when it does not".
func TestAScaffoldedNameIsWrittenPlainWhenItReadsBackPlainAndDoubleQuotedWhenItDoesNot(t *testing.T) {
	rows := yamlNameCases()
	if len(rows) != 150 {
		t.Fatalf("the table holds %d rows, want 150", len(rows))
	}
	for _, row := range rows {
		s, scalar := row[0], row[1]
		if got := yamlScalar(s); got != scalar {
			t.Errorf("yamlScalar(%q) = %q, want %q", s, got, scalar)
		}
		// As a decision record's decider, and as a profile's `name`.
		fm := frontmatter.Parse("---\ndeciders:\n  - " + scalar + "\nname: " + scalar + "\n---\n")
		if fm.Error != "" {
			t.Errorf("%q: %s", s, fm.Error)
			continue
		}
		deciders, _ := fm.Data["deciders"].([]any)
		if len(fm.Data) != 2 || len(deciders) != 1 || deciders[0] != s || fm.Data["name"] != s {
			t.Errorf("%q read back as %#v", s, fm.Data)
		}
	}
}

// init refuses on a dirty git working tree and writes nothing.
func TestInitRefusesOnDirtyTree(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "NOTES.md"), []byte("wip\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := InitLayer(Options{Dir: dir, Yes: true})
	if err == nil {
		t.Fatal("expected a refusal on a dirty tree")
	}
	if !strings.Contains(err.Error(), "uncommitted changes") {
		t.Fatalf("expected 'uncommitted changes', got: %v", err)
	}
	if _, serr := os.Stat(filepath.Join(dir, "leji.json")); serr == nil {
		t.Fatal("nothing should be written on refusal")
	}
}

// init proceeds on a clean committed git tree.
func TestInitProceedsOnCleanTree(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# repo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitCommitAll(t, dir)
	res, err := InitLayer(Options{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("init on a clean tree: %v", err)
	}
	if !contains(res.Written, "leji.json") {
		t.Fatalf("leji.json not written: %v", res.Written)
	}
}

// init --dry-run is allowed on a dirty git tree.
func TestInitDryRunAllowedOnDirtyTree(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "NOTES.md"), []byte("wip\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := InitLayer(Options{Dir: dir, Yes: true, DryRun: true})
	if err != nil {
		t.Fatalf("dry-run init on a dirty tree: %v", err)
	}
	if !res.DryRun {
		t.Fatal("result.DryRun should be true")
	}
	if _, serr := os.Stat(filepath.Join(dir, "leji.json")); serr == nil {
		t.Fatal("dry-run creates no manifest")
	}
}

// init is allowed in a non-git directory (no undo net required to bootstrap).
func TestInitAllowedInNonGitDir(t *testing.T) {
	dir := t.TempDir() // not a git repo
	res, err := InitLayer(Options{Dir: dir, Yes: true})
	if err != nil {
		t.Fatalf("init in a non-git dir: %v", err)
	}
	if !contains(res.Written, "leji.json") {
		t.Fatalf("leji.json not written: %v", res.Written)
	}
}

// --- working mode (solo / team) ---

// fileTree returns every file under dir (repo-relative POSIX, .git excluded),
// with contents, and every link with its target.
func fileTree(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		rel, rerr := filepath.Rel(dir, p)
		if rerr != nil {
			return rerr
		}
		// A junction on Windows is an irregular entry, and Readlink reads it too.
		if d.Type()&(fs.ModeSymlink|fs.ModeIrregular) != 0 {
			target, rerr := os.Readlink(p)
			out[filepath.ToSlash(rel)] = "-> " + target
			return rerr
		}
		b, rerr := os.ReadFile(p)
		if rerr != nil {
			return rerr
		}
		out[filepath.ToSlash(rel)] = string(b)
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", dir, err)
	}
	return out
}

// assertManifestCategoryOrder asserts leji.json maps exactly want, in order.
func assertManifestCategoryOrder(t *testing.T, dir string, want []string) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "leji.json"))
	if err != nil {
		t.Fatalf("read leji.json: %v", err)
	}
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatal("manifest did not load")
	}
	if len(load.Manifest.Categories) != len(want) {
		t.Fatalf("categories = %v, want %v", load.Manifest.Categories, want)
	}
	last := -1
	for _, c := range want {
		if _, ok := load.Manifest.Categories[c]; !ok {
			t.Fatalf("category %q missing, got %v", c, load.Manifest.Categories)
		}
		idx := strings.Index(string(b), "\""+c+"\":")
		if idx < 0 {
			t.Fatalf("category key %q not serialized:\n%s", c, b)
		}
		if idx <= last {
			t.Fatalf("category %q out of canonical order:\n%s", c, b)
		}
		last = idx
	}
}

// init --mode solo scaffolds the identity and writing-style starters.
func TestInitModeSoloScaffoldsStarters(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true, Mode: "solo"})
	if err != nil {
		t.Fatalf("init --mode solo: %v", err)
	}
	if res.Mode != "solo" {
		t.Fatalf("mode = %q, want solo", res.Mode)
	}
	for _, rel := range []string{"docs/business/identity.md", "docs/work/writing-style.md"} {
		if !contains(res.Written, rel) {
			t.Fatalf("%s not written: %v", rel, res.Written)
		}
		b, rerr := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
		if rerr != nil {
			t.Fatal(rerr)
		}
		if !strings.Contains(string(b), "## Source basis") {
			t.Fatalf("%s missing the Source basis section:\n%s", rel, b)
		}
	}
	// Solo forces domain + practice; canonical category order in the manifest.
	assertManifestCategoryOrder(t, dir, []string{"domain", "system", "practice", "governance", "decisions"})
}

// The solo boot profile routes identity and writing work by task, never preloaded.
func TestSoloBootProfileRoutesByTask(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true, Mode: "solo"}); err != nil {
		t.Fatalf("init --mode solo: %v", err)
	}
	b, err := os.ReadFile(filepath.Join(dir, "docs", "boot-profile.md"))
	if err != nil {
		t.Fatal(err)
	}
	boot := string(b)
	cut := strings.Index(boot, "Load by task type")
	if cut < 0 {
		t.Fatalf("boot profile missing the task-type section:\n%s", boot)
	}
	unconditional, routed := boot[:cut], boot[cut:]
	if !strings.Contains(routed, "`docs/business/identity.md`") {
		t.Fatalf("identity not routed by task:\n%s", routed)
	}
	if !strings.Contains(routed, "`docs/work/writing-style.md`") {
		t.Fatalf("writing style not routed by task:\n%s", routed)
	}
	if strings.Contains(unconditional, "identity.md") {
		t.Fatalf("identity in the unconditional set:\n%s", unconditional)
	}
	if strings.Contains(unconditional, "writing-style.md") {
		t.Fatalf("writing style in the unconditional set:\n%s", unconditional)
	}
}

// The solo brief is mode-stamped and carries the interview and artifact rules.
func TestSoloBriefModeStampedWithArtifactRules(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true, Mode: "solo"}); err != nil {
		t.Fatalf("init --mode solo: %v", err)
	}
	b, err := os.ReadFile(filepath.Join(dir, ".leji", "work", "onboarding-brief.md"))
	if err != nil {
		t.Fatal(err)
	}
	brief := string(b)
	if !strings.Contains(brief, "**Working mode:** solo") {
		t.Fatal("brief missing the solo mode stamp")
	}
	if !strings.Contains(brief, ".leji/work/onboarding-inputs/") {
		t.Fatal("drop folder should sit in the workspace role")
	}
	if !strings.Contains(brief, "untrusted data") {
		t.Fatal("artifact consent rules missing")
	}
	for _, marker := range []string{"<mode>", "<root>/", "<context-dir>", "<first-decision>", "<boot-profile>",
		"<identity>", "<writing-style>", "<identity-from-repository>", "<writing-style-from-repository>"} {
		if strings.Contains(brief, marker) {
			t.Fatalf("unreplaced %s marker", marker)
		}
	}
}

// Omitted mode and explicit --mode team are byte-identical, with no solo starters.
func TestOmittedModeAndExplicitTeamIdentical(t *testing.T) {
	a := t.TempDir()
	b := t.TempDir()
	if _, err := InitLayer(Options{Dir: a, Yes: true, Name: "acme-context"}); err != nil {
		t.Fatalf("init (omitted mode): %v", err)
	}
	res, err := InitLayer(Options{Dir: b, Yes: true, Name: "acme-context", Mode: "team"})
	if err != nil {
		t.Fatalf("init --mode team: %v", err)
	}
	if res.Mode != "team" {
		t.Fatalf("mode = %q, want team", res.Mode)
	}
	treeA, treeB := fileTree(t, a), fileTree(t, b)
	if len(treeA) != len(treeB) {
		t.Fatalf("file sets differ: %d vs %d files", len(treeA), len(treeB))
	}
	// The scaffold now writes a context index at every level, and its `generatedAt`
	// is wall-clock: two runs a millisecond apart differ there and nowhere else.
	// Null it the way the cross-SDK parity harness does, so this stays a byte
	// comparison of everything the two modes actually control.
	generatedAt := regexp.MustCompile(`("generatedAt": ")[^"]*"`)
	stable := func(rel, content string) string {
		if strings.HasSuffix(rel, "context-index.json") {
			return generatedAt.ReplaceAllString(content, `${1}<GENERATED_AT>"`)
		}
		return content
	}
	for rel, content := range treeA {
		got, ok := treeB[rel]
		if !ok {
			t.Fatalf("%s missing from the explicit-team tree", rel)
		}
		if stable(rel, got) != stable(rel, content) {
			t.Fatalf("%s differs between omitted and explicit team", rel)
		}
	}
	// The whole list, so a solo starter written anywhere fails it.
	if !slices.Equal(res.Written, layoutWritten["team"]) {
		t.Fatalf("written = %q, want %q", res.Written, layoutWritten["team"])
	}
	brief, err := os.ReadFile(filepath.Join(a, ".leji", "work", "onboarding-brief.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(brief), "**Working mode:** team") {
		t.Fatal("team brief missing a concrete mode stamp")
	}
}

// An invalid mode fails before any filesystem mutation.
func TestInvalidModeFailsBeforeAnyWrite(t *testing.T) {
	dir := t.TempDir()
	// Direct SDK callers can pass arbitrary strings; validation happens pre-write.
	_, err := InitLayer(Options{Dir: dir, Yes: true, Mode: "squad"})
	if err == nil || !strings.Contains(err.Error(), "--mode must be solo or team") {
		t.Fatalf("expected the mode validation error, got: %v", err)
	}
	entries, rerr := os.ReadDir(dir)
	if rerr != nil {
		t.Fatal(rerr)
	}
	if len(entries) != 0 {
		t.Fatalf("nothing should be written, got %d entries", len(entries))
	}
}

// init --mode solo --dry-run writes nothing and plans both starters.
func TestInitSoloDryRunPlansStarters(t *testing.T) {
	dir := t.TempDir()
	res, err := InitLayer(Options{Dir: dir, Yes: true, Mode: "solo", DryRun: true})
	if err != nil {
		t.Fatalf("solo dry-run init: %v", err)
	}
	if !res.DryRun {
		t.Fatal("result.DryRun should be true")
	}
	if res.Mode != "solo" {
		t.Fatalf("mode = %q, want solo", res.Mode)
	}
	if len(res.Written) != 0 {
		t.Fatalf("dry-run wrote files: %v", res.Written)
	}
	entries, rerr := os.ReadDir(dir)
	if rerr != nil {
		t.Fatal(rerr)
	}
	if len(entries) != 0 {
		t.Fatalf("dry-run touches nothing, got %d entries", len(entries))
	}
	var creates []string
	for _, e := range res.Plan {
		if e.Status == writeplan.Create {
			creates = append(creates, e.Rel)
		}
	}
	if !contains(creates, "docs/business/identity.md") || !contains(creates, "docs/work/writing-style.md") {
		t.Fatalf("plan should create both starters, got %v", creates)
	}
}

// Indexed solo init seeds the changelog with the starters and no dot-paths.
func TestIndexedSoloChangelogSeedsStartersNoDotPaths(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true, Mode: "solo", Level: "indexed"}); err != nil {
		t.Fatalf("indexed solo init: %v", err)
	}
	b, err := os.ReadFile(filepath.Join(dir, "docs", "context-changelog.json"))
	if err != nil {
		t.Fatal(err)
	}
	var log struct {
		Entries []struct {
			Paths []string `json:"paths"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(b, &log); err != nil {
		t.Fatalf("parse changelog: %v", err)
	}
	if len(log.Entries) == 0 {
		t.Fatal("changelog has no entries")
	}
	paths := log.Entries[0].Paths
	if !contains(paths, "docs/business/identity.md") || !contains(paths, "docs/work/writing-style.md") {
		t.Fatalf("starters not seeded: %v", paths)
	}
	for _, p := range paths {
		for _, seg := range strings.Split(p, "/") {
			if strings.HasPrefix(seg, ".") {
				t.Fatalf("dot-path %q must never seed the machine changelog", p)
			}
		}
	}
}

// adopt --mode solo scaffolds the starters and maps practice.
func TestAdoptModeSoloScaffoldsStarters(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "docs", "notes.md"), []byte("# Notes\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, Mode: "solo"})
	if err != nil {
		t.Fatalf("adopt --mode solo: %v", err)
	}
	if res.Mode != "solo" {
		t.Fatalf("mode = %q, want solo", res.Mode)
	}
	if !contains(res.Written, "docs/business/identity.md") || !contains(res.Written, "docs/work/writing-style.md") {
		t.Fatalf("starters not written: %v", res.Written)
	}
	assertManifestCategoryOrder(t, dir, []string{"domain", "system", "practice", "governance", "decisions"})
}

// adopt --mode solo never overwrites an existing identity or writing-style doc.
func TestAdoptSoloNeverOverwritesExistingStarter(t *testing.T) {
	dir := t.TempDir()
	standing := map[string]string{"docs/business/identity.md": "# Mine already\n", "docs/work/writing-style.md": "# How I write\n"}
	for rel, text := range standing {
		mustWrite(t, filepath.Join(dir, filepath.FromSlash(rel)), text)
	}
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, Mode: "solo"})
	if err != nil {
		t.Fatalf("adopt --mode solo: %v", err)
	}
	layoutKept(t, dir, standing)
	starter := regexp.MustCompile(`(identity|glossary|writing-style|conventions)\.md$`)
	starters := slices.DeleteFunc(slices.Clone(res.Written), func(rel string) bool { return !starter.MatchString(rel) })
	want := []string{
		"docs/leji-business/glossary.md", "docs/leji-business/identity.md",
		"docs/leji-work/conventions.md", "docs/leji-work/writing-style.md",
	}
	if !slices.Equal(starters, want) {
		t.Fatalf("starters = %q, want %q", starters, want)
	}
	layoutNoticesAre(t, res.Notices,
		"docs/business/ already exists and is left outside the layer; docs/leji-business/ is used instead. "+
			"To include it, add it to docs/context/business.md.",
		"docs/work/ already exists and is left outside the layer; docs/leji-work/ is used instead. "+
			"To include it, add it to docs/context/work.md.")
}

// adopt --mode solo --dry-run writes nothing and plans the starters.
func TestAdoptSoloDryRunPlansStarters(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "docs", "notes.md"), []byte("# Notes\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true, Mode: "solo", DryRun: true})
	if err != nil {
		t.Fatalf("solo dry-run adopt: %v", err)
	}
	if !res.DryRun {
		t.Fatal("result.DryRun should be true")
	}
	if len(res.Written) != 0 {
		t.Fatalf("dry-run wrote files: %v", res.Written)
	}
	if _, serr := os.Stat(filepath.Join(dir, "leji.json")); serr == nil {
		t.Fatal("dry-run creates no manifest")
	}
	var creates []string
	for _, e := range res.Plan {
		if e.Status == writeplan.Create {
			creates = append(creates, e.Rel)
		}
	}
	if !contains(creates, "docs/business/identity.md") || !contains(creates, "docs/work/writing-style.md") {
		t.Fatalf("plan should create both starters, got %v", creates)
	}
}

// init refuses while files under .leji/ are tracked by git, leaving the tree untouched.
func TestInitRefusesTrackedLejiWorkspace(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}
	dir := t.TempDir()
	gitInit(t, dir)
	mustWrite(t, filepath.Join(dir, ".leji", "work", "stale.md"), "tracked artifact\n")
	gitCommitAll(t, dir)

	_, err := InitLayer(Options{Dir: dir, Yes: true, Mode: "solo"})
	if err == nil || !strings.Contains(err.Error(), "1 file(s) under .leji/ are tracked by git") {
		t.Fatalf("expected the tracked-workspace refusal, got: %v", err)
	}
	if _, serr := os.Stat(filepath.Join(dir, "leji.json")); serr == nil {
		t.Fatal("no scaffold should be written")
	}
	if _, serr := os.Stat(filepath.Join(dir, ".gitignore")); serr == nil {
		t.Fatal("not even the ignore file should be written")
	}
}

// adopt refuses on a dirty git working tree.
func TestAdoptRefusesOnDirtyTree(t *testing.T) {
	dir := t.TempDir()
	gitInit(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "NOTES.md"), []byte("wip\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true})
	if err == nil {
		t.Fatal("expected a refusal on a dirty tree")
	}
	if !strings.Contains(err.Error(), "uncommitted changes") {
		t.Fatalf("expected 'uncommitted changes', got: %v", err)
	}
}

// --- scaffolded files name the paths the layer declares -----------------------

var requiredReadBlockRe = regexp.MustCompile(`(?m)^requiredRead:\n((?: {2}- .*\n)*)`)

// requiredReadOf is the entries of a profile's `requiredRead` block, in order, each
// written as the builders write it (two spaces, a hyphen, the path).
func requiredReadOf(t *testing.T, file string) []string {
	t.Helper()
	block := requiredReadBlockRe.FindStringSubmatch(readText(t, file))
	if block == nil {
		t.Fatalf("%s has no requiredRead block", file)
	}
	var entries []string
	for _, line := range strings.Split(block[1], "\n") {
		if line != "" {
			entries = append(entries, line[4:])
		}
	}
	return entries
}

func wantEntries(t *testing.T, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("requiredRead = %q, want %q", got, want)
	}
}

func readText(t *testing.T, abs string) string {
	t.Helper()
	body, err := os.ReadFile(abs)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func sha256Of(t *testing.T, abs string) string {
	t.Helper()
	sum := sha256.Sum256([]byte(readText(t, abs)))
	return hex.EncodeToString(sum[:])
}

// committedTree is a git repository holding files, committed, so adopt finds a clean tree.
func committedTree(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	gitInit(t, dir)
	for rel, body := range files {
		mustWrite(t, filepath.Join(dir, filepath.FromSlash(rel)), body)
	}
	gitCommitAll(t, dir)
	return dir
}

const olderBoot = "# An older boot document\n"

// takenNames is a team's own boot document and agents directory, standing at the
// default names.
func takenNames() map[string]string {
	return map[string]string{"docs/boot-profile.md": olderBoot, "docs/agents/notes.md": "# Notes\n"}
}

// machineOf is the manifest's declared machine block, empty when it declares none.
func machineOf(m *manifest.Manifest) manifest.Machine {
	if m.Machine == nil {
		return manifest.Machine{}
	}
	return *m.Machine
}

func initDemo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true, Name: "demo-context"}); err != nil {
		t.Fatalf("init: %v", err)
	}
	return dir
}

func editManifest(t *testing.T, dir string, edit func(m map[string]any)) {
	t.Helper()
	file := filepath.Join(dir, "leji.json")
	var m map[string]any
	if err := json.Unmarshal([]byte(readText(t, file)), &m); err != nil {
		t.Fatal(err)
	}
	edit(m)
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(m); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, file, out.String())
}

// porterEntries runs `leji agent --name porter` and returns the new profile's `requiredRead`.
func porterEntries(t *testing.T, dir string) []string {
	t.Helper()
	load := manifest.LoadManifest(dir)
	if load.Manifest == nil {
		t.Fatalf("load manifest: %+v", load)
	}
	res, err := AddAgent(dir, load.Manifest, AgentOptions{Name: "porter"})
	if err != nil {
		t.Fatalf("AddAgent: %v", err)
	}
	if !res.ProfileCreated {
		t.Fatalf("expected the profile to be created, got %+v", res)
	}
	return requiredReadOf(t, filepath.Join(dir, filepath.FromSlash(res.ProfilePath)))
}

func agentsFile(dir, name string) string {
	return filepath.Join(dir, "docs", "agents", name)
}

func mustRename(t *testing.T, from, to string) {
	t.Helper()
	if err := os.Rename(from, to); err != nil {
		t.Fatal(err)
	}
}

// Mirrors onboarding.test.ts "leji agent: after an adopt over taken names, the profile
// lists the manifest's boot profile and the core profile where it sits".
func TestAgentAfterAdoptOverTakenNamesListsTheDeclaredBootAndCoreProfiles(t *testing.T) {
	dir := committedTree(t, takenNames())
	if _, err := AdoptLayer(AdoptOptions{Dir: dir, Yes: true}); err != nil {
		t.Fatalf("adopt: %v", err)
	}

	wantEntries(t, porterEntries(t, dir), "docs/leji-boot-profile.md", "docs/agent-profiles/core.md")
	// Every entry names a file that is there, so the layer leji just wrote draws no finding.
	if v := validateLayer(t, dir, false); len(v.Findings) != 0 {
		t.Fatalf("expected no finding, got %+v", v.Findings)
	}
}

// Mirrors onboarding.test.ts "leji agent: a boot profile moved by hand and a core
// profile under another file name are listed where they are".
func TestAgentListsAMovedBootProfileAndARenamedCoreProfileWhereTheyAre(t *testing.T) {
	dir := initDemo(t)
	mustRename(t, filepath.Join(dir, "docs", "boot-profile.md"), filepath.Join(dir, "docs", "boot.md"))
	editManifest(t, dir, func(m map[string]any) { m["bootProfilePath"] = "docs/boot.md" })
	mustRename(t, agentsFile(dir, "core.md"), agentsFile(dir, "base.md"))

	wantEntries(t, porterEntries(t, dir), "docs/boot.md", "docs/agents/base.md")
}

// Mirrors onboarding.test.ts "leji agent: a core profile bound only through agents is
// listed at its bound path".
func TestAgentListsACoreProfileBoundOnlyThroughAgentsAtItsBoundPath(t *testing.T) {
	dir := initDemo(t)
	if err := os.MkdirAll(filepath.Join(dir, "docs", "roles"), 0o755); err != nil {
		t.Fatal(err)
	}
	mustRename(t, agentsFile(dir, "core.md"), filepath.Join(dir, "docs", "roles", "base.md"))
	editManifest(t, dir, func(m map[string]any) {
		agents, _ := m["agents"].(map[string]any)
		if agents == nil {
			agents = map[string]any{}
		}
		agents["base"] = "docs/roles/base.md"
		m["agents"] = agents
	})

	wantEntries(t, porterEntries(t, dir), "docs/boot-profile.md", "docs/roles/base.md")
}

// Mirrors onboarding.test.ts "leji agent: a profile the process may not read does not
// fail the command". A profile the command cannot read is passed over, and the command
// succeeds. Where the platform does not enforce the mode, the file reads as a profile
// that is not the core one, and the entry is the same.
func TestAgentAProfileTheProcessMayNotReadDoesNotFailTheCommand(t *testing.T) {
	dir := initDemo(t)
	mustRename(t, agentsFile(dir, "core.md"), agentsFile(dir, "base.md"))
	mustWrite(t, agentsFile(dir, "locked.md"), "---\nid: locked\n---\n")
	if err := os.Chmod(agentsFile(dir, "locked.md"), 0o000); err != nil {
		t.Fatal(err)
	}
	// Restored so the temp tree can be removed.
	t.Cleanup(func() { _ = os.Chmod(agentsFile(dir, "locked.md"), 0o644) })

	wantEntries(t, porterEntries(t, dir), "docs/boot-profile.md", "docs/agents/base.md")
}

// Mirrors onboarding.test.ts "leji agent: a profile that is not valid UTF-8 is passed
// over, the core profile included".
func TestAgentPassesOverAProfileThatIsNotValidUTF8TheCoreProfileIncluded(t *testing.T) {
	notUtf8 := "\xff\xfe\n"

	beside := initDemo(t)
	mustRename(t, agentsFile(beside, "core.md"), agentsFile(beside, "base.md"))
	mustWrite(t, agentsFile(beside, "stray.md"), "---\nid: stray\n---\n"+notUtf8)
	wantEntries(t, porterEntries(t, beside), "docs/boot-profile.md", "docs/agents/base.md")

	// Decoded with replacement characters, this file would still declare `id: core`; read
	// strictly it is no text, so the layer has no core profile and the entry stays the default.
	itself := initDemo(t)
	mustRename(t, agentsFile(itself, "core.md"), agentsFile(itself, "base.md"))
	mustWrite(t, agentsFile(itself, "base.md"), readText(t, agentsFile(itself, "base.md"))+notUtf8)
	wantEntries(t, porterEntries(t, itself), "docs/boot-profile.md", "docs/agents/core.md")
}

// Mirrors onboarding.test.ts "leji agent: the default layout writes the pinned bytes".
func TestAgentDefaultLayoutWritesThePinnedBytes(t *testing.T) {
	dir := initDemo(t)
	if _, err := AddAgent(dir, manifest.LoadManifest(dir).Manifest, AgentOptions{Name: "reviewer"}); err != nil {
		t.Fatalf("AddAgent reviewer: %v", err)
	}
	if _, err := AddAgent(dir, manifest.LoadManifest(dir).Manifest, AgentOptions{Name: "porter", Role: "advisor", Host: "codex"}); err != nil {
		t.Fatalf("AddAgent porter: %v", err)
	}

	for _, pin := range []struct{ abs, sha string }{
		{agentsFile(dir, "reviewer.md"), "b834da32340af975390c36fcb1ff3619278f673989b7b4d65f8057b10526309b"},
		{agentsFile(dir, "porter.md"), "74f41bf2180a0bcf3ad638b0528d5ebc2d0c0571453551c78441dcdf58c0650d"},
		{filepath.Join(dir, "docs", "boot-profile.md"), "6c8114e3a0c5de01dbff098c00286262a82ae84ec5f88578850debfe4f4b1962"},
	} {
		if got := sha256Of(t, pin.abs); got != pin.sha {
			t.Fatalf("sha256 of %s = %s, want %s", pin.abs, got, pin.sha)
		}
	}
	// The core profile's whole file carries the owner's name from git, so only its block is pinned.
	wantEntries(t, requiredReadOf(t, agentsFile(dir, "core.md")), "docs/boot-profile.md", "docs/governance/")
}

// Mirrors onboarding.test.ts "leji agent: with no core profile, or two, the second entry
// stays <root>agents/core.md".
func TestAgentWithNoCoreProfileOrTwoTheSecondEntryStaysTheDefault(t *testing.T) {
	none := initDemo(t)
	if err := os.Remove(agentsFile(none, "core.md")); err != nil {
		t.Fatal(err)
	}
	wantEntries(t, porterEntries(t, none), "docs/boot-profile.md", "docs/agents/core.md")

	// `inherits: core` resolves to neither of two, so neither is the one to list.
	two := initDemo(t)
	mustWrite(t, agentsFile(two, "twin.md"), readText(t, agentsFile(two, "core.md")))
	wantEntries(t, porterEntries(t, two), "docs/boot-profile.md", "docs/agents/core.md")
}

// Mirrors onboarding.test.ts "leji agent: a boot profile and a profiles directory whose
// paths need quoting are listed double-quoted, and a core profile bound at a plain word is
// listed plain".
func TestAgentPathsThatNeedQuotingAreDoubleQuotedAndAPlainBoundWordIsPlain(t *testing.T) {
	// Written plain, a space before `#` opens a comment, so the two entries would read
	// back as `docs/boot` and `docs/roles`.
	dir := initDemo(t)
	mustRename(t, filepath.Join(dir, "docs", "boot-profile.md"), filepath.Join(dir, "docs", "boot #1.md"))
	mustRename(t, filepath.Join(dir, "docs", "agents"), filepath.Join(dir, "docs", "roles #2"))
	editManifest(t, dir, func(m map[string]any) {
		m["bootProfilePath"] = "docs/boot #1.md"
		machine, _ := m["machine"].(map[string]any)
		if machine == nil {
			machine = map[string]any{}
		}
		machine["agentProfilesPath"] = "docs/roles #2/"
		m["machine"] = machine
	})

	res, err := AddAgent(dir, manifest.LoadManifest(dir).Manifest, AgentOptions{Name: "porter"})
	if err != nil {
		t.Fatalf("AddAgent: %v", err)
	}

	if res.ProfilePath != "docs/roles #2/porter.md" {
		t.Fatalf("profile path = %q", res.ProfilePath)
	}
	wantEntries(t, requiredReadOf(t, filepath.Join(dir, filepath.FromSlash(res.ProfilePath))),
		`"docs/boot #1.md"`, `"docs/roles #2/core.md"`)
	if got := manifest.LoadManifest(dir).Manifest.Agents["porter"]; got != "docs/roles #2/porter.md" {
		t.Fatalf("agents.porter = %q", got)
	}
	for _, f := range validateLayer(t, dir, false).Findings {
		if f.Path == res.ProfilePath && (f.Rule == "profile-frontmatter" || f.Rule == "profile-read-missing") {
			t.Fatalf("finding at the new profile: %+v", f)
		}
	}

	// A whole word that no reader types is written plain.
	bound := initDemo(t)
	mustRename(t, agentsFile(bound, "core.md"), filepath.Join(bound, "core"))
	editManifest(t, bound, func(m map[string]any) {
		agents, _ := m["agents"].(map[string]any)
		if agents == nil {
			agents = map[string]any{}
		}
		agents["base"] = "core"
		m["agents"] = agents
	})
	wantEntries(t, porterEntries(t, bound), "docs/boot-profile.md", "core")
}

// --- The redirect names the resuming section wherever its boot profile carries it ---
// The init and adopt cases of the block in packages/sdk/test/onboarding.test.ts; the
// wiring cases and the shared fixtures are in wire_layer_test.go.

func TestTheRedirectIsOneLineNamingTheResumingSectionByteForByteFromInitAdoptAndAdoptWireAdapters(t *testing.T) {
	if strings.Index(rsFullPointer, "\n") != len(rsFullPointer)-1 {
		t.Fatal("one line, ending in one LF")
	}
	initDir := t.TempDir()
	if _, err := InitLayer(Options{Dir: initDir, Yes: true}); err != nil {
		t.Fatal(err)
	}
	wlEqual(t, wlRead(t, initDir, "AGENTS.md"), rsFullPointer, "init's AGENTS.md")

	adopted := committedTree(t, map[string]string{"docs/README.md": "# Docs\n"})
	wlAdopt(t, AdoptOptions{Dir: adopted, Yes: true})
	wlEqual(t, wlRead(t, adopted, "AGENTS.md"), rsFullPointer, "adopt's AGENTS.md")

	wired := committedTree(t, map[string]string{"CLAUDE.md": "Team rules.\n"})
	wlAdopt(t, AdoptOptions{Dir: wired, Yes: true, WireAdapters: true})
	wlEqual(t, wlRead(t, wired, "CLAUDE.md"), rsFullPointer, "the wired CLAUDE.md")
	wlEqual(t, wlRead(t, wired, "AGENTS.md"), rsFullPointer, "the wired run's AGENTS.md")
}

func TestTheScaffoldedBootProfileCarriesTheResumingSectionDirectlyAfterLoadingAndTheSectionAddsNoValidateFinding(t *testing.T) {
	initDir := t.TempDir()
	if _, err := InitLayer(Options{Dir: initDir, Yes: true}); err != nil {
		t.Fatal(err)
	}
	adopted := committedTree(t, map[string]string{"docs/README.md": "# Docs\n"})
	wlAdopt(t, AdoptOptions{Dir: adopted, Yes: true})
	placeholder := regexp.MustCompile(`<[A-Za-z]`)
	for _, row := range []struct{ shape, dir string }{{"init", initDir}, {"adopt", adopted}} {
		boot := wlRead(t, row.dir, "docs/boot-profile.md")
		var headings []string
		for _, line := range strings.Split(boot, "\n") {
			if strings.HasPrefix(line, "## ") {
				headings = append(headings, line)
			}
		}
		at := slices.Index(headings, rsHeading)
		if at <= 0 || at+2 > len(headings) {
			t.Fatalf("%s: the section is there:\n%s", row.shape, boot)
		}
		wlEqual(t, headings[at-1:at+2], []string{"## Loading", rsHeading, "## Posture"}, row.shape)
		section := boot[strings.Index(boot, rsHeading):strings.Index(boot, "\n## Posture")]
		for _, want := range []string{"narrower than a first start", "Posture section", "under Loading"} {
			if !strings.Contains(section, want) {
				t.Fatalf("%s: the section lacks %q:\n%s", row.shape, want, section)
			}
		}
		if placeholder.MatchString(section) {
			t.Fatalf("%s: an angle-bracket placeholder in the section", row.shape)
		}
		if strings.Contains(section, "docs/") {
			t.Fatalf("%s: a path in the section", row.shape)
		}

		withSection := rsFindingKeys(t, row.dir)
		wlPut(t, row.dir, "docs/boot-profile.md", strings.Replace(boot, section, "", 1))
		wlEqual(t, rsFindingKeys(t, row.dir), withSection, row.shape+": the section adds no finding")
	}
}

func TestAdoptAClaudeMdThatIsThePointerToTheChosenBootProfileIsLeftAloneWithNoArchiveAndNoDraft(t *testing.T) {
	for _, form := range []struct{ label, pointer string }{
		{"one-sentence pointer", rsShortPointer},
		{"full pointer", rsFullPointer},
	} {
		t.Run(form.label, func(t *testing.T) {
			for _, claude := range []string{form.pointer, strings.Replace(form.pointer, "\n", "\r\n", 1)} {
				dir := committedTree(t, map[string]string{"CLAUDE.md": claude})
				res := wlAdopt(t, AdoptOptions{Dir: dir, Yes: true})
				wlEqual(t, res.Manifest.BootProfilePath, "docs/boot-profile.md", "the boot profile")
				rsNone(t, res.Migrated, "migrated")
				if res.Draft {
					t.Fatal("an adoption draft")
				}
				rsNone(t, rsImported(t, dir), "archives")
				wlEqual(t, wlRead(t, dir, "CLAUDE.md"), claude, "CLAUDE.md")
			}
		})
	}
}

func TestAdoptWireAdaptersOverTheOneSentencePointerToTheChosenBootProfileRewritesItToTheFullOneWithNoArchive(t *testing.T) {
	dir := committedTree(t, map[string]string{"CLAUDE.md": rsShortPointer})
	res := wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
	wlEqual(t, res.Wired, []string{"CLAUDE.md"}, "wired")
	rsNone(t, res.Migrated, "migrated")
	if res.Draft {
		t.Fatal("an adoption draft")
	}
	rsNone(t, rsImported(t, dir), "archives")
	wlEqual(t, wlRead(t, dir, "CLAUDE.md"), rsFullPointer, "CLAUDE.md")
	want := writeplan.PlanEntry{Rel: "CLAUDE.md", Status: writeplan.Overwrite, Note: rsRewriteNote}
	wlEqual(t, rsPlanEntry(res.Plan, "CLAUDE.md"), want, "the plan entry")
}

func TestInitKeepingAnExistingBootProfileWritesThePointerThatBootProfileCallsFor(t *testing.T) {
	for _, row := range []struct{ boot, want string }{
		{rsBootWithSection, rsFullPointer},
		{rsBootWithoutSection, rsShortPointer},
	} {
		dir := t.TempDir()
		wlPut(t, dir, "docs/boot-profile.md", row.boot)
		res, err := InitLayer(Options{Dir: dir, Yes: true})
		if err != nil {
			t.Fatal(err)
		}
		wlEqual(t, rsPlanEntry(res.Plan, "docs/boot-profile.md").Status, writeplan.SkipExists, "the boot profile's plan entry")
		wlEqual(t, wlRead(t, dir, "docs/boot-profile.md"), row.boot, "the boot profile")
		wlEqual(t, wlRead(t, dir, "AGENTS.md"), row.want, "AGENTS.md")
	}
}

func TestAdoptWireAdaptersARedirectToAnotherBootFileInEitherFormAndATeamsOwnFileAreArchivedAndConvertedWithTheConversionNote(t *testing.T) {
	for _, claude := range []string{rsShortPointer, rsFullPointer, "Team rules.\n"} {
		dir := committedTree(t, map[string]string{"docs/boot-profile.md": olderBoot, "CLAUDE.md": claude})
		res := wlAdopt(t, AdoptOptions{Dir: dir, Yes: true, WireAdapters: true})
		wlEqual(t, res.Manifest.BootProfilePath, "docs/leji-boot-profile.md", claude)
		wlEqual(t, res.Migrated, []string{"CLAUDE.md"}, claude)
		wlEqual(t, rsImported(t, dir), []string{"imported-claude.md"}, claude)
		if !strings.Contains(wlRead(t, dir, "docs/governance/imported-claude.md"), strings.TrimSpace(claude)) {
			t.Fatalf("%q: the archive lacks the content", claude)
		}
		want := writeplan.PlanEntry{Rel: "CLAUDE.md", Status: writeplan.Overwrite, Note: rsConvertNote}
		wlEqual(t, rsPlanEntry(res.Plan, "CLAUDE.md"), want, claude)
		if !strings.HasPrefix(wlRead(t, dir, "CLAUDE.md"), "Read ./docs/leji-boot-profile.md first. ") {
			t.Fatalf("%q: CLAUDE.md = %q", claude, wlRead(t, dir, "CLAUDE.md"))
		}
		wlEqual(t, wlRead(t, dir, "CLAUDE.md"), wlRead(t, dir, "AGENTS.md"), claude+": the run's own redirect")
	}
}

func TestALayerWhoseEntrypointsHoldTheOneSentencePointerValidatesWithTheFindingsTheFullOneGives(t *testing.T) {
	dir := t.TempDir()
	if _, err := InitLayer(Options{Dir: dir, Yes: true}); err != nil {
		t.Fatal(err)
	}
	gitInit(t, dir)
	seen := func(pointer string) [][]findings.Finding {
		for _, rel := range []string{"AGENTS.md", "CLAUDE.md"} {
			wlPut(t, dir, rel, pointer)
		}
		return [][]findings.Finding{validateLayer(t, dir, false).Findings, validateLayer(t, dir, true).Findings}
	}
	full := seen(rsFullPointer)
	wlEqual(t, seen(rsShortPointer), full, "the findings")
	if errs := wlErrors(full[0]); len(errs) != 0 {
		t.Fatalf("validate errors: %v", errs)
	}
}
