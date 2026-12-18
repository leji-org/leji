// Package mounts is the federation resolver: it materializes a mount's pinned
// layer projection into the gitignored cache under `.leji/mounts/`
// (distribution.md pattern 3). Mirrors lib/mounts.ts.
//
// Contracts:
//   - The pin is resolved from a git object store, never a working tree.
//   - the projection includes the closure `spec/distribution.md` defines for a
//     mount. Gitlinks are recorded in metadata, never materialized; LFS pointers
//     extract as the pointers they are.
//   - Caches are keyed by sha256(source identity \n pin \n cache format version)
//     and published by rename-if-absent under a `complete` marker; no global lock.
//   - The sidecar is evidence, never proof: verification reads the object store.
//   - No network unless the caller passes fetch: true (git fetch into the
//     resolver-managed store); everything else is offline.
//   - The witness namespace is the resolver's own: `hydrate --fetch` and `update-pin --fetch`
//     write refs/leji-witness/v1/ in the managed store, so pin
//     ancestry has a ref to compare against without `status` ever fetching.
package mounts

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
	"github.com/leji-org/leji/packages/sdk-go/internal/git"
	"github.com/leji-org/leji/packages/sdk-go/internal/layout"
	"github.com/leji-org/leji/packages/sdk-go/internal/lejiignore"
	"github.com/leji-org/leji/packages/sdk-go/internal/manifest"
	"github.com/leji-org/leji/packages/sdk-go/internal/schemas"
)

const (
	// CacheFormatVersion is the single cache-invalidation epoch: bump it and every
	// key changes.
	// "2": the projection closure (boot profile, machine artifacts, category indexes,
	// bound agent profiles, indexed governed paths) replaced the root-tree-only
	// extraction; entries under "1" hold incomplete projections for the same pin.
	CacheFormatVersion = "2"
	// WitnessRefNamespace is the resolver-owned witness namespace in the managed store.
	WitnessRefNamespace = "refs/leji-witness"
	// PinRefNamespace is the resolver-owned pin namespace: what keeps the version
	// of record from being pruned.
	PinRefNamespace = "refs/leji-pin"
)

// Normative projection limits, identical across SDKs.
const (
	MaxProjectionFiles = 65536
	MaxProjectionBytes = int64(2) * 1024 * 1024 * 1024
	MaxProjectionPath  = 4096
)

// MaxTreeListingBytes is what one whole-tree listing may occupy in transport.
//
// This bounds tree *metadata* (one mode/type/oid/path record per entry in the
// pinned commit), not projected content, which is what MaxProjectionBytes caps.
// The two are deliberately different numbers: the listing enumerates the entire
// repository so that selection can happen in-process, so capping it at the content
// limit would fail a large repository that holds a perfectly small valid
// projection. At the normative 65,536-file limit this leaves about 4 KiB per entry,
// against a path limit of MaxProjectionPath and roughly 60 bytes of fixed record
// overhead.
const MaxTreeListingBytes = int64(256) * 1024 * 1024

// Why a projection failed, tagged where the failure is created and carried outward
// unchanged. KindUnavailable is degraded knowledge of the pinned layer (the
// declaration is sound; the pin's content is missing or malformed), KindSafety is a
// guard the projection refuses to cross. Nothing downstream re-derives the class
// from the detail text: a stable sentence is output, never a classifier.
const (
	KindUnavailable = "unavailable"
	KindSafety      = "safety"
)

// MountDecl is a declared federation mount ("" TrackingRef = undeclared).
type MountDecl struct {
	Name        string
	Source      string
	Pin         string
	TrackingRef string
}

// HydrateOutcome reports one mount's hydrate result; every field is recomputable
// from the manifest and the cache, so last-writer-wins is correct by
// construction. Empty optional fields are omitted from JSON, mirroring the TS
// undefined fields.
type HydrateOutcome struct {
	Name         string
	Status       string // hydrated | cached | unavailable | error
	Detail       string
	CacheKey     string
	ObjectSource string
	// StoreFetched is set when --fetch was requested: did the managed store get
	// established?
	StoreFetched *bool
	// WitnessRefreshFailed is true only when this run attempted the witness
	// refresh and it did not publish. The run reporting on itself, never a
	// remembered observation: nothing about it is recorded, and a later `status`
	// neither reads nor reports it.
	WitnessRefreshFailed bool
	// ProjectionFailed is set when the projection itself decided this outcome,
	// which separates an `unavailable` mount whose pinned layer would not project
	// from one no reachable object store holds.
	ProjectionFailed bool
}

// HydrateResult carries the per-mount outcomes, or a fatal refusal. Reasons is the
// resolver's own reason for the one `--fetch` act that failed per mount, keyed by
// mount name, for the caller's findings; it is a transport, never a document
// member, and never serialized.
type HydrateResult struct {
	Outcomes []HydrateOutcome
	Fatal    string
	Reasons  map[string]string `json:"-"`
}

// HydrateOptions mirror hydrateMounts' opts.
type HydrateOptions struct {
	Fetch bool
	Names []string
	// IgnoreContext is the invocation's notice state for the self-managed
	// `.leji/.gitignore`. Hydration establishes a store and a staging directory per
	// declared mount and they are all one invocation, so a caller that has a context
	// threads it; nil means one context local to this call.
	IgnoreContext *lejiignore.Context
}

// LocateResult mirrors the TS LocateResult (nil pointers = JSON null).
type LocateResult struct {
	Name           string
	SourceIdentity *string
	Pin            *string
	Present        bool
	Verified       bool
	Path           *string
	Detail         string
}

// PinReport is the ancestry-aware pin report inside a StatusResult. Behind and
// Ahead are omitted (nil), never null, when a count was not computed; Reason is
// a stable code present only when the report is degraded.
type PinReport struct {
	State  string // behind | ahead | diverged | unrelated | up-to-date | unknown
	Behind *int
	Ahead  *int
	// ComparisonRepository names which repository the pin and the witness were
	// both read from; WitnessProvenance says whether the witness is the
	// resolver's own ref (managed) or one the tool does not own (unmanaged).
	ComparedRef          *string
	ComparisonRepository *string
	WitnessProvenance    *string
	// AncestryComplete is commit-ancestry completeness only: unshallow history
	// and both counts computed. Never a claim that the remote was observed.
	AncestryComplete bool
	Reason           string
	ObservedAt       string
}

// StatusResult mirrors the TS StatusResult; Verified is three-valued (nil when
// not checked or unverifiable).
type StatusResult struct {
	Name           string
	SourceIdentity *string
	Pin            string
	TrackingRef    *string
	Present        bool
	Verified       *bool
	PinReport      PinReport
}

// StatusOptions mirror mountStatus' opts. Now is the injectable clock: zero
// means wall clock, read once per execution.
type StatusOptions struct {
	CheckIntegrity bool
	Now            time.Time
}

var scpRe = regexp.MustCompile(`^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(.+)$`)
var sourceRe = regexp.MustCompile(`^(https|ssh)://(?:([^@/]+)@)?([A-Za-z0-9.-]+)(?::(\d+))?/(.*)$`)

// NormalizeSource normalizes a repository locator to its canonical identity:
// https://, ssh://, or SCP-style (git@host:path, rewritten to ssh://git@host/path).
// Lowercases scheme and host, strips userinfo except the ssh user, strips one
// trailing "/" and one trailing ".git". ok is false for anything else (local
// paths belong in hints).
func NormalizeSource(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	// SCP-style: user@host:path (no scheme, single colon before the path). The TS
	// regex uses a lookahead ((?!//)); RE2 has none, so match then reject "//".
	if scp := scpRe.FindStringSubmatch(s); scp != nil && !strings.HasPrefix(scp[3], "//") {
		s = "ssh://" + scp[1] + "@" + scp[2] + "/" + scp[3]
	}
	m := sourceRe.FindStringSubmatch(s)
	if m == nil {
		return "", false
	}
	scheme := strings.ToLower(m[1])
	user := m[2]
	host := strings.ToLower(m[3])
	port := ""
	if m[4] != "" {
		port = ":" + m[4]
	}
	p := m[5]
	p = strings.TrimSuffix(p, "/")
	p = strings.TrimSuffix(p, ".git")
	if p == "" || strings.Contains(p, "\\") {
		return "", false
	}
	// Userinfo is stripped except the ssh user; credentials never enter identities.
	userPart := ""
	if scheme == "ssh" && user != "" {
		userPart = strings.SplitN(user, ":", 2)[0] + "@"
	}
	return scheme + "://" + userPart + host + port + "/" + p, true
}

// Sha256Hex hashes a string to lowercase hex.
func Sha256Hex(input string) string {
	sum := sha256.Sum256([]byte(input))
	return hex.EncodeToString(sum[:])
}

// CacheKeyFor derives the cache key for a source identity at a pin.
func CacheKeyFor(sourceIdentity, pin string) string {
	return Sha256Hex(sourceIdentity + "\n" + pin + "\n" + CacheFormatVersion)
}

// MountsDir is the resolver-owned cache root under the host layer.
func MountsDir(root string) string {
	return layout.Abs(root, layout.MountsRel)
}

// establishMountsDir establishes one mounts DESTINATION (a managed store, a cache
// entry, a staging directory) through the write chokepoint, and hands back the
// RESOLVED directory it was created at. ok is false when the rule refuses it: a
// planted `.leji/mounts` symlink into another role or out of the repository is caught
// here, once, instead of being followed by every per-entry write underneath.
//
// The per-entry protocol elsewhere in this package (hashed identities, contained
// relative paths, the symlink-escape rules, publish-by-rename) is the declared
// exception to the chokepoint, and it holds only because every one of its acts
// happens under a root this function checked and returned, never under a path
// re-joined from root.
func establishMountsDir(root, dirAbs string, ignoreContext *lejiignore.Context) (string, bool, error) {
	// Every caller builds dirAbs under the root it hands here, so it is spelled under the
	// resolved root the chokepoint is handed, which is the one it holds.
	rootReal := fsx.GuardRoot(root)
	handed := dirAbs
	base, berr := fsx.Absolute(root)
	candidate, cerr := fsx.Absolute(dirAbs)
	if rel, rerr := filepath.Rel(base, candidate); berr == nil && cerr == nil && rerr == nil {
		handed = filepath.Join(rootReal, rel)
	}
	verdict, real, err := fsx.MkdirpGuarded(rootReal, handed, layout.MountsRel)
	if err != nil {
		return "", false, err
	}
	if !verdict.OK {
		return "", false, nil
	}
	// A role under `.leji/` now exists, so the tool's own ignore file is ensured here
	// as it is at every other establisher. A refusal is this destination refusing: the
	// caller reports it as it reports any destination it could not establish.
	ignored, ierr := lejiignore.EnsureFile(root, ignoreContext)
	if ierr != nil {
		return "", false, ierr
	}
	if ignored == lejiignore.Refused {
		return "", false, nil
	}
	return real, true, nil
}

// ReadHints reads the machine-local resolution hints (never committed):
// .leji/mounts.local.json.
func ReadHints(root string) map[string]string {
	out := map[string]string{}
	raw, ok := fsx.ReadTextWithin(root, filepath.Join(root, ".leji", "mounts.local.json"))
	if !ok {
		return out
	}
	var parsed any
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return out
	}
	obj, _ := parsed.(map[string]any)
	entries, _ := obj["mounts"].(map[string]any)
	for name, entry := range entries {
		if eo, ok := entry.(map[string]any); ok {
			if repo, ok := eo["repo"].(string); ok && repo != "" {
				out[name] = repo
			}
		}
	}
	return out
}

// GitResult mirrors the TS runGit contract: ok, raw stdout bytes, git's exit
// status, and an error string (trimmed stderr, or the process error message).
// Callers that read an answer out of the status (merge-base) must separate the
// answer's exit codes from operational failure. Code is -1 when unknown.
type GitResult struct {
	OK     bool
	Stdout []byte
	Code   int
	Error  string
	// Overflowed reports that the output did not fit the caller's byte cap. Tagged
	// here, where the writer that refused the bytes still owns the fact, so no
	// caller has to recognize a transport failure by its message (Node reports the
	// same condition as an ENOBUFS errno).
	Overflowed bool
	// Missing reports that no git program could be found: the one failure a caller
	// may read as "no git here".
	Missing bool
}

// cappedBuffer accumulates output up to a byte cap and records its own overflow.
// Go's exec has no maxBuffer, so the cap lives in the writer: past the limit the
// bytes are dropped and the fact is kept, which is the provenance the caller reads.
type cappedBuffer struct {
	buf        bytes.Buffer
	limit      int64
	seen       int64
	overflowed bool
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if c.limit <= 0 {
		return c.buf.Write(p)
	}
	c.seen += int64(len(p))
	if c.overflowed {
		return len(p), nil
	}
	if c.seen > c.limit {
		c.overflowed = true
		c.buf.Reset()
		return len(p), nil
	}
	return c.buf.Write(p)
}

// DefaultMaxBuffer caps stdout for an ordinary git call, matching the Node and
// Python defaults. Uncapped, a hostile or merely enormous repository could make one
// read grow without bound where the other two SDKs report an operational failure.
const DefaultMaxBuffer int64 = 64 * 1024 * 1024

// gitOverrides is the configuration every git process the resolver starts runs
// under. A command-line value is read after every configuration file, so these win
// over the repository's own.
//
// A store, a hint and a submodule are repositories this code did not write every
// byte of, and git runs a repository's hooks on ordinary commands. No hook is ever
// wanted here, so the hooks path names a place no file can stand under on any
// platform: below a device on POSIX, and through a name Windows does not allow on
// Windows, where `/dev/null` alone is an ordinary path any user can create. The two
// event switches stop hooks that configuration defines, on the git versions that
// honour them. No declared source is reached through the `ext` transport, whose
// address is a command line. This is a short list and not a sandbox: git still reads
// the rest of a repository's configuration.
var gitOverrides = []string{
	"-c", "core.hooksPath=/dev/null/?",
	"-c", "protocol.ext.allow=never",
	"-c", "hook.reference-transaction.enabled=false",
	"-c", "hook.pre-auto-gc.enabled=false",
}

// pathspecVariables are not passed on: the resolver writes each pathspec's magic
// itself and asks git to read it as written, and these change how git reads every
// pathspec.
var pathspecVariables = []string{
	"GIT_LITERAL_PATHSPECS",
	"GIT_GLOB_PATHSPECS",
	"GIT_NOGLOB_PATHSPECS",
	"GIT_ICASE_PATHSPECS",
}

// WithoutPathspecVariables is env without the pathspec variables. Windows reads an
// environment name without regard to case, so there a name in any case is removed.
func WithoutPathspecVariables(env []string, goos string) []string {
	fold := goos == "windows"
	out := make([]string, 0, len(env))
	for _, kv := range env {
		name, _, _ := strings.Cut(kv, "=")
		if fold {
			name = strings.ToUpper(name)
		}
		if !contains(pathspecVariables, name) {
			out = append(out, kv)
		}
	}
	return out
}

// WithoutExtTransport is env with the entry `ext` taken out of an inherited
// GIT_ALLOW_PROTOCOL. Git reads that list in place of the `protocol.*.allow`
// configuration, so an `ext` entry there would reopen the transport the overrides
// close. Every other entry stays, in order, and a list that held only `ext` becomes
// empty, which allows nothing: the user's restriction is never widened. The name is
// matched as the pathspec variables are.
func WithoutExtTransport(env []string, goos string) []string {
	fold := goos == "windows"
	out := make([]string, 0, len(env))
	for _, kv := range env {
		name, value, ok := strings.Cut(kv, "=")
		matched := name
		if fold {
			matched = strings.ToUpper(name)
		}
		if ok && matched == "GIT_ALLOW_PROTOCOL" {
			entries := strings.Split(value, ":")
			kept := make([]string, 0, len(entries))
			for _, entry := range entries {
				if entry != "ext" {
					kept = append(kept, entry)
				}
			}
			kv = name + "=" + strings.Join(kept, ":")
		}
		out = append(out, kv)
	}
	return out
}

// mountsKeptGitEnv holds the inherited names that begin GIT_ and still reach the git
// processes the resolver starts. None of them says where a repository, an object store, a
// ref store, an index or a work tree is.
var mountsKeptGitEnv = map[string]bool{
	// The bounds of git's upward search for a repository.
	"GIT_CEILING_DIRECTORIES":         true,
	"GIT_DISCOVERY_ACROSS_FILESYSTEM": true,
	// Where git's own programs are installed.
	"GIT_EXEC_PATH": true,
	// The program fetch runs in place of ssh, and how its arguments are spelled.
	"GIT_SSH":         true,
	"GIT_SSH_COMMAND": true,
	"GIT_SSH_VARIANT": true,
	// The program git asks for a password.
	"GIT_ASKPASS": true,
	// The proxy for the git protocol.
	"GIT_PROXY_COMMAND": true,
	// Which protocols may be used: each can only refuse a transport.
	"GIT_ALLOW_PROTOCOL":     true,
	"GIT_PROTOCOL_FROM_USER": true,
	// TLS to the server.
	"GIT_SSL_NO_VERIFY":               true,
	"GIT_SSL_CAINFO":                  true,
	"GIT_SSL_CAPATH":                  true,
	"GIT_SSL_CERT":                    true,
	"GIT_SSL_KEY":                     true,
	"GIT_SSL_CERT_PASSWORD_PROTECTED": true,
	"GIT_SSL_CERT_TYPE":               true,
	"GIT_SSL_KEY_TYPE":                true,
	"GIT_SSL_VERSION":                 true,
	"GIT_SSL_CIPHER_LIST":             true,
	// An HTTPS proxy.
	"GIT_HTTP_PROXY_AUTHMETHOD":             true,
	"GIT_PROXY_SSL_CAINFO":                  true,
	"GIT_PROXY_SSL_CERT":                    true,
	"GIT_PROXY_SSL_KEY":                     true,
	"GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED": true,
	// HTTP behaviour.
	"GIT_HTTP_USER_AGENT":         true,
	"GIT_HTTP_LOW_SPEED_LIMIT":    true,
	"GIT_HTTP_LOW_SPEED_TIME":     true,
	"GIT_HTTP_MAX_REQUESTS":       true,
	"GIT_HTTP_KEEPALIVE_IDLE":     true,
	"GIT_HTTP_KEEPALIVE_INTERVAL": true,
	"GIT_HTTP_KEEPALIVE_COUNT":    true,
	"GIT_HTTP_RETRY_AFTER":        true,
	"GIT_HTTP_MAX_RETRIES":        true,
	"GIT_HTTP_MAX_RETRY_TIME":     true,
	"GIT_CURL_FTP_NO_EPSV":        true,
	// Where the user's git configuration comes from, with the numbered pairs below.
	"GIT_CONFIG_GLOBAL":   true,
	"GIT_CONFIG_SYSTEM":   true,
	"GIT_CONFIG_NOSYSTEM": true,
	"GIT_CONFIG_COUNT":    true,
	// Git's switch that makes every repository look owned by another user: it can only make
	// git refuse a repository.
	"GIT_TEST_ASSUME_DIFFERENT_OWNER": true,
}

// mountsKeptGitEnvIndexed matches the numbered configuration pairs GIT_CONFIG_COUNT counts.
var mountsKeptGitEnvIndexed = regexp.MustCompile(`^GIT_CONFIG_(KEY|VALUE)_[0-9]+$`)

// inheritedEnvForGit is the inherited part of a resolver git process's environment:
// environ without the names that begin GIT_, except the kept ones. Every command here
// names the repository it acts on, but git reads the repository, its object store, its
// ref store, its index and its work tree from the environment before it looks at -C, and
// the names that can do that grow with git, so the list is of what is kept: the bounds of
// git's search, the place of git's own programs, the variables git documents for its
// transport settings, since --fetch is where the resolver reaches a remote, the sources of
// the user's git configuration, and one switch that can only make git refuse a repository.
// Every name that does not begin GIT_ passes with its own spelling and value. An entry's
// name is the text before its first "=" that is not its first character, so Windows' own
// "=C:=..." entries pass as given.
//
// Windows looks a name up without regard to case, so there a kept name is handed on once,
// spelled in upper case, with the value lookup returns for that name: git and every reader
// of the environment in this process see one value. Elsewhere lookup is not called.
// Computed at each call, since the environment can change between calls; environ is not
// changed.
func inheritedEnvForGit(environ []string, lookup func(string) (string, bool), windows bool) []string {
	out := make([]string, 0, len(environ))
	emitted := map[string]bool{}
	for _, kv := range environ {
		if kv == "" {
			continue
		}
		name := kv
		if i := strings.IndexByte(kv[1:], '='); i >= 0 {
			name = kv[:i+1]
		}
		if windows {
			name = strings.Map(func(r rune) rune {
				if r >= 'a' && r <= 'z' {
					return r - 'a' + 'A'
				}
				return r
			}, name)
		}
		switch {
		case !strings.HasPrefix(name, "GIT_"):
			out = append(out, kv)
		case !mountsKeptGitEnv[name] && !mountsKeptGitEnvIndexed.MatchString(name):
		case !windows:
			out = append(out, kv)
		case !emitted[name]:
			emitted[name] = true
			if value, ok := lookup(name); ok {
				out = append(out, name+"="+value)
			}
		}
	}
	return out
}

// RunGit runs git with a fixed, non-interactive environment; argv-array only,
// never a shell. cwd "" runs in the current directory. Callers that legitimately
// read more (the tree listing, a blob) pass their own cap.
func RunGit(args []string, cwd string) GitResult {
	return runGitLimited(args, cwd, DefaultMaxBuffer)
}

// runGitLimited is RunGit with a stdout byte cap (0 = uncapped). Exceeding it is
// an operational failure with Overflowed set, never a truncated success.
func runGitLimited(args []string, cwd string, maxBuffer int64) GitResult {
	argv := append(append([]string{"--no-replace-objects"}, gitOverrides...), args...)
	cmd := exec.Command("git", argv...)
	cmd.Dir = cwd
	cmd.Env = append(WithoutExtTransport(WithoutPathspecVariables(inheritedEnvForGit(os.Environ(), os.LookupEnv, runtime.GOOS == "windows"), runtime.GOOS), runtime.GOOS),
		"LC_ALL=C",
		"GIT_PAGER=cat",
		"GIT_TERMINAL_PROMPT=0",
		"GIT_OPTIONAL_LOCKS=0",
		// A promisor clone used as a hint or submodule would otherwise reach the
		// network from commands documented as offline.
		"GIT_NO_LAZY_FETCH=1",
	)
	stdout := &cappedBuffer{limit: maxBuffer}
	var stderr bytes.Buffer
	cmd.Stdout = stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil && stdout.overflowed {
		return GitResult{OK: false, Stdout: []byte{}, Code: -1, Error: "git output exceeded the byte cap", Overflowed: true}
	}
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		if msg == "" {
			msg = "git failed"
		}
		code := -1
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		}
		return GitResult{OK: false, Stdout: []byte{}, Code: code, Error: msg, Overflowed: stdout.overflowed, Missing: errors.Is(err, exec.ErrNotFound)}
	}
	return GitResult{OK: true, Stdout: stdout.buf.Bytes(), Code: 0}
}

func isGitRepo(dir string) bool {
	if !fsx.IsDir(dir) {
		return false
	}
	return RunGit([]string{"-C", dir, "rev-parse", "--git-dir"}, "").OK
}

// GitRepoArgs is the leading arguments of a git command on repo, a new slice each call.
// With safe.bareRepository set to explicit, git refuses a bare repository it finds by
// searching from a directory, and the managed store is one. The resolver made the store
// and owns it, so its own commands on the store lift that policy for themselves alone;
// every other repository, a hint's and the one that holds the context layer included,
// keeps git's policy.
func GitRepoArgs(repo string, managedStore bool) []string {
	if managedStore {
		return []string{"-C", repo, "-c", "safe.bareRepository=all"}
	}
	return []string{"-C", repo}
}

// gitAnswer is git's output as the bytes it printed, less one trailing line feed and a
// carriage return directly before it. Nothing else is removed: a path git prints may
// begin or end with a space, and an inherited GIT_DIR is printed as given.
func gitAnswer(out []byte) string {
	text := string(out)
	if strings.HasSuffix(text, "\n") {
		text = text[:len(text)-1]
		if strings.HasSuffix(text, "\r") {
			text = text[:len(text)-1]
		}
	}
	return text
}

// isStoreRepo is true when dir is a repository of its own. Git searches upward, so for
// a store directory that is not a repository it answers with the repository whose work
// tree the store sits in, and every `git -C <store>` after that would read and write
// there. Only git's `.` says the search ended at the store. That question lifts git's
// bare-repository policy, and lifted from a directory that is not a repository, the
// search would be answered by a bare repository around it. So git is first asked,
// without opening any repository, whether this directory is one.
func isStoreRepo(dir string) bool {
	if !fsx.IsDir(dir) {
		return false
	}
	shape := RunGit([]string{"-C", dir, "rev-parse", "--resolve-git-dir", "."}, "")
	if !shape.OK || gitAnswer(shape.Stdout) != "." {
		return false
	}
	r := RunGit(append(GitRepoArgs(dir, true), "rev-parse", "--git-dir"), "")
	return r.OK && gitAnswer(r.Stdout) == "."
}

// ensureStoreRepo makes the store a repository of its own when it is not one, and says
// whether it now is. The init is trusted only by a second test: `git init` exits 0 on a
// directory it could not make a repository, and with a GIT_DIR in the environment the
// commands that follow would act on another repository.
func ensureStoreRepo(store string) bool {
	if isStoreRepo(store) {
		return true
	}
	if !RunGit([]string{"init", "--bare", "-q", store}, "").OK {
		return false
	}
	return isStoreRepo(store)
}

// commonGitDir is git's common directory for dir as an absolute path, or false when git
// gives none. A git before 2.31 does not know --path-format, prints it back and exits 0,
// so only one line that is an absolute path counts as an answer.
func commonGitDir(dir string) (string, bool) {
	r := RunGit([]string{"-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"}, "")
	if !r.OK {
		return "", false
	}
	answer := gitAnswer(r.Stdout)
	if answer == "" || strings.Contains(answer, "\n") || !filepath.IsAbs(answer) {
		return "", false
	}
	return answer, true
}

// isOwnWorkTree is true when a submodule path is a repository of its own, apart from the
// one that holds the context layer. A submodule that is not initialized is an empty
// directory, which git answers for with the repository around it. Git answers for the
// context layer's own repository, and for a worktree of it, exactly as for a submodule,
// so the common directories git gives are compared. Where git gives the root none, a
// ceiling in the environment may be what hides the root's repository, so no path counts
// then.
func isOwnWorkTree(dir, root string) bool {
	if !fsx.IsDir(dir) {
		return false
	}
	top := RunGit([]string{"-C", dir, "rev-parse", "--is-inside-work-tree", "--show-prefix"}, "")
	if !top.OK {
		return false
	}
	// Git ends each line with a line feed, and only a carriage return directly before one
	// is part of that ending, so the raw text is two lines and nothing after the last.
	parts := strings.Split(string(top.Stdout), "\n")
	if len(parts) != 3 || parts[2] != "" {
		return false
	}
	if strings.TrimSuffix(parts[0], "\r") != "true" || strings.TrimSuffix(parts[1], "\r") != "" {
		return false
	}
	own, ok := commonGitDir(dir)
	if !ok {
		return false
	}
	layers, ok := commonGitDir(root)
	if !ok {
		return os.Getenv("GIT_CEILING_DIRECTORIES") == ""
	}
	return own != layers
}

func hasCommit(repo, pin string, managedStore bool) bool {
	return RunGit(append(GitRepoArgs(repo, managedStore), "cat-file", "-e", pin+"^{commit}"), "").OK
}

// revOid resolves a revision to a commit id in repo; "" when it does not resolve.
func revOid(repo, rev string, managedStore bool) string {
	r := RunGit(append(GitRepoArgs(repo, managedStore), "rev-parse", "--verify", "--quiet", rev+"^{commit}"), "")
	if !r.OK {
		return ""
	}
	return strings.TrimSpace(string(r.Stdout))
}

// refOid is the raw object a ref points at, unpeeled; "" when the ref does not exist.
func refOid(repo, ref string, managedStore bool) string {
	r := RunGit(append(GitRepoArgs(repo, managedStore), "rev-parse", "--verify", "--quiet", ref), "")
	if !r.OK {
		return ""
	}
	return strings.TrimSpace(string(r.Stdout))
}

// storeDir is the resolver-managed bare store for a source identity.
func storeDir(root, sourceIdentity string) string {
	return filepath.Join(MountsDir(root), "store", Sha256Hex(sourceIdentity))
}

// storeLocation is the managed store's location by the walk from the root, and false
// when the walk refuses it. Every read of the store and every git command run in it
// takes this location: a link at `.leji` or below it would otherwise carry them out of
// the repository.
func storeLocation(root, sourceIdentity string) (string, bool) {
	return fsx.ResolvedUnderRoot(root, storeDir(root, sourceIdentity))
}

// Control characters, space, and the glob and revision metacharacters git forbids.
var refMetaRe = regexp.MustCompile(`[\x00-\x20\x7F~^:?*\[\\]`)

// ValidTrackingRef accepts a fully qualified branch or tag that `git
// check-ref-format` would accept: no control characters, whitespace, glob or
// revision metacharacters, no `..`, `@{`, empty or dot-leading component,
// `.lock` suffix, or trailing `/` or `.`.
func ValidTrackingRef(ref string) bool {
	if !strings.HasPrefix(ref, "refs/heads/") && !strings.HasPrefix(ref, "refs/tags/") {
		return false
	}
	if refMetaRe.MatchString(ref) {
		return false
	}
	if strings.Contains(ref, "..") || strings.Contains(ref, "@{") {
		return false
	}
	if strings.HasSuffix(ref, "/") || strings.HasSuffix(ref, ".") {
		return false
	}
	components := strings.Split(ref, "/")
	if len(components) < 3 {
		return false
	}
	for _, c := range components {
		if c == "" || strings.HasPrefix(c, ".") || strings.HasSuffix(c, ".lock") {
			return false
		}
	}
	return true
}

// WitnessRefFor is the managed witness ref for a source and its tracking ref:
// refs/leji-witness/v1/<sha256(identity)>/<sha256(trackingRef)>. Both components
// are fixed-length lowercase hex, so no declaration can outgrow a filesystem's
// per-component limit and no case-insensitive filesystem folds two onto one.
func WitnessRefFor(sourceIdentity, trackingRef string) string {
	return WitnessRefNamespace + "/v1/" + Sha256Hex(sourceIdentity) + "/" + Sha256Hex(trackingRef)
}

// PinRefFor is the ref that retains a pin in the managed store:
// refs/leji-pin/v1/<source-key>/<oid>. A fetch leaves the pin reachable only
// through FETCH_HEAD, which the witness fetch then overwrites: without this ref,
// git maintenance may prune the version of record.
func PinRefFor(sourceIdentity, pinOid string) string {
	return PinRefNamespace + "/v1/" + Sha256Hex(sourceIdentity) + "/" + pinOid
}

var submoduleSectionRe = regexp.MustCompile(`^\s*\[submodule\s+"(.+)"\]\s*$`)
var submodulePathRe = regexp.MustCompile(`^\s*path\s*=\s*(.+?)\s*$`)
var submoduleURLRe = regexp.MustCompile(`^\s*url\s*=\s*(.+?)\s*$`)

// submoduleCandidates discovers host submodules whose .gitmodules URL normalizes
// to the identity.
func submoduleCandidates(root, sourceIdentity string) []string {
	raw, ok := fsx.ReadTextWithin(root, filepath.Join(root, ".gitmodules"))
	if !ok {
		return nil
	}
	var out []string
	currentPath := ""
	hasPath := false
	for _, line := range strings.Split(raw, "\n") {
		if submoduleSectionRe.MatchString(line) {
			currentPath = ""
			hasPath = false
		}
		if pm := submodulePathRe.FindStringSubmatch(line); pm != nil {
			currentPath = pm[1]
			hasPath = true
		}
		if um := submoduleURLRe.FindStringSubmatch(line); um != nil && hasPath {
			if ident, ok := NormalizeSource(um[1]); ok && ident == sourceIdentity {
				out = append(out, filepath.Join(root, currentPath))
			}
		}
	}
	// Each path is walked from the root, and git runs on the location: a submodule path
	// that leads out of the root is no candidate.
	var repos []string
	for _, p := range out {
		if loc, ok := fsx.ResolvedUnderRoot(root, p); ok && isOwnWorkTree(loc, root) {
			repos = append(repos, loc)
		}
	}
	return repos
}

// ObjectSource is the resolved object store for a pin: Repo "" = none found,
// Kind one of hint|store|submodule ("" = none).
type ObjectSource struct {
	Repo      string
	Kind      string
	Ambiguous bool
}

// ObjectSourceCandidates lists every object source holding the pin, in the
// deterministic offline precedence: explicit hint, then the resolver-managed
// store, then a unique matching submodule. Ambiguous submodule matches are
// reported, never ordered around: the flag is about the submodules alone, because
// a caller that walks past the other candidates ends up with repositories it never
// consulted either way. Callers needing a second operand (a witness ref) walk the
// list; callers needing only the pin take the first. tracked is the guard's answer
// when the caller already asked.
func ObjectSourceCandidates(root string, mount MountDecl, sourceIdentity string, tracked ...bool) (candidates []ObjectSource, ambiguous bool) {
	hints := ReadHints(root)
	if hint := hints[mount.Name]; hint != "" {
		abs := hint
		if !filepath.IsAbs(hint) {
			abs = filepath.Join(root, hint)
		}
		if isGitRepo(abs) && hasCommit(abs, mount.Pin, false) {
			candidates = append(candidates, ObjectSource{Repo: abs, Kind: "hint"})
		}
	}
	if !mountsTracked(root, tracked...) {
		if store, ok := storeLocation(root, sourceIdentity); ok && isStoreRepo(store) && hasCommit(store, mount.Pin, true) {
			candidates = append(candidates, ObjectSource{Repo: store, Kind: "store"})
		}
	}
	subs := submoduleCandidates(root, sourceIdentity)
	if len(subs) == 1 && hasCommit(subs[0], mount.Pin, false) {
		candidates = append(candidates, ObjectSource{Repo: subs[0], Kind: "submodule"})
	}
	return candidates, len(subs) > 1
}

// FindObjectSource is the first object source holding the pin: what hydration
// projects from.
func FindObjectSource(root string, mount MountDecl, sourceIdentity string, tracked ...bool) ObjectSource {
	candidates, ambiguous := ObjectSourceCandidates(root, mount, sourceIdentity, tracked...)
	if len(candidates) > 0 {
		return candidates[0]
	}
	return ObjectSource{Ambiguous: ambiguous}
}

// retentionInjectedFailure is test-only fault injection for RetainPinInStore: with
// LEJI_TEST_FAIL_PIN_REF set to a commit id, retaining exactly that commit fails at
// the ref. It exists because the TARGET-retention refusal has no other reachable
// path: by the time the target is retained, the comparison repository IS the
// managed store and already holds the commit, so the fetch never runs and only the
// ref update can fail.
func retentionInjectedFailure(oid string) bool {
	return os.Getenv("LEJI_TEST_FAIL_PIN_REF") == oid
}

// RetainPinInStore establishes the managed store and retains ONE commit in it:
// fetch the object by id from the declared source when the store does not already
// hold it, then keep it reachable under `refs/leji-pin/v1/`. Nothing here refreshes
// a witness, so a caller that needs more than one commit retained pays exactly one
// round trip per commit and no extra observation of a moving ref.
//
// The declared pin and an explicitly named target are both retained through this,
// so the version of record and the version being moved to are equally safe from git
// maintenance. repo "" means failure, with errMsg saying why (stable, Leji-authored
// text: git stderr never reaches output).
func RetainPinInStore(root string, mount MountDecl, sourceIdentity, oid string, ignoreContext ...*lejiignore.Context) (repo string, errMsg string, err error) {
	failed := func(msg string) (string, string, error) {
		return "", msg, nil
	}
	// The locator becomes argv here: anything option-shaped is refused, never passed.
	if strings.HasPrefix(mount.Source, "-") {
		return failed(`the source locator may not begin with "-"`)
	}
	if mountsTracked(root) {
		return failed("the managed store could not be initialized")
	}
	store, ok, err := establishMountsDir(root, storeDir(root, sourceIdentity), lejiignore.From(ignoreContext...))
	if err != nil {
		return "", "", err
	}
	if !ok {
		return failed("the managed store could not be initialized")
	}
	if !ensureStoreRepo(store) {
		return failed("the managed store could not be initialized")
	}
	// A commit id is immutable: a store that already holds it needs no round trip.
	// The id is resolved directly, never read back out of FETCH_HEAD, so the fetch
	// has no reason to write one and races with a concurrent fetch.
	if !hasCommit(store, oid, true) {
		fetch := RunGit(append(GitRepoArgs(store, true),
			"-c", "fetch.recurseSubmodules=no",
			"fetch", "-q", "--no-write-fetch-head",
			mount.Source, oid,
		), "")
		if !fetch.OK {
			return failed("the pin could not be fetched from the source")
		}
	}
	// Retain it by a ref of our own: without it, git maintenance may prune the
	// version of record.
	pinOid := revOid(store, oid, true)
	if pinOid == "" {
		return failed("fetched, but the pin is not reachable")
	}
	if retentionInjectedFailure(pinOid) ||
		!RunGit(append(GitRepoArgs(store, true), "update-ref", PinRefFor(sourceIdentity, pinOid), pinOid), "").OK {
		return failed("the pin could not be retained by a ref in the managed store")
	}
	return store, "", nil
}

// FetchIntoStore fetches the pin and refreshes the managed witness ref in the
// store. `status` never fetches, so a mount whose pin a hint already resolves
// still needs its store populated here. repo "" means failure, with errMsg
// saying why (stable, Leji-authored text: git stderr never reaches output).
// witnessErrMsg carries the witness reason beside the flag, never in errMsg: that
// one is the store's own failure, and a mount whose store WAS established must not
// start reporting the witness reason as the reason nothing holds its pin.
func FetchIntoStore(root string, mount MountDecl, sourceIdentity string, ignoreContext ...*lejiignore.Context) (repo string, witnessRefreshFailed bool, errMsg, witnessErrMsg string, err error) {
	store, errMsg, err := RetainPinInStore(root, mount, sourceIdentity, mount.Pin, lejiignore.From(ignoreContext...))
	if err != nil || store == "" {
		return "", false, errMsg, "", err
	}
	// The witness refresh is the second half of what `--fetch` was asked to do, so a
	// run that attempts it and does not publish says so on its own terms. Reported
	// only when it was actually attempted: a run that never got this far has already
	// reported the fetch failure that stopped it.
	if mount.TrackingRef != "" && ValidTrackingRef(mount.TrackingRef) {
		if ok, reason := RefreshWitness(store, mount, sourceIdentity); !ok {
			return store, true, "", reason, nil
		}
	}
	return store, false, "", "", nil
}

// RefreshWitness refreshes the managed witness ref: fetch the tracking ref to a
// unique temporary ref, publish it onto the canonical witness with git's own
// compare-and-swap, then drop the temporary. Forced (`+`), so the witness follows
// a non-fast-forward upstream move. No lock: git's ref update is atomic, a lost
// swap means another writer published first (a valid outcome), and a failure
// leaves the previous witness in place.
//
// A refusal names which half did not happen, in stable Leji-authored text: the
// caller reports the witness act, and the act alone says nothing about why.
func RefreshWitness(store string, mount MountDecl, sourceIdentity string) (ok bool, errMsg string) {
	witnessRef := WitnessRefFor(sourceIdentity, mount.TrackingRef)
	tempRef := fmt.Sprintf("%s/tmp/%d-%s", WitnessRefNamespace, os.Getpid(), randomHex(8))
	spec := "+" + mount.TrackingRef + ":" + tempRef
	// `--no-write-fetch-head` for the same reason retention passes it: the ref this
	// fetch cares about is the temporary one in the refspec, and a FETCH_HEAD left
	// behind is a per-run path recorded inside the managed store.
	fetch := RunGit(append(GitRepoArgs(store, true),
		"-c", "fetch.recurseSubmodules=no",
		"fetch", "-q", "--no-write-fetch-head",
		mount.Source, spec,
	), "")
	tip := ""
	if fetch.OK {
		tip = refOid(store, tempRef, true)
	}
	// An empty <oldvalue> is git's "must not exist yet".
	expected := refOid(store, witnessRef, true)
	published := false
	if tip != "" {
		if RunGit(append(GitRepoArgs(store, true), "update-ref", witnessRef, tip, expected), "").OK {
			published = true
		} else {
			// A lost compare-and-swap is only a confirmed mismatch on <oldvalue>: another
			// writer published while we fetched, which is a valid outcome. Permission,
			// malformed-ref, lock and disk failures are not lost races, so the ref itself
			// decides: a valid witness present means someone published, anything else is
			// an operational failure that must not read as success.
			published = refOid(store, witnessRef, true) != "" && refOid(store, witnessRef, true) != expected
		}
	}
	// Cleanup is not part of the outcome: the canonical ref has already moved, and a
	// surviving temporary is inert (nothing reads the tmp namespace as a witness).
	RunGit(append(GitRepoArgs(store, true), "update-ref", "-d", tempRef), "")
	if published {
		return true, ""
	}
	// Two failure classes, and no third: the tracking ref never arrived, or it
	// arrived and the canonical ref would not take it.
	if tip == "" {
		return false, "the tracking ref could not be fetched from the source"
	}
	return false, "the witness ref could not be published"
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		// Uniqueness only scopes a temporary ref; the clock is a sufficient fallback.
		return strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(b)
}

type treeEntry struct {
	mode    string
	typ     string
	oid     string
	relPath string
}

// decodeUTF8Replacing decodes bytes as UTF-8, substituting U+FFFD per invalid
// byte, mirroring Node's Buffer#toString('utf8') closely enough for messages.
func decodeUTF8Replacing(b []byte) string {
	var sb strings.Builder
	for len(b) > 0 {
		r, size := utf8.DecodeRune(b)
		if r == utf8.RuneError && size == 1 {
			sb.WriteRune(utf8.RuneError)
		} else {
			sb.WriteRune(r)
		}
		b = b[size:]
	}
	return sb.String()
}

// listTree enumerates every entry in the pinned tree once, so selection can
// happen in-process.
//
// Deliberately no pathspec: a declared path is a *name*, and git would read it as
// a glob, so a governed file called `a[b].md` selects `ab.md` and reports itself
// missing. One argv per indexed path also reaches ARG_MAX long before the
// file-count limit does. Both hazards are structural, and both disappear when the
// only thing git is asked for is the tree.
//
// Because the enumeration is the whole repository, nothing here may fail on an
// entry the projection does not select. A path with no UTF-8 form is therefore
// routed by selectsRawPath before it is judged: inside the projection it is the
// safety failure it has always been, outside it is another repository's business.
func listTree(repo, pin string, selectsRawPath func([]byte) bool, managedStore bool) ([]treeEntry, string, string) {
	args := append(GitRepoArgs(repo, managedStore), "ls-tree", "-r", "-z", "--full-tree", pin)
	r := runGitLimited(args, "", MaxTreeListingBytes)
	if !r.OK {
		// Transport, not content: the listing did not fit, so nothing can be said
		// about the projection either way.
		if r.Overflowed {
			return nil, "the pinned tree listing exceeds the transport limit", KindSafety
		}
		return nil, "the pinned tree could not be listed", KindSafety
	}
	var entries []treeEntry
	for _, chunk := range bytes.Split(r.Stdout, []byte{0}) {
		if len(chunk) == 0 {
			continue
		}
		tab := bytes.IndexByte(chunk, '\t')
		if tab < 0 {
			continue
		}
		fields := strings.Split(string(chunk[:tab]), " ")
		if len(fields) < 3 {
			continue
		}
		rawPath := chunk[tab+1:]
		if !utf8.Valid(rawPath) {
			// The routing decision needs no decode: the selections compare as bytes.
			if !selectsRawPath(rawPath) {
				continue
			}
			return nil, "non-UTF-8 path in the pinned tree: " + decodeUTF8Replacing(rawPath), KindSafety
		}
		entries = append(entries, treeEntry{mode: fields[0], typ: fields[1], oid: fields[2], relPath: string(rawPath)})
	}
	return entries, "", ""
}

func catBlob(repo, oid string, managedStore bool) ([]byte, bool) {
	r := runGitLimited(append(GitRepoArgs(repo, managedStore), "cat-file", "blob", oid), "", MaxProjectionBytes)
	if !r.OK {
		return nil, false
	}
	return r.Stdout, true
}

func containedRelPath(p string) bool {
	// len is UTF-8 bytes, which is the unit the limit is declared in and the only one
	// the three SDKs can agree on: the Node reference measured UTF-16 code units and
	// Python code points, so one constant was three different thresholds and a path of
	// astral characters crossed them at three different lengths. Never utf8.RuneCount.
	if p == "" || len(p) > MaxProjectionPath {
		return false
	}
	if strings.HasPrefix(p, "/") || strings.Contains(p, "\\") {
		return false
	}
	for _, s := range strings.Split(p, "/") {
		if s == "" || s == "." || s == ".." {
			return false
		}
	}
	return true
}

// declaredFile normalizes a manifest-declared file path ("./docs/x.md") for use as
// a selection; ok is false for an uncontained path.
func declaredFile(p string) (string, bool) {
	s := strings.TrimSpace(p)
	s = strings.TrimPrefix(s, "./")
	if !containedRelPath(s) {
		return "", false
	}
	return s, true
}

// stripTrailingSlashes removes every trailing "/". A resolved symlink target names
// an entry, and an entry's name never ends in a separator; the three runtimes' path
// normalizers disagree about whether one survives.
func stripTrailingSlashes(p string) string {
	for len(p) > 1 && strings.HasSuffix(p, "/") {
		p = p[:len(p)-1]
	}
	return p
}

// joinPosix joins a possibly-empty prefix ("" means repository root) with a name.
func joinPosix(prefix, name string) string {
	if prefix == "" {
		return name
	}
	return prefix + "/" + name
}

// jsonObjectKeyOrder is the authored key order of the object at the given
// top-level key in raw JSON text, or nil when there is no such object.
//
// Go's encoding/json decodes an object into a map, which has no order, and the
// Node reference walks the document's own order. Sorting instead is not a
// deterministic stand-in for it, it is a different traversal, and the difference is
// observable: it decides which declaring artifact a shared missing path is
// attributed to, and, when a sibling carries both a safety-class and an
// availability-class defect, which one is reached first, so the same pinned tree
// exited 1 under Go and 0 under Node and Python. Duplicate keys keep their first
// position, which is where JSON.parse and json.Unmarshal (last value wins) also
// leave them.
func jsonObjectKeyOrder(raw []byte, topLevelKey string) []string {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil
	}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return nil
		}
		if key, _ := keyTok.(string); key != topLevelKey {
			if err := skipJSONValue(dec); err != nil {
				return nil
			}
			continue
		}
		if t, err := dec.Token(); err != nil || t != json.Delim('{') {
			return nil
		}
		var keys []string
		seen := map[string]bool{}
		for dec.More() {
			kt, err := dec.Token()
			if err != nil {
				return nil
			}
			k, _ := kt.(string)
			if !seen[k] {
				seen[k] = true
				keys = append(keys, k)
			}
			if err := skipJSONValue(dec); err != nil {
				return nil
			}
		}
		return keys
	}
	return nil
}

// skipJSONValue consumes exactly one complete JSON value from dec.
func skipJSONValue(dec *json.Decoder) error {
	t, err := dec.Token()
	if err != nil {
		return err
	}
	if t != json.Delim('{') && t != json.Delim('[') {
		return nil
	}
	for depth := 1; depth > 0; {
		t, err := dec.Token()
		if err != nil {
			return err
		}
		switch t {
		case json.Delim('{'), json.Delim('['):
			depth++
		case json.Delim('}'), json.Delim(']'):
			depth--
		}
	}
	return nil
}

// declaredDir normalizes a manifest-declared directory path ("docs/", "./docs")
// to a prefix; ok is false for an uncontained path.
func declaredDir(p string) (string, bool) {
	s := strings.TrimSpace(p)
	s = strings.TrimPrefix(s, "./")
	for strings.HasSuffix(s, "/") {
		s = s[:len(s)-1]
	}
	if s == "" || s == "." {
		return "", true
	}
	if !containedRelPath(s) {
		return "", false
	}
	return s, true
}

// Gitlink is a recorded (never materialized) submodule entry in the pinned tree.
type Gitlink struct {
	Path string
	Oid  string
}

// ProjectionResult mirrors the TS ProjectionResult. Kind is set with Error, never
// without it.
type ProjectionResult struct {
	OK          bool
	Error       string
	Kind        string
	Commit      string
	Tree        string
	Files       int
	Bytes       int64
	Gitlinks    []Gitlink
	SiblingName *string
}

type writeEntry struct {
	relPath string
	oid     string
	mode    os.FileMode
}

type symlinkEntry struct {
	relPath string
	target  string
}

// closureResult is the computed projection closure, or a tagged failure. Kind is
// set with Error, never without it.
type closureResult struct {
	OK          bool
	Error       string
	Kind        string
	Commit      string
	Tree        string
	SiblingName *string
	// Prefixes are the directory prefixes ("." = whole tree): the symlink-containment set.
	Prefixes []string
	// Writes are the blob entries to materialize, deduplicated, path-validated.
	Writes   []writeEntry
	Symlinks []symlinkEntry
	Gitlinks []Gitlink
}

// computeClosure computes the layer-projection closure at a pinned commit: the
// deduplicated union of the root manifest, the rootPath tree, the boot profile,
// the machine artifacts when present, the profiles/decisions trees when present,
// every bound agent profile, every category index, and every governed path in the
// pinned generated index. The sibling's own manifest at the pin defines the
// projection; the host never curates it.
//
// The failure boundary: a referenced or schema-required file absent from the
// pinned tree fails the closure with a code naming the declaring artifact and the
// missing path; an absent directory or an absent defaulted machine artifact
// contributes nothing (git cannot represent an empty directory; a core layer has
// no index). Everything runs against the object store only: no working tree, no
// network.
//
// Every failure is tagged with its class where it is created, so the caller decides
// unavailability from provenance rather than from the sentence it is about to print.
func computeClosure(repo, pin string, managedStore bool) closureResult {
	unavailable := func(msg string) closureResult { return closureResult{Error: msg, Kind: KindUnavailable} }
	unsafe := func(msg string) closureResult { return closureResult{Error: msg, Kind: KindSafety} }

	commitR := RunGit(append(GitRepoArgs(repo, managedStore), "rev-parse", pin+"^{commit}"), "")
	if !commitR.OK {
		return unavailable("pin does not resolve to a commit")
	}
	commit := strings.TrimSpace(string(commitR.Stdout))
	treeR := RunGit(append(GitRepoArgs(repo, managedStore), "rev-parse", pin+"^{tree}"), "")
	tree := ""
	if treeR.OK {
		tree = strings.TrimSpace(string(treeR.Stdout))
	}

	manifestRaw := RunGit(append(GitRepoArgs(repo, managedStore), "cat-file", "blob", commit+":leji.json"), "")
	if !manifestRaw.OK {
		return unavailable("the pinned tree has no leji.json at its root")
	}
	var parsedManifest any
	if err := json.Unmarshal(manifestRaw.Stdout, &parsedManifest); err != nil {
		return unavailable("the pinned leji.json is not valid JSON")
	}
	// The members a parser keeps, which are the ones the decode above holds: the
	// scalar gate and the key orders below read this text, never a member that a
	// later one of the same name replaced.
	keptManifest := []byte(manifest.LastMemberText(string(manifestRaw.Stdout)))
	// A sibling manifest is untrusted input like any other: its strings reach hashing,
	// sorting and path construction, so they clear the same scalar gate as the host's.
	// The gate runs before the shape guard, so a malformed string is reported as the
	// safety failure it is whatever shape carried it.
	if !manifest.AllStringsScalar(keptManifest) {
		return unsafe("the pinned leji.json contains a malformed string")
	}
	sibling, isObject := parsedManifest.(map[string]any)
	if !isObject {
		return unavailable("the pinned leji.json is not an object")
	}
	// A mapping, which is all the guard proves: every field below is still checked
	// for its own type before it is used.
	rootPath, isString := sibling["rootPath"].(string)
	if !isString {
		return unavailable("the pinned leji.json declares no rootPath")
	}
	rootPrefix, contained := declaredDir(rootPath)
	if !contained {
		return unsafe("uncontained rootPath: " + rootPath)
	}

	// Every mapping the closure is about to walk, checked once here rather than at
	// each property access. Absent is normal and contributes nothing; present but
	// not a mapping is an ordinary sibling-shape defect, so it is unavailability.
	var machine map[string]any
	if raw, present := sibling["machine"]; present {
		obj, ok := raw.(map[string]any)
		if !ok {
			return unavailable("the pinned leji.json has no machine object")
		}
		machine = obj
	}
	// One level down, because the declared type is a claim about the host's own
	// manifest and says nothing about pinned bytes. A present non-string here either
	// fails in the path helpers or reads as absent and silently defaults, and a
	// default is not what the sibling declared. Absent is normal.
	for _, field := range []string{"indexPath", "changelogPath", "agentProfilesPath", "decisionRecordsPath"} {
		declared, present := machine[field]
		if !present {
			continue
		}
		if _, ok := declared.(string); !ok {
			return unavailable("the pinned leji.json machine." + field + " is not a string")
		}
	}
	var categories map[string]any
	if raw, present := sibling["categories"]; present {
		obj, ok := raw.(map[string]any)
		if !ok {
			return unavailable("the pinned leji.json has no categories object")
		}
		categories = obj
	}
	var agents map[string]any
	if raw, present := sibling["agents"]; present {
		obj, ok := raw.(map[string]any)
		if !ok {
			return unavailable("the pinned leji.json has no agents object")
		}
		agents = obj
	}

	// Directory selections. Absence contributes nothing: a selection matching no
	// entry is an empty contribution, never a failure.
	var prefixes []string
	prefixSeen := map[string]bool{}
	addPrefix := func(p string) {
		if !prefixSeen[p] {
			prefixSeen[p] = true
			prefixes = append(prefixes, p)
		}
	}
	if rootPrefix == "" {
		addPrefix(".")
	} else {
		addPrefix(rootPrefix)
	}
	for _, what := range []string{"agentProfilesPath", "decisionRecordsPath"} {
		raw, ok := machine[what].(string)
		if !ok {
			continue
		}
		d, contained := declaredDir(raw)
		if !contained {
			return unsafe("uncontained " + what + ": " + raw)
		}
		if d != "" && rootPrefix != "" && !(d == rootPrefix || strings.HasPrefix(d, rootPrefix+"/")) {
			addPrefix(d)
		}
	}

	// File selections. `critical` maps each required path to its declaring artifact;
	// `optional` files are included when present at the pin and owe nothing absent.
	critical := map[string]string{}
	optional := map[string]bool{}
	addCritical := func(raw any, declaring string) *closureResult {
		s, ok := raw.(string)
		if !ok {
			r := unavailable("the pinned leji.json declares no " + declaring)
			return &r
		}
		f, contained := declaredFile(s)
		if !contained {
			r := unsafe("uncontained " + declaring + ": " + s)
			return &r
		}
		if _, exists := critical[f]; !exists {
			critical[f] = declaring
		}
		return nil
	}
	if err := addCritical(sibling["bootProfilePath"], "bootProfilePath"); err != nil {
		return *err
	}
	for _, id := range jsonObjectKeyOrder(keptManifest, "categories") {
		cat, ok := categories[id].(map[string]any)
		if !ok {
			return unavailable("the pinned leji.json categories." + id + " is not an object")
		}
		indexes, present := cat["indexes"]
		if !present {
			continue
		}
		arr, ok := indexes.([]any)
		if !ok {
			return unavailable("the pinned leji.json categories." + id + " has no indexes array")
		}
		for _, idx := range arr {
			if err := addCritical(idx, "categories."+id+" index"); err != nil {
				return *err
			}
		}
	}
	for _, role := range jsonObjectKeyOrder(keptManifest, "agents") {
		if err := addCritical(agents[role], "agents."+role+" profile"); err != nil {
			return *err
		}
	}
	// Machine artifacts: included when present, whether their effective path was
	// declared or defaulted: presence is the criterion, declaration is not.
	indexDeclared := joinPosix(rootPrefix, "context-index.json")
	if s, ok := machine["indexPath"].(string); ok {
		indexDeclared = s
	}
	changelogDeclared := joinPosix(rootPrefix, "context-changelog.json")
	if s, ok := machine["changelogPath"].(string); ok {
		changelogDeclared = s
	}
	var machineFiles []string
	for _, raw := range []string{indexDeclared, changelogDeclared} {
		f, contained := declaredFile(raw)
		if !contained {
			return unsafe("uncontained machine path: " + raw)
		}
		optional[f] = true
		machineFiles = append(machineFiles, f)
	}

	// The canonical schema, not a hand-rolled restatement of it. Each pinned artifact
	// clears its own pointed guards first, because those name the exact field and read
	// better than "does not validate"; the schema is the backstop for what a guard
	// cannot see, a field the schema requires and the closure never dereferences
	// (`leji`, `name`, `owners`, and a `categories` map that is absent rather than
	// misshapen). A pinned artifact missing one is malformed pinned content, which
	// distribution.md classes as availability. Every detail here is stable Leji text,
	// never the validator's error list: three validators phrase and order their
	// messages differently, and the class is what the caller acts on. All of it runs
	// before the tree is enumerated, so nothing schema-invalid is traversed, let alone
	// published. The same pattern repeats for the index and the changelog below.
	if len(schemas.SchemaErrors("context-manifest", parsedManifest)) > 0 {
		return unavailable("the pinned leji.json does not validate against the manifest schema")
	}

	// Content closure: the pinned generated index names the governed paths, which are
	// required wherever they live. Read as JSON from the object store; no new parser.
	indexPath := machineFiles[0]
	indexRaw := RunGit(append(GitRepoArgs(repo, managedStore), "cat-file", "blob", commit+":"+indexPath), "")
	if indexRaw.OK {
		var stored any
		if err := json.Unmarshal(indexRaw.Stdout, &stored); err != nil {
			return unavailable("the pinned context index is not valid JSON")
		}
		if !manifest.AllStringsScalar(indexRaw.Stdout) {
			return unsafe("the pinned context index contains a malformed string")
		}
		obj, ok := stored.(map[string]any)
		if !ok {
			return unavailable("the pinned context index is not an object")
		}
		var entries []any
		if raw, present := obj["entries"]; present {
			arr, isArray := raw.([]any)
			if !isArray {
				return unavailable("the pinned context index has no entries array")
			}
			entries = arr
		}
		for _, entry := range entries {
			eo, ok := entry.(map[string]any)
			if !ok {
				return unavailable("the pinned context index entry is not an object")
			}
			if err := addCritical(eo["path"], "context index entry"); err != nil {
				return *err
			}
		}
		if len(schemas.SchemaErrors("context-index", stored)) > 0 {
			return unavailable("the pinned context index does not validate against the index schema")
		}
	}

	// The changelog contributes no path to the closure, so it is read for one reason:
	// it is a pinned machine artifact, and a projection that publishes one which does
	// not validate hands the host malformed content under the schema's name. Absent is
	// normal (a core layer has no changelog) and contributes nothing.
	changelogRaw := RunGit(append(GitRepoArgs(repo, managedStore), "cat-file", "blob", commit+":"+machineFiles[1]), "")
	if changelogRaw.OK {
		var storedChangelog any
		if err := json.Unmarshal(changelogRaw.Stdout, &storedChangelog); err != nil {
			return unavailable("the pinned context changelog is not valid JSON")
		}
		if !manifest.AllStringsScalar(changelogRaw.Stdout) {
			return unsafe("the pinned context changelog contains a malformed string")
		}
		if len(schemas.SchemaErrors("context-changelog", storedChangelog)) > 0 {
			return unavailable("the pinned context changelog does not validate against the changelog schema")
		}
	}

	// Selection is a literal comparison against the enumerated tree: a name is
	// matched as a name, and a directory by its prefix. Nothing is handed to git as
	// a pattern, so a path carrying `*`, `?` or `[` selects itself and only itself.
	selected := func(p string) bool {
		if p == "leji.json" || isUnderAny(p, prefixes) {
			return true
		}
		if _, ok := critical[p]; ok {
			return true
		}
		return optional[p]
	}

	// The same selection expressed as bytes, for the one entry kind that cannot be
	// decoded into `selected`'s argument. Every selection came from a JSON string
	// that cleared the scalar gate, so each has a well-defined UTF-8 form; the two
	// predicates must agree, and this one mirrors `selected` term for term.
	selectsEverything := false
	for _, p := range prefixes {
		if p == "." || p == "" {
			selectsEverything = true
		}
	}
	fileBytes := [][]byte{[]byte("leji.json")}
	for f := range critical {
		fileBytes = append(fileBytes, []byte(f))
	}
	for f := range optional {
		fileBytes = append(fileBytes, []byte(f))
	}
	var dirBytes [][]byte
	for _, p := range prefixes {
		if p != "." && p != "" {
			dirBytes = append(dirBytes, []byte(p))
		}
	}
	selectsRawPath := func(raw []byte) bool {
		if selectsEverything {
			return true
		}
		for _, f := range fileBytes {
			if bytes.Equal(raw, f) {
				return true
			}
		}
		for _, d := range dirBytes {
			if bytes.Equal(raw, d) {
				return true
			}
			// 0x2f is "/": the entry sits under the prefix rather than merely sharing
			// its opening bytes.
			if len(raw) > len(d) && raw[len(d)] == 0x2f && bytes.Equal(raw[:len(d)], d) {
				return true
			}
		}
		return false
	}

	listed, listErr, listKind := listTree(repo, commit, selectsRawPath, managedStore)
	if listErr != "" {
		return closureResult{Error: listErr, Kind: listKind}
	}

	files := 0
	seen := map[string]bool{}
	lowered := map[string]bool{}
	gitlinks := []Gitlink{}
	var symlinks []symlinkEntry
	var writes []writeEntry

	for _, e := range listed {
		// Filtered before any per-entry rule runs: the enumeration is the whole tree,
		// and a case collision or an unsupported mode outside the projection is not
		// this projection's business.
		if !selected(e.relPath) {
			continue
		}
		// Overlapping selections legitimately reach the same entry; the projection is
		// their deduplicated union.
		if seen[e.relPath] {
			continue
		}
		seen[e.relPath] = true
		if !containedRelPath(e.relPath) {
			return unsafe("unsafe path in the pinned tree: " + e.relPath)
		}
		lower := asciiFold(e.relPath)
		if lowered[lower] {
			return unsafe("case collision in the pinned tree: " + e.relPath)
		}
		lowered[lower] = true
		if atResolverName := resolverFileNameRefusal(e.mode, e.relPath); atResolverName != "" {
			return unsafe(atResolverName)
		}
		if e.mode == "160000" {
			gitlinks = append(gitlinks, Gitlink{Path: e.relPath, Oid: e.oid})
			continue
		}
		if e.mode == "120000" {
			target, ok := catBlob(repo, e.oid, managedStore)
			if !ok {
				return unsafe("unreadable symlink " + e.relPath)
			}
			// A target that is not valid UTF-8 is refused rather than decoded. The three
			// runtimes disagree about what decoding even means here (Node substitutes
			// U+FFFD, Python has to be told to, Go carries the raw bytes through), so a
			// decoded target is a different string in each and the containment check
			// below would then be checking three different things. There is no portable
			// form to fall back to, so there is nothing to do but refuse it.
			if !utf8.Valid(target) {
				return unsafe("symlink target is not valid UTF-8 in " + e.relPath)
			}
			// An empty target is malformed pinned content, not a link to anything: the
			// system call that would materialize it fails, and resolving it produced a
			// different answer in each SDK (Python read it as the containing directory,
			// Node and Go as the entry itself). Refused, so all three agree on nothing.
			if len(target) == 0 {
				return unsafe("symlink target is empty in " + e.relPath)
			}
			symlinks = append(symlinks, symlinkEntry{relPath: e.relPath, target: string(target)})
			continue
		}
		if e.typ != "blob" || (e.mode != "100644" && e.mode != "100755") {
			return unsafe("unsupported entry " + e.mode + " " + e.relPath + " in the pinned tree")
		}
		mode := os.FileMode(0o644)
		if e.mode == "100755" {
			mode = 0o755
		}
		writes = append(writes, writeEntry{relPath: e.relPath, oid: e.oid, mode: mode})
		files++
		if files > MaxProjectionFiles {
			return unsafe("projection exceeds the file-count limit")
		}
	}

	// The failure boundary: every closure-critical file resolves at the pin, or the
	// projection fails naming the declaring artifact and the missing path. Symlinked
	// criticals count as present (their targets are containment-checked below).
	//
	// Byte order, not map order: with several criticals missing, the one the failure
	// names has to be the same in every SDK, and a Go map iterates at random.
	present := map[string]bool{}
	for _, w := range writes {
		present[w.relPath] = true
	}
	for _, s := range symlinks {
		present[s.relPath] = true
	}
	criticalPaths := make([]string, 0, len(critical))
	for f := range critical {
		criticalPaths = append(criticalPaths, f)
	}
	// Go's string comparison is UTF-8 byte order: the byteCompare the TS scan uses.
	sort.Strings(criticalPaths)
	for _, f := range criticalPaths {
		if !present[f] {
			return unavailable("closure-critical path missing at the pin: " + critical[f] + " " + f)
		}
	}

	// Symlink targets must stay inside the projection after resolution.
	projectedFiles := make([]string, 0, len(writes))
	for _, w := range writes {
		projectedFiles = append(projectedFiles, w.relPath)
	}
	if refusal := projectedLinkRefusal(projectedFiles, symlinks, prefixes); refusal != "" {
		return unsafe(refusal)
	}

	result := closureResult{
		OK:       true,
		Commit:   commit,
		Tree:     tree,
		Prefixes: prefixes,
		Writes:   writes,
		Symlinks: symlinks,
		Gitlinks: gitlinks,
	}
	if name, ok := sibling["name"].(string); ok {
		result.SiblingName = &name
	}
	return result
}

// resolverFileNameRefusal is the message refusing an entry of the pinned tree that stands
// at one of the cache entry's own file names, or "". The cache entry's own files are
// written at metadata.json and complete in the projection's top directory, so no file or
// link of the pinned tree is projected there, ASCII letter case ignored. A gitlink is not
// projected and is not refused.
func resolverFileNameRefusal(mode, relPath string) string {
	// Folding keeps a path's length, so a path of another length is neither name.
	if mode == "160000" || len(relPath) != 8 && len(relPath) != 13 {
		return ""
	}
	if folded := asciiFold(relPath); folded != "metadata.json" && folded != "complete" {
		return ""
	}
	return "unsupported entry " + mode + " " + relPath + " in the pinned tree"
}

// projectedLinkRefusal is the projected-link check: the message of the first rule a
// projected link breaks, or "". files and links are in listing order; prefixes are the
// selected directories ("." = the whole tree). It reads neither git nor the disk. A
// target is judged as text first; a second code point `:` (a Windows drive) is refused
// on every platform; no projected path lies beneath a link, ASCII case ignored; then each
// target is resolved inside the projection, following every projected link it names,
// and must end at a projected file or under a selected directory.
func projectedLinkRefusal(files []string, links []symlinkEntry, prefixes []string) string {
	projected := map[string]bool{}
	for _, f := range files {
		projected[f] = true
	}
	for _, s := range links {
		if strings.HasPrefix(s.target, "/") || strings.Contains(s.target, "\\") {
			return "unsafe symlink target in " + s.relPath
		}
		// Trailing slashes come off the resolved path before it is compared. An
		// ordinary directory symlink (`ln -s sub/ link`) resolves to `dir/sub/`, which
		// is not a key of any projected path and not a prefix any selection carries, so
		// a conforming sibling was refused for pointing inside itself by the Node and
		// Python ports; path.Join already Cleaned the slash away here, and the explicit
		// strip is what makes all three answer the same. Containment itself is
		// unchanged: an escaping trailing-slash target is still refused, because `..`
		// resolves before this.
		resolved := stripTrailingSlashes(path.Join(path.Dir(s.relPath), s.target))
		if !containedRelPath(resolved) || (!projected[resolved] && !isUnderAny(resolved, prefixes)) {
			return "symlink " + s.relPath + " escapes the projection"
		}
	}
	for _, s := range links {
		if _, size := utf8.DecodeRuneInString(s.target); size < len(s.target) && s.target[size] == ':' {
			return "unsafe symlink target in " + s.relPath
		}
	}
	paths := append([]string{}, files...)
	foldedLinks := map[string]bool{}
	targets := map[string]string{}
	for _, s := range links {
		paths = append(paths, s.relPath)
		foldedLinks[asciiFold(s.relPath)] = true
		targets[s.relPath] = s.target
	}
	// dirs: the directories extraction creates, the top and every proper ancestor of an entry.
	dirs := map[string]bool{"": true}
	for _, p := range paths {
		folded := asciiFold(p)
		for i := 1; i < len(p); i++ {
			if p[i] == '/' && foldedLinks[folded[:i]] {
				return "unsafe path in the pinned tree: " + p
			} else if p[i] == '/' {
				dirs[p[:i]] = true
			}
		}
	}
	type place struct {
		names    []string
		onMap    bool
		followed int
	}
	resolved := map[string]*place{}
	resolving := map[string]bool{}
	// On the map: a directory extraction creates. A `..` steps out only of one; out of any
	// other name the filesystem decides, so it is refused. At most 255 links are followed.
	var resolve func(rel string) *place
	resolve = func(rel string) *place {
		if done, ok := resolved[rel]; ok {
			return done
		}
		if resolving[rel] || len(resolving) > 255 {
			return nil
		}
		resolving[rel] = true
		names := strings.Split(rel, "/")
		names = names[:len(names)-1]
		onMap, followed := true, 0
		for _, name := range strings.Split(targets[rel], "/") {
			next := strings.Join(append(append([]string{}, names...), name), "/")
			if _, isLink := targets[next]; name == "" || name == "." {
				continue
			} else if name == ".." {
				if len(names) == 0 || !onMap {
					return nil
				}
				names = names[:len(names)-1]
			} else if isLink {
				r := resolve(next)
				if r == nil || followed+1+r.followed > 255 {
					return nil
				}
				names, onMap, followed = append([]string{}, r.names...), r.onMap, followed+1+r.followed
			} else if foldedLinks[asciiFold(next)] {
				// A link in another letter case: followed on a filesystem that folds case
				// and not on one that does not.
				return nil
			} else {
				names, onMap = append(names, name), dirs[next]
			}
		}
		delete(resolving, rel)
		end := strings.Join(names, "/")
		if !containedRelPath(end) || (!projected[end] && !isUnderAny(end, prefixes)) {
			return nil
		}
		resolved[rel] = &place{names: names, onMap: onMap, followed: followed}
		return resolved[rel]
	}
	for _, s := range links {
		if resolve(s.relPath) == nil {
			return "symlink " + s.relPath + " escapes the projection"
		}
	}
	return ""
}

// ExtractProjection extracts the layer projection of the pinned sibling into
// destDir: the closure, materialized. Byte limits bind here, where content is
// actually read. The error return carries filesystem failures (which the TS
// reference surfaces as exceptions); projection rejections come back in the
// result's Error, tagged with the class the closure gave them.
func ExtractProjection(repo, pin, destDir string, managedStore ...bool) (ProjectionResult, error) {
	managed := len(managedStore) > 0 && managedStore[0]
	closure := computeClosure(repo, pin, managed)
	if !closure.OK {
		return ProjectionResult{Error: closure.Error, Kind: closure.Kind}, nil
	}

	var totalBytes int64
	for _, w := range closure.Writes {
		blob, ok := catBlob(repo, w.oid, managed)
		if !ok {
			return ProjectionResult{Error: "unreadable blob for " + w.relPath, Kind: KindSafety}, nil
		}
		totalBytes += int64(len(blob))
		if totalBytes > MaxProjectionBytes {
			return ProjectionResult{Error: "projection exceeds the byte limit", Kind: KindSafety}, nil
		}
		abs := filepath.Join(append([]string{destDir}, strings.Split(w.relPath, "/")...)...)
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			return ProjectionResult{}, err
		}
		if err := os.WriteFile(abs, blob, w.mode); err != nil {
			return ProjectionResult{}, err
		}
	}
	// Every directory is made before any link, so no link is created through another; a
	// link at a name the filesystem already holds fails here, and nothing is published.
	for _, s := range closure.Symlinks {
		abs := filepath.Join(append([]string{destDir}, strings.Split(s.relPath, "/")...)...)
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			return ProjectionResult{}, err
		}
	}
	for _, s := range closure.Symlinks {
		abs := filepath.Join(append([]string{destDir}, strings.Split(s.relPath, "/")...)...)
		if err := os.Symlink(s.target, abs); err != nil {
			return ProjectionResult{}, err
		}
	}

	return ProjectionResult{
		OK:          true,
		Commit:      closure.Commit,
		Tree:        closure.Tree,
		Files:       len(closure.Writes),
		Bytes:       totalBytes,
		Gitlinks:    closure.Gitlinks,
		SiblingName: closure.SiblingName,
	}, nil
}

// SelfProjection is the `leji status` projection section: would this layer, at
// HEAD, project completely if a host mounted it? Enumeration-level (closure
// completeness and per-entry rules against the object store); read-only, offline,
// deterministic. State is "ok", "fail", or "no-commit".
type SelfProjection struct {
	State  string
	Commit string
	Files  int
	Detail string
}

// ComputeSelfProjection judges the layer at HEAD as a mounted sibling would be.
func ComputeSelfProjection(root string) SelfProjection {
	at := git.DirForGit(root)
	head := RunGit([]string{"-C", at, "rev-parse", "HEAD^{commit}"}, "")
	if !head.OK {
		return SelfProjection{State: "no-commit"}
	}
	commit := strings.TrimSpace(string(head.Stdout))
	closure := computeClosure(at, commit, false)
	if !closure.OK {
		return SelfProjection{State: "fail", Commit: commit, Detail: closure.Error}
	}
	return SelfProjection{State: "ok", Commit: commit, Files: len(closure.Writes) + len(closure.Symlinks)}
}

// asciiFold is ASCII-only case folding: the portable rule the case-collision check
// uses, and the porting contract for it. `A`-`Z` fold to `a`-`z`; every other code
// point is left exactly as it is.
//
// Deliberately not the runtime's own lowercase mapping. JavaScript's `toLowerCase`,
// Go's `strings.ToLower` and Python's `str.lower` implement different Unicode
// versions with different special cases, so the same pinned tree can collide in one
// SDK and not in another; a shared versioned Unicode table was considered and
// rejected, because pinning a table version is the same problem one layer down. The
// cost is stated rather than hidden: a case-insensitive filesystem that folds
// non-ASCII will still collide on a pair this check passes, so the guard is a
// portable floor, not a claim about any particular filesystem.
//
// Byte-safe in every SDK: no byte of a multi-byte UTF-8 sequence falls in 0x41-0x5A.
func asciiFold(s string) string {
	b := []byte(s)
	for i := range b {
		if b[i] >= 'A' && b[i] <= 'Z' {
			b[i] += 'a' - 'A'
		}
	}
	return string(b)
}

func isUnderAny(relPath string, prefixes []string) bool {
	for _, p := range prefixes {
		if p == "." || p == "" {
			return true
		}
		if relPath == p || strings.HasPrefix(relPath, p+"/") {
			return true
		}
	}
	return false
}

// --- Cache publication -------------------------------------------------------
//
// There is no lock over the cache. Git owns object-store and ref concurrency,
// refs publish by compare-and-swap, and the cache is content-addressed, so every
// producer for a key stages byte-identical content. What remains is publishing an
// entry exactly once, which `rename` already decides.

// completeMarker is the publication marker, written *inside* the staged tree
// before it is moved. Publishing the content and its completion evidence in one
// atomic move closes the window where an entry exists without its marker: without
// that, a producer racing a live publisher reads "destination without marker" and
// wrongly calls it poison.
func completeMarker(projection string) string {
	return filepath.Join(projection, "complete")
}

// projectionDir is the published projection for a cache key, marker and all.
func projectionDir(root, key string) string {
	return filepath.Join(MountsDir(root), "cache", key, "projection")
}

// markerPublished is true when the projection's completion marker stands at the
// location the walk from the root gives it: the one file test of the role's paths.
func markerPublished(root, projection string) bool {
	marker, ok := fsx.ResolvedUnderRoot(root, completeMarker(projection))
	return ok && fsx.IsFile(marker)
}

// CacheEntryPublished is true when this cache key holds a published entry. The
// directory existing proves nothing; only the marker inside it does. A marker the walk
// refuses, such as one reached through a link that leaves the root, is an entry that is
// not there. tracked is the guard's answer when the caller already asked.
func CacheEntryPublished(root, key string, tracked ...bool) bool {
	if mountsTracked(root, tracked...) {
		return false
	}
	return markerPublished(root, projectionDir(root, key))
}

// destinationExists reports the whole family of errors a rename onto an existing
// non-empty directory produces: POSIX reports ENOTEMPTY or EEXIST, Windows fails
// whenever the destination exists (EPERM or EACCES). The whole set is matched
// rather than one code assumed, so no other failure is read as "destination
// exists" by inference.
func destinationExists(err error) bool {
	return errors.Is(err, syscall.ENOTEMPTY) || errors.Is(err, os.ErrExist) || errors.Is(err, os.ErrPermission)
}

// stagingToken makes staging names unique, so two producers never stage into the
// same directory.
func stagingToken() string {
	return fmt.Sprintf("%d-%s", os.Getpid(), randomHex(8))
}

// writeResolverFile writes one of the cache entry's own files: created exclusively, or
// refused, writing nothing and following nothing, when anything already stands at the
// name. A filesystem failure comes back as the error.
func writeResolverFile(directory, name string, data []byte) (bool, error) {
	p := filepath.Join(directory, name)
	return createResolverFileExclusive(p, data)
}

// createResolverFileExclusive creates p exclusively: false, writing nothing, when anything
// stands at the name, a link included, whether or not the link's target exists.
func createResolverFileExclusive(p string, data []byte) (bool, error) {
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if errors.Is(err, os.ErrExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return false, err
	}
	return true, f.Close()
}

// publishCacheEntry publishes the staged tree as this key's projection.
//
// The sidecar and the marker are written into staging first, so the single rename
// publishes a complete entry or nothing at all. A published projection therefore
// always holds at least the marker and is never empty, which is what makes the
// rename exclusive in practice: POSIX replaces only an *empty* destination
// directory.
//
// Poison, meaning a projection with no marker, is never repaired. Repairing it
// would mean deciding from the outside that no other process is mid-publish, and
// that decision cannot be made without reintroducing the race this protocol
// removes. status is "hydrated" or "cached"; detail is set only on error.
func publishCacheEntry(root, cacheDir, staging string, metadataJSON []byte) (status, detail string, err error) {
	written, werr := writeResolverFile(staging, "metadata.json", metadataJSON)
	if werr == nil && written {
		written, werr = writeResolverFile(staging, "complete", nil)
	}
	if werr != nil || !written {
		// A refusal or a filesystem failure on either write is this entry's, not the run's.
		if rerr := os.RemoveAll(staging); rerr != nil {
			return "", "", rerr
		}
		return "error", "the projection could not be published into the cache", nil
	}
	target := filepath.Join(cacheDir, "projection")
	err = os.Rename(staging, target)
	if err == nil {
		return "hydrated", "", nil
	}
	if rerr := os.RemoveAll(staging); rerr != nil {
		return "", "", rerr
	}
	if !destinationExists(err) {
		return "error", "the projection could not be published into the cache", nil
	}
	if markerPublished(root, target) {
		return "cached", "", nil
	}
	return "error", "the cache entry is incomplete and is not repaired automatically", nil
}

func declaredMounts(m *manifest.Manifest) []MountDecl {
	if m.Federation == nil {
		return nil
	}
	out := make([]MountDecl, 0, len(m.Federation.Mounts))
	for _, mt := range m.Federation.Mounts {
		out = append(out, MountDecl{Name: mt.Name, Source: mt.Source, Pin: mt.Pin, TrackingRef: mt.TrackingRef})
	}
	return out
}

// TrackedAnswer is what the repository holding the role's directory says of it.
// State is "none" (nothing tracked under it), "tracked" (Path is a tracked path,
// relative to the layer root, with forward slashes) or "unknown" (the listing
// failed, and Cause says how).
type TrackedAnswer struct {
	State string
	Path  string
	Cause string
}

// repositoryTop is the top of the repository that holds start: the first directory,
// from start upward, that holds an entry named `.git`. A repository cannot carry an
// entry of that name, so its content cannot add one. Every directory up to the layer
// root R is looked at, as git never passes over the directory it starts in; above R,
// a directory GIT_CEILING_DIRECTORIES names stops the search, as it stops git's own.
func repositoryTop(start, R string) (string, bool) {
	ceilings := map[string]bool{}
	for _, entry := range filepath.SplitList(os.Getenv("GIT_CEILING_DIRECTORIES")) {
		if filepath.IsAbs(entry) {
			ceilings[fsx.GuardRoot(entry)] = true
		}
	}
	aboveR := false
	for dir := start; ; {
		// An entry that cannot be read is no entry.
		if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
			return dir, true
		}
		if dir == R {
			aboveR = true
		}
		parent := filepath.Dir(dir)
		if parent == dir || (aboveR && ceilings[parent]) {
			return "", false
		}
		dir = parent
	}
}

func swapASCIICase(s string) string {
	b := []byte(s)
	for i, c := range b {
		switch {
		case c >= 'A' && c <= 'Z':
			b[i] = c + ('a' - 'A')
		case c >= 'a' && c <= 'z':
			b[i] = c - ('a' - 'A')
		}
	}
	return string(b)
}

// FoldsCase is whether dir folds letter case, asked of the file system itself at its
// entry name: the entry as the directory spells it, with the case of each ASCII
// letter swapped, finds an entry the listing does not hold. False when the entry or
// the listing is missing. The directory is asked where it is, rather than git's
// `core.ignoreCase`, which records where the repository was made.
func FoldsCase(dir, name string) bool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	listing := make([]string, 0, len(entries))
	for _, e := range entries {
		listing = append(listing, e.Name())
	}
	held := ""
	if contains(listing, name) {
		held = name
	} else {
		for _, n := range listing {
			if asciiFold(n) == asciiFold(name) {
				held = n
				break
			}
		}
	}
	if held == "" {
		return false
	}
	swapped := swapASCIICase(held)
	if swapped == held || contains(listing, swapped) {
		return false
	}
	_, err = os.Lstat(filepath.Join(dir, swapped))
	return err == nil
}

// KeptByFold is whether a path git listed lies under the queried path: each of its
// components equals the queried one exactly or, where the directory holding that
// component folds case (folds, one flag per queried component), ignoring ASCII
// case. Git compares a folded pathspec as a whole, so a case variant held by a
// directory that keeps case apart is another directory and is dropped here.
// Components below the queried path are not compared.
func KeptByFold(listed string, queried []string, folds []bool) bool {
	parts := strings.Split(listed, "/")
	for i, q := range queried {
		if i >= len(parts) {
			return false
		}
		if parts[i] != q && !(i < len(folds) && folds[i] && asciiFold(parts[i]) == asciiFold(q)) {
			return false
		}
	}
	return true
}

// TrackedCacheFiles is whether the role's store or cache may have come from a
// checkout. An answer other than none means nothing under `.leji/mounts` is used,
// and a listing that fails is not read as "nothing tracked".
//
// The question is asked of the repository that holds the directory, found by its
// `.git` entry and never by letting git search from the layer root: a repository
// cannot carry `.git`, but it can carry a directory git would take for a repository.
// The search starts inside what the containment walk accepted, so it never looks
// beneath a link the walk refused, and it never starts above the root. The path is
// matched without regard to case only where a directory on it folds case, as the
// file system will open it. folds is the case probe, replaceable so a layout no file
// system here can make is still asked.
func TrackedCacheFiles(root string, folds ...func(dir, name string) bool) TrackedAnswer {
	probe := FoldsCase
	if len(folds) > 0 && folds[0] != nil {
		probe = folds[0]
	}
	R := fsx.GuardRoot(root)
	spelled := filepath.Join(R, ".leji", "mounts")
	located, ok := fsx.ResolvedUnderRoot(root, MountsDir(root))
	if !ok {
		located = ""
	}
	below := located != "" && located != R
	// Git is handed no inherited location variable (runGitLimited), so the
	// repository found here is the one git reads.
	start := R
	if below {
		start = filepath.Dir(located)
	}
	top, ok := repositoryTop(start, R)
	if !ok {
		return TrackedAnswer{State: "none"}
	}
	outside := func(rel string) bool {
		return rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel)
	}
	parts := func(p string) ([]string, bool) {
		rel, err := filepath.Rel(top, p)
		if err != nil || outside(rel) {
			return nil, false
		}
		if rel == "." {
			return []string{}, true
		}
		return strings.Split(rel, string(filepath.Separator)), true
	}
	// The directories that may be asked whether they fold: the root's ancestors from
	// the top down, the root, and the link-free location inside it. None is beneath a
	// link.
	probed := map[string]bool{}
	for d := R; ; d = filepath.Dir(d) {
		probed[d] = true
		if _, in := parts(d); d == top || filepath.Dir(d) == d || !in {
			break
		}
	}
	if below {
		for d := filepath.Dir(located); d != R && strings.HasPrefix(d, R); d = filepath.Dir(d) {
			probed[d] = true
		}
	}
	candidates := []string{located, spelled}
	switch {
	case located == "":
		candidates = []string{spelled}
	case located == R:
		candidates = []string{spelled, R}
	}
	var queried [][]string
	for i, q := range candidates {
		if contains(candidates[:i], q) {
			continue
		}
		if p, in := parts(q); in {
			queried = append(queried, p)
		}
	}
	// A component held by a directory that is not asked (one beneath a link) folds
	// when any directory of the layer that was asked does.
	type flag struct{ asked, folds bool }
	flags := make([][]flag, len(queried))
	inner := false
	for n, q := range queried {
		for i, name := range q {
			holder := filepath.Join(append([]string{top}, q[:i]...)...)
			f := flag{}
			if probed[holder] {
				f = flag{asked: true, folds: probe(holder, name)}
			}
			if rel, err := filepath.Rel(R, holder); f.folds && err == nil && !outside(rel) {
				inner = true
			}
			flags[n] = append(flags[n], f)
		}
	}
	resolved := make([][]bool, len(queried))
	icase := false
	for n, row := range flags {
		for _, f := range row {
			v := f.folds
			if !f.asked {
				v = inner
			}
			resolved[n] = append(resolved[n], v)
			icase = icase || v
		}
	}
	magic := ":(literal)"
	if icase {
		magic = ":(literal,icase)"
	}
	args := []string{"-C", top, "ls-files", "-z", "--"}
	for _, q := range queried {
		spec := strings.Join(q, "/")
		if spec == "" {
			spec = "."
		}
		args = append(args, magic+spec)
	}
	r := RunGit(args, "")
	if !r.OK {
		switch {
		case r.Missing:
			return TrackedAnswer{State: "none"}
		case r.Overflowed:
			return TrackedAnswer{State: "unknown", Cause: "git ls-files printed more than 64 MiB"}
		case r.Code >= 0:
			return TrackedAnswer{State: "unknown", Cause: fmt.Sprintf("git ls-files exited %d", r.Code)}
		}
		return TrackedAnswer{State: "unknown", Cause: "git ls-files did not finish"}
	}
	// The listing is filtered as the file system's bytes, as the queried components
	// are, so a name that is not UTF-8 matches its listed form; only the path the
	// refusal names is decoded for display.
	first := ""
	for _, listed := range strings.Split(string(r.Stdout), "\x00") {
		if listed == "" {
			continue
		}
		for n, q := range queried {
			if KeptByFold(listed, q, resolved[n]) {
				first = listed
				break
			}
		}
		if first != "" {
			break
		}
	}
	if first == "" {
		return TrackedAnswer{State: "none"}
	}
	// Named from the layer root: the root's own prefix from the top is removed by its
	// component count, so a prefix spelled in another case is removed too.
	rootParts, in := parts(R)
	if !in {
		rel, _ := filepath.Rel(R, top)
		named := strings.Join(append(strings.Split(rel, string(filepath.Separator)), first), "/")
		return TrackedAnswer{State: "tracked", Path: decodeUTF8Replacing([]byte(named))}
	}
	listedParts := strings.Split(first, "/")
	named := strings.Join(listedParts[min(len(rootParts), len(listedParts)):], "/")
	return TrackedAnswer{State: "tracked", Path: decodeUTF8Replacing([]byte(named))}
}

// mountsTracked is the guard's answer: the caller's, when it already asked, else
// asked now.
func mountsTracked(root string, tracked ...bool) bool {
	if len(tracked) > 0 {
		return tracked[0]
	}
	return TrackedCacheFiles(root).State != "none"
}

// trackedOnce is the guard's answer for a whole operation, asked once, on first need.
func trackedOnce(root string) func() bool {
	var answer *bool
	return func() bool {
		if answer == nil {
			v := mountsTracked(root)
			answer = &v
		}
		return *answer
	}
}

// TrackedMountsRefusal is the refusal for an answer other than none, or "": the one
// place either sentence is written. answer is the caller's, when it already asked.
func TrackedMountsRefusal(root string, answer ...TrackedAnswer) string {
	a := TrackedAnswer{}
	if len(answer) > 0 {
		a = answer[0]
	} else {
		a = TrackedCacheFiles(root)
	}
	switch a.State {
	case "tracked":
		return "git-tracked files under .leji/mounts/ (" + a.Path + "); the cache is never committed"
	case "unknown":
		return "could not list git-tracked files under .leji/mounts/ (" + a.Cause + "); the cache is never committed"
	}
	return ""
}

// NowISO is the observation clock every mount surface stamps with: UTC, millisecond
// precision, the same spelling Node's toISOString() writes.
func NowISO() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

// HydrateMounts materializes every declared (or named) mount. The error return
// carries filesystem failures (TS exceptions); everything else is an outcome or
// the fatal refusal.
func HydrateMounts(root string, m *manifest.Manifest, opts HydrateOptions) (HydrateResult, error) {
	// One context for the whole run: hydration establishes a store and a staging
	// directory per declared mount, and they are all one invocation.
	ignoreContext := opts.IgnoreContext
	if ignoreContext == nil {
		ignoreContext = lejiignore.NewContext()
	}
	reasons := map[string]string{}
	if fatal := TrackedMountsRefusal(root); fatal != "" {
		return HydrateResult{Fatal: fatal, Reasons: reasons}, nil
	}
	var mounts []MountDecl
	for _, mount := range declaredMounts(m) {
		if opts.Names != nil && !contains(opts.Names, mount.Name) {
			continue
		}
		mounts = append(mounts, mount)
	}
	var outcomes []HydrateOutcome
	for _, mount := range mounts {
		identity, idOK := NormalizeSource(mount.Source)
		// Details never echo a declaration back: a source may be a local path, and
		// canonical output carries no filesystem paths. The mount name locates it.
		if !idOK {
			outcomes = append(outcomes, HydrateOutcome{
				Name:   mount.Name,
				Status: "error",
				Detail: "source is not a normalizable locator",
			})
			continue
		}
		if mount.TrackingRef != "" && !ValidTrackingRef(mount.TrackingRef) {
			outcomes = append(outcomes, HydrateOutcome{
				Name:   mount.Name,
				Status: "error",
				Detail: "trackingRef is not a fully qualified branch or tag",
			})
			continue
		}
		// --fetch populates the store for every declared mount, cached or already
		// resolvable: the store is the only witness namespace the resolver owns,
		// and `status` never fetches.
		fetchedErr := ""
		witnessRefreshFailed := false
		var storeFetched *bool
		if opts.Fetch {
			repo, refreshFailed, msg, witnessMsg, ferr := FetchIntoStore(root, mount, identity, ignoreContext)
			if ferr != nil {
				return HydrateResult{}, ferr
			}
			witnessRefreshFailed, fetchedErr = refreshFailed, msg
			established := repo != ""
			storeFetched = &established
			// At most one act can fail: a store that was not established is never asked
			// to refresh a witness, so one reason per mount is the whole vocabulary here.
			failedAct := witnessMsg
			if !established {
				failedAct = msg
			}
			if failedAct != "" {
				reasons[mount.Name] = failedAct
			}
		}
		// A requested fetch that did not establish the store is reported on its own
		// terms, whatever the projection then manages from a hint or the cache.
		outcome := func(o HydrateOutcome) HydrateOutcome {
			o.StoreFetched = storeFetched
			o.WitnessRefreshFailed = witnessRefreshFailed
			return o
		}
		key := CacheKeyFor(identity, mount.Pin)
		cacheDir := filepath.Join(MountsDir(root), "cache", key)
		if CacheEntryPublished(root, key, false) {
			outcomes = append(outcomes, outcome(HydrateOutcome{Name: mount.Name, Status: "cached", CacheKey: key}))
			continue
		}
		src := FindObjectSource(root, mount, identity, false)
		if src.Ambiguous {
			outcomes = append(outcomes, outcome(HydrateOutcome{
				Name:   mount.Name,
				Status: "error",
				Detail: "more than one submodule matches the source; declare an explicit hint in .leji/mounts.local.json",
			}))
			continue
		}
		if src.Repo == "" {
			detail := "no reachable object store holds the pin (declare a hint, or pass --fetch)"
			if fetchedErr != "" {
				detail = fetchedErr
			}
			outcomes = append(outcomes, outcome(HydrateOutcome{
				Name:   mount.Name,
				Status: "unavailable",
				Detail: detail,
			}))
			continue
		}
		// Staged inside the entry's own directory, so publication is a rename on one
		// filesystem, and under a per-process name, so no two producers collide. The
		// staging directory is established through the chokepoint and every act below
		// works from the RESOLVED path it returned, the cache entry included.
		staging, staged, err := establishMountsDir(root, filepath.Join(cacheDir, ".staging-"+stagingToken()), ignoreContext)
		if err != nil {
			return HydrateResult{}, err
		}
		if !staged {
			outcomes = append(outcomes, outcome(HydrateOutcome{
				Name:   mount.Name,
				Status: "error",
				Detail: "the cache entry destination could not be established",
			}))
			continue
		}
		cacheEntryDir := filepath.Dir(staging)
		projected, err := ExtractProjection(src.Repo, mount.Pin, staging, src.Kind == "store")
		if err != nil {
			return HydrateResult{}, err
		}
		if !projected.OK {
			if err := os.RemoveAll(staging); err != nil {
				return HydrateResult{}, err
			}
			// The class the failure was tagged with at its own site decides this, never
			// the detail text: a pinned layer that is absent or malformed leaves the
			// mount unavailable (hydrate is best-effort), while a safety guard the
			// projection refused to cross is an error the run fails on.
			status := "error"
			if projected.Kind == KindUnavailable {
				status = "unavailable"
			}
			outcomes = append(outcomes, outcome(HydrateOutcome{
				Name:             mount.Name,
				Status:           status,
				Detail:           projected.Error,
				ProjectionFailed: true,
			}))
			continue
		}
		hostManifestRaw, _ := fsx.ReadTextWithin(root, filepath.Join(root, "leji.json"))
		metadata := newOrdered()
		metadata.set("name", mount.Name)
		metadata.set("sourceIdentity", identity)
		metadata.set("pin", mount.Pin)
		metadata.set("commit", projected.Commit)
		metadata.set("tree", projected.Tree)
		metadata.set("cacheFormatVersion", CacheFormatVersion)
		metadata.set("resolverVersion", "leji-sdk")
		metadata.set("manifestDigest", Sha256Hex(hostManifestRaw))
		metadata.set("files", projected.Files)
		metadata.set("bytes", projected.Bytes)
		gitlinksArr := make([]any, 0, len(projected.Gitlinks))
		for _, g := range projected.Gitlinks {
			gl := newOrdered()
			gl.set("path", g.Path)
			gl.set("oid", g.Oid)
			gitlinksArr = append(gitlinksArr, gl)
		}
		metadata.set("gitlinks", gitlinksArr)
		if projected.SiblingName != nil {
			metadata.set("siblingName", *projected.SiblingName)
		} else {
			metadata.set("siblingName", nil)
		}
		metadata.set("completionState", "complete")
		metadata.set("hydratedAt", NowISO())
		var buf bytes.Buffer
		metadata.encodeIndent(&buf, "", "  ")
		buf.WriteByte('\n')
		// The whole tree is extracted and validated before it is publishable.
		status, detail, perr := publishCacheEntry(root, cacheEntryDir, staging, buf.Bytes())
		if perr != nil {
			return HydrateResult{}, perr
		}
		if status == "error" {
			outcomes = append(outcomes, outcome(HydrateOutcome{Name: mount.Name, Status: "error", Detail: detail}))
			continue
		}
		published := HydrateOutcome{Name: mount.Name, Status: status, CacheKey: key}
		if status == "hydrated" {
			published.ObjectSource = src.Kind
		}
		outcomes = append(outcomes, outcome(published))
	}
	// Nothing is recorded: a mount's cache key is derivable from its declaration, and
	// whether it is hydrated is the marker on disk. A state file would only be a second
	// copy of both, and one that two concurrent partial runs can each drop entries from.
	return HydrateResult{Outcomes: outcomes, Reasons: reasons}, nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// VerifyProjection verifies a cached projection against a reachable object
// store: every projected file's bytes and mode against the pinned tree. Returns
// nil when a prerequisite for verifying is unavailable (no reachable object
// store, an unresolvable pin, no writable temp dir), leaving the projection
// unverified rather than judged; true/false otherwise. The projection and its sidecar
// are read at the locations the walk from the root gives them: one the walk refuses
// does not match, and neither does an entry of the projection that names another
// location. The error return carries filesystem failures (TS exceptions). tracked is
// the guard's answer when the caller already asked.
func VerifyProjection(root string, mount MountDecl, tracked ...bool) (*bool, error) {
	f := false
	identity, idOK := NormalizeSource(mount.Source)
	if !idOK {
		return &f, nil
	}
	key := CacheKeyFor(identity, mount.Pin)
	storeTracked := mountsTracked(root, tracked...)
	if !CacheEntryPublished(root, key, storeTracked) {
		return &f, nil
	}
	projDir, found := fsx.ResolvedUnderRoot(root, projectionDir(root, key))
	if !found {
		return &f, nil
	}
	src := FindObjectSource(root, mount, identity, storeTracked)
	if src.Repo == "" {
		return nil, nil
	}
	commitR := RunGit(append(GitRepoArgs(src.Repo, src.Kind == "store"), "rev-parse", mount.Pin+"^{commit}"), "")
	if !commitR.OK {
		return nil, nil
	}
	commit := strings.TrimSpace(string(commitR.Stdout))
	// Staging happens outside the host: verifying is a read-only question, so asking
	// it must not write into the tree being asked about (a read-only or shared
	// checkout could not answer otherwise). The name is allocated, never constructed
	// and pre-deleted: a guessed path is a path a concurrent verification is already
	// using, and deleting it is how one run made another fail. Cleanup is installed
	// the moment allocation succeeds. A failed allocation is one more unavailable
	// prerequisite: unverifiable, never an error and never an in-tree fallback.
	staging, err := os.MkdirTemp("", "leji-verify-*")
	if err != nil {
		return nil, nil
	}
	defer os.RemoveAll(staging)
	projected, err := ExtractProjection(src.Repo, commit, staging, src.Kind == "store")
	if err != nil {
		return nil, err
	}
	if !projected.OK {
		return &f, nil
	}
	// The published entry carries two resolver files the pinned tree does not: the
	// completion marker and the sidecar. Staging them too keeps the comparison a
	// comparison of sibling content, rather than one that always finds two extras.
	// A refusal means the published entry is one the resolver would not publish.
	if written, err := writeResolverFile(staging, "complete", nil); err != nil {
		return nil, err
	} else if !written {
		return &f, nil
	}
	sidecarAt, found := fsx.ResolvedUnderRoot(root, filepath.Join(projectionDir(root, key), "metadata.json"))
	if !found {
		return &f, nil
	}
	sidecar, err := os.ReadFile(sidecarAt)
	if err != nil {
		return nil, err
	}
	if written, err := writeResolverFile(staging, "metadata.json", sidecar); err != nil {
		return nil, err
	} else if !written {
		return &f, nil
	}
	eq, err := treesEqual(staging, projDir)
	if err != nil {
		return nil, err
	}
	return &eq, nil
}

// Every call the comparison makes on an entry goes through one of these, so a test
// can type and record each; nothing else rebinds them.
var (
	entryLstat    = os.Lstat
	entryReadlink = os.Readlink
	entryReadFile = os.ReadFile
	entryResolved = fsx.ResolvedUnderRoot
)

func treesEqual(a, b string) (bool, error) {
	listA, err := walkAll(a, "")
	if err != nil {
		return false, err
	}
	listB, err := walkAll(b, "")
	if err != nil {
		return false, err
	}
	sort.Strings(listA)
	sort.Strings(listB)
	if len(listA) != len(listB) {
		return false, nil
	}
	for i := range listA {
		if listA[i] != listB[i] {
			return false, nil
		}
	}
	for _, rel := range listA {
		fa := filepath.Join(a, filepath.FromSlash(rel))
		fb := filepath.Join(b, filepath.FromSlash(rel))
		sa, err := entryLstat(fa)
		if err != nil {
			return false, err
		}
		sb, err := entryLstat(fb)
		if err != nil {
			return false, err
		}
		kb := entryKind(b, fb, sb)
		if kb == entryElsewhere {
			return false, nil
		}
		aLink := entryKind(a, fa, sa) == entryLink
		bLink := kb == entryLink
		if aLink != bLink {
			return false, nil
		}
		if aLink {
			// Bytes, not a lossily decoded string: os.Readlink hands back the target's
			// raw bytes in a Go string, so this comparison is already byte-exact. The
			// Node port compared decoded strings, where two targets differing in bytes
			// both decode through U+FFFD and a tampered link verified.
			ta, err := entryReadlink(fa)
			if err != nil {
				return false, err
			}
			tb, err := entryReadlink(fb)
			if err != nil {
				return false, err
			}
			if ta != tb {
				return false, nil
			}
			continue
		}
		if sa.Mode().Perm() != sb.Mode().Perm() {
			return false, nil
		}
		ba, err := entryReadFile(fa)
		if err != nil {
			return false, err
		}
		bb, err := entryReadFile(fb)
		if err != nil {
			return false, err
		}
		if !bytes.Equal(ba, bb) {
			return false, nil
		}
	}
	return true, nil
}

// entryType is how the comparison types one entry, without following it.
type entryType int

const (
	entryFile entryType = iota
	entryDir
	entryLink
	entryElsewhere
)

// entryKind types one entry of the tree at base without following it. A symbolic link
// is a link. On Windows the toolchain gives a junction, and every other reparse point
// that is a name surrogate, ModeIrregular: one os.Readlink reads is a junction, which
// is a link; any other is handed to the containment walk from base, whose classifier
// refuses a reparse point that names another location and presents any other as the
// file it is. ModeIrregular occurs only for a Windows reparse point, so on POSIX the
// walk is never called here.
func entryKind(base, p string, info os.FileInfo) entryType {
	mode := info.Mode()
	switch {
	case mode&os.ModeSymlink != 0:
		return entryLink
	case mode&os.ModeIrregular != 0:
		if _, err := entryReadlink(p); err == nil {
			return entryLink
		}
		if _, ok := entryResolved(base, p); !ok {
			return entryElsewhere
		}
		return entryFile
	case info.IsDir():
		return entryDir
	}
	return entryFile
}

func walkAll(dir, prefix string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	var out []string
	for _, name := range names {
		abs := filepath.Join(dir, name)
		rel := name
		if prefix != "" {
			rel = prefix + "/" + name
		}
		st, err := entryLstat(abs)
		if err != nil {
			return nil, err
		}
		if st.IsDir() {
			sub, err := walkAll(abs, rel)
			if err != nil {
				return nil, err
			}
			out = append(out, sub...)
		} else {
			out = append(out, rel)
		}
	}
	return out, nil
}

// LocateMount resolves a declared mount's hydrated projection: the cache key is
// derived from the declaration, and the published marker decides presence. The
// error return carries filesystem failures (TS exceptions).
func LocateMount(root string, m *manifest.Manifest, name string) (LocateResult, error) {
	var mount *MountDecl
	for _, mt := range declaredMounts(m) {
		if mt.Name == name {
			cp := mt
			mount = &cp
			break
		}
	}
	if mount == nil {
		return LocateResult{
			Name:   name,
			Detail: "no mount with this name is declared",
		}, nil
	}
	identity, idOK := NormalizeSource(mount.Source)
	if !idOK {
		pin := mount.Pin
		return LocateResult{
			Name:   name,
			Pin:    &pin,
			Detail: "source is not a normalizable locator",
		}, nil
	}
	key := CacheKeyFor(identity, mount.Pin)
	projDir := projectionDir(root, key)
	tracked := mountsTracked(root)
	present := CacheEntryPublished(root, key, tracked)
	verified := false
	if present {
		v, err := VerifyProjection(root, *mount, tracked)
		if err != nil {
			return LocateResult{}, err
		}
		verified = v != nil && *v
	}
	pin := mount.Pin
	result := LocateResult{
		Name:           name,
		SourceIdentity: &identity,
		Pin:            &pin,
		Present:        present,
		Verified:       verified,
	}
	if present {
		result.Path = &projDir
	}
	if present && !verified {
		result.Detail = "projection present but not verified: it does not match its pin, or verification prerequisites are unavailable"
	}
	return result, nil
}

// ComparisonSelection is which repository answers a pin comparison, and the ONE
// witness snapshot it answered with. Reason is the degraded alternative: a stable
// status code and nothing selected.
type ComparisonSelection struct {
	Repo                 string
	ComparisonRepository string
	WitnessProvenance    string
	ComparedRef          string
	TipOid               string
	// Reason is non-empty exactly when nothing was selected.
	Reason string
}

// SelectComparison resolves the store-first availability matrix once: the
// resolver's own witness in the managed store first, then the first object source
// that holds BOTH the pin and the compared ref. The pin and the witness always come
// from the same repository, and nothing here fetches.
//
// TipOid is the single witness snapshot for the whole operation. `status` reports
// from it and `update-pin` targets, counts and gates from it, so no caller can end
// up describing two different commits by re-reading a ref that moved in between.
// tracked is the guard's answer when the caller already asked.
func SelectComparison(root string, mount MountDecl, effectiveRef string, tracked ...bool) ComparisonSelection {
	identity, idOK := NormalizeSource(mount.Source)
	if !idOK {
		return ComparisonSelection{Reason: "mount-source-unnormalizable"}
	}
	if !ValidTrackingRef(effectiveRef) {
		return ComparisonSelection{Reason: "mount-tracking-ref-invalid"}
	}
	// Row 1: the managed store holds the pin and the resolver's own witness.
	storeTracked := mountsTracked(root, tracked...)
	store, storeFound := "", false
	if !storeTracked {
		store, storeFound = storeLocation(root, identity)
	}
	managedTip := ""
	if storeFound && isStoreRepo(store) && hasCommit(store, mount.Pin, true) {
		managedTip = revOid(store, WitnessRefFor(identity, effectiveRef), true)
	}
	// Row 2: the first pin-holding source that also resolves the ref itself. A
	// candidate holding only the pin is passed over, never allowed to mask a
	// later one holding both.
	var candidates []ObjectSource
	ambiguous := false
	if managedTip == "" {
		candidates, ambiguous = ObjectSourceCandidates(root, mount, identity, storeTracked)
	}
	selectedRepo, selectedKind, tipOid := "", "", ""
	if managedTip != "" {
		selectedRepo, selectedKind, tipOid = store, "store", managedTip
	}
	for _, candidate := range candidates {
		if tip := revOid(candidate.Repo, effectiveRef, candidate.Kind == "store"); tip != "" {
			selectedRepo, selectedKind, tipOid = candidate.Repo, candidate.Kind, tip
			break
		}
	}
	if selectedRepo == "" {
		// Ambiguity is its own answer: those repositories were never consulted,
		// so reporting the pin or the witness unavailable would claim more than
		// was checked.
		reason := "mount-witness-unavailable"
		if ambiguous {
			reason = "mount-source-ambiguous"
		} else if len(candidates) == 0 {
			reason = "mount-pin-unavailable"
		}
		return ComparisonSelection{Reason: reason}
	}
	comparisonRepository := selectedKind
	if selectedKind == "store" {
		comparisonRepository = "managed-store"
	}
	witnessProvenance := "unmanaged"
	if managedTip != "" {
		witnessProvenance = "managed"
	}
	return ComparisonSelection{
		Repo:                 selectedRepo,
		ComparisonRepository: comparisonRepository,
		WitnessProvenance:    witnessProvenance,
		ComparedRef:          effectiveRef,
		TipOid:               tipOid,
	}
}

// PinComparison is a settled pin comparison: State is never "unknown", because a
// repository that cannot answer the range returns Reason instead.
type PinComparison struct {
	State            string
	Behind           int
	Ahead            int
	AncestryComplete bool
	// Reason is "mount-ancestry-incomplete" exactly when nothing was settled.
	Reason string
}

// ComparePins says where the pin stands against ONE witness snapshot, in ONE
// repository. Shared by `status`, which reports it, and `update-pin`, which
// additionally gates on it, so the two can never describe the same pair of commits
// differently.
func ComparePins(repo, pin, tipOid string, managedStore ...bool) PinComparison {
	managed := len(managedStore) > 0 && managedStore[0]
	incomplete := PinComparison{Reason: "mount-ancestry-incomplete"}
	behind, behindOK := countRange(repo, pin, tipOid, managed)
	ahead, aheadOK := countRange(repo, tipOid, pin, managed)
	if !behindOK || !aheadOK {
		return incomplete
	}
	shallow := RunGit(append(GitRepoArgs(repo, managed), "rev-parse", "--is-shallow-repository"), "")
	ancestryComplete := shallow.OK && strings.TrimSpace(string(shallow.Stdout)) == "false"
	// Both counts positive is either divergence or two unrelated histories, and
	// only a merge base tells them apart. Exit 1 is the answer "no merge base";
	// any other failure is the repository unable to answer, never an answer.
	// Truncated history can also lose a merge base that exists, so `unrelated`
	// is a claim only complete ancestry makes.
	disjoint := false
	if behind > 0 && ahead > 0 {
		mergeBase := RunGit(append(GitRepoArgs(repo, managed), "merge-base", pin, tipOid), "")
		if !mergeBase.OK && mergeBase.Code != 1 {
			return incomplete
		}
		disjoint = !mergeBase.OK
		if disjoint && !ancestryComplete {
			return incomplete
		}
	}
	state := "ahead"
	switch {
	case behind == 0 && ahead == 0:
		state = "up-to-date"
	case behind > 0 && ahead > 0:
		state = "diverged"
		if disjoint {
			state = "unrelated"
		}
	case behind > 0:
		state = "behind"
	}
	return PinComparison{State: state, Behind: behind, Ahead: ahead, AncestryComplete: ancestryComplete}
}

// ResolveDefaultRef returns the ref a source advertises as its default branch:
// HEAD's symref target, read with `ls-remote --symref`. The one lookup in this
// package that reaches the network without the caller having named a ref, so both
// failures stay distinguishable: errKind is "unreachable" when the source could
// not be reached at all, "no-symref" when it advertises no symref to follow.
func ResolveDefaultRef(source string) (ref string, errKind string) {
	// The locator becomes argv here: anything option-shaped is refused, never passed.
	if strings.HasPrefix(source, "-") {
		return "", "unreachable"
	}
	head := RunGit([]string{"ls-remote", "--symref", source, "HEAD"}, "")
	if !head.OK {
		return "", "unreachable"
	}
	m := headSymrefRe.FindStringSubmatch(string(head.Stdout))
	if m == nil {
		return "", "no-symref"
	}
	return m[1], ""
}

// MountStatus reports every declared mount's pin against its witness, offline.
// Comparison is the availability matrix: the resolver's own witness in the
// managed store first, then any object source that holds both the pin and the
// tracking ref. The pin and the witness always come from the same repository,
// and nothing here fetches. The error return carries filesystem failures (TS
// exceptions).
func MountStatus(root string, m *manifest.Manifest, opts StatusOptions) ([]StatusResult, error) {
	// One observation time for the whole execution, injectable so tests are stable.
	observedAt := NowISO()
	if !opts.Now.IsZero() {
		observedAt = opts.Now.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	declared := declaredMounts(m)
	sorted := make([]MountDecl, len(declared))
	copy(sorted, declared)
	// Go's string comparison is UTF-8 byte order: the one comparator every ordered
	// canonical surface uses across the three SDKs.
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Name < sorted[j].Name })
	tracked := trackedOnce(root)
	var out []StatusResult
	for _, mount := range sorted {
		identity, idOK := NormalizeSource(mount.Source)
		var identityPtr *string
		if idOK {
			id := identity
			identityPtr = &id
		}
		var trackingRefPtr *string
		if mount.TrackingRef != "" {
			tr := mount.TrackingRef
			trackingRefPtr = &tr
		}
		present := idOK && CacheEntryPublished(root, CacheKeyFor(identity, mount.Pin), tracked())
		var verified *bool
		if opts.CheckIntegrity && present {
			v, err := VerifyProjection(root, mount, tracked())
			if err != nil {
				return nil, err
			}
			verified = v
		}
		base := StatusResult{
			Name:           mount.Name,
			SourceIdentity: identityPtr,
			Pin:            mount.Pin,
			TrackingRef:    trackingRefPtr,
			Present:        present,
			Verified:       verified,
		}
		unknown := func(reason string, comparisonRepository, witnessProvenance *string) StatusResult {
			r := base
			r.PinReport = PinReport{
				State:                "unknown",
				ComparedRef:          trackingRefPtr,
				ComparisonRepository: comparisonRepository,
				WitnessProvenance:    witnessProvenance,
				AncestryComplete:     false,
				Reason:               reason,
				ObservedAt:           observedAt,
			}
			return r
		}
		if !idOK {
			out = append(out, unknown("mount-source-unnormalizable", nil, nil))
			continue
		}
		if mount.TrackingRef == "" {
			out = append(out, unknown("mount-no-tracking-ref", nil, nil))
			continue
		}
		if !ValidTrackingRef(mount.TrackingRef) {
			out = append(out, unknown("mount-tracking-ref-invalid", nil, nil))
			continue
		}
		selection := SelectComparison(root, mount, mount.TrackingRef, tracked())
		if selection.Reason != "" {
			out = append(out, unknown(selection.Reason, nil, nil))
			continue
		}
		cr, wp := selection.ComparisonRepository, selection.WitnessProvenance
		comparison := ComparePins(selection.Repo, mount.Pin, selection.TipOid, selection.ComparisonRepository == "managed-store")
		if comparison.Reason != "" {
			out = append(out, unknown(comparison.Reason, &cr, &wp))
			continue
		}
		row := base
		b, a := comparison.Behind, comparison.Ahead
		row.PinReport = PinReport{
			State:                comparison.State,
			Behind:               &b,
			Ahead:                &a,
			ComparedRef:          trackingRefPtr,
			ComparisonRepository: &cr,
			WitnessProvenance:    &wp,
			AncestryComplete:     comparison.AncestryComplete,
			ObservedAt:           observedAt,
		}
		out = append(out, row)
	}
	return out, nil
}

// countRange counts commits in from..to; ok is false when the range cannot be
// counted (missing objects).
func countRange(repo, from, to string, managedStore bool) (int, bool) {
	r := RunGit(append(GitRepoArgs(repo, managedStore), "rev-list", "--count", from+".."+to), "")
	if !r.OK {
		return 0, false
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(r.Stdout)))
	if err != nil {
		return 0, false
	}
	return n, true
}

// ReachabilityResult mirrors the TS ReachabilityResult (nil WitnessRef = null,
// Detail "" = absent).
type ReachabilityResult struct {
	State      string // reachable | unreachable | unknown
	WitnessRef *string
	Detail     string
}

var headSymrefRe = regexp.MustCompile(`(?m)^ref:\s+(\S+)\s+HEAD`)

// CheckPinReachability is the networked conformance probe: is the pin reachable
// from an advertised ref of the source? Advertisement comes from `git ls-remote`
// against the declared source (never a hint: hint-only resolution is
// availability, not conformance). The witness is TrackingRef, or the source's
// advertised HEAD symref when absent. Ancestry is then established by fetching
// the witness ref into the resolver store. Any failure to reach the source
// reports `unknown`, never a guess. The error return carries filesystem
// failures (TS exceptions).
func CheckPinReachability(root string, mount MountDecl, ignoreContext ...*lejiignore.Context) (ReachabilityResult, error) {
	identity, idOK := NormalizeSource(mount.Source)
	if !idOK {
		return ReachabilityResult{State: "unknown", Detail: "source is not a normalizable locator"}, nil
	}
	// Resolve the witness ref: declared, or the source's advertised default branch.
	witnessRef := mount.TrackingRef
	if witnessRef == "" {
		resolved, errKind := ResolveDefaultRef(mount.Source)
		if errKind != "" {
			detail := "the source could not be reached"
			if errKind == "no-symref" {
				detail = "source advertises no HEAD symref"
			}
			return ReachabilityResult{State: "unknown", Detail: detail}, nil
		}
		witnessRef = resolved
	}
	adv := RunGit([]string{"ls-remote", mount.Source, witnessRef}, "")
	if !adv.OK {
		return ReachabilityResult{State: "unknown", WitnessRef: &witnessRef, Detail: "the source could not be reached"}, nil
	}
	line := strings.TrimSpace(string(adv.Stdout))
	if line == "" {
		return ReachabilityResult{State: "unreachable", WitnessRef: &witnessRef, Detail: "source does not advertise " + witnessRef}, nil
	}
	tip := strings.Split(line, "\t")[0]
	// Establish ancestry in the resolver store: fetch the witness ref (full history,
	// no promisor state), then ask whether the pin is an ancestor of its tip.
	if mountsTracked(root) {
		return ReachabilityResult{State: "unknown", WitnessRef: &witnessRef, Detail: "the managed store could not be initialized"}, nil
	}
	store, established, err := establishMountsDir(root, filepath.Join(MountsDir(root), "store", Sha256Hex(identity)), lejiignore.From(ignoreContext...))
	if err != nil {
		return ReachabilityResult{}, err
	}
	if !established {
		return ReachabilityResult{State: "unknown", WitnessRef: &witnessRef, Detail: "the managed store could not be initialized"}, nil
	}
	if !ensureStoreRepo(store) {
		return ReachabilityResult{State: "unknown", WitnessRef: &witnessRef, Detail: "the managed store could not be initialized"}, nil
	}
	fetch := RunGit(append(GitRepoArgs(store, true), "-c", "fetch.recurseSubmodules=no", "fetch", "-q", mount.Source, witnessRef), "")
	if !fetch.OK {
		return ReachabilityResult{State: "unknown", WitnessRef: &witnessRef, Detail: "the witness ref could not be fetched from the source"}, nil
	}
	anc := RunGit(append(GitRepoArgs(store, true), "merge-base", "--is-ancestor", mount.Pin, tip), "")
	if anc.OK {
		return ReachabilityResult{State: "reachable", WitnessRef: &witnessRef}, nil
	}
	// is-ancestor distinguishes "no" (exit 1) from "cannot answer" (missing objects).
	if !hasCommit(store, mount.Pin, true) {
		return ReachabilityResult{State: "unreachable", WitnessRef: &witnessRef, Detail: "the pin is not in the history advertised by the source"}, nil
	}
	return ReachabilityResult{State: "unreachable", WitnessRef: &witnessRef, Detail: "the pin is not an ancestor of " + witnessRef}, nil
}

// EnforcementFinding mirrors the TS EnforcementFinding (Severity always "error").
type EnforcementFinding struct {
	Rule     string
	Severity string
	Message  string
	Path     string
}

// FederationEnforcement is the opt-in federation enforcement for
// `leji validate --federation=<mode>`. `available`: every cleanly declared mount
// must be hydrated AND verified against a reachable object store (a restored or
// unverifiable cache is not evidence). `required`: only mounts the given task
// paths route to (category overlap, the routing algorithm's machine-decidable
// signal) must be available; `requiredWhen` stays the agent's judgment. Never
// mutates; run `mounts hydrate` first. A nil taskMountNames mirrors the TS null.
// The error return carries filesystem failures (TS exceptions).
func FederationEnforcement(root string, m *manifest.Manifest, mode string, taskMountNames map[string]bool) ([]EnforcementFinding, error) {
	var out []EnforcementFinding
	tracked := trackedOnce(root)
	for _, mount := range declaredMounts(m) {
		if mode == "required" && (taskMountNames == nil || !taskMountNames[mount.Name]) {
			continue
		}
		identity, idOK := NormalizeSource(mount.Source)
		if !idOK {
			continue // declaration errors are ordinary validation's
		}
		if !CacheEntryPublished(root, CacheKeyFor(identity, mount.Pin), tracked()) {
			requiredBy := "by --federation=available"
			if mode == "required" {
				requiredBy = "by this task"
			}
			out = append(out, EnforcementFinding{
				Rule:     "mount-enforcement",
				Severity: "error",
				Message:  "mount \"" + mount.Name + "\" is required " + requiredBy + " but is not hydrated; run `leji mounts hydrate`",
				Path:     mount.Name,
			})
			continue
		}
		verified, err := VerifyProjection(root, mount, tracked())
		if err != nil {
			return nil, err
		}
		if verified == nil || !*verified {
			message := "mount \"" + mount.Name + "\" projection cannot be verified (verification prerequisites unavailable: no reachable object store, unresolvable pin, or no writable temp dir); an unverified cache is not evidence"
			if verified != nil {
				message = "mount \"" + mount.Name + "\" projection does not match its pin; re-run `leji mounts hydrate`"
			}
			out = append(out, EnforcementFinding{
				Rule:     "mount-enforcement",
				Severity: "error",
				Message:  message,
				Path:     mount.Name,
			})
		}
	}
	return out, nil
}

// ProjectionDir resolves a mount's hydrated projection directory, or "" when it
// is not materialized here. The cache key is derived from the declaration itself,
// so there is no state file to read and nothing to fall out of step with the
// manifest; a projection counts only when it carries its completion marker, since
// a directory without one is an entry that was never published. A cache the
// repository tracks, or whose tracking git cannot list, is not this machine's:
// tracked is that answer when the caller already has it.
func ProjectionDir(root, source, pin string, tracked ...bool) string {
	identity, ok := NormalizeSource(source)
	if !ok {
		return ""
	}
	key := CacheKeyFor(identity, pin)
	if !CacheEntryPublished(root, key, tracked...) {
		return ""
	}
	return projectionDir(root, key)
}
