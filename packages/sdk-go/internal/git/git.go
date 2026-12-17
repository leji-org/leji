// Package git shells to the git binary for the changelog append-only baseline
// and index lastModified dates, mirroring git.ts / gitutil.py. Every helper
// degrades to a zero value outside a git repository.
package git

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/leji-org/leji/packages/sdk-go/internal/fsx"
)

// gitTimeout bounds each git invocation; on timeout the helper degrades to the
// same zero value it returns when git is unavailable.
const gitTimeout = 10 * time.Second

// DirForGit is the spelling git is handed for a directory: made absolute against the
// working directory and cleaned, as the context layer's root is read. Git changes directory
// through the operating system, which follows a link before the `..` after it and cannot
// pass a `..` after a name that is missing, is not a directory, or cannot be searched;
// cleaned first, git and the context layer name one directory. The argument comes back as
// given when no working directory can be read, so git fails on it as it would have.
func DirForGit(dir string) string {
	abs, err := fsx.Absolute(dir)
	if err != nil {
		return dir
	}
	return abs
}

func run(root string, args ...string) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), gitTimeout)
	defer cancel()
	full := append([]string{"-C", DirForGit(root)}, args...)
	cmd := exec.CommandContext(ctx, "git", full...)
	// `git status` refreshes and can rewrite `.git/index`, and a promisor clone can
	// reach the network from a command documented as offline and non-mutating. The
	// mounts resolver already sets both; these are the same guarantees everywhere else.
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1")
	out, err := cmd.Output()
	if err != nil {
		return "", false
	}
	return string(out), true
}

// OriginURL returns the origin remote URL, or ("", false) when not in git or
// no origin is configured.
func OriginURL(root string) (string, bool) {
	out, ok := run(root, "remote", "get-url", "origin")
	if !ok {
		return "", false
	}
	s := strings.TrimSpace(out)
	if s == "" {
		return "", false
	}
	return s, true
}

// Toplevel returns the absolute path of the git worktree containing root, or
// ("", false) when not in git.
func Toplevel(root string) (string, bool) {
	out, ok := run(root, "rev-parse", "--show-toplevel")
	if !ok {
		return "", false
	}
	s := strings.TrimSpace(out)
	if s == "" {
		return "", false
	}
	return s, true
}

// Class is what git says of a directory: Repository when it names a working tree for
// it, NoRepository when there is nothing for git to find or git says there is none, and
// NoAnswer when git did not confirm a repository (git is missing, failed or timed out)
// and the run cannot rule one out: a `.git` entry stands at or above the directory, an
// entry on the way up cannot be read, or GIT_DIR, GIT_WORK_TREE or GIT_COMMON_DIR is
// inherited.
type Class string

const (
	Repository   Class = "repository"
	NoRepository Class = "no-repository"
	NoAnswer     Class = "no-answer"
)

// NoAnswerText is the words every output uses where git gave no answer.
const NoAnswerText = "git gave no answer here (git is missing, failed or timed out)"

// evidence is what the file system shows of the nearest `.git` at or above a directory.
type evidence int

const (
	evidenceAbsent evidence = iota
	evidenceDegraded
	evidenceUnreadable
	evidencePresent
)

// noSuchEntry reports whether the file system answered that there is no such entry.
func noSuchEntry(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR)
}

// ceilingKey is a directory as a ceiling is compared: without one trailing separator.
func ceilingKey(dir string) string {
	if strings.HasSuffix(dir, "/") || strings.HasSuffix(dir, string(filepath.Separator)) {
		return dir[:len(dir)-1]
	}
	return dir
}

// splitRoot is a path's root, its volume and one separator where it has them, and its
// names, separated as git reads them: by '/', and on Windows by '\' as well.
func splitRoot(p string) (string, []string) {
	root := filepath.VolumeName(p)
	if len(root) < len(p) && os.IsPathSeparator(p[len(root)]) {
		root = p[:len(root)+1]
	}
	names := strings.FieldsFunc(p[len(root):], func(r rune) bool {
		return r < utf8.RuneSelf && os.IsPathSeparator(byte(r))
	})
	return root, names
}

// resolvedCeiling is a ceiling entry resolved as git resolves one: name by name, each
// link followed where it stands, each `..` taken from what is resolved so far, the names
// kept as written. False where the entry names no directory that stands: a name that
// cannot be read, or too many links.
func resolvedCeiling(entry string) (string, bool) {
	dir, names := splitRoot(entry)
	for links := 0; len(names) > 0; {
		name := names[0]
		names = names[1:]
		switch name {
		case ".":
			continue
		case "..":
			dir = filepath.Dir(dir)
			continue
		}
		next := filepath.Join(dir, name)
		info, err := os.Lstat(next)
		if err != nil {
			return "", false
		}
		if info.Mode()&fs.ModeSymlink == 0 {
			dir = next
			continue
		}
		if links++; links > 32 {
			return "", false
		}
		target, err := os.Readlink(next)
		if err != nil {
			return "", false
		}
		root, more := splitRoot(target)
		if filepath.IsAbs(target) {
			dir = root
		}
		names = append(more, names...)
	}
	return dir, true
}

// ceilingDirectories is the set of directories GIT_CEILING_DIRECTORIES names, as git
// reads them: absolute entries only, each resolved, except that after an empty entry
// they are taken as written. An entry that names no directory that stands is left out.
func ceilingDirectories() map[string]bool {
	ceilings := map[string]bool{}
	resolve := true
	for _, entry := range strings.Split(os.Getenv("GIT_CEILING_DIRECTORIES"), string(filepath.ListSeparator)) {
		if entry == "" {
			resolve = false
		}
		if !filepath.IsAbs(entry) {
			continue
		}
		if resolve {
			resolved, ok := resolvedCeiling(entry)
			if !ok {
				continue
			}
			entry = resolved
		}
		ceilings[ceilingKey(entry)] = true
	}
	return ceilings
}

// repositoryEvidence walks from R upward to the nearest `.git`, stopping below a
// directory GIT_CEILING_DIRECTORIES names, as git's own search stops: absent when every
// directory answers that there is no such entry; degraded when it is a regular file of
// one `gitdir: <path>` line whose path, as the operating system resolves it from the
// file's directory, is not there; unreadable when an entry or that file cannot be read;
// present for anything else, a directory, a link or a file naming a place that exists
// among them.
func repositoryEvidence(R string) evidence {
	ceilings := ceilingDirectories()
	for dir := R; ; {
		dotGit := filepath.Join(dir, ".git")
		info, err := os.Lstat(dotGit)
		if err == nil {
			if !info.Mode().IsRegular() {
				return evidencePresent
			}
			data, err := os.ReadFile(dotGit)
			if err != nil || !utf8.Valid(data) {
				return evidenceUnreadable
			}
			line := string(data)
			if l, ok := strings.CutSuffix(line, "\n"); ok {
				line = strings.TrimSuffix(l, "\r")
			}
			if strings.ContainsAny(line, "\r\n") {
				return evidencePresent
			}
			target, ok := strings.CutPrefix(line, "gitdir: ")
			if !ok {
				return evidenceUnreadable
			}
			if !filepath.IsAbs(target) {
				target = dir + string(filepath.Separator) + target
			}
			switch _, err := os.Lstat(target); {
			case err == nil:
				return evidencePresent
			case noSuchEntry(err):
				return evidenceDegraded
			default:
				return evidenceUnreadable
			}
		}
		if !noSuchEntry(err) {
			return evidenceUnreadable
		}
		parent := filepath.Dir(dir)
		if parent == dir || ceilings[ceilingKey(parent)] {
			return evidenceAbsent
		}
		dir = parent
	}
}

// Answer is the Class for root. Git's toplevel read decides Repository. Otherwise only
// positive evidence gives NoRepository: the file system showing no `.git`, or a `.git`
// file naming metadata that is not there, or git's own first line of standard error
// beginning `fatal: not a git repository` after git ran to its own exit. Neither counts
// when this process inherits GIT_DIR, GIT_WORK_TREE or GIT_COMMON_DIR, with any value:
// those point git at a repository the walk never examined, and no other variable moves
// where git looks. Everything else, a missing git, a timeout, a signal, any other
// message and an entry that cannot be read among them, is NoAnswer.
func Answer(root string) Class {
	ctx, cancel := context.WithTimeout(context.Background(), gitTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "-C", DirForGit(root), "rev-parse", "--show-toplevel")
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1", "LC_ALL=C")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err == nil && strings.TrimSpace(string(out)) != "" {
		return Repository
	}
	var exitErr *exec.ExitError
	exited := errors.As(err, &exitErr) && exitErr.ExitCode() > 0 && ctx.Err() == nil
	elsewhere := false
	for _, name := range []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"} {
		if _, ok := os.LookupEnv(name); ok {
			elsewhere = true
		}
	}
	switch repositoryEvidence(fsx.GuardRoot(root)) {
	case evidenceAbsent, evidenceDegraded:
		if elsewhere {
			return NoAnswer
		}
		return NoRepository
	case evidenceUnreadable:
		return NoAnswer
	}
	if !exited || elsewhere {
		return NoAnswer
	}
	first, _, _ := bytes.Cut(stderr.Bytes(), []byte("\n"))
	if bytes.HasPrefix(bytes.TrimSuffix(first, []byte("\r")), []byte("fatal: not a git repository")) {
		return NoRepository
	}
	return NoAnswer
}

// LastModified returns the last commit date (YYYY-MM-DD) of a file, or ("",
// false) when untracked, modified in the working tree, or outside git.
func LastModified(root, relPath string) (string, bool) {
	status, ok := run(root, "status", "--porcelain", "--", relPath)
	if !ok || strings.TrimSpace(status) != "" {
		return "", false
	}
	out, ok := run(root, "log", "-1", "--format=%cs", "--", relPath)
	if !ok {
		return "", false
	}
	date := strings.TrimSpace(out)
	if date == "" {
		return "", false
	}
	return date, true
}

// TrackedUnder returns the tracked files under a repository-relative path; ok
// is false when root is not in git. Backs the onboarding-workspace preflight:
// `.leji/` must hold no tracked files before private artifacts may land there.
func TrackedUnder(root, rel string) (files []string, ok bool) {
	if _, inGit := Toplevel(root); !inGit {
		return nil, false
	}
	out, ran := run(root, "ls-files", "--", rel)
	if !ran {
		return nil, false
	}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line != "" {
			files = append(files, line)
		}
	}
	return files, true
}

// WorkingTreeClean backs the init/adopt dirty-guard. isRepo is false outside git
// or on failure (no commit-backed undo exists, so the guard does not apply);
// when true, clean reports no uncommitted changes (staged, unstaged, untracked).
func WorkingTreeClean(root string) (clean bool, isRepo bool) {
	top, ok := Toplevel(root)
	if !ok {
		return false, false
	}
	status, ok := run(top, "status", "--porcelain", "--untracked-files=all")
	if !ok {
		return false, false
	}
	return strings.TrimSpace(status) == "", true
}

// ShowHead returns the content of the file at HEAD, or ("", false) for a new
// file, no git, or no HEAD yet.
func ShowHead(root, relPath string) (string, bool) {
	top, ok := Toplevel(root)
	if !ok {
		return "", false
	}
	// Both sides resolved: on macOS /tmp is a symlink and git reports the resolved
	// toplevel, which would break the relative-path computation. The declared path is
	// walked from the root, so a link that leaves the root has no baseline, and the path
	// handed to git is where it leads, in the case the filesystem holds; a file missing
	// from the working tree still names its committed copy. The walk's location is
	// absolute whatever the root's spelling, so the default root of "." still yields a
	// path filepath.Rel can relate to the absolute toplevel.
	resolvedTop := fsx.GuardRoot(top)
	resolvedFile, ok := fsx.ResolvedUnderRoot(root, filepath.Join(root, relPath))
	if !ok {
		return "", false
	}
	rel, err := filepath.Rel(resolvedTop, resolvedFile)
	if err != nil {
		return "", false
	}
	fromTop := fsx.ToPosix(rel)
	return run(root, "show", "HEAD:"+fromTop)
}
