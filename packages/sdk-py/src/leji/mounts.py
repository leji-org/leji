"""The federation resolver: materializes a mount's pinned layer projection into
the gitignored cache under ``.leji/mounts/`` (distribution.md pattern 3).

Mirrors packages/sdk/src/lib/mounts.ts byte-for-byte in behavior and output.

Contracts:
- The pin is resolved from a git object store, never a working tree.
- the projection includes the closure ``spec/distribution.md`` defines for a
  mount. Gitlinks are recorded in metadata, never materialized; LFS pointers
  extract as the pointers they are.
- Caches are keyed by sha256(source identity \\n pin \\n cache format version) and
  published by rename-if-absent under a ``complete`` marker; no global lock.
- The sidecar is evidence, never proof: verification reads the object store.
- No network unless the caller passes fetch=True (git fetch into the
  resolver-managed store); everything else is offline.
- The witness namespace is the resolver's own: ``hydrate --fetch`` and ``update-pin --fetch``
  write refs/leji-witness/v1/ in the managed store, so pin
  ancestry has a ref to compare against without ``status`` ever fetching.
"""

from __future__ import annotations

import datetime as dt
import errno
import functools
import hashlib
import json
import os
import posixpath
import re
import secrets
import shutil
import stat as statmod
import subprocess
import sys
import tempfile
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, cast

from .fsx import (
    guard_root,
    mkdirp_guarded,
    resolved_under_root,
    resolved_within_root,
    rooted,
    rooted_text,
)
from .gitutil import dir_for_git
from .layout import MOUNTS_REL
from .leji_ignore import (
    LejiIgnoreContext,
    ensure_leji_ignore_file,
    new_leji_ignore_context,
)
from .manifest import Manifest, all_strings_scalar
from .schemas import schema_errors

# The single cache-invalidation epoch: bump it and every key changes.
# "2": the projection closure (boot profile, machine artifacts, category indexes,
# bound agent profiles, indexed governed paths) replaced the root-tree-only
# extraction; entries under "1" hold incomplete projections for the same pin.
CACHE_FORMAT_VERSION = "2"

# The resolver-owned witness namespace in the managed store, and the pin
# namespace that keeps the version of record from being pruned.
WITNESS_REF_NAMESPACE = "refs/leji-witness"
PIN_REF_NAMESPACE = "refs/leji-pin"

# Normative projection limits, identical across SDKs.
MAX_PROJECTION_FILES = 65536
MAX_PROJECTION_BYTES = 2 * 1024 * 1024 * 1024
MAX_PROJECTION_PATH = 4096

# What one whole-tree listing may occupy in transport.
#
# This bounds tree *metadata* -- one mode/type/oid/path record per entry in the
# pinned commit -- not projected content, which is what MAX_PROJECTION_BYTES caps.
# The two are deliberately different numbers: the listing enumerates the entire
# repository so that selection can happen in-process, so capping it at the content
# limit would fail a large repository that holds a perfectly small valid
# projection. At the normative 65,536-file limit this leaves about 4 KiB per entry,
# against a path limit of MAX_PROJECTION_PATH and roughly 60 bytes of fixed record
# overhead.
MAX_TREE_LISTING_BYTES = 256 * 1024 * 1024

# Node's execFileSync default, applied to every other git call so a runaway
# output fails the same way in all three SDKs.
_DEFAULT_MAX_BUFFER = 64 * 1024 * 1024

# Why a projection failed, tagged where the failure is created and carried outward
# unchanged. "unavailable" is degraded knowledge of the pinned layer (the
# declaration is sound; the pin's content is missing or malformed), "safety" is a
# guard the projection refuses to cross. Nothing downstream re-derives the class
# from the detail text: a stable sentence is output, never a classifier.
ProjectionFailureKind = Literal["unavailable", "safety"]


@dataclass
class MountDecl:
    name: str
    source: str
    pin: str
    tracking_ref: str | None = None


@dataclass
class GitResult:
    ok: bool
    stdout: bytes
    # git's exit status: callers that read an answer out of it (merge-base) must
    # separate the answer's exit codes from operational failure. None = unknown.
    code: int | None = None
    error: str | None = None
    # The output did not fit ``max_buffer``. Tagged here, where the reader still
    # knows why it stopped, so no caller has to recognize a transport failure by
    # its message.
    overflowed: bool = False
    # No git program could be found: the one failure a caller may read as "no git here".
    missing: bool = False


@dataclass
class ObjectSource:
    repo: str | None
    kind: str | None  # 'hint' | 'store' | 'submodule' | None
    ambiguous: bool = False


@dataclass
class FetchResult:
    repo: str | None
    # Set only when this run attempted the witness refresh and it did not publish.
    # The run reporting on itself, never a remembered observation.
    witness_refresh_failed: bool = False
    error: str | None = None
    # The witness reason travels beside the flag, never in ``error``: that one is
    # the store's own failure, and a mount whose store WAS established must not
    # start reporting the witness reason as the reason nothing holds its pin.
    witness_error: str | None = None


@dataclass
class WitnessRefresh:
    """What one witness refresh did, and (when it did not publish) which half
    did not happen, in stable Leji-authored text."""

    ok: bool
    error: str | None = None


@dataclass
class ProjectionResult:
    ok: bool
    error: str | None = None
    # Set with ``error``, never without it.
    kind: str | None = None
    commit: str | None = None
    tree: str | None = None
    files: int | None = None
    bytes: int | None = None
    gitlinks: list[dict[str, str]] | None = None
    sibling_name: str | None = None


@dataclass
class HydrateResult:
    outcomes: list[dict[str, object]]
    fatal: str | None = None
    #: The resolver's own reason for the one ``--fetch`` act that failed per
    #: mount, keyed by mount name, for the caller's findings; it is a transport,
    #: never a document member, and the writers of ``mounts hydrate --json`` pick
    #: their fields explicitly so it is never serialized.
    reasons: dict[str, str] = field(default_factory=dict)


def read_text_within(
    root: str, abs_path: Path, *, keep_line_endings: bool = False, errors: str = "strict"
) -> str | None:
    """Read a declared file's text, only if it is a regular file whose real path
    stays within ``root``. Returns None when missing, not a regular file, or
    symlinked out of root. Mirrors Node's readTextWithin; the single shared
    implementation for resolver-state reads (validate.py imports it too).

    Containment is judged first and existence second, the order the link resolver
    already uses, so the trust-boundary idiom reads the same way everywhere. Both
    must pass, so the returned value is unchanged either way.

    The default read is Python's text mode, which turns CRLF and a carriage return
    on its own into a line feed. A reader of a grammar that splits lines on LF alone,
    as the ``leji-mounts`` block's does, asks for the endings kept, which is the text
    Node's and Go's reads already hand their parsers.

    The default decoding is the strict one, so a file that is not valid UTF-8 raises. A
    caller reading a governed document passes ``errors=GOVERNED_TEXT_ERRORS`` and reads it
    as the reference SDK does; the other callers read files that are not governed
    documents and keep the strict read."""
    p = Path(abs_path)
    if not resolved_within_root(root, p) or not p.is_file():
        return None
    if keep_line_endings:
        with p.open(encoding="utf-8", errors=errors, newline="") as f:
            return f.read()
    return p.read_text(encoding="utf-8", errors=errors)


_SCP_RE = re.compile(r"^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(?!//)(.+)$")
_URL_RE = re.compile(r"^(https|ssh)://(?:([^@/]+)@)?([A-Za-z0-9.-]+)(?::(\d+))?/(.*)$")


def normalize_source(raw: str) -> str | None:
    """Normalize a repository locator to its canonical identity: https://, ssh://,
    or SCP-style (git@host:path, rewritten to ssh://git@host/path). Lowercases
    scheme and host, strips userinfo except the ssh user, strips one trailing "/"
    and one trailing ".git". Returns None for anything else (local paths belong
    in hints)."""
    s = raw.strip()
    if s == "":
        return None
    # SCP-style: user@host:path (no scheme, single colon before the path).
    scp = _SCP_RE.match(s)
    if scp:
        s = f"ssh://{scp.group(1)}@{scp.group(2)}/{scp.group(3)}"
    m = _URL_RE.match(s)
    if not m:
        return None
    scheme = m.group(1).lower()
    user = m.group(2)
    host = m.group(3).lower()
    port = f":{m.group(4)}" if m.group(4) else ""
    p = m.group(5)
    p = p.removesuffix("/")
    p = p.removesuffix(".git")
    if p == "" or "\\" in p:
        return None
    # Userinfo is stripped except the ssh user; credentials never enter identities.
    user_part = f"{user.split(':')[0]}@" if scheme == "ssh" and user else ""
    return f"{scheme}://{user_part}{host}{port}/{p}"


def sha256_hex(data: str | bytes) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def cache_key_for(source_identity: str, pin: str) -> str:
    return sha256_hex(f"{source_identity}\n{pin}\n{CACHE_FORMAT_VERSION}")


def _join(*parts: str) -> str:
    """Node's path.join: join then normalize, so '.'/'..' segments collapse
    ('host' + '../sibling' -> 'sibling'). os.path.join alone does not normalize,
    which would leak into emitted paths (repository, projection path). Each part after
    the first is appended as text, as path.join appends it, so a part a layer authors
    (a submodule path, a mounted tree's own entry) can never replace what precedes it
    with an anchor of its own."""
    return os.path.normpath(functools.reduce(lambda a, b: rooted_text(a, b, os.sep), parts))


def mounts_dir(root: str) -> str:
    return _join(root, *MOUNTS_REL.split("/"))


def _establish_mounts_dir(
    root: str, dir_abs: str, ignore_context: LejiIgnoreContext | None = None
) -> str | None:
    """Establish one mounts DESTINATION (a managed store, a cache entry, a staging
    directory) through the write chokepoint, and hand back the RESOLVED directory it
    was created at. None when the rule refuses it: a planted ``.leji/mounts`` symlink
    into another role or out of the repository is caught here, once, instead of being
    followed by every per-entry write underneath.

    The per-entry protocol below (hashed identities, contained relative paths, the
    symlink-escape rules, publish-by-rename) is the declared exception to the
    chokepoint, and it holds only because every one of its acts happens under a root
    this function checked and returned, never under a path re-joined from ``root``."""
    # Every caller builds `dir_abs` under the `root` it hands here, so it is spelled
    # under the resolved root the chokepoint is handed, which is the one it holds.
    root_real = guard_root(root)
    established = mkdirp_guarded(
        root_real, os.path.join(root_real, os.path.relpath(dir_abs, root)), MOUNTS_REL
    )
    if not established.ok:
        return None
    # A role under ``.leji/`` now exists, so the tool's own ignore file is ensured here
    # as it is at every other establisher. A refusal is this destination refusing: the
    # caller reports it as it reports any destination it could not establish.
    if ensure_leji_ignore_file(root, ignore_context) == "refused":
        return None
    return established.real


def read_hints(root: str) -> dict[str, str]:
    """Machine-local resolution hints (never committed): .leji/mounts.local.json."""
    raw = read_text_within(root, rooted(root, ".leji/mounts.local.json"))
    if raw is None:
        return {}
    try:
        parsed = json.loads(raw)
        out: dict[str, str] = {}
        mounts = parsed.get("mounts") if isinstance(parsed, dict) else None
        for name, entry in (mounts if isinstance(mounts, dict) else {}).items():
            if isinstance(entry, dict):
                repo = entry.get("repo")
                if isinstance(repo, str) and repo != "":
                    out[name] = repo
        return out
    except Exception:  # noqa: BLE001 - any parse failure reads as unavailable, as the TS and Go ports read it
        return {}


# Configuration every git process the resolver starts runs under. A command-line value
# is read after every configuration file, so these win over the repository's own.
#
# A store, a hint and a submodule are repositories this code did not write every byte
# of, and git runs a repository's hooks on ordinary commands. No hook is ever wanted
# here, so the hooks path names a place no file can stand under on any platform: below
# a device on POSIX, and through a name Windows does not allow on Windows, where
# ``/dev/null`` alone is an ordinary path any user can create. The two event switches
# stop hooks that configuration defines, on the git versions that honour them. No
# declared source is reached through the ``ext`` transport, whose address is a command
# line. This is a short list and not a sandbox: git still reads the rest of a
# repository's configuration.
_GIT_OVERRIDES = (
    "-c",
    "core.hooksPath=/dev/null/?",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "hook.reference-transaction.enabled=false",
    "-c",
    "hook.pre-auto-gc.enabled=false",
)

# The resolver writes each pathspec's magic itself and asks git to read it as written,
# so the variables that change how git reads every pathspec are not passed on.
_PATHSPEC_VARIABLES = frozenset(
    {
        "GIT_LITERAL_PATHSPECS",
        "GIT_GLOB_PATHSPECS",
        "GIT_NOGLOB_PATHSPECS",
        "GIT_ICASE_PATHSPECS",
    }
)


def without_pathspec_variables(
    env: Mapping[str, str], platform: str = sys.platform
) -> dict[str, str]:
    """``env`` without the pathspec variables. Windows reads an environment name without
    regard to case, so there a name in any case is removed."""
    fold = platform == "win32"
    return {
        name: value
        for name, value in env.items()
        if (name.upper() if fold else name) not in _PATHSPEC_VARIABLES
    }


def without_ext_transport(env: Mapping[str, str], platform: str = sys.platform) -> dict[str, str]:
    """``env`` with the entry ``ext`` taken out of an inherited ``GIT_ALLOW_PROTOCOL``. Git
    reads that list in place of the ``protocol.*.allow`` configuration, so an ``ext`` entry
    there would reopen the transport the overrides close. Every other entry stays, in
    order, and a list that held only ``ext`` becomes empty, which allows nothing: the
    user's restriction is never widened. The name is matched as the pathspec variables
    are."""
    fold = platform == "win32"
    return {
        name: ":".join(entry for entry in value.split(":") if entry != "ext")
        if (name.upper() if fold else name) == "GIT_ALLOW_PROTOCOL"
        else value
        for name, value in env.items()
    }


#: The inherited names that begin ``GIT_`` and still reach the git processes the resolver
#: starts. None of them says where a repository, an object store, a ref store, an index or
#: a work tree is.
_MOUNTS_KEPT_GIT_ENV = frozenset(
    {
        # The bounds of git's upward search for a repository.
        "GIT_CEILING_DIRECTORIES",
        "GIT_DISCOVERY_ACROSS_FILESYSTEM",
        # Where git's own programs are installed.
        "GIT_EXEC_PATH",
        # The program fetch runs in place of ssh, and how its arguments are spelled.
        "GIT_SSH",
        "GIT_SSH_COMMAND",
        "GIT_SSH_VARIANT",
        # The program git asks for a password.
        "GIT_ASKPASS",
        # The proxy for the git protocol.
        "GIT_PROXY_COMMAND",
        # Which protocols may be used: each can only refuse a transport.
        "GIT_ALLOW_PROTOCOL",
        "GIT_PROTOCOL_FROM_USER",
        # TLS to the server.
        "GIT_SSL_NO_VERIFY",
        "GIT_SSL_CAINFO",
        "GIT_SSL_CAPATH",
        "GIT_SSL_CERT",
        "GIT_SSL_KEY",
        "GIT_SSL_CERT_PASSWORD_PROTECTED",
        "GIT_SSL_CERT_TYPE",
        "GIT_SSL_KEY_TYPE",
        "GIT_SSL_VERSION",
        "GIT_SSL_CIPHER_LIST",
        # An HTTPS proxy.
        "GIT_HTTP_PROXY_AUTHMETHOD",
        "GIT_PROXY_SSL_CAINFO",
        "GIT_PROXY_SSL_CERT",
        "GIT_PROXY_SSL_KEY",
        "GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED",
        # HTTP behaviour.
        "GIT_HTTP_USER_AGENT",
        "GIT_HTTP_LOW_SPEED_LIMIT",
        "GIT_HTTP_LOW_SPEED_TIME",
        "GIT_HTTP_MAX_REQUESTS",
        "GIT_HTTP_KEEPALIVE_IDLE",
        "GIT_HTTP_KEEPALIVE_INTERVAL",
        "GIT_HTTP_KEEPALIVE_COUNT",
        "GIT_HTTP_RETRY_AFTER",
        "GIT_HTTP_MAX_RETRIES",
        "GIT_HTTP_MAX_RETRY_TIME",
        "GIT_CURL_FTP_NO_EPSV",
        # Where the user's git configuration comes from, with the numbered pairs below.
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_CONFIG_COUNT",
        # Git's switch that makes every repository look owned by another user: it can only make
        # git refuse a repository.
        "GIT_TEST_ASSUME_DIFFERENT_OWNER",
    }
)

#: The numbered configuration pairs ``GIT_CONFIG_COUNT`` counts, matched in full.
_MOUNTS_KEPT_GIT_ENV_INDEXED = re.compile(r"GIT_CONFIG_(KEY|VALUE)_[0-9]+")

#: Upper-cases the ASCII letters of a name and nothing else.
_ASCII_UPPER = str.maketrans("abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ")


def _inherited_env_for_git(
    inherited: Mapping[str, str] | None = None, windows: bool | None = None
) -> dict[str, str]:
    """The inherited part of a resolver git process's environment: ``inherited`` without
    the names that begin ``GIT_``, except the kept ones. Every command here names the
    repository it acts on, but git reads the repository, its object store, its ref store,
    its index and its work tree from the environment before it looks at ``-C``, and the
    names that can do that grow with git, so the list is of what is kept: the bounds of
    git's search, the place of git's own programs, the variables git documents for its
    transport settings, since ``--fetch`` is where the resolver reaches a remote, the
    sources of the user's git configuration, and one switch that can only make git refuse
    a repository. Every name that does not begin ``GIT_`` passes with its own spelling
    and value.

    Windows looks a name up without regard to case, so there a kept name is handed on
    under its upper-case name, with its own value: ``os.environ`` holds each name once,
    upper-cased, so that is the value a read of the name returns, and git and every reader
    of the environment in this process see one value. Computed at each call, since the
    environment can change between calls; ``inherited`` is not changed."""
    if inherited is None:
        inherited = os.environ
    if windows is None:
        windows = os.name == "nt"
    out: dict[str, str] = {}
    for key in inherited:
        name = key.translate(_ASCII_UPPER) if windows else key
        if not name.startswith("GIT_"):
            out[key] = inherited[key]
        elif name in _MOUNTS_KEPT_GIT_ENV or _MOUNTS_KEPT_GIT_ENV_INDEXED.fullmatch(name):
            out[name] = inherited[key]
    return out


def run_git(
    args: list[str], cwd: str | None = None, max_buffer: int = _DEFAULT_MAX_BUFFER
) -> GitResult:
    """Run git with a fixed, non-interactive environment; argv-array only, never
    a shell. Mirrors the Node runGit contract (ok / stdout bytes / error from
    stderr trimmed / overflowed when the output exceeded ``max_buffer``)."""
    env = without_ext_transport(without_pathspec_variables(_inherited_env_for_git()))
    env.update(
        {
            "LC_ALL": "C",
            "GIT_PAGER": "cat",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_OPTIONAL_LOCKS": "0",
            # A promisor clone used as a hint or submodule would otherwise reach
            # the network from commands documented as offline.
            "GIT_NO_LAZY_FETCH": "1",
        }
    )
    try:
        r = subprocess.run(
            ["git", "--no-replace-objects", *_GIT_OVERRIDES, *args],
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
        )
    except OSError as e:
        return GitResult(
            ok=False,
            stdout=b"",
            code=None,
            error=str(e) or "git failed",
            missing=isinstance(e, FileNotFoundError),
        )
    stderr = r.stderr.decode("utf-8", errors="replace").strip()
    # The output did not fit the buffer: the reader's own signal, never a message
    # match. Node surfaces the same condition as ENOBUFS with no exit status.
    if len(r.stdout) > max_buffer:
        return GitResult(
            ok=False,
            stdout=b"",
            code=None,
            error=stderr or "git failed",
            overflowed=True,
        )
    if r.returncode != 0:
        return GitResult(ok=False, stdout=b"", code=r.returncode, error=stderr or "git failed")
    return GitResult(ok=True, stdout=r.stdout, code=0)


def _is_git_repo(directory: str) -> bool:
    if not os.path.isdir(directory):
        return False
    return run_git(["-C", directory, "rev-parse", "--git-dir"]).ok


def git_repo_args(repo: str, managed_store: bool = False) -> list[str]:
    """The leading arguments of a git command on ``repo``. With ``safe.bareRepository`` set
    to ``explicit``, git refuses a bare repository it finds by searching from a directory,
    and the managed store is one. The resolver made the store and owns it, so its own
    commands on the store lift that policy for themselves alone; every other repository, a
    hint's and the one that holds the context layer included, keeps git's policy."""
    if managed_store:
        return ["-C", repo, "-c", "safe.bareRepository=all"]
    return ["-C", repo]


def _git_answer(stdout: bytes) -> bytes:
    """Git's output as the bytes it printed, less one trailing line feed and a carriage
    return directly before it. Nothing else is removed: a path git prints may begin or end
    with a space, and an inherited ``GIT_DIR`` is printed as given."""
    if stdout.endswith(b"\n"):
        stdout = stdout[:-1]
        if stdout.endswith(b"\r"):
            stdout = stdout[:-1]
    return stdout


def _is_store_repo(directory: str) -> bool:
    """True when ``directory`` is a repository of its own. Git searches upward, so for a
    store directory that is not a repository it answers with the repository whose work tree
    the store sits in, and every ``git -C <store>`` after that would read and write there.
    Only git's ``.`` says the search ended at the store. That question lifts git's
    bare-repository policy, and lifted from a directory that is not a repository, the search
    would be answered by a bare repository around it. So git is first asked, without opening
    any repository, whether this directory is one."""
    if not os.path.isdir(directory):
        return False
    shape = run_git(["-C", directory, "rev-parse", "--resolve-git-dir", "."])
    if not shape.ok or _git_answer(shape.stdout) != b".":
        return False
    r = run_git([*git_repo_args(directory, True), "rev-parse", "--git-dir"])
    return r.ok and _git_answer(r.stdout) == b"."


def _ensure_store_repo(store: str) -> bool:
    """Make the store a repository of its own when it is not one, and say whether it now is.
    The init is trusted only by a second test: ``git init`` exits 0 on a directory it could
    not make a repository, and with a ``GIT_DIR`` in the environment the commands that
    follow would act on another repository."""
    if _is_store_repo(store):
        return True
    if not run_git(["init", "--bare", "-q", store]).ok:
        return False
    return _is_store_repo(store)


def _common_git_dir(directory: str) -> bytes | None:
    """Git's common directory for ``directory`` as an absolute path, or None when git gives
    none. A git before 2.31 does not know ``--path-format``, prints it back and exits 0, so
    only one line that is an absolute path counts as an answer."""
    r = run_git(["-C", directory, "rev-parse", "--path-format=absolute", "--git-common-dir"])
    if not r.ok:
        return None
    answer = _git_answer(r.stdout)
    if answer == b"" or b"\n" in answer or not os.path.isabs(answer):
        return None
    return answer


def _is_own_work_tree(directory: str, root: str) -> bool:
    """True when a submodule path is a repository of its own, apart from the one that holds
    the context layer. A submodule that is not initialized is an empty directory, which git
    answers for with the repository around it. Git answers for the context layer's own
    repository, and for a worktree of it, exactly as for a submodule, so the common
    directories git gives are compared. Where git gives the root none, a ceiling in the
    environment may be what hides the root's repository, so no path counts then."""
    if not os.path.isdir(directory):
        return False
    top = run_git(["-C", directory, "rev-parse", "--is-inside-work-tree", "--show-prefix"])
    if not top.ok:
        return False
    # Git ends each line with a line feed, and only a carriage return directly before one
    # is part of that ending, so the raw text is two lines and nothing after the last.
    parts = top.stdout.split(b"\n")
    if len(parts) != 3 or parts[2] != b"":
        return False
    first, second = (part[:-1] if part.endswith(b"\r") else part for part in parts[:2])
    if first != b"true" or second != b"":
        return False
    own = _common_git_dir(directory)
    if own is None:
        return False
    layers = _common_git_dir(root)
    if layers is None:
        return os.environ.get("GIT_CEILING_DIRECTORIES", "") == ""
    return own != layers


def _has_commit(repo: str, pin: str, *, managed_store: bool = False) -> bool:
    return run_git([*git_repo_args(repo, managed_store), "cat-file", "-e", f"{pin}^{{commit}}"]).ok


def _rev_oid(repo: str, rev: str, *, managed_store: bool = False) -> str | None:
    """Resolve a revision to a commit id in ``repo``; None when it does not resolve."""
    r = run_git(
        [
            *git_repo_args(repo, managed_store),
            "rev-parse",
            "--verify",
            "--quiet",
            f"{rev}^{{commit}}",
        ]
    )
    return r.stdout.decode("utf-8").strip() if r.ok else None


def _ref_oid(repo: str, ref: str, *, managed_store: bool = False) -> str | None:
    """The raw object a ref points at, unpeeled; None when the ref does not exist."""
    r = run_git([*git_repo_args(repo, managed_store), "rev-parse", "--verify", "--quiet", ref])
    return r.stdout.decode("utf-8").strip() if r.ok else None


def _store_dir(root: str, source_identity: str) -> str:
    """The resolver-managed bare store for a source identity."""
    return _join(mounts_dir(root), "store", sha256_hex(source_identity))


def _store_location(root: str, source_identity: str) -> str | None:
    """The managed store's location by the walk from the root, or None when the walk
    refuses it. Every read of the store and every git command run in it takes this
    location: a link at ``.leji`` or below it would otherwise carry them out of the
    repository."""
    return resolved_under_root(root, _store_dir(root, source_identity))


# Control characters, space, and the glob and revision metacharacters git forbids.
_REF_META_RE = re.compile(r"[\x00-\x20\x7F~^:?*\[\\]")


def valid_tracking_ref(ref: str) -> bool:
    """A declared witness ref is a fully qualified branch or tag that ``git
    check-ref-format`` would accept: no control characters, whitespace, glob or
    revision metacharacters, no ``..``, ``@{``, empty or dot-leading component,
    ``.lock`` suffix, or trailing ``/`` or ``.``."""
    if not (ref.startswith(("refs/heads/", "refs/tags/"))):
        return False
    if _REF_META_RE.search(ref):
        return False
    if ".." in ref or "@{" in ref:
        return False
    if ref.endswith(("/", ".")):
        return False
    components = ref.split("/")
    if len(components) < 3:
        return False
    return all(c != "" and not c.startswith(".") and not c.endswith(".lock") for c in components)


def witness_ref_for(source_identity: str, tracking_ref: str) -> str:
    """The managed witness ref for a source and its tracking ref:
    refs/leji-witness/v1/<sha256(identity)>/<sha256(trackingRef)>. Both components
    are fixed-length lowercase hex, so no declaration can outgrow a filesystem's
    per-component limit and no case-insensitive filesystem folds two onto one."""
    return f"{WITNESS_REF_NAMESPACE}/v1/{sha256_hex(source_identity)}/{sha256_hex(tracking_ref)}"


def pin_ref_for(source_identity: str, pin_oid: str) -> str:
    """The ref that retains a pin in the managed store:
    refs/leji-pin/v1/<source-key>/<oid>. A fetch leaves the pin reachable only
    through FETCH_HEAD, which the witness fetch then overwrites: without this
    ref, git maintenance may prune the version of record."""
    return f"{PIN_REF_NAMESPACE}/v1/{sha256_hex(source_identity)}/{pin_oid}"


_SUBMODULE_SECTION_RE = re.compile(r'^\s*\[submodule\s+"(.+)"\]\s*$')
_SUBMODULE_PATH_RE = re.compile(r"^\s*path\s*=\s*(.+?)\s*$")
_SUBMODULE_URL_RE = re.compile(r"^\s*url\s*=\s*(.+?)\s*$")


def _submodule_candidates(root: str, source_identity: str) -> list[str]:
    """Discover host submodules whose .gitmodules URL normalizes to the identity."""
    raw = read_text_within(root, rooted(root, ".gitmodules"))
    if raw is None:
        return []
    out: list[str] = []
    current_path: str | None = None
    for line in raw.split("\n"):
        if _SUBMODULE_SECTION_RE.match(line):
            current_path = None
        pm = _SUBMODULE_PATH_RE.match(line)
        if pm:
            current_path = pm.group(1)
        um = _SUBMODULE_URL_RE.match(line)
        if um and current_path:
            ident = normalize_source(um.group(1))
            if ident is not None and ident == source_identity:
                out.append(_join(root, current_path))
    # Each path is walked from the root, and git runs on the location: a submodule path
    # that leads out of the root is no candidate.
    located = (resolved_under_root(root, p) for p in out)
    return [loc for loc in located if loc is not None and _is_own_work_tree(loc, root)]


def object_source_candidates(
    root: str, mount: MountDecl, source_identity: str, tracked: bool | None = None
) -> tuple[list[ObjectSource], bool]:
    """Every object source holding the pin, in the deterministic offline
    precedence: explicit hint, then the resolver-managed store, then a unique
    matching submodule. Ambiguous submodule matches are reported, never ordered
    around: the flag is about the submodules alone, because a caller that walks
    past the other candidates ends up with repositories it never consulted either
    way. Callers needing a second operand (a witness ref) walk the list; callers
    needing only the pin take the first."""
    candidates: list[ObjectSource] = []
    hint = read_hints(root).get(mount.name)
    if hint:
        abs_hint = hint if os.path.isabs(hint) else _join(root, hint)
        if _is_git_repo(abs_hint) and _has_commit(abs_hint, mount.pin):
            candidates.append(ObjectSource(repo=abs_hint, kind="hint"))
    if not _mounts_tracked(root, tracked):
        store = _store_location(root, source_identity)
        if (
            store is not None
            and _is_store_repo(store)
            and _has_commit(store, mount.pin, managed_store=True)
        ):
            candidates.append(ObjectSource(repo=store, kind="store"))
    subs = _submodule_candidates(root, source_identity)
    if len(subs) == 1 and _has_commit(subs[0], mount.pin):
        candidates.append(ObjectSource(repo=subs[0], kind="submodule"))
    return candidates, len(subs) > 1


def find_object_source(
    root: str, mount: MountDecl, source_identity: str, tracked: bool | None = None
) -> ObjectSource:
    """The first object source holding the pin: what hydration projects from."""
    candidates, ambiguous = object_source_candidates(root, mount, source_identity, tracked)
    if candidates:
        return candidates[0]
    return ObjectSource(repo=None, kind=None, ambiguous=ambiguous)


def _retention_injected_failure(oid: str) -> bool:
    """Test-only fault injection for :func:`retain_pin_in_store`: with
    LEJI_TEST_FAIL_PIN_REF set to a commit id, retaining exactly that commit fails at
    the ref. It exists because the TARGET-retention refusal has no other reachable
    path: by the time the target is retained, the comparison repository IS the
    managed store and already holds the commit, so the fetch never runs and only the
    ref update can fail."""
    return os.environ.get("LEJI_TEST_FAIL_PIN_REF") == oid


def retain_pin_in_store(
    root: str,
    mount: MountDecl,
    source_identity: str,
    oid: str,
    ignore_context: LejiIgnoreContext | None = None,
) -> FetchResult:
    """Establish the managed store and retain ONE commit in it: fetch the object by
    id from the declared source when the store does not already hold it, then keep it
    reachable under ``refs/leji-pin/v1/``. Nothing here refreshes a witness, so a
    caller that needs more than one commit retained pays exactly one round trip per
    commit and no extra observation of a moving ref.

    The declared pin and an explicitly named target are both retained through this,
    so the version of record and the version being moved to are equally safe from
    git maintenance."""

    def failed(error: str) -> FetchResult:
        # Details are stable, Leji-authored text: git stderr never reaches output.
        return FetchResult(repo=None, error=error)

    # The locator becomes argv here: anything option-shaped is refused, never passed.
    if mount.source.startswith("-"):
        return failed('the source locator may not begin with "-"')
    if _mounts_tracked(root):
        return failed("the managed store could not be initialized")
    store = _establish_mounts_dir(root, _store_dir(root, source_identity), ignore_context)
    if store is None:
        return failed("the managed store could not be initialized")
    if not _ensure_store_repo(store):
        return failed("the managed store could not be initialized")
    # A commit id is immutable: a store that already holds it needs no round trip.
    # The id is resolved directly, never read back out of FETCH_HEAD, so the fetch
    # has no reason to write one and races with a concurrent fetch.
    if not _has_commit(store, oid, managed_store=True):
        fetch = run_git(
            [
                *git_repo_args(store, True),
                "-c",
                "fetch.recurseSubmodules=no",
                "fetch",
                "-q",
                "--no-write-fetch-head",
                mount.source,
                oid,
            ]
        )
        if not fetch.ok:
            return failed("the pin could not be fetched from the source")
    # Retain it by a ref of our own: without it, git maintenance may prune the
    # version of record.
    pin_oid = _rev_oid(store, oid, managed_store=True)
    if pin_oid is None:
        return failed("fetched, but the pin is not reachable")
    if (
        _retention_injected_failure(pin_oid)
        or not run_git(
            [
                *git_repo_args(store, True),
                "update-ref",
                pin_ref_for(source_identity, pin_oid),
                pin_oid,
            ]
        ).ok
    ):
        return failed("the pin could not be retained by a ref in the managed store")
    return FetchResult(repo=store)


def fetch_into_store(
    root: str,
    mount: MountDecl,
    source_identity: str,
    ignore_context: LejiIgnoreContext | None = None,
) -> FetchResult:
    """Fetch the pin and refresh the managed witness ref in the store. ``status``
    never fetches, so a mount whose pin a hint already resolves still needs its
    store populated here."""
    retained = retain_pin_in_store(root, mount, source_identity, mount.pin, ignore_context)
    if retained.repo is None:
        return retained
    store = retained.repo
    # The witness refresh is the second half of what ``--fetch`` was asked to do, so
    # a run that attempts it and does not publish says so on its own terms. Reported
    # only when it was actually attempted: a run that never got this far has already
    # reported the fetch failure that stopped it.
    if mount.tracking_ref is not None and valid_tracking_ref(mount.tracking_ref):
        refreshed = refresh_witness(store, mount, source_identity)
        if not refreshed.ok:
            return FetchResult(
                repo=store, witness_refresh_failed=True, witness_error=refreshed.error
            )
    return FetchResult(repo=store)


def refresh_witness(store: str, mount: MountDecl, source_identity: str) -> WitnessRefresh:
    """Refresh the managed witness ref: fetch the tracking ref to a unique
    temporary ref, publish it onto the canonical witness with git's own
    compare-and-swap, then drop the temporary. Forced (``+``), so the witness
    follows a non-fast-forward upstream move. No lock: git's ref update is
    atomic, a lost swap means another writer published first (a valid outcome),
    and a failure leaves the previous witness in place.

    A refusal names which half did not happen, in stable Leji-authored text: the
    caller reports the witness act, and the act alone says nothing about why."""
    tracking_ref = cast("str", mount.tracking_ref)
    witness_ref = witness_ref_for(source_identity, tracking_ref)
    temp_ref = f"{WITNESS_REF_NAMESPACE}/tmp/{os.getpid()}-{secrets.token_hex(8)}"
    spec = f"+{tracking_ref}:{temp_ref}"
    # ``--no-write-fetch-head`` for the same reason retention passes it: the ref this
    # fetch cares about is the temporary one in the refspec, and a FETCH_HEAD left
    # behind is a per-run path recorded inside the managed store.
    fetch = run_git(
        [
            *git_repo_args(store, True),
            "-c",
            "fetch.recurseSubmodules=no",
            "fetch",
            "-q",
            "--no-write-fetch-head",
            mount.source,
            spec,
        ]
    )
    tip = _ref_oid(store, temp_ref, managed_store=True) if fetch.ok else None
    # An empty <oldvalue> is git's "must not exist yet".
    expected = _ref_oid(store, witness_ref, managed_store=True) or ""
    published = False
    if tip is not None:
        if run_git([*git_repo_args(store, True), "update-ref", witness_ref, tip, expected]).ok:
            published = True
        else:
            # A lost compare-and-swap is only a confirmed mismatch on <oldvalue>:
            # another writer published while we fetched, which is a valid outcome.
            # Permission, malformed-ref, lock and disk failures are not lost races,
            # so the ref itself decides: a valid witness present means someone
            # published, anything else is an operational failure that must not read
            # as success.
            current = _ref_oid(store, witness_ref, managed_store=True)
            published = current is not None and current != expected
    # Cleanup is not part of the outcome: the canonical ref has already moved, and
    # a surviving temporary is inert (nothing reads the tmp namespace as a witness).
    run_git([*git_repo_args(store, True), "update-ref", "-d", temp_ref])
    if published:
        return WitnessRefresh(ok=True)
    # Two failure classes, and no third: the tracking ref never arrived, or it
    # arrived and the canonical ref would not take it.
    return WitnessRefresh(
        ok=False,
        error=(
            "the tracking ref could not be fetched from the source"
            if tip is None
            else "the witness ref could not be published"
        ),
    )


@dataclass
class _TreeEntry:
    mode: str
    type: str
    oid: str
    rel_path: str


def _list_tree(
    repo: str,
    pin: str,
    selects_raw_path: Callable[[bytes], bool],
    *,
    managed_store: bool = False,
) -> tuple[list[_TreeEntry], str | None, str | None]:
    """Every entry in the pinned tree, enumerated once and selected from in-process.

    Deliberately no pathspec: a declared path is a *name*, and git would read it as
    a glob, so a governed file called ``a[b].md`` selects ``ab.md`` and reports
    itself missing. One argv per indexed path also reaches ARG_MAX long before the
    file-count limit does. Both hazards are structural, and both disappear when the
    only thing git is asked for is the tree.

    Because the enumeration is the whole repository, nothing here may fail on an
    entry the projection does not select. A path with no UTF-8 form is therefore
    routed by ``selects_raw_path`` before it is judged: inside the projection it is
    the safety failure it has always been, outside it is another repository's
    business. Returns (entries, error, kind)."""
    args = [*git_repo_args(repo, managed_store), "ls-tree", "-r", "-z", "--full-tree", pin]
    r = run_git(args, max_buffer=MAX_TREE_LISTING_BYTES)
    if not r.ok:
        # Transport, not content: the listing did not fit, so nothing can be said
        # about the projection either way.
        if r.overflowed:
            return [], "the pinned tree listing exceeds the transport limit", "safety"
        return [], "the pinned tree could not be listed", "safety"
    entries: list[_TreeEntry] = []
    for chunk in r.stdout.split(b"\0"):
        if chunk == b"":
            continue
        tab = chunk.find(b"\t")
        if tab < 0:
            continue
        header = chunk[:tab].decode("latin-1").split(" ")
        mode, type_, oid = header[0], header[1], header[2]
        raw_path = chunk[tab + 1 :]
        # Node decodes utf8 with replacement then compares the re-encoding; a
        # mismatch is a non-UTF-8 path (the error shows each such byte as U+FFFD).
        utf8 = raw_path.decode("utf-8", errors="replace")
        if utf8.encode("utf-8") != raw_path:
            # The routing decision needs no decode: the selections compare as bytes.
            if not selects_raw_path(raw_path):
                continue
            return [], f"non-UTF-8 path in the pinned tree: {_shown_bytes(raw_path)}", "safety"
        entries.append(_TreeEntry(mode=mode, type=type_, oid=oid, rel_path=utf8))
    return entries, None, None


def _cat_blob(repo: str, oid: str, *, managed_store: bool = False) -> bytes | None:
    r = run_git(
        [*git_repo_args(repo, managed_store), "cat-file", "blob", oid],
        max_buffer=MAX_PROJECTION_BYTES,
    )
    return r.stdout if r.ok else None


def _contained_rel_path(p: str) -> bool:
    # UTF-8 bytes, which is the unit the limit is declared in and the only one the
    # three SDKs can agree on: ``len`` is code points here, UTF-16 code units in
    # Node and bytes in Go, so one constant was three different thresholds and a
    # path of astral characters crossed them at three different lengths.
    if p == "" or len(p.encode("utf-8")) > MAX_PROJECTION_PATH:
        return False
    if p.startswith("/") or "\\" in p:
        return False
    return all(s not in ("", ".", "..") for s in p.split("/"))


def _is_record(v: object) -> bool:
    """A parsed JSON value that may be dereferenced as a mapping. Pinned content is
    untrusted and only has to be valid JSON to get this far, so every property
    access on it clears this first."""
    return isinstance(v, dict)


def _declared_dir(p: str) -> str | None:
    """Normalize a manifest-declared directory path ("docs/", "./docs") to a prefix."""
    s = p.strip()
    s = s.removeprefix("./")
    while s.endswith("/"):
        s = s[:-1]
    if s in ("", "."):
        return ""
    return s if _contained_rel_path(s) else None


def _declared_file(p: str) -> str | None:
    """Normalize a manifest-declared file path ("./docs/x.md") for use as a selection."""
    s = p.strip()
    s = s.removeprefix("./")
    return s if _contained_rel_path(s) else None


def _join_posix(prefix: str, name: str) -> str:
    """POSIX join for a possibly-empty prefix ('' means repository root)."""
    return name if prefix == "" else f"{prefix}/{name}"


def _strip_trailing_slashes(p: str) -> str:
    """Every trailing ``/`` removed. A resolved symlink target names an entry, and an
    entry's name never ends in a separator; the three runtimes' path normalizers
    disagree about whether one survives."""
    while len(p) > 1 and p.endswith("/"):
        p = p[:-1]
    return p


def _posix_normalize(p: str) -> str:
    """path.posix.normalize: normpath that preserves a single trailing slash."""
    n = posixpath.normpath(p)
    if p.endswith("/") and not n.endswith("/"):
        n += "/"
    return n


_ASCII_FOLD = str.maketrans(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "abcdefghijklmnopqrstuvwxyz",
)


def _ascii_fold(s: str) -> str:
    """ASCII-only case folding: the portable rule the case-collision check uses, and
    the porting contract for it. ``A``-``Z`` fold to ``a``-``z``; every other code
    point is left exactly as it is.

    Deliberately not the runtime's own lowercase mapping. JavaScript's
    ``toLowerCase``, Go's ``strings.ToLower`` and Python's ``str.lower`` implement
    different Unicode versions with different special cases, so the same pinned tree
    can collide in one SDK and not in another; a shared versioned Unicode table was
    considered and rejected, because pinning a table version is the same problem one
    layer down. The cost is stated rather than hidden: a case-insensitive filesystem
    that folds non-ASCII will still collide on a pair this check passes, so the guard
    is a portable floor, not a claim about any particular filesystem.

    Byte-safe in every SDK: no byte of a multi-byte UTF-8 sequence falls in
    0x41-0x5A."""
    return s.translate(_ASCII_FOLD)


def _is_under_any(rel_path: str, prefixes: list[str]) -> bool:
    for p in prefixes:
        if p in (".", ""):
            return True
        if rel_path == p or rel_path.startswith(p + "/"):
            return True
    return False


@dataclass
class _ClosureResult:
    ok: bool
    error: str | None = None
    # Set with ``error``, never without it.
    kind: str | None = None
    commit: str | None = None
    tree: str | None = None
    sibling_name: str | None = None
    # Directory prefixes ('.' = whole tree) -- the symlink-containment set.
    prefixes: list[str] = field(default_factory=list)
    # Blob entries to materialize, deduplicated, path-validated.
    writes: list[tuple[str, str, int]] = field(default_factory=list)
    symlinks: list[tuple[str, str]] = field(default_factory=list)
    gitlinks: list[dict[str, str]] = field(default_factory=list)


def _compute_closure(repo: str, pin: str, *, managed_store: bool = False) -> _ClosureResult:
    """Compute the layer-projection closure at a pinned commit: the deduplicated
    union of the root manifest, the rootPath tree, the boot profile, the machine
    artifacts when present, the profiles/decisions trees when present, every bound
    agent profile, every category index, and every governed path in the pinned
    generated index. The sibling's own manifest at the pin defines the projection;
    the host never curates it.

    The failure boundary: a referenced or schema-required file absent from the
    pinned tree fails the closure with a code naming the declaring artifact and the
    missing path; an absent directory or an absent defaulted machine artifact
    contributes nothing (git cannot represent an empty directory; a core layer has
    no index). Everything runs against the object store only -- no working tree, no
    network.

    Every failure is tagged with its class where it is created, so the caller
    decides unavailability from provenance rather than from the sentence it is
    about to print."""

    def unavailable(error: str) -> _ClosureResult:
        return _ClosureResult(ok=False, error=error, kind="unavailable")

    def unsafe(error: str) -> _ClosureResult:
        return _ClosureResult(ok=False, error=error, kind="safety")

    commit_r = run_git([*git_repo_args(repo, managed_store), "rev-parse", f"{pin}^{{commit}}"])
    if not commit_r.ok:
        return unavailable("pin does not resolve to a commit")
    commit = commit_r.stdout.decode("utf-8").strip()
    tree_r = run_git([*git_repo_args(repo, managed_store), "rev-parse", f"{pin}^{{tree}}"])
    tree = tree_r.stdout.decode("utf-8").strip() if tree_r.ok else ""

    manifest_raw = run_git(
        [*git_repo_args(repo, managed_store), "cat-file", "blob", f"{commit}:leji.json"]
    )
    if not manifest_raw.ok:
        return unavailable("the pinned tree has no leji.json at its root")
    try:
        parsed_manifest = json.loads(manifest_raw.stdout.decode("utf-8"))
    except Exception:  # noqa: BLE001 - any parse failure reads as unavailable, as the TS and Go ports read it
        return unavailable("the pinned leji.json is not valid JSON")
    # A sibling manifest is untrusted input like any other: its strings reach
    # hashing, sorting and path construction, so they clear the same scalar gate as
    # the host's. The gate runs before the shape guard, so a malformed string is
    # reported as the safety failure it is whatever shape carried it.
    if not all_strings_scalar(parsed_manifest):
        return unsafe("the pinned leji.json contains a malformed string")
    if not _is_record(parsed_manifest):
        return unavailable("the pinned leji.json is not an object")
    # A mapping, which is all the guard proves: every field below is still checked
    # for its own type before it is used.
    sibling: dict[str, object] = parsed_manifest
    root_path = sibling.get("rootPath")
    if not isinstance(root_path, str):
        return unavailable("the pinned leji.json declares no rootPath")
    root_prefix = _declared_dir(root_path)
    if root_prefix is None:
        return unsafe(f"uncontained rootPath: {root_path}")

    # Every mapping the closure is about to walk, checked once here rather than at
    # each property access. Absent is normal and contributes nothing; present but
    # not a mapping is an ordinary sibling-shape defect, so it is unavailability.
    if "machine" in sibling and not _is_record(sibling["machine"]):
        return unavailable("the pinned leji.json has no machine object")
    machine: dict[str, object] = sibling.get("machine", {})  # type: ignore[assignment]
    # One level down, because the declared type is a claim about the host's own
    # manifest and says nothing about pinned bytes. A present non-string here either
    # raises in the path helpers or reads as absent and silently defaults, and a
    # default is not what the sibling declared. Absent is absent, which is normal.
    for name in ("indexPath", "changelogPath", "agentProfilesPath", "decisionRecordsPath"):
        if name in machine and not isinstance(machine[name], str):
            return unavailable(f"the pinned leji.json machine.{name} is not a string")
    if "categories" in sibling and not _is_record(sibling["categories"]):
        return unavailable("the pinned leji.json has no categories object")
    if "agents" in sibling and not _is_record(sibling["agents"]):
        return unavailable("the pinned leji.json has no agents object")

    # Directory selections. Absence contributes nothing: a selection matching no
    # entry is an empty contribution, never a failure.
    prefixes: list[str] = []

    def add_prefix(p: str) -> None:
        if p not in prefixes:
            prefixes.append(p)

    add_prefix("." if root_prefix == "" else root_prefix)
    for name in ("agentProfilesPath", "decisionRecordsPath"):
        raw = machine.get(name)
        if not isinstance(raw, str):
            continue
        d = _declared_dir(raw)
        if d is None:
            return unsafe(f"uncontained {name}: {raw}")
        if (
            d != ""
            and root_prefix != ""
            and not (d == root_prefix or d.startswith(root_prefix + "/"))
        ):
            add_prefix(d)

    # File selections. ``critical`` maps each required path to its declaring
    # artifact; ``optional`` files are included when present at the pin and owe
    # nothing absent.
    critical: dict[str, str] = {}
    optional: list[str] = []

    def add_critical(raw: object, declaring: str) -> _ClosureResult | None:
        if not isinstance(raw, str):
            return unavailable(f"the pinned leji.json declares no {declaring}")
        f = _declared_file(raw)
        if f is None:
            return unsafe(f"uncontained {declaring}: {raw}")
        if f not in critical:
            critical[f] = declaring
        return None

    err = add_critical(sibling.get("bootProfilePath"), "bootProfilePath")
    if err is not None:
        return err
    categories = cast("dict[str, object]", sibling.get("categories") or {})
    for cid, cat in categories.items():
        if not _is_record(cat):
            return unavailable(f"the pinned leji.json categories.{cid} is not an object")
        if "indexes" not in cast("dict[str, object]", cat):
            continue
        indexes = cast("dict[str, object]", cat)["indexes"]
        if not isinstance(indexes, list):
            return unavailable(f"the pinned leji.json categories.{cid} has no indexes array")
        for idx in indexes:
            err = add_critical(idx, f"categories.{cid} index")
            if err is not None:
                return err
    agents = cast("dict[str, object]", sibling.get("agents") or {})
    for role, rel in agents.items():
        err = add_critical(rel, f"agents.{role} profile")
        if err is not None:
            return err
    # Machine artifacts: included when present, whether their effective path was
    # declared or defaulted -- presence is the criterion, declaration is not.
    machine_files: list[str] = []
    for raw_path in (
        machine["indexPath"]
        if "indexPath" in machine
        else _join_posix(root_prefix, "context-index.json"),
        machine["changelogPath"]
        if "changelogPath" in machine
        else _join_posix(root_prefix, "context-changelog.json"),
    ):
        f = _declared_file(cast("str", raw_path))
        if f is None:
            return unsafe(f"uncontained machine path: {raw_path}")
        if f not in optional:
            optional.append(f)
        machine_files.append(f)

    # The canonical schema, not a hand-rolled restatement of it. Each pinned artifact
    # clears its own pointed guards first, because those name the exact field and read
    # better than "does not validate"; the schema is the backstop for what a guard
    # cannot see, a field the schema requires and the closure never dereferences
    # (``leji``, ``name``, ``owners``, and a ``categories`` map that is absent rather
    # than misshapen). A pinned artifact missing one is malformed pinned content,
    # which distribution.md classes as availability. Every detail here is stable Leji
    # text, never the validator's error list: three validators phrase and order their
    # messages differently, and the class is what the caller acts on. All of it runs
    # before the tree is enumerated, so nothing schema-invalid is traversed, let alone
    # published. The same pattern repeats for the index and the changelog below.
    if schema_errors("context-manifest", parsed_manifest):
        return unavailable("the pinned leji.json does not validate against the manifest schema")

    # Content closure: the pinned generated index names the governed paths, which
    # are required wherever they live. Read as JSON from the object store; no new
    # parser.
    index_path = machine_files[0]
    index_raw = run_git(
        [*git_repo_args(repo, managed_store), "cat-file", "blob", f"{commit}:{index_path}"]
    )
    if index_raw.ok:
        try:
            stored = json.loads(index_raw.stdout.decode("utf-8"))
        except Exception:  # noqa: BLE001 - any parse failure reads as unavailable, as the TS and Go ports read it
            return unavailable("the pinned context index is not valid JSON")
        if not all_strings_scalar(stored):
            return unsafe("the pinned context index contains a malformed string")
        if not _is_record(stored):
            return unavailable("the pinned context index is not an object")
        if "entries" in stored and not isinstance(stored["entries"], list):
            return unavailable("the pinned context index has no entries array")
        for entry in stored.get("entries", []):
            if not _is_record(entry):
                return unavailable("the pinned context index entry is not an object")
            err = add_critical(entry.get("path"), "context index entry")
            if err is not None:
                return err
        if schema_errors("context-index", stored):
            return unavailable(
                "the pinned context index does not validate against the index schema"
            )

    # The changelog contributes no path to the closure, so it is read for one reason:
    # it is a pinned machine artifact, and a projection that publishes one which does
    # not validate hands the host malformed content under the schema's name. Absent is
    # normal (a core layer has no changelog) and contributes nothing.
    changelog_raw = run_git(
        [*git_repo_args(repo, managed_store), "cat-file", "blob", f"{commit}:{machine_files[1]}"]
    )
    if changelog_raw.ok:
        try:
            stored_changelog = json.loads(changelog_raw.stdout.decode("utf-8"))
        except Exception:  # noqa: BLE001 - any parse failure reads as unavailable, as the TS and Go ports read it
            return unavailable("the pinned context changelog is not valid JSON")
        if not all_strings_scalar(stored_changelog):
            return unsafe("the pinned context changelog contains a malformed string")
        if schema_errors("context-changelog", stored_changelog):
            return unavailable(
                "the pinned context changelog does not validate against the changelog schema"
            )

    # Selection is a literal comparison against the enumerated tree: a name is
    # matched as a name, and a directory by its prefix. Nothing is handed to git as
    # a pattern, so a path carrying `*`, `?` or `[` selects itself and only itself.
    def selected(p: str) -> bool:
        return p == "leji.json" or _is_under_any(p, prefixes) or p in critical or p in optional

    # The same selection expressed as bytes, for the one entry kind that cannot be
    # decoded into ``selected``'s argument. Every selection came from a JSON string
    # that cleared the scalar gate, so each has a well-defined UTF-8 form; the two
    # predicates must agree, and this one mirrors ``selected`` term for term.
    selects_everything = any(p in (".", "") for p in prefixes)
    file_bytes = [f.encode("utf-8") for f in ["leji.json", *critical.keys(), *optional]]
    dir_bytes = [p.encode("utf-8") for p in prefixes if p not in (".", "")]

    def selects_raw_path(raw: bytes) -> bool:
        if selects_everything:
            return True
        if any(raw == f for f in file_bytes):
            return True
        # 0x2f is "/": the entry sits under the prefix rather than merely sharing
        # its opening bytes.
        return any(
            raw == d or (len(raw) > len(d) and raw[len(d)] == 0x2F and raw[: len(d)] == d)
            for d in dir_bytes
        )

    entries, list_error, list_kind = _list_tree(
        repo, commit, selects_raw_path, managed_store=managed_store
    )
    if list_error:
        return _ClosureResult(ok=False, error=list_error, kind=list_kind)

    files = 0
    seen: set[str] = set()
    lowered: set[str] = set()
    gitlinks: list[dict[str, str]] = []
    symlinks: list[tuple[str, str]] = []
    writes: list[tuple[str, str, int]] = []

    for e in entries:
        # Filtered before any per-entry rule runs: the enumeration is the whole
        # tree, and a case collision or an unsupported mode outside the projection
        # is not this projection's business.
        if not selected(e.rel_path):
            continue
        # Overlapping selections legitimately reach the same entry; the projection
        # is their deduplicated union.
        if e.rel_path in seen:
            continue
        seen.add(e.rel_path)
        if not _contained_rel_path(e.rel_path):
            return unsafe(f"unsafe path in the pinned tree: {e.rel_path}")
        lower = _ascii_fold(e.rel_path)
        if lower in lowered:
            return unsafe(f"case collision in the pinned tree: {e.rel_path}")
        lowered.add(lower)
        at_resolver_name = _resolver_file_name_refusal(e.mode, e.rel_path)
        if at_resolver_name is not None:
            return unsafe(at_resolver_name)
        if e.mode == "160000":
            gitlinks.append({"path": e.rel_path, "oid": e.oid})
            continue
        if e.mode == "120000":
            target = _cat_blob(repo, e.oid, managed_store=managed_store)
            if target is None:
                return unsafe(f"unreadable symlink {e.rel_path}")
            # A target that is not valid UTF-8 is refused rather than decoded. The
            # three runtimes disagree about what decoding even means here (Node
            # substitutes U+FFFD, Python has to be told to, Go carries the raw bytes
            # through), so a decoded target is a different string in each and the
            # containment check below would then be checking three different things.
            # There is no portable form to fall back to, so there is nothing to do
            # but refuse it.
            try:
                decoded = target.decode("utf-8")
            except UnicodeDecodeError:
                return unsafe(f"symlink target is not valid UTF-8 in {e.rel_path}")
            # An empty target is malformed pinned content, not a link to anything:
            # the system call that would materialize it fails, and resolving it
            # produced a different answer in each SDK (here the containing
            # directory, in Node and Go the entry itself). Refused, so all three
            # agree on nothing.
            if decoded == "":
                return unsafe(f"symlink target is empty in {e.rel_path}")
            symlinks.append((e.rel_path, decoded))
            continue
        if e.type != "blob" or e.mode not in ("100644", "100755"):
            return unsafe(f"unsupported entry {e.mode} {e.rel_path} in the pinned tree")
        writes.append((e.rel_path, e.oid, 0o755 if e.mode == "100755" else 0o644))
        files += 1
        if files > MAX_PROJECTION_FILES:
            return unsafe("projection exceeds the file-count limit")

    # The failure boundary: every closure-critical file resolves at the pin, or the
    # projection fails naming the declaring artifact and the missing path. Symlinked
    # criticals count as present (their targets are containment-checked below).
    #
    # Byte order, not insertion order: with several criticals missing, the one the
    # failure names has to be the same in every SDK.
    present = {rel for rel, _oid, _mode in writes} | {rel for rel, _t in symlinks}
    for f in sorted(critical.keys(), key=lambda s: s.encode("utf-8")):
        if f not in present:
            return unavailable(f"closure-critical path missing at the pin: {critical[f]} {f}")

    # Symlink targets must stay inside the projection after resolution.
    refusal = _projected_link_refusal([rel for rel, _oid, _mode in writes], symlinks, prefixes)
    if refusal is not None:
        return unsafe(refusal)

    sibling_name = sibling.get("name")
    return _ClosureResult(
        ok=True,
        commit=commit,
        tree=tree,
        sibling_name=sibling_name if isinstance(sibling_name, str) else None,
        prefixes=prefixes,
        writes=writes,
        symlinks=symlinks,
        gitlinks=gitlinks,
    )


def _resolver_file_name_refusal(mode: str, rel_path: str) -> str | None:
    """The message refusing an entry of the pinned tree that stands at one of the cache
    entry's own file names, or None. The cache entry's own files are written at
    ``metadata.json`` and ``complete`` in the projection's top directory, so no file or
    link of the pinned tree is projected there, ASCII letter case ignored. A gitlink is
    not projected and is not refused."""
    # Folding keeps a path's length, so a path of another length is neither name.
    if mode == "160000" or len(rel_path) not in (8, 13):
        return None
    if _ascii_fold(rel_path) not in ("metadata.json", "complete"):
        return None
    return f"unsupported entry {mode} {rel_path} in the pinned tree"


def _projected_link_refusal(
    files: list[str], links: list[tuple[str, str]], prefixes: list[str]
) -> str | None:
    """The projected-link check: the message of the first rule a projected link
    breaks, or None. ``files`` and ``links`` are the projected regular files and links
    (path, target) in listing order, and ``prefixes`` the selected directories ('.' =
    the whole tree). It reads neither git nor the disk.

    Each target is judged as text first: one that is absolute, holds a backslash, or
    cleans to a path outside the projection is refused. A target whose second code
    point is ``:`` names a drive on Windows, and a pinned tree means the same on every
    platform, so it is refused everywhere. No projected path may lie beneath a
    projected link, ASCII letter case ignored. Then each target is resolved as the
    operating system resolves it inside the projection, following every projected
    link it names, and must end at a projected file or under a selected directory."""
    projected = set(files)
    for rel, link_target in links:
        if link_target.startswith("/") or "\\" in link_target:
            return f"unsafe symlink target in {rel}"
        # Trailing slashes come off the resolved path before it is compared. An
        # ordinary directory symlink (``ln -s sub/ link``) resolves to ``dir/sub/``,
        # which is not a key of any projected path and not a prefix any selection
        # carries, so a conforming sibling was refused for pointing inside itself;
        # Go's path.Join already Cleaned the slash away and hydrated it, and the
        # explicit strip is what makes all three answer the same. Containment itself
        # is unchanged: an escaping trailing-slash target is still refused, because
        # ``..`` resolves before this.
        resolved = _strip_trailing_slashes(
            _posix_normalize(posixpath.join(posixpath.dirname(rel), link_target))
        )
        if not _contained_rel_path(resolved) or (
            resolved not in projected and not _is_under_any(resolved, prefixes)
        ):
            return f"symlink {rel} escapes the projection"
    for rel, link_target in links:
        if len(link_target) > 1 and link_target[1] == ":":
            return f"unsafe symlink target in {rel}"
    paths = [*files, *(rel for rel, _t in links)]
    folded_links = {_ascii_fold(rel) for rel, _t in links}
    for p in paths:
        folded = _ascii_fold(p)
        i = p.find("/")
        while i > 0:
            if folded[:i] in folded_links:
                return f"unsafe path in the pinned tree: {p}"
            i = p.find("/", i + 1)

    # The directories extraction creates: the top and every proper ancestor of an entry.
    dirs = {""}
    for p in paths:
        i = p.find("/")
        while i > 0:
            dirs.add(p[:i])
            i = p.find("/", i + 1)
    targets = dict(links)
    resolved_links: dict[str, tuple[str, bool, int]] = {}
    resolving: set[str] = set()

    # A place is on the map while it is a directory extraction creates. A ``..`` steps
    # out only of such a directory. Out of any other name, what the name is depends on
    # the filesystem, so the target is refused. At most 255 links are followed, as the
    # containment walk follows, and nesting stops at the same depth.
    def place_of(rel: str) -> tuple[str, bool, int] | None:
        done = resolved_links.get(rel)
        if done is not None:
            return done
        if rel in resolving or len(resolving) > 255:
            return None
        resolving.add(rel)
        # The place, as a path ('' is the top directory).
        cur = rel.rpartition("/")[0]
        on_map = True
        followed = 0
        for name in targets[rel].split("/"):
            if name in ("", "."):
                continue
            if name == "..":
                if cur == "" or not on_map:
                    return None
                cur = cur.rpartition("/")[0]
                continue
            nxt = f"{cur}/{name}" if cur else name
            if nxt in targets:
                r = place_of(nxt)
                if r is None:
                    return None
                followed += 1 + r[2]
                if followed > 255:
                    return None
                cur, on_map = r[0], r[1]
            elif _ascii_fold(nxt) in folded_links:
                # A link in another letter case: followed on a filesystem that folds
                # case and not on one that does not.
                return None
            else:
                cur, on_map = nxt, nxt in dirs
        resolving.discard(rel)
        if not _contained_rel_path(cur) or (
            cur not in projected and not _is_under_any(cur, prefixes)
        ):
            return None
        resolved_links[rel] = (cur, on_map, followed)
        return resolved_links[rel]

    for rel, _t in links:
        if place_of(rel) is None:
            return f"symlink {rel} escapes the projection"
    return None


def extract_projection(
    repo: str, pin: str, dest_dir: str, *, managed_store: bool = False
) -> ProjectionResult:
    """Extract the layer projection of the pinned sibling into ``dest_dir``: the
    closure, materialized. Byte limits bind here, where content is actually read."""
    closure = _compute_closure(repo, pin, managed_store=managed_store)
    if not closure.ok:
        return ProjectionResult(ok=False, error=closure.error, kind=closure.kind)

    total_bytes = 0
    for rel, oid, mode in closure.writes:
        blob = _cat_blob(repo, oid, managed_store=managed_store)
        if blob is None:
            return ProjectionResult(ok=False, error=f"unreadable blob for {rel}", kind="safety")
        total_bytes += len(blob)
        if total_bytes > MAX_PROJECTION_BYTES:
            return ProjectionResult(
                ok=False, error="projection exceeds the byte limit", kind="safety"
            )
        abs_path = _join(dest_dir, *rel.split("/"))
        Path(abs_path).parent.mkdir(parents=True, exist_ok=True)
        # Create with the git mode, subject to the umask (Node writeFileSync mode).
        fd = os.open(abs_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
        with os.fdopen(fd, "wb") as f:
            f.write(blob)
    # Every directory is made before any link, so each link is created in a real
    # directory and none is created through another link. A link at a name the
    # filesystem already holds fails here, and nothing is published.
    for rel, _t in closure.symlinks:
        Path(_join(dest_dir, *rel.split("/"))).parent.mkdir(parents=True, exist_ok=True)
    for rel, link_target in closure.symlinks:
        os.symlink(link_target, _join(dest_dir, *rel.split("/")))

    return ProjectionResult(
        ok=True,
        commit=closure.commit,
        tree=closure.tree,
        files=len(closure.writes),
        bytes=total_bytes,
        gitlinks=closure.gitlinks,
        sibling_name=closure.sibling_name,
    )


@dataclass
class SelfProjection:
    """The ``leji status`` projection section: would this layer, at HEAD, project
    completely if a host mounted it? Enumeration-level (closure completeness and
    per-entry rules against the object store); read-only, offline, deterministic."""

    state: str  # 'ok' | 'fail' | 'no-commit'
    commit: str = ""
    files: int = 0
    detail: str = ""


def self_projection(root: str) -> SelfProjection:
    at = dir_for_git(root)
    head = run_git(["-C", at, "rev-parse", "HEAD^{commit}"])
    if not head.ok:
        return SelfProjection(state="no-commit")
    commit = head.stdout.decode("utf-8").strip()
    closure = _compute_closure(at, commit)
    if not closure.ok:
        return SelfProjection(state="fail", commit=commit, detail=closure.error or "")
    return SelfProjection(
        state="ok", commit=commit, files=len(closure.writes) + len(closure.symlinks)
    )


# --- Cache publication -------------------------------------------------------
#
# There is no lock over the cache. Git owns object-store and ref concurrency, refs
# publish by compare-and-swap, and the cache is content-addressed, so every
# producer for a key stages byte-identical content. What remains is publishing an
# entry exactly once, which ``rename`` already decides.


def _complete_marker(projection: str) -> str:
    """The publication marker, written *inside* the staged tree before it is moved.
    Publishing the content and its completion evidence in one atomic move closes
    the window where an entry exists without its marker: without that, a producer
    racing a live publisher reads "destination without marker" and wrongly calls it
    poison."""
    return _join(projection, "complete")


def _projection_dir(root: str, key: str) -> str:
    """The published projection for a cache key, marker and all."""
    return _join(mounts_dir(root), "cache", key, "projection")


def _marker_published(root: str, projection: str) -> bool:
    """True when the projection's completion marker stands at the location the walk
    from the root gives it: the one file test of the role's paths."""
    marker = resolved_under_root(root, _complete_marker(projection))
    return marker is not None and os.path.isfile(marker)


def cache_entry_published(root: str, key: str, tracked: bool | None = None) -> bool:
    """True when this cache key holds a published entry. The directory existing
    proves nothing; only the marker inside it does. A marker the walk refuses, such as
    one reached through a link that leaves the root, is an entry that is not there."""
    if _mounts_tracked(root, tracked):
        return False
    return _marker_published(root, _projection_dir(root, key))


# ``rename`` onto an existing non-empty directory: POSIX reports ENOTEMPTY or
# EEXIST, Windows fails whenever the destination exists (EPERM or EACCES). The
# whole set is matched rather than one code assumed, so no other failure is read as
# "destination exists" by inference.
_DESTINATION_EXISTS = frozenset({errno.EEXIST, errno.ENOTEMPTY, errno.EPERM, errno.EACCES})


def _staging_token() -> str:
    """Unique staging names, so two producers never stage into the same directory."""
    return f"{os.getpid()}-{secrets.token_hex(8)}"


def _write_resolver_file(directory: str, name: str, data: bytes) -> bool:
    """Write one of the cache entry's own files. The name is created exclusively: when
    anything already stands there, nothing is written and nothing is followed. True when
    the file was written."""
    return _create_resolver_file_exclusive(_join(directory, name), data)


def _create_resolver_file_exclusive(path: str, data: bytes) -> bool:
    """Create ``path`` exclusively: False, with nothing written, when anything already
    stands at the name, a link included, whether or not the link's target exists."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags, 0o666)
    except FileExistsError:
        return False
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    return True


def _publish_cache_entry(
    root: str, cache_dir: str, staging: str, metadata_json: str
) -> tuple[str, str | None]:
    """Publish the staged tree as this key's projection.

    The sidecar and the marker are written into staging first, so the single rename
    publishes a complete entry or nothing at all. A published projection therefore
    always holds at least the marker and is never empty, which is what makes the
    rename exclusive in practice: POSIX replaces only an *empty* destination
    directory.

    Poison, meaning a projection with no marker, is never repaired. Repairing it
    would mean deciding from the outside that no other process is mid-publish, and
    that decision cannot be made without reintroducing the race this protocol
    removes. Returns (status, detail); detail is set only on error.
    """
    written = False
    try:
        written = _write_resolver_file(
            staging, "metadata.json", metadata_json.encode("utf-8")
        ) and _write_resolver_file(staging, "complete", b"")
    except OSError:
        # A filesystem failure on either write is this entry's failure, not the run's.
        pass
    if not written:
        shutil.rmtree(staging, ignore_errors=True)
        return "error", "the projection could not be published into the cache"
    target = _join(cache_dir, "projection")
    try:
        os.rename(staging, target)
        return "hydrated", None
    except OSError as e:
        shutil.rmtree(staging, ignore_errors=True)
        if e.errno not in _DESTINATION_EXISTS:
            return "error", "the projection could not be published into the cache"
    if _marker_published(root, target):
        return "cached", None
    return "error", "the cache entry is incomplete and is not repaired automatically"


def _declared_mounts(manifest: Manifest) -> list[MountDecl]:
    return [
        MountDecl(
            name=m["name"],
            source=m["source"],
            pin=m["pin"],
            tracking_ref=m.get("trackingRef"),
        )
        for m in (manifest.get("federation") or {}).get("mounts") or []
    ]


@dataclass(frozen=True)
class TrackedAnswer:
    """What the repository holding the role's directory says of it: ``none``, nothing
    tracked under it; ``tracked``, with a tracked ``path`` (relative to the layer root,
    with forward slashes); or ``unknown``, a listing that failed, with its ``cause``."""

    state: Literal["none", "tracked", "unknown"]
    path: str | None = None
    cause: str | None = None


def _repository_top(start: str, root_real: str) -> str | None:
    """The top of the repository that holds ``start``: the first directory, from
    ``start`` upward, that holds an entry named ``.git``. A repository cannot carry an
    entry of that name, so its content cannot add one. Every directory up to the layer
    root is looked at, as git never passes over the directory it starts in; above the
    root, a directory ``GIT_CEILING_DIRECTORIES`` names stops the search, as it stops
    git's own."""
    ceilings: set[str] = set()
    for entry in os.environ.get("GIT_CEILING_DIRECTORIES", "").split(os.pathsep):
        if os.path.isabs(entry):
            ceilings.add(guard_root(entry))
    above_root = False
    directory = start
    while True:
        try:
            os.lstat(_join(directory, ".git"))
            return directory
        except OSError:
            pass  # An entry that cannot be read is no entry.
        if directory == root_real:
            above_root = True
        parent = os.path.dirname(directory)
        if parent == directory or (above_root and parent in ceilings):
            return None
        directory = parent


def _swap_ascii_case(s: str) -> str:
    return "".join(chr(ord(c) ^ 0x20) if "A" <= c <= "Z" or "a" <= c <= "z" else c for c in s)


def folds_case(directory: str, name: str) -> bool:
    """Whether ``directory`` folds letter case, asked of the file system itself at its
    entry ``name``: the entry as the directory spells it, with the case of each ASCII
    letter swapped, finds an entry the listing does not hold. False when the entry or
    the listing is missing. The directory is asked where it is, rather than git's
    ``core.ignoreCase``, which records where the repository was made."""
    try:
        listing = os.listdir(directory)
    except OSError:
        return False
    held = (
        name
        if name in listing
        else next((n for n in listing if _ascii_fold(n) == _ascii_fold(name)), None)
    )
    if held is None:
        return False
    swapped = _swap_ascii_case(held)
    if swapped == held or swapped in listing:
        return False
    try:
        os.lstat(_join(directory, swapped))
    except OSError:
        return False
    return True


def kept_by_fold(listed: str, queried: list[str], folds: list[bool]) -> bool:
    """Whether a path git listed lies under the queried path: each of its components
    equals the queried one exactly or, where the directory holding that component folds
    case (``folds``, one flag per queried component), ignoring ASCII case. Git compares a
    folded pathspec as a whole, so a case variant held by a directory that keeps case
    apart is another directory and is dropped here. Components below the queried path
    are not compared."""
    parts = listed.split("/")
    return all(
        i < len(parts)
        and (
            parts[i] == q
            or (i < len(folds) and folds[i] is True and _ascii_fold(parts[i]) == _ascii_fold(q))
        )
        for i, q in enumerate(queried)
    )


def tracked_cache_files(root: str, folds: Callable[[str, str], bool] = folds_case) -> TrackedAnswer:
    """Whether the role's store or cache may have come from a checkout. An answer other
    than none means nothing under ``.leji/mounts`` is used, and a listing that fails is
    not read as "nothing tracked".

    The question is asked of the repository that holds the directory, found by its
    ``.git`` entry and never by letting git search from the layer root: a repository
    cannot carry ``.git``, but it can carry a directory git would take for a repository.
    The search starts inside what the containment walk accepted, so it never looks
    beneath a link the walk refused, and it never starts above the root. The path is
    matched without regard to case only where a directory on it folds case, as the file
    system will open it. ``folds`` is the case probe, replaceable so a layout no file
    system here can make is still asked."""
    root_real = guard_root(root)
    spelled = _join(root_real, ".leji", "mounts")
    located = resolved_under_root(root, mounts_dir(root))
    below = located is not None and located != root_real
    start = os.path.dirname(located) if located is not None and below else root_real
    # Git is handed no inherited location variable (``run_git``), so the repository found
    # here is the one git reads.
    found = _repository_top(start, root_real)
    if found is None:
        return TrackedAnswer("none")
    top = found

    def outside(rel: str) -> bool:
        return rel == ".." or rel.startswith(".." + os.sep) or os.path.isabs(rel)

    def relative(p: str, base: str) -> str | None:
        try:
            rel = os.path.relpath(p, base)
        except ValueError:
            return None  # another drive
        return None if outside(rel) else ("" if rel == "." else rel)

    def parts(p: str) -> list[str] | None:
        rel = relative(p, top)
        return None if rel is None else ([] if rel == "" else rel.split(os.sep))

    # The directories that may be asked whether they fold: the root's ancestors from the
    # top down, the root, and the link-free location inside it. None is beneath a link.
    real: set[str] = set()
    d = root_real
    while True:
        real.add(d)
        if d == top or os.path.dirname(d) == d or parts(d) is None:
            break
        d = os.path.dirname(d)
    if located is not None and below:
        d = os.path.dirname(located)
        while d != root_real and d.startswith(root_real):
            real.add(d)
            d = os.path.dirname(d)
    spellings = (
        [spelled]
        if located is None
        else [spelled, root_real]
        if located == root_real
        else [located, spelled]
    )
    queried: list[list[str]] = []
    for i, spelling in enumerate(spellings):
        q = parts(spelling)
        if spelling not in spellings[:i] and q is not None:
            queried.append(q)

    def flag(q: list[str], i: int) -> bool | None:
        holder = _join(top, *q[:i])
        return folds(holder, q[i]) if holder in real else None

    flags = [[flag(q, i) for i in range(len(q))] for q in queried]
    # A component held by a directory that is not asked (one beneath a link) folds when
    # any directory of the layer that was asked does.
    inner = any(
        v is True and relative(_join(top, *queried[n][:i]), root_real) is not None
        for n, f in enumerate(flags)
        for i, v in enumerate(f)
    )
    resolved = [[inner if v is None else v for v in f] for f in flags]
    magic = ":(literal,icase)" if any(any(f) for f in resolved) else ":(literal)"
    specs = [magic + ("/".join(q) or ".") for q in queried]
    r = run_git(["-C", top, "ls-files", "-z", "--", *specs])
    if not r.ok:
        if r.missing:
            return TrackedAnswer("none")
        if r.overflowed:
            return TrackedAnswer("unknown", cause="git ls-files printed more than 64 MiB")
        # A negative status is a signal, which is not an exit.
        if r.code is not None and r.code >= 0:
            return TrackedAnswer("unknown", cause=f"git ls-files exited {r.code}")
        return TrackedAnswer("unknown", cause="git ls-files did not finish")
    # Each listed path is compared as the file system decodes names, so a name that is
    # not UTF-8 matches the queried path built from that file system's own spelling.
    first = next(
        (
            listed
            for listed in map(_listed_name, r.stdout.split(b"\0"))
            if listed != ""
            and any(kept_by_fold(listed, q, resolved[n]) for n, q in enumerate(queried))
        ),
        None,
    )
    if first is None:
        return TrackedAnswer("none")
    # Named from the layer root: the root's own prefix from the top is removed by its
    # component count, so a prefix spelled in another case is removed too.
    root_parts = parts(root_real)
    if root_parts is None:
        named = "/".join([*os.path.relpath(top, root_real).split(os.sep), first])
    else:
        named = "/".join(first.split("/")[len(root_parts) :])
    # One U+FFFD for each byte that is not UTF-8, as the other SDKs show it, so printing it
    # never raises.
    return TrackedAnswer("tracked", path=_shown_bytes(os.fsencode(named)))


def _shown_bytes(raw: bytes) -> str:
    """A path's bytes as text, one U+FFFD for each byte outside a valid UTF-8 sequence."""
    text = raw.decode("utf-8", errors="surrogateescape")
    return re.sub(r"[\udc80-\udcff]", "\N{REPLACEMENT CHARACTER}", text)


def _listed_name(raw: bytes) -> str:
    """A path git listed, decoded as the file system decodes names. Where that decoding
    refuses the bytes (Windows holds no such name), it is decoded with replacement."""
    try:
        return os.fsdecode(raw)
    except UnicodeDecodeError:
        return raw.decode("utf-8", errors="replace")


def _mounts_tracked(root: str, tracked: bool | None = None) -> bool:
    """The guard's answer: the caller's, when it already asked, else asked now."""
    return tracked if tracked is not None else tracked_cache_files(root).state != "none"


def tracked_mounts_refusal(root: str, answer: TrackedAnswer | None = None) -> str | None:
    """The refusal for an answer other than none, or None: the one place either
    sentence is written."""
    if answer is None:
        answer = tracked_cache_files(root)
    if answer.state == "tracked":
        return (
            f"git-tracked files under .leji/mounts/ ({answer.path}); the cache is never committed"
        )
    if answer.state == "unknown":
        return (
            f"could not list git-tracked files under .leji/mounts/ ({answer.cause}); "
            "the cache is never committed"
        )
    return None


def _now_iso() -> str:
    """UTC now formatted exactly like JS Date.toISOString(): milliseconds + Z."""
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def hydrate_mounts(
    root: str,
    manifest: Manifest,
    fetch: bool = False,
    names: list[str] | None = None,
    ignore_context: LejiIgnoreContext | None = None,
) -> HydrateResult:
    # One context for the whole run: hydration establishes a store and a staging
    # directory per declared mount, and they are all one invocation.
    ignore_context = ignore_context or new_leji_ignore_context()
    fatal = tracked_mounts_refusal(root)
    if fatal is not None:
        return HydrateResult(outcomes=[], fatal=fatal)
    mounts = [m for m in _declared_mounts(manifest) if names is None or m.name in names]
    outcomes: list[dict[str, object]] = []
    reasons: dict[str, str] = {}
    for mount in mounts:
        identity = normalize_source(mount.source)
        # Details never echo a declaration back: a source may be a local path, and
        # canonical output carries no filesystem paths. The mount name locates it.
        if identity is None:
            outcomes.append(
                {
                    "name": mount.name,
                    "status": "error",
                    "detail": "source is not a normalizable locator",
                }
            )
            continue
        if mount.tracking_ref is not None and not valid_tracking_ref(mount.tracking_ref):
            outcomes.append(
                {
                    "name": mount.name,
                    "status": "error",
                    "detail": "trackingRef is not a fully qualified branch or tag",
                }
            )
            continue
        # --fetch populates the store for every declared mount, cached or already
        # resolvable: the store is the only witness namespace the resolver owns,
        # and `status` never fetches.
        fetched = fetch_into_store(root, mount, identity, ignore_context) if fetch else None
        # At most one act can fail: a store that was not established is never asked
        # to refresh a witness, so one reason per mount is the whole vocabulary here.
        if fetched is not None:
            failed_act = fetched.error if fetched.repo is None else fetched.witness_error
            if failed_act is not None:
                reasons[mount.name] = failed_act

        # A requested fetch that did not establish the store is reported on its
        # own terms, whatever the projection then manages from a hint or the cache.
        def outcome(
            o: dict[str, object], fetched: FetchResult | None = fetched
        ) -> dict[str, object]:
            if fetched is not None:
                o["storeFetched"] = fetched.repo is not None
            if fetched is not None and fetched.witness_refresh_failed:
                o["witnessRefreshFailed"] = True
            return o

        key = cache_key_for(identity, mount.pin)
        cache_dir = _join(mounts_dir(root), "cache", key)
        if cache_entry_published(root, key, tracked=False):
            outcomes.append(outcome({"name": mount.name, "status": "cached", "cacheKey": key}))
            continue
        src = find_object_source(root, mount, identity, tracked=False)
        if src.ambiguous:
            outcomes.append(
                outcome(
                    {
                        "name": mount.name,
                        "status": "error",
                        "detail": "more than one submodule matches the source; "
                        "declare an explicit hint in .leji/mounts.local.json",
                    }
                )
            )
            continue
        if src.repo is None:
            outcomes.append(
                outcome(
                    {
                        "name": mount.name,
                        "status": "unavailable",
                        "detail": fetched.error
                        if fetched is not None and fetched.error
                        else "no reachable object store holds the pin "
                        "(declare a hint, or pass --fetch)",
                    }
                )
            )
            continue
        # Staged inside the entry's own directory, so publication is a rename on one
        # filesystem, and under a per-process name, so no two producers collide. The
        # staging directory is established through the chokepoint and every act below
        # works from the RESOLVED path it returned, the cache entry included.
        staging = _establish_mounts_dir(
            root, _join(cache_dir, f".staging-{_staging_token()}"), ignore_context
        )
        if staging is None:
            outcomes.append(
                outcome(
                    {
                        "name": mount.name,
                        "status": "error",
                        "detail": "the cache entry destination could not be established",
                    }
                )
            )
            continue
        cache_entry_dir = os.path.dirname(staging)
        projected = extract_projection(
            src.repo, mount.pin, staging, managed_store=src.kind == "store"
        )
        if not projected.ok:
            shutil.rmtree(staging, ignore_errors=True)
            # The class the failure was tagged with at its own site decides this,
            # never the detail text: a pinned layer that is absent or malformed
            # leaves the mount unavailable (hydrate is best-effort), while a safety
            # guard the projection refused to cross is an error the run fails on.
            outcomes.append(
                outcome(
                    {
                        "name": mount.name,
                        "status": "unavailable" if projected.kind == "unavailable" else "error",
                        "detail": projected.error,
                        "projectionFailed": True,
                    }
                )
            )
            continue
        host_manifest_raw = read_text_within(root, rooted(root, "leji.json")) or ""
        metadata: dict[str, object] = {
            "name": mount.name,
            "sourceIdentity": identity,
            "pin": mount.pin,
            "commit": projected.commit,
            "tree": projected.tree,
            "cacheFormatVersion": CACHE_FORMAT_VERSION,
            "resolverVersion": "leji-sdk",
            "manifestDigest": sha256_hex(host_manifest_raw),
            "files": projected.files,
            "bytes": projected.bytes,
            "gitlinks": projected.gitlinks,
            "siblingName": projected.sibling_name,
            "completionState": "complete",
            "hydratedAt": _now_iso(),
        }
        # The whole tree is extracted and validated before it is publishable.
        status, detail = _publish_cache_entry(
            root,
            cache_entry_dir,
            staging,
            json.dumps(metadata, indent=2, ensure_ascii=False) + "\n",
        )
        if status == "error":
            outcomes.append(outcome({"name": mount.name, "status": "error", "detail": detail}))
            continue
        published: dict[str, object] = {"name": mount.name, "status": status, "cacheKey": key}
        if status == "hydrated" and src.kind is not None:
            published["objectSource"] = src.kind
        outcomes.append(outcome(published))
    # Nothing is recorded: a mount's cache key is derivable from its declaration, and
    # whether it is hydrated is the marker on disk. A state file would only be a
    # second copy of both, and one that two concurrent partial runs can each drop
    # entries from.
    return HydrateResult(outcomes=outcomes, reasons=reasons)


def verify_projection(root: str, mount: MountDecl, tracked: bool | None = None) -> bool | None:
    """Verify a cached projection against a reachable object store: every projected
    file's bytes and mode against the pinned tree. Returns None when a prerequisite
    for verifying is unavailable (no reachable object store, an unresolvable pin,
    no writable temp dir), leaving the projection unverified rather than judged;
    True/False otherwise. The projection and its sidecar are read at the locations the
    walk from the root gives them: one the walk refuses does not match, and neither does
    an entry of the projection that names another location."""
    identity = normalize_source(mount.source)
    if identity is None:
        return False
    key = cache_key_for(identity, mount.pin)
    store_tracked = _mounts_tracked(root, tracked)
    if not cache_entry_published(root, key, tracked=store_tracked):
        return False
    proj_dir = resolved_under_root(root, _projection_dir(root, key))
    if proj_dir is None:
        return False
    src = find_object_source(root, mount, identity, tracked=store_tracked)
    if src.repo is None:
        return None
    commit_r = run_git(
        [*git_repo_args(src.repo, src.kind == "store"), "rev-parse", f"{mount.pin}^{{commit}}"]
    )
    if not commit_r.ok:
        return None
    commit = commit_r.stdout.decode("utf-8").strip()
    # Staging happens outside the host: verifying is a read-only question, so asking
    # it must not write into the tree being asked about (a read-only or shared
    # checkout could not answer otherwise). The name is allocated, never constructed
    # and pre-deleted: a guessed path is a path a concurrent verification is already
    # using, and deleting it is how one run made another fail. Cleanup is installed
    # the moment allocation succeeds. A failed allocation is one more unavailable
    # prerequisite: unverifiable, never an error and never an in-tree fallback.
    try:
        staging = tempfile.mkdtemp(prefix="leji-verify-")
    except OSError:
        return None
    try:
        projected = extract_projection(src.repo, commit, staging, managed_store=src.kind == "store")
        if not projected.ok:
            return False
        # The published entry carries two resolver files the pinned tree does not:
        # the completion marker and the sidecar. Staging them too keeps the
        # comparison a comparison of sibling content, rather than one that always
        # finds two extras.
        # A refusal means the published entry is one the resolver would not publish.
        if not _write_resolver_file(staging, "complete", b""):
            return False
        sidecar = resolved_under_root(root, _join(_projection_dir(root, key), "metadata.json"))
        if sidecar is None:
            return False
        if not _write_resolver_file(staging, "metadata.json", Path(sidecar).read_bytes()):
            return False
        return _trees_equal(staging, proj_dir)
    finally:
        shutil.rmtree(staging, ignore_errors=True)


#: The containment walk's classifier's reparse tags, by the names ``fsx`` gives them: a
#: junction, and the name-surrogate bit of a reparse point that names another location.
_IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003
_NAME_SURROGATE = 0x20000000


def _entry_kind(st: os.stat_result) -> Literal["link", "elsewhere", "dir", "file"]:
    """One entry's kind, typed without following it, in the classifier's order. On
    Windows ``os.lstat`` types a junction, and another name-surrogate directory, as a
    directory, so the tag is read before the type: a junction is a link, and another
    name surrogate names another location. On POSIX no entry carries a tag, so every
    entry types as its mode says."""
    tag = getattr(st, "st_reparse_tag", 0)
    if statmod.S_ISLNK(st.st_mode) or tag == _IO_REPARSE_TAG_MOUNT_POINT:
        return "link"
    if tag & _NAME_SURROGATE:
        return "elsewhere"
    if statmod.S_ISDIR(st.st_mode):
        return "dir"
    return "file"


def _trees_equal(a: str, b: str) -> bool:
    list_a = sorted(_walk_all(a))
    list_b = sorted(_walk_all(b))
    if list_a != list_b:
        return False
    for rel in list_a:
        fa = _join(a, rel)
        fb = _join(b, rel)
        sa = os.lstat(fa)
        sb = os.lstat(fb)
        kind_b = _entry_kind(sb)
        if kind_b == "elsewhere":
            return False
        a_link = _entry_kind(sa) == "link"
        b_link = kind_b == "link"
        if a_link != b_link:
            return False
        if a_link:
            # Bytes, not decoded strings. Two targets that differ in bytes can decode
            # to the same string, and integrity is a claim about what is on disk; the
            # Node port compared decoded strings and reported a tampered link as
            # verified. Passing bytes in returns the target's raw bytes out.
            if os.readlink(os.fsencode(fa)) != os.readlink(os.fsencode(fb)):
                return False
            continue
        if (sa.st_mode & 0o777) != (sb.st_mode & 0o777):
            return False
        if Path(fa).read_bytes() != Path(fb).read_bytes():
            return False
    return True


def _walk_all(directory: str, prefix: str = "") -> list[str]:
    out: list[str] = []
    for name in sorted(os.listdir(directory)):
        abs_path = _join(directory, name)
        rel = name if prefix == "" else f"{prefix}/{name}"
        if _entry_kind(os.lstat(abs_path)) == "dir":
            out.extend(_walk_all(abs_path, rel))
        else:
            out.append(rel)
    return out


def locate_mount(root: str, manifest: Manifest, name: str) -> dict[str, object]:
    mount = next((m for m in _declared_mounts(manifest) if m.name == name), None)
    if mount is None:
        return {
            "name": name,
            "sourceIdentity": None,
            "pin": None,
            "present": False,
            "verified": False,
            "path": None,
            "detail": "no mount with this name is declared",
        }
    identity = normalize_source(mount.source)
    if identity is None:
        return {
            "name": name,
            "sourceIdentity": None,
            "pin": mount.pin,
            "present": False,
            "verified": False,
            "path": None,
            "detail": "source is not a normalizable locator",
        }
    key = cache_key_for(identity, mount.pin)
    proj_dir = _projection_dir(root, key)
    tracked = _mounts_tracked(root)
    present = cache_entry_published(root, key, tracked=tracked)
    verified = verify_projection(root, mount, tracked=tracked) is True if present else False
    out: dict[str, object] = {
        "name": name,
        "sourceIdentity": identity,
        "pin": mount.pin,
        "present": present,
        "verified": verified,
        "path": proj_dir if present else None,
    }
    if present and not verified:
        out["detail"] = (
            "projection present but not verified: it does not match its pin, "
            "or verification prerequisites are unavailable"
        )
    return out


@dataclass
class ComparisonSelection:
    """Which repository answers a pin comparison, and the ONE witness snapshot it
    answered with. ``reason`` is the degraded alternative: a stable status code and
    nothing selected."""

    repo: str | None = None
    comparison_repository: str | None = None
    witness_provenance: str | None = None
    compared_ref: str | None = None
    tip_oid: str | None = None
    reason: str | None = None


def select_comparison(
    root: str, mount: MountDecl, effective_ref: str, tracked: bool | None = None
) -> ComparisonSelection:
    """The store-first availability matrix, resolved once: the resolver's own witness
    in the managed store first, then the first object source that holds BOTH the pin
    and the compared ref. The pin and the witness always come from the same
    repository, and nothing here fetches.

    ``tip_oid`` is the single witness snapshot for the whole operation. ``status``
    reports from it and ``update-pin`` targets, counts and gates from it, so no
    caller can end up describing two different commits by re-reading a ref that moved
    in between."""
    identity = normalize_source(mount.source)
    if identity is None:
        return ComparisonSelection(reason="mount-source-unnormalizable")
    if not valid_tracking_ref(effective_ref):
        return ComparisonSelection(reason="mount-tracking-ref-invalid")
    # Row 1: the managed store holds the pin and the resolver's own witness.
    store_tracked = _mounts_tracked(root, tracked)
    store = None if store_tracked else _store_location(root, identity)
    managed_tip = (
        _rev_oid(store, witness_ref_for(identity, effective_ref), managed_store=True)
        if store is not None
        and _is_store_repo(store)
        and _has_commit(store, mount.pin, managed_store=True)
        else None
    )
    # Row 2: the first pin-holding source that also resolves the ref itself. A
    # candidate holding only the pin is passed over, never allowed to mask a
    # later one holding both.
    candidates: list[ObjectSource] = []
    ambiguous = False
    if managed_tip is None:
        candidates, ambiguous = object_source_candidates(root, mount, identity, store_tracked)
    selected: tuple[str, str, str] | None = (
        None if managed_tip is None or store is None else (store, "store", managed_tip)
    )
    for candidate in candidates:
        tip = _rev_oid(
            cast("str", candidate.repo), effective_ref, managed_store=candidate.kind == "store"
        )
        if tip is not None:
            selected = (cast("str", candidate.repo), cast("str", candidate.kind), tip)
            break
    if selected is None:
        # Ambiguity is its own answer: those repositories were never consulted,
        # so reporting the pin or the witness unavailable would claim more than
        # was checked.
        if ambiguous:
            return ComparisonSelection(reason="mount-source-ambiguous")
        return ComparisonSelection(
            reason="mount-pin-unavailable" if not candidates else "mount-witness-unavailable"
        )
    repo, kind, tip_oid = selected
    return ComparisonSelection(
        repo=repo,
        comparison_repository="managed-store" if kind == "store" else kind,
        witness_provenance="managed" if managed_tip is not None else "unmanaged",
        compared_ref=effective_ref,
        tip_oid=tip_oid,
    )


@dataclass
class PinComparison:
    """A settled pin comparison: never ``unknown``, because a repository that cannot
    answer the range returns the reason instead."""

    state: str = ""
    behind: int = 0
    ahead: int = 0
    ancestry_complete: bool = False
    reason: str | None = None


def compare_pins(
    repo: str, pin: str, tip_oid: str, *, managed_store: bool = False
) -> PinComparison:
    """Where the pin stands against ONE witness snapshot, in ONE repository. Shared
    by ``status``, which reports it, and ``update-pin``, which additionally gates on
    it, so the two can never describe the same pair of commits differently."""
    incomplete = PinComparison(reason="mount-ancestry-incomplete")
    behind = _count_range(repo, pin, tip_oid, managed_store=managed_store)
    ahead = _count_range(repo, tip_oid, pin, managed_store=managed_store)
    if behind is None or ahead is None:
        return incomplete
    shallow = run_git([*git_repo_args(repo, managed_store), "rev-parse", "--is-shallow-repository"])
    ancestry_complete = shallow.ok and shallow.stdout.decode("utf-8").strip() == "false"
    # Both counts positive is either divergence or two unrelated histories, and
    # only a merge base tells them apart. Exit 1 is the answer "no merge base";
    # any other failure is the repository unable to answer, never an answer.
    # Truncated history can also lose a merge base that exists, so `unrelated`
    # is a claim only complete ancestry makes.
    disjoint = False
    if behind > 0 and ahead > 0:
        merge_base = run_git([*git_repo_args(repo, managed_store), "merge-base", pin, tip_oid])
        if not merge_base.ok and merge_base.code != 1:
            return incomplete
        disjoint = not merge_base.ok
        if disjoint and not ancestry_complete:
            return incomplete
    if behind == 0 and ahead == 0:
        state = "up-to-date"
    elif behind > 0 and ahead > 0:
        state = "unrelated" if disjoint else "diverged"
    elif behind > 0:
        state = "behind"
    else:
        state = "ahead"
    return PinComparison(
        state=state, behind=behind, ahead=ahead, ancestry_complete=ancestry_complete
    )


def mount_status(
    root: str,
    manifest: Manifest,
    check_integrity: bool = False,
    now: dt.datetime | None = None,
) -> list[dict[str, object]]:
    """Report every declared mount's pin against its witness, offline. Comparison
    is the availability matrix: the resolver's own witness in the managed store
    first, then any object source that holds both the pin and the tracking ref.
    The pin and the witness always come from the same repository, and nothing
    here fetches."""
    # One observation time for the whole execution, injectable so tests are stable.
    observed_at = (
        _now_iso()
        if now is None
        else now.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    )
    rows: list[dict[str, object]] = []
    # Asked once for the whole operation, on first need.
    tracked_answer: list[bool] = []

    def tracked() -> bool:
        if not tracked_answer:
            tracked_answer.append(_mounts_tracked(root))
        return tracked_answer[0]

    # Encoding to UTF-8 makes the sort key the one byte order every ordered
    # canonical surface uses across the three SDKs.
    for mount in sorted(_declared_mounts(manifest), key=lambda m: m.name.encode("utf-8")):
        identity = normalize_source(mount.source)
        present = identity is not None and cache_entry_published(
            root, cache_key_for(identity, mount.pin), tracked=tracked()
        )
        verified = (
            verify_projection(root, mount, tracked=tracked())
            if (check_integrity and present)
            else None
        )
        base: dict[str, object] = {
            "name": mount.name,
            "sourceIdentity": identity,
            "pin": mount.pin,
            "trackingRef": mount.tracking_ref,
            "present": present,
            "verified": verified,
        }

        def unknown(
            reason: str,
            comparison_repository: str | None = None,
            witness_provenance: str | None = None,
            base: dict[str, object] = base,
            mount: MountDecl = mount,
        ) -> dict[str, object]:
            return {
                **base,
                "pinReport": {
                    "state": "unknown",
                    "comparedRef": mount.tracking_ref,
                    "comparisonRepository": comparison_repository,
                    "witnessProvenance": witness_provenance,
                    "ancestryComplete": False,
                    "reason": reason,
                    "observedAt": observed_at,
                },
            }

        if identity is None:
            rows.append(unknown("mount-source-unnormalizable"))
            continue
        if mount.tracking_ref is None:
            rows.append(unknown("mount-no-tracking-ref"))
            continue
        if not valid_tracking_ref(mount.tracking_ref):
            rows.append(unknown("mount-tracking-ref-invalid"))
            continue

        selection = select_comparison(root, mount, mount.tracking_ref, tracked=tracked())
        if selection.reason is not None:
            rows.append(unknown(selection.reason))
            continue
        repo = cast("str", selection.repo)
        tip_oid = cast("str", selection.tip_oid)
        comparison_repository = selection.comparison_repository
        witness_provenance = selection.witness_provenance

        comparison = compare_pins(
            repo, mount.pin, tip_oid, managed_store=comparison_repository == "managed-store"
        )
        if comparison.reason is not None:
            rows.append(unknown(comparison.reason, comparison_repository, witness_provenance))
            continue
        rows.append(
            {
                **base,
                "pinReport": {
                    "state": comparison.state,
                    "behind": comparison.behind,
                    "ahead": comparison.ahead,
                    "comparedRef": mount.tracking_ref,
                    "comparisonRepository": comparison_repository,
                    "witnessProvenance": witness_provenance,
                    "ancestryComplete": comparison.ancestry_complete,
                    "observedAt": observed_at,
                },
            }
        )
    return rows


def _count_range(
    repo: str, from_ref: str, to_ref: str, *, managed_store: bool = False
) -> int | None:
    """Commits in ``from..to``, or None when the range cannot be counted
    (missing objects)."""
    r = run_git(
        [*git_repo_args(repo, managed_store), "rev-list", "--count", f"{from_ref}..{to_ref}"]
    )
    if not r.ok:
        return None
    try:
        return int(r.stdout.decode("utf-8").strip())
    except ValueError:
        return None


_HEAD_SYMREF_RE = re.compile(r"^ref:\s+(\S+)\s+HEAD", re.MULTILINE)


@dataclass
class DefaultRef:
    """The ref a source advertises as its default branch, or why it could not be
    read: ``unreachable`` (the source answered nothing) or ``no-symref`` (it
    answered, advertising no symref to follow)."""

    ref: str | None = None
    error: str | None = None


def resolve_default_ref(source: str) -> DefaultRef:
    """The ref a source advertises as its default branch: ``HEAD``'s symref target,
    read with ``ls-remote --symref``. The one lookup in this module that reaches the
    network without the caller having named a ref, so both failures stay
    distinguishable: the source could not be reached at all, or it advertises no
    symref to follow."""
    # The locator becomes argv here: anything option-shaped is refused, never passed.
    if source.startswith("-"):
        return DefaultRef(error="unreachable")
    head = run_git(["ls-remote", "--symref", source, "HEAD"])
    if not head.ok:
        return DefaultRef(error="unreachable")
    m = _HEAD_SYMREF_RE.search(head.stdout.decode("utf-8"))
    return DefaultRef(ref=m.group(1)) if m else DefaultRef(error="no-symref")


@dataclass
class ReachabilityResult:
    state: str  # 'reachable' | 'unreachable' | 'unknown'
    witness_ref: str | None
    detail: str | None = None


def check_pin_reachability(
    root: str, mount: MountDecl, ignore_context: LejiIgnoreContext | None = None
) -> ReachabilityResult:
    """The networked conformance probe: is the pin reachable from an advertised
    ref of ``source``? Advertisement comes from ``git ls-remote`` against the
    declared source (never a hint: hint-only resolution is availability, not
    conformance). The witness is ``tracking_ref``, or the source's advertised
    HEAD symref when absent. Ancestry is then established by fetching the
    witness ref into the resolver store. Any failure to reach the source reports
    ``unknown``, never a guess."""
    identity = normalize_source(mount.source)
    if identity is None:
        return ReachabilityResult(
            state="unknown", witness_ref=None, detail="source is not a normalizable locator"
        )
    # Resolve the witness ref: declared, or the source's advertised default branch.
    witness_ref = mount.tracking_ref
    if witness_ref is None:
        resolved = resolve_default_ref(mount.source)
        if resolved.ref is None:
            return ReachabilityResult(
                state="unknown",
                witness_ref=None,
                detail=(
                    "the source could not be reached"
                    if resolved.error == "unreachable"
                    else "source advertises no HEAD symref"
                ),
            )
        witness_ref = resolved.ref
    adv = run_git(["ls-remote", mount.source, witness_ref])
    if not adv.ok:
        return ReachabilityResult(
            state="unknown", witness_ref=witness_ref, detail="the source could not be reached"
        )
    line = adv.stdout.decode("utf-8").strip()
    if line == "":
        return ReachabilityResult(
            state="unreachable",
            witness_ref=witness_ref,
            detail=f"source does not advertise {witness_ref}",
        )
    tip = line.split("\t")[0]
    # Establish ancestry in the resolver store: fetch the witness ref (full history,
    # no promisor state), then ask whether the pin is an ancestor of its tip.
    if _mounts_tracked(root):
        return ReachabilityResult(
            state="unknown",
            witness_ref=witness_ref,
            detail="the managed store could not be initialized",
        )
    store = _establish_mounts_dir(
        root, _join(mounts_dir(root), "store", sha256_hex(identity)), ignore_context
    )
    if store is None:
        return ReachabilityResult(
            state="unknown",
            witness_ref=witness_ref,
            detail="the managed store could not be initialized",
        )
    if not _ensure_store_repo(store):
        return ReachabilityResult(
            state="unknown",
            witness_ref=witness_ref,
            detail="the managed store could not be initialized",
        )
    fetch = run_git(
        [
            *git_repo_args(store, True),
            "-c",
            "fetch.recurseSubmodules=no",
            "fetch",
            "-q",
            mount.source,
            witness_ref,
        ]
    )
    if not fetch.ok:
        return ReachabilityResult(
            state="unknown",
            witness_ref=witness_ref,
            detail="the witness ref could not be fetched from the source",
        )
    anc = run_git([*git_repo_args(store, True), "merge-base", "--is-ancestor", mount.pin, tip])
    if anc.ok:
        return ReachabilityResult(state="reachable", witness_ref=witness_ref)
    # is-ancestor distinguishes "no" (exit 1) from "cannot answer" (missing objects).
    if not _has_commit(store, mount.pin, managed_store=True):
        return ReachabilityResult(
            state="unreachable",
            witness_ref=witness_ref,
            detail="the pin is not in the history advertised by the source",
        )
    return ReachabilityResult(
        state="unreachable",
        witness_ref=witness_ref,
        detail=f"the pin is not an ancestor of {witness_ref}",
    )


@dataclass
class EnforcementFinding:
    rule: str
    severity: Literal["error"]
    message: str
    path: str


def federation_enforcement(
    root: str,
    manifest: Manifest,
    mode: str,
    task_mount_names: set[str] | None,
) -> list[EnforcementFinding]:
    """Opt-in federation enforcement for ``leji validate --federation=<mode>``.
    ``available``: every cleanly declared mount must be hydrated AND verified
    against a reachable object store (a restored or unverifiable cache is not
    evidence). ``required``: only mounts the given task paths route to (category
    overlap, the routing algorithm's machine-decidable signal) must be available;
    ``requiredWhen`` stays the agent's judgment. Never mutates; run
    ``mounts hydrate`` first."""
    out: list[EnforcementFinding] = []
    # Asked once for the whole operation, on first need.
    tracked_answer: list[bool] = []

    def tracked() -> bool:
        if not tracked_answer:
            tracked_answer.append(_mounts_tracked(root))
        return tracked_answer[0]

    for mount in _declared_mounts(manifest):
        if mode == "required" and (task_mount_names is None or mount.name not in task_mount_names):
            continue
        identity = normalize_source(mount.source)
        if identity is None:
            continue  # declaration errors are ordinary validation's
        # The completion marker, never the directory: an entry without one was
        # never published, so it is poison rather than evidence and enforcement
        # must not accept it as hydrated.
        if not cache_entry_published(root, cache_key_for(identity, mount.pin), tracked=tracked()):
            required_by = "by this task" if mode == "required" else "by --federation=available"
            out.append(
                EnforcementFinding(
                    rule="mount-enforcement",
                    severity="error",
                    message=f'mount "{mount.name}" is required {required_by} '
                    "but is not hydrated; run `leji mounts hydrate`",
                    path=mount.name,
                )
            )
            continue
        verified = verify_projection(root, mount, tracked=tracked())
        if verified is not True:
            message = (
                f'mount "{mount.name}" projection does not match its pin; '
                "re-run `leji mounts hydrate`"
                if verified is False
                else f'mount "{mount.name}" projection cannot be verified '
                "(verification prerequisites unavailable: no reachable object store, "
                "unresolvable pin, or no writable temp dir); an unverified cache is "
                "not evidence"
            )
            out.append(
                EnforcementFinding(
                    rule="mount-enforcement", severity="error", message=message, path=mount.name
                )
            )
    return out
