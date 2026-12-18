"""Git helpers; every function degrades to None outside a git repository."""

from __future__ import annotations

import os
import re
import stat
import subprocess
from typing import Literal

from .fsx import guard_root, resolved_under_root, rooted

# The only GIT_* variables a lookup that must answer for the directory it NAMED can
# safely inherit. Everything else git reads from the environment can redirect it at
# another repository or another ref store (GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR,
# GIT_NAMESPACE, GIT_OBJECT_DIRECTORY, GIT_REFERENCE_BACKEND, ...), and the list only
# grows with git, so this is an allowlist rather than a list of the known offenders:
# GIT_CEILING_DIRECTORIES can only stop the upward search, which every caller here
# already handles as "not in git", and GIT_EXEC_PATH only locates git's own helpers.
_KEPT_GIT_ENV = ("GIT_CEILING_DIRECTORIES", "GIT_EXEC_PATH")


def _env_for_named_root() -> dict[str, str]:
    """A copy of this process's environment with every GIT_* variable dropped except
    the two that cannot change which repository answers. A copy: `os.environ` itself
    is never mutated."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    for name in _KEPT_GIT_ENV:
        if name in os.environ:
            env[name] = os.environ[name]
    return env


def dir_for_git(directory: str) -> str:
    """The spelling git is handed for a directory: made absolute against the working
    directory and cleaned, as the context layer's root is read. Git changes directory
    through the operating system, which follows a link before the ``..`` after it and cannot
    pass a ``..`` after a name that is missing, is not a directory, or cannot be searched;
    cleaned first, git and the context layer name one directory. The argument comes back as
    given when no working directory can be read, so git fails on it as it would have."""
    try:
        return os.path.abspath(directory)
    except (OSError, ValueError):
        return directory


def _git(
    root: str,
    args: list[str],
    timeout: float = 10,
    env: dict[str, str] | None = None,
) -> str | None:
    try:
        result = subprocess.run(
            ["git", "-C", dir_for_git(root), *args],
            capture_output=True,
            text=True,
            check=True,
            timeout=timeout,  # bound each invocation; mirrors the Node/Go 10s cap
            # `git status` refreshes and can rewrite `.git/index`, and a promisor clone
            # can reach the network from a command documented as offline and
            # non-mutating. The mounts resolver already sets both.
            env={
                **(os.environ if env is None else env),
                "GIT_OPTIONAL_LOCKS": "0",
                "GIT_NO_LAZY_FETCH": "1",
            },
        )
        return result.stdout
    # SubprocessError covers the non-zero exit and the timeout; OSError covers git
    # being absent or the root unusable; ValueError covers an argument this cannot be
    # spelled with at all (an embedded NUL). Every caller here reads None as "git has
    # no answer", so none of them wants an exception instead.
    except (subprocess.SubprocessError, OSError, ValueError):
        return None
    # The same contract for everything else this call could raise: git has no answer.
    except Exception:  # noqa: BLE001 - the rest of the class: git has no answer
        return None


def git_origin_url(root: str) -> str | None:
    """The origin remote URL, or None when not in git or no origin is configured."""
    out = _git(root, ["remote", "get-url", "origin"])
    return out.strip() if out else None


def git_short_revision(root: str, timeout: float) -> str | None:
    """The seven-hex short revision of HEAD at ``root``, or None on anything else: no
    git, no repository, no commit yet, a timeout, or output that is not seven hex
    digits (git widens a short revision when seven would be ambiguous). Callers read
    None as "the revision could not be read", never as "not a checkout".

    The answer is about ``root`` and nothing else, so the environment this call runs
    with keeps no GIT_* variable that could point git somewhere else."""
    out = _git(
        root,
        ["rev-parse", "--short=7", "HEAD"],
        timeout=timeout,
        env=_env_for_named_root(),
    )
    sha = out.strip() if out else ""
    return sha if re.fullmatch(r"[0-9a-f]{7}", sha) else None


def git_toplevel(root: str) -> str | None:
    out = _git(root, ["rev-parse", "--show-toplevel"])
    return out.strip() if out else None


#: What git says of a directory: ``repository`` when it names a working tree for it,
#: ``no-repository`` when there is nothing for git to find or git says there is none, and
#: ``no-answer`` when git did not confirm a repository (git is missing, failed or timed
#: out) and the run cannot rule one out: a ``.git`` entry stands at or above the
#: directory, an entry on the way up cannot be read, or ``GIT_DIR``, ``GIT_WORK_TREE`` or
#: ``GIT_COMMON_DIR`` is inherited.
GitAnswer = Literal["repository", "no-repository", "no-answer"]

#: The words every output uses where git gave no answer.
GIT_NO_ANSWER = "git gave no answer here (git is missing, failed or timed out)"

#: The variables that point git at a repository other than the one found from the root.
_REPOSITORY_LOCATION_ENV = ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR")


def _lstat_or_absent(path: str) -> os.stat_result | None:
    """The entry's own status, or None when the file system answers that there is no
    such entry. Any other failure raises: the entry could not be read."""
    try:
        return os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return None


def _ceiling_key(directory: str) -> str:
    """A directory as a ceiling is compared: without one trailing separator."""
    return directory[:-1] if directory.endswith(("/", os.sep)) else directory


#: What separates names in a path, as git reads one: ``/``, and on Windows ``\`` as well.
_SEPARATOR = re.compile(r"[\\/]" if os.sep == "\\" else "/")


def _split_root(path: str) -> tuple[str, list[str]]:
    """A path's root, its drive and one separator where it has them, and its names."""
    drive, rest = os.path.splitdrive(path)
    root = drive + rest[:1] if _SEPARATOR.match(rest) else drive
    return root, _SEPARATOR.split(path[len(root) :])


def _resolved_ceiling(entry: str) -> str | None:
    """A ceiling entry resolved as git resolves one: name by name, each link followed where
    it stands, each ``..`` taken from what is resolved so far, the names kept as written.
    None where the entry names no directory that stands: a name that cannot be read, or
    too many links."""
    directory, names = _split_root(entry)
    links = 0
    while names:
        name = names.pop(0)
        if name in ("", "."):
            continue
        if name == "..":
            directory = os.path.dirname(directory)
            continue
        following = os.path.join(directory, name)
        try:
            if not stat.S_ISLNK(os.lstat(following).st_mode):
                directory = following
                continue
            links += 1
            if links > 32:
                return None
            target = os.readlink(following)
        except (OSError, ValueError):
            return None
        root, more = _split_root(target)
        if os.path.isabs(target):
            directory = root
        names[:0] = more
    return directory


def _ceiling_directories() -> set[str]:
    """The directories ``GIT_CEILING_DIRECTORIES`` names, as git reads them: absolute
    entries only, each resolved, except that after an empty entry they are taken as
    written. An entry that names no directory that stands is left out."""
    ceilings: set[str] = set()
    resolve = True
    for entry in os.environ.get("GIT_CEILING_DIRECTORIES", "").split(os.pathsep):
        if entry == "":
            resolve = False
        if not os.path.isabs(entry):
            continue
        resolved = _resolved_ceiling(entry) if resolve else entry
        if resolved is not None:
            ceilings.add(_ceiling_key(resolved))
    return ceilings


def _repository_evidence(root: str) -> str:
    """The nearest ``.git`` from ``root`` upward, stopping below a directory
    ``GIT_CEILING_DIRECTORIES`` names, as git's own search stops: ``absent`` when every
    directory answers that there is no such entry; ``degraded`` when it is a regular file
    of one ``gitdir: <path>`` line whose path, as the operating system resolves it from the
    file's directory, is not there; ``unreadable`` when an entry or that file cannot be
    read; ``present`` for anything else, a directory, a link or a file naming a place that
    exists among them."""
    try:
        ceilings = _ceiling_directories()
        directory = guard_root(root)
        while True:
            dot_git = os.path.join(directory, ".git")
            st = _lstat_or_absent(dot_git)
            if st is not None:
                if not stat.S_ISREG(st.st_mode):
                    return "present"
                with open(dot_git, "rb") as f:
                    text = f.read().decode("utf-8")
                line = re.sub(r"\r?\n\Z", "", text)
                if "\r" in line or "\n" in line:
                    return "present"
                if not line.startswith("gitdir: "):
                    return "unreadable"
                target = os.path.join(directory, line[len("gitdir: ") :])
                return "degraded" if _lstat_or_absent(target) is None else "present"
            parent = os.path.dirname(directory)
            if parent == directory or _ceiling_key(parent) in ceilings:
                return "absent"
            directory = parent
    except (OSError, ValueError):
        return "unreadable"


def git_answer(root: str) -> GitAnswer:
    """The :data:`GitAnswer` for ``root``. Git's toplevel read decides ``repository``.
    Otherwise only positive evidence gives ``no-repository``: the file system showing no
    ``.git``, or a ``.git`` file naming metadata that is not there, or git's own first line
    of standard error beginning ``fatal: not a git repository`` after git ran to its own
    exit. Neither counts when this process inherits ``GIT_DIR``, ``GIT_WORK_TREE`` or
    ``GIT_COMMON_DIR``, with any value: those point git at a repository the walk never
    examined, and no other variable moves where git looks. Everything else, a missing git,
    a timeout, a signal, any other message and an entry that cannot be read among them, is
    ``no-answer``. Never raises."""
    result: subprocess.CompletedProcess[bytes] | None
    try:
        result = subprocess.run(
            ["git", "-C", dir_for_git(root), "rev-parse", "--show-toplevel"],
            capture_output=True,
            check=False,
            timeout=10,
            env={**os.environ, "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_LAZY_FETCH": "1", "LC_ALL": "C"},
        )
    # The same contract as `_git`: a timeout, a missing git, an unusable argument, or
    # anything else this call could raise, is git giving no answer.
    except Exception:  # noqa: BLE001 - the rest of the class: git has no answer
        result = None
    if result is not None and result.returncode == 0 and result.stdout.strip() != b"":
        return "repository"
    exited = result is not None and result.returncode > 0
    stderr = result.stderr if result is not None else b""
    elsewhere = any(name in os.environ for name in _REPOSITORY_LOCATION_ENV)
    evidence = _repository_evidence(root)
    if evidence in ("absent", "degraded"):
        return "no-answer" if elsewhere else "no-repository"
    if evidence == "unreadable" or not exited or elsewhere:
        return "no-answer"
    first = stderr.split(b"\n", 1)[0].removesuffix(b"\r")
    return "no-repository" if first.startswith(b"fatal: not a git repository") else "no-answer"


def git_last_modified(root: str, rel_path: str) -> str | None:
    """Last commit date (YYYY-MM-DD); None when untracked or dirty."""
    status = _git(root, ["status", "--porcelain", "--", rel_path])
    if status is None or status.strip() != "":
        return None
    out = _git(root, ["log", "-1", "--format=%cs", "--", rel_path])
    date = out.strip() if out else ""
    return date or None


def tracked_under(root: str, rel: str) -> list[str] | None:
    """Tracked files under a repository-relative path, or None when ``root`` is not
    in git. Backs the onboarding-workspace preflight: ``.leji/`` must hold no tracked
    files before private artifacts may land there."""
    top = git_toplevel(root)
    if not top:
        return None
    out = _git(root, ["ls-files", "--", rel])
    if out is None:
        return None
    return [s.strip() for s in out.split("\n") if s.strip()]


def working_tree_clean(root: str) -> bool | None:
    """Working-tree state for the init/adopt dirty-guard. Returns None when ``root``
    is not inside a git repository (no commit-backed undo exists, so the guard does
    not apply); True when the tree is clean; False when there are uncommitted
    changes (staged, unstaged, or untracked). The guard refuses to mutate a dirty
    tree so its writes stay cleanly reversible with ``git restore``/``git clean``."""
    top = git_toplevel(root)
    if not top:
        return None
    status = _git(top, ["status", "--porcelain", "--untracked-files=all"])
    if status is None:
        return None
    return status.strip() == ""


def git_show_head(root: str, rel_path: str) -> str | None:
    """File content at HEAD; None for new files, no git, or no HEAD yet."""
    top = git_toplevel(root)
    if not top:
        return None
    # Both sides resolved: on macOS /tmp is a symlink and git reports the resolved
    # toplevel, which would break the relative-path computation. The declared path is
    # walked from the root, so a link that leaves the root has no baseline, and the path
    # handed to git is where it leads, in the case the filesystem holds; a file missing
    # from the working tree still names its committed copy.
    resolved_top = guard_root(top)
    resolved_file = resolved_under_root(root, str(rooted(root, rel_path)))
    if resolved_file is None:
        return None
    from_top = os.path.relpath(resolved_file, resolved_top).replace(os.sep, "/")
    return _git(root, ["show", f"HEAD:{from_top}"])
