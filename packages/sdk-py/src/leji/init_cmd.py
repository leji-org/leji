"""Interactive bootstrap of a context layer from the vendored templates."""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import selectors
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

from .cigen import (
    GITLAB_MARKER_END,
    GITLAB_MARKER_START,
    HOOK_MARKER,
    HUSKY_MARKER_END,
    HUSKY_MARKER_START,
    build_azure_pipeline,
    build_ci_file,
    build_circleci_snippet,
    build_github_workflow,
    build_gitlab_block,
    ci_manual_reason,
    hook_body,
    husky_block,
    is_leji_generated,
    resolve_ci_job,
)
from .dependency import read_answer
from .detect import (
    HOST_SPECS,
    PORTABLE_ADAPTER,
    RESUME_SECTION,
    DetectedHost,
    adapter_content,
    detect_hosts,
    is_leji_redirect,
    resolve_host_id,
    short_adapter_content,
)
from .ecosystem import EcosystemReport, detect_ecosystem, runner_argv
from .findings import Finding, has_errors
from .fsx import (
    chmod_guarded,
    guard_root,
    join_under_root,
    nothing_stands_at,
    resolved_within_root,
    rooted,
    strip_slash,
    to_posix,
    verified_target_read,
    write_file_atomic_guarded,
    write_file_guarded,
)
from .gitutil import GIT_NO_ANSWER, git_answer, tracked_under, working_tree_clean
from .indexgen import check_index, generate_index, write_index
from .layer import _normalize_entry_path, scan_profile_set_with
from .layout import LEJI_DIR, LEJI_IGNORE_REL, WORK_REL, TargetVerdict
from .leji_ignore import LejiIgnoreContext, ensure_leji_ignore_file
from .manifest import (
    Manifest,
    all_strings_scalar,
    bind_agent_in_manifest_text,
    effective_agent_profiles_path,
    effective_changelog_path,
    effective_decision_records_path,
    effective_index_path,
    load_manifest,
)
from .schemas import templates_dir
from .validate import KNOWN_VENDOR_FILES
from .writeplan import PlanEntry, PlannedWrite, build_write_plan

CATEGORY_STUBS = {
    "domain": {
        "file": "glossary.md",
        "title": "Glossary",
        "summary": "What the core terms of this product mean, in our own words.",
        "body": "- TODO: define a core term in your own words, including what it does not mean.\n",
    },
    "system": {
        "file": "invariants.md",
        "title": "System Invariants",
        "summary": "The constraints every change lives with.",
        "body": "- TODO: state an invariant every change must respect (e.g. money values are integer minor units).\n",
    },
    "practice": {
        "file": "conventions.md",
        "title": "Conventions",
        "summary": "Conventions and patterns applied automatically.",
        "body": "- TODO: record a convention that has proven out at least twice (the proven-twice gate).\n",
    },
    "governance": {
        "file": "operating-rules.md",
        "title": "Operating Rules",
        "summary": "What agents may do unprompted and what needs a human gate.",
        "body": "- TODO: list what an agent may do without asking.\n- TODO: list what requires a human gate.\n",
    },
}

# The layer's working modes: a team of one ("solo") or a team ("team").
_WORKING_MODES = ("solo", "team")


def _assert_mode(mode: str) -> str:
    """Validate a mode value from a direct SDK caller before any filesystem work."""
    if mode not in _WORKING_MODES:
        raise RuntimeError(f'--mode must be solo or team; got "{mode}"')
    return mode


# Canonical category order for manifests and scaffolds.
_CATEGORY_ORDER = ("domain", "system", "practice", "governance", "decisions")


def _normalize_categories(categories: list[str], mode: str) -> list[str]:
    """Normalize a category set: ``decisions`` always; solo forces ``domain`` +
    ``practice``; the spec minimum (domain or system) holds; canonical order
    regardless of input."""
    chosen = set(categories)
    chosen.add("decisions")
    if mode == "solo":
        chosen.add("domain")
        chosen.add("practice")
    if "domain" not in chosen and "system" not in chosen:
        chosen.add("domain")
    return [c for c in _CATEGORY_ORDER if c in chosen]


# Manifest schema relative-path rule (context-manifest.schema.json): no leading
# slash, no "./", no ".." segment, no backslash. Applied to rootPath and every
# derived write path before anything touches the filesystem, so an interactive
# answer like "../../etc/" cannot escape the target directory.
_REL_PATH_RE = re.compile(r"^(?!/)(?!\./)(?!.*(^|/)\.\.(/|$))(?!.*\\).*$")


class InitPathError(RuntimeError):
    """A requested path is absolute, escapes the target, or is otherwise unsafe."""


def _reject_unsafe_rel(rel: str, what: str) -> None:
    if not rel or not _REL_PATH_RE.match(rel):
        raise InitPathError(
            f"{what} {rel!r} is not a safe relative path "
            "(no absolute paths, '..', './', or backslashes)"
        )


def _safe_target(root: Path, rel: str, what: str) -> Path:
    """Validate ``rel`` against the schema rule and assert the lexically resolved
    target stays under ``root``; raises InitPathError otherwise. Lexical only (no
    symlink following); symlink escapes are caught separately by
    :func:`_assert_no_symlink_escape`."""
    _reject_unsafe_rel(rel, what)
    target = Path(os.path.normpath(root / rel))
    if target != root and not target.is_relative_to(root):
        raise InitPathError(f"{what} {rel!r} resolves outside the target directory")
    return target


def _index_can_name_root(root_path: str) -> bool:
    """Whether a ``leji-index`` entry can name a path under this context root. ``init``
    writes one entry per category, ``- path: <root><category>/``, and the index grammar
    has no quoted form: a ``#`` after a space or a tab begins a comment, so the entry's
    path ends there. Under such a root every category index names some other path, and
    the new layer fails its own validation. Space and tab are the grammar's whole
    whitespace alphabet, so the test is on those two characters and consults no runtime
    whitespace class."""
    return " #" not in root_path and "\t#" not in root_path


@dataclass
class ScaffoldLayout:
    """The repository-relative paths the scaffolder writes. Defaults derive from
    rootPath; ``adopt`` resolves each against the existing tree to avoid clobbering."""

    boot_profile_path: str
    # Directory holding the category index files, trailing slash.
    context_dir: str
    # Agent-profiles directory, trailing slash.
    agents_dir: str
    index_path: str
    changelog_path: str


def default_layout(root_path: str) -> ScaffoldLayout:
    """The spec-default layout under a context root (no collision resolution)."""
    return ScaffoldLayout(
        boot_profile_path=join_under_root(root_path, "boot-profile.md"),
        context_dir=join_under_root(root_path, "context/"),
        agents_dir=join_under_root(root_path, "agents/"),
        index_path=join_under_root(root_path, "context-index.json"),
        changelog_path=join_under_root(root_path, "context-changelog.json"),
    )


def _resolve_scaffold_path(
    root: str, root_path: str, name: str, alternates: list[str], is_dir: bool
) -> str:
    """Pick the first candidate name (under root_path) that is free, so ``adopt``
    never writes its scaffold over a repo's existing content. Occupancy is decided on
    the standing entry rather than by ``Path.exists()``, so a dangling candidate link
    is occupied and the next name is tried, exactly as an existing file has always
    been."""

    def free(rel: str) -> bool:
        return nothing_stands_at(str(rooted(root, strip_slash(rel))))

    suffix = "/" if is_dir else ""
    for candidate in [name, *alternates]:
        rel = join_under_root(root_path, candidate + suffix)
        if free(rel):
            return rel
    # Past the listed names, a counter. For a file it goes before the extension
    # (`boot-profile-2.md`), so the name keeps the ending its readers go by: the
    # manifest schema requires a boot profile path that ends in `.md`. A directory
    # has no extension to keep, and neither does a file name with no dot past its
    # first character, so there the counter ends the name.
    dot = -1 if is_dir else name.rfind(".")
    stem, ext = (name[:dot], name[dot:]) if dot > 0 else (name, "")
    n = 2
    while True:
        rel = join_under_root(root_path, f"{stem}-{n}{ext}{suffix}")
        if free(rel):
            return rel
        n += 1


def _resolve_layout(root: str, root_path: str) -> ScaffoldLayout:
    """Resolve a full scaffold layout against an existing repository: each default
    path that collides with existing content falls back to a safe alternate."""
    return ScaffoldLayout(
        boot_profile_path=_resolve_scaffold_path(
            root, root_path, "boot-profile.md", ["leji-boot-profile.md"], False
        ),
        context_dir=_resolve_scaffold_path(
            root, root_path, "context", ["leji-context", "context-layer"], True
        ),
        agents_dir=_resolve_scaffold_path(
            root, root_path, "agents", ["agent-profiles", "leji-agents"], True
        ),
        index_path=_resolve_scaffold_path(
            root, root_path, "context-index.json", ["leji-context-index.json"], False
        ),
        changelog_path=_resolve_scaffold_path(
            root, root_path, "context-changelog.json", ["leji-context-changelog.json"], False
        ),
    )


@dataclass
class InitAnswers:
    name: str
    description: str
    root_path: str
    owner_name: str
    owner_contact: str
    categories: list[str]
    level: str
    mode: str = "team"
    # Resolved scaffold paths. None means the spec defaults under rootPath;
    # ``adopt`` fills this with collision-resolved alternates.
    layout: ScaffoldLayout | None = None


@dataclass
class InitResult:
    written: list[str] = field(default_factory=list)
    # Index-generation findings. Errors mean no index was written, and the caller
    # reports them and fails, the same way `leji index` does.
    findings: list[Finding] = field(default_factory=list)
    manifest: Manifest = field(default_factory=dict)
    # The working mode the layer was scaffolded with.
    mode: str = "team"
    # The classified write plan (always populated; the only output under dry_run).
    plan: list[PlanEntry] = field(default_factory=list)
    dry_run: bool = False
    # Coding-agent hosts detected for this repo, ranked; informs the handoff offer.
    detected: list[DetectedHost] = field(default_factory=list)
    # Absolute layer root (resolved directory); the cwd for the handoff launch and
    # the MCP-install offer.
    root: str = ""


def _git_config(key: str) -> str | None:
    try:
        out = subprocess.run(
            ["git", "config", "--get", key], capture_output=True, text=True, check=True
        ).stdout.strip()
        return out or None
    except (subprocess.CalledProcessError, OSError):
        return None


# The owner name the scaffold falls back to when git has no `user.name`.
_UNNAMED_OWNER = "<named owner>"


def _owner_in_prose(name: str) -> str:
    """An owner name as it is written into Markdown prose. The fallback is an
    angle-bracket placeholder, which CommonMark reads as inline raw HTML: a viewer
    drops it from the page and `leji export --strict` refuses it. Its `<` is escaped
    so it renders as the text it is; a name the user gave is written as given."""
    return "\\" + name if name == _UNNAMED_OWNER else name


def _default_answers(
    directory: str, name: str | None, level: str | None, mode: str | None = None
) -> InitAnswers:
    base = re.sub(
        r"^-|-$", "", re.sub(r"[^a-z0-9]+", "-", Path(guard_root(directory)).name.lower())
    )
    return InitAnswers(
        name=name or f"{base}-context",
        description="Shared context layer for this repository.",
        root_path="docs/",
        owner_name=_git_config("user.name") or _UNNAMED_OWNER,
        owner_contact=_git_config("user.email") or "",
        categories=["domain", "system", "decisions"],
        level=level or "core",
        mode=_assert_mode(mode) if mode else "team",
    )


def _stdin_is_tty() -> bool:
    """Whether stdin is an interactive terminal (gates the TTY-only mode question).
    False under piped/redirected stdin, mirroring Node's process.stdin.isTTY."""
    try:
        return sys.stdin.isatty()
    except (ValueError, OSError):
        return False


def _prompt(
    directory: str,
    name: str | None,
    level: str | None,
    mode_option: str | None = None,
    question_text: Callable[[str], str] | None = None,
) -> InitAnswers:
    defaults = _default_answers(directory, name, level, mode_option)

    def ask(q: str, fallback: str) -> str:
        suffix = f" ({fallback}): " if fallback else ": "
        text = f"{q}{suffix}"
        return read_answer(question_text(text) if question_text else text).strip() or fallback

    def ask_yes_no(q: str, fallback: bool) -> bool:
        a = read_answer(f"{q} [{'Y/n' if fallback else 'y/N'}]: ").strip().lower()
        if a == "":
            return fallback
        return a in ("y", "yes")

    answers_name = ask("Layer name", defaults.name)
    description = ask("One-line description", defaults.description)
    root_path = ask("Context root", defaults.root_path).strip()
    # Repo-root layer is canonical "." (not "./", which the path guard rejects, nor
    # "", which later concatenation turns into a hidden ".context/"). Subdir root gets
    # a trailing slash.
    if root_path in ("", ".", "./"):
        root_path = "."
    elif not root_path.endswith("/"):
        root_path += "/"
    owner_name = ask("Primary owner (name)", defaults.owner_name)
    owner_contact = ask("Primary owner (contact)", defaults.owner_contact)

    # The mode question is TTY-only so the piped-stdin protocol keeps its exact
    # line count; piped runs stay `team` and select solo via --mode solo.
    mode = defaults.mode
    if not mode_option and _stdin_is_tty():
        a = ask("Working mode (team/solo)", "team").lower()
        mode = "solo" if a == "solo" else "team"

    categories: list[str] = []
    if mode == "solo":
        # Solo forces domain + practice (identity and writing-style live there);
        # system and governance stay the repository's call.
        categories.append("domain")
        if ask_yes_no("Map system (architecture, invariants)?", True):
            categories.append("system")
        categories.append("practice")
        if ask_yes_no("Map governance (agent guardrails, operating rules)?", False):
            categories.append("governance")
    else:
        if ask_yes_no("Map domain (business language, product semantics)?", True):
            categories.append("domain")
        if ask_yes_no("Map system (architecture, invariants)?", True):
            categories.append("system")
        if ask_yes_no("Map practice (conventions, proven patterns)?", False):
            categories.append("practice")
        if ask_yes_no("Map governance (agent guardrails, operating rules)?", False):
            categories.append("governance")
    categories.append("decisions")
    if "domain" not in categories and "system" not in categories:
        # The spec minimum: at least domain or system, plus decisions.
        categories.insert(0, "domain")
        print("At least domain or system is required; mapping domain.")

    indexed = ask_yes_no(
        "Claim the indexed level (adds the machine changelog)?", defaults.level == "indexed"
    )
    return InitAnswers(
        name=answers_name,
        description=description,
        root_path=root_path,
        owner_name=owner_name,
        owner_contact=owner_contact,
        categories=categories,
        level="indexed" if indexed else "core",
        mode=mode,
    )


def _read_template(name: str) -> str:
    return (templates_dir() / name).read_text(encoding="utf-8")


def _assert_no_symlink_escape(root: Path, abs_path: Path, rel: str) -> None:
    """Refuse a write whose resolved path (following symlinks, including a
    not-yet-existing target under a symlinked ancestor) escapes ``root``."""
    if not resolved_within_root(str(root), abs_path):
        raise InitPathError(f'refusing to write through a symlink that escapes the target: "{rel}"')


def _ensure_leji_ignore_or_refuse(
    root: str, ignore_context: LejiIgnoreContext | None = None
) -> None:
    """The transient onboarding workspace is a ``.leji/`` role, so these commands ensure
    the tool's own ignore file exactly as every other role establisher does. A refusal is
    the refusal this command has always raised for an escaping target."""
    if ensure_leji_ignore_file(root, ignore_context) == "refused":
        raise InitPathError(
            f'refusing to write through a symlink that escapes the target: "{LEJI_IGNORE_REL}"'
        )


def _init_role(rel: str) -> str | None:
    """The ``.leji/`` role an init or adopt write legitimately lands in: the transient
    onboarding workspace is the tool's own ``work`` role, and everything else these
    commands write is user content with no ``.leji/`` role at all."""
    return WORK_REL if rel == WORK_REL or rel.startswith(f"{WORK_REL}/") else None


def _guarded_or_refuse(rel: str, verdict: TargetVerdict) -> None:
    """Every init/adopt write goes through the chokepoint, and a refused verdict is the
    one error this command has always raised for an escaping target: the layer is
    scaffolded inside the repository it was pointed at, or not at all."""
    if not verdict.ok:
        raise InitPathError(f'refusing to write through a symlink that escapes the target: "{rel}"')


def _verified_vendor_files(root: Path) -> dict[str, str]:
    """The present vendor entrypoints and their VERIFIED bytes, read once. The same
    bytes decide whether an entrypoint is converted, are archived under
    ``governance/``, and are compared for the draft report, so no act rests on a second
    read by pathname of a file this command then rewrites. An entry that cannot be
    verified as a regular file inside the repository is treated as absent, exactly as
    an escaping symlink already was."""
    root_real = guard_root(str(root))
    present: dict[str, str] = {}
    for rel in KNOWN_VENDOR_FILES:
        read = verified_target_read(root_real, str(Path(root_real) / rel), None)
        if read.status == "regular":
            present[rel] = read.text()
    return present


_REDIRECT_UPDATE_NOTE = "update Leji's boot-profile redirect (nothing to migrate)"
"""The note on a planned overwrite that rewrites Leji's own redirect from one form to
the other."""


def _redirect_called_for(root: Path, boot_rel: str, profile_written: bool) -> str:
    """The redirect to the boot profile at ``boot_rel`` this run writes: the full form
    where that boot profile carries the resuming section and the short form where it
    does not, so no redirect names a section its boot profile lacks. A boot profile this
    run writes comes from the template, which carries the section. One it does not
    write is read through the verified read, and one that cannot be read calls for the
    short form."""
    if profile_written:
        return adapter_content(boot_rel)
    try:
        root_real = guard_root(str(root))
        read = verified_target_read(root_real, str(rooted(root_real, boot_rel)), None)
        carries = read.status == "regular" and _carries_resume_section(read.data)
    except Exception:  # noqa: BLE001 - unreadable: the short form, as in the other SDKs
        carries = False
    return adapter_content(boot_rel) if carries else short_adapter_content(boot_rel)


def _carries_resume_section(data: bytes) -> bool:
    """Whether a boot profile has a line that is exactly the resuming section's heading,
    read on bytes as the spec's line grammars read a line: a leading UTF-8 byte order
    mark is stripped, lines split on LF, and a trailing CR is tolerated, as are trailing
    spaces and tabs (ASCII space and tab, and nothing else)."""
    heading = f"## {RESUME_SECTION}".encode("ascii")
    body = data[3:] if data.startswith(b"\xef\xbb\xbf") else data
    return any(line.removesuffix(b"\r").rstrip(b" \t") == heading for line in body.split(b"\n"))


def _plan_creates(root: Path, rel: str) -> bool:
    """Whether this run's write plan creates the file at ``rel``, rather than keeping
    one that stands there."""
    return build_write_plan(str(root), [PlannedWrite(rel, "")])[0].status == "create"


def _read_merge_source(root_real: str, abs_path: Path, rel: str) -> str | None:
    """Read a file this command is about to merge and rewrite, through the verified
    read rather than by pathname: the bytes that decide the merge come from the
    descriptor the rule cleared, so the file that was judged is the file that is read
    and then written. None when nothing stands there (the create path); a standing
    entry that cannot be verified as a regular file inside the repository is the same
    refusal a write to it would be.

    The string holds one character per byte (latin-1), so a byte that is not UTF-8 is
    merged and written back as itself rather than failing the decode. It is not text: a
    consumer that needs text takes ``_utf8_text_or_none`` of it."""
    read = verified_target_read(root_real, str(abs_path), _init_role(rel))
    if read.status == "refused":
        raise InitPathError(f'refusing to write through a symlink that escapes the target: "{rel}"')
    return read.data.decode("latin-1") if read.status == "regular" else None


def _as_byte_text(text: str) -> str:
    """Text leji generates, as the one-character-per-byte string it joins in a merge."""
    return text.encode("utf-8").decode("latin-1")


def _utf8_text_or_none(byte_text: str) -> str | None:
    """The UTF-8 text of a one-character-per-byte string, or None when its bytes are
    not strict UTF-8. A leading byte-order mark stays in the text."""
    try:
        return byte_text.encode("latin-1").decode("utf-8")
    except UnicodeDecodeError:
        return None


def _writable(merged: str, source_valid: bool) -> str | bytes:
    """What the atomic writer is handed for a merge. A file that was valid UTF-8 as read
    goes as text, which the writer writes as it writes any text; one that was not goes as its
    bytes, even when the merge removed its only such byte, so the choice never depends
    on what the merge removed."""
    return merged.encode("latin-1").decode("utf-8") if source_valid else merged.encode("latin-1")


def _write_manifest_exclusive(root_abs: Path, abs_path: Path, content: str, mode: str) -> None:
    """Create leji.json with O_EXCL so the existence check and write are atomic: a
    concurrent run, or a symlink planted between check and write, cannot be overwritten
    or followed. The ``exists`` verdict surfaces as the same "already exists" error the
    entry point's initial guard raises."""
    # Both callers build `abs_path` under the `root_abs` they hand here, so it is spelled
    # under the resolved root the chokepoint is handed, which is the one it holds.
    root_real = guard_root(str(root_abs))
    verdict = write_file_guarded(
        root_real,
        os.path.join(root_real, os.path.relpath(abs_path, root_abs)),
        None,
        content,
        exclusive=True,
    )
    if verdict.exists:
        raise RuntimeError(
            "leji.json already exists here; this repository already has a Leji layer"
            if mode == "adopt"
            else "leji.json already exists here; init refuses to overwrite an existing layer"
        )
    _guarded_or_refuse("leji.json", verdict)


def _crlf_as_lf(text: str) -> str:
    """A file's text as it is compared with what leji writes: each CR directly followed
    by an LF is dropped. A checkout that converts line endings hands back with CRLF a
    file leji wrote with LF, and it is still that file. Only the pair is read this way:
    a CR with no LF after it stays, and so does every other character."""
    return text.replace("\r\n", "\n")


def _ensure_leji_gitignored(root_abs: Path) -> None:
    """Ensure the repository-root .gitignore ignores `.leji/`, the one line that
    covers every role of the unified tree (chrome, export output, onboarding
    workspace, mounts) and any role added later. Idempotent: creates the file if
    absent, appends the line only when not already present. Matches the line exactly,
    with CRLF read as LF, so a comment or `docs/.leji/` is not treated as equivalent."""
    root_real = guard_root(str(root_abs))
    abs_path = Path(root_real) / ".gitignore"
    entry = f"{LEJI_DIR}/"
    text = _read_merge_source(root_real, abs_path, ".gitignore") or ""
    if entry in _crlf_as_lf(text).split("\n"):
        return
    nxt = (
        entry + "\n" if text == "" else text + ("" if text.endswith("\n") else "\n") + entry + "\n"
    )
    _guarded_or_refuse(
        ".gitignore", write_file_guarded(root_real, str(abs_path), None, nxt.encode("latin-1"))
    )


def _assert_leji_workspace_private(root: str) -> None:
    """Refuse to write the transient onboarding workspace while any file under the
    root ``.leji/`` is tracked by git: tracked means the ignore boundary is not
    intact, and private artifacts could land in history. The fix is the owner's call
    (git rm --cached), never run silently."""
    tracked = tracked_under(root, LEJI_DIR)
    if tracked:
        raise RuntimeError(
            f"{len(tracked)} file(s) under {LEJI_DIR}/ are tracked by git; "
            "untrack them (git rm --cached) so onboarding artifacts stay private"
        )


def _write_file_once(root: Path, rel: str, content: str, written: list[str]) -> None:
    """Write a file this command owns, once: never over an existing one, and never
    through a standing entry it cannot verify. The skip is decided by the verified read
    rather than a pathname check, because ``Path.exists()`` follows symlinks: a
    dangling link at the target reads as absent and the guarded write then lands at the
    link's destination, a name this command never planned. Only ``absent`` is free; a
    regular file is the never-overwrite skip; anything else standing there is the
    escape refusal, with nothing written."""
    root_real = guard_root(str(root))
    abs_path = _safe_target(Path(root_real), rel, "write path")
    standing = verified_target_read(root_real, str(abs_path), _init_role(rel))
    if standing.status == "regular":
        return
    if standing.status == "refused":
        raise InitPathError(f'refusing to write through a symlink that escapes the target: "{rel}"')
    _guarded_or_refuse(rel, write_file_guarded(root_real, str(abs_path), _init_role(rel), content))
    written.append(rel)


def _category_stub(title: str, summary: str, body: str) -> str:
    return f"---\nsummary: {summary}\n---\n\n# {title}\n\n{body}"


# Solo-mode starters: owner identity (domain) and writing style (practice),
# scaffolded from canonical templates so the interview has real homes to fill.
_SOLO_STARTERS = (
    ("domain", "identity.md", "identity.md"),
    ("practice", "writing-style.md", "writing-style.md"),
)

_CATEGORY_INDEX_TITLES = {
    "domain": "📖 Domain",
    "system": "⚙️ System",
    "practice": "🛠️ Practice",
    "governance": "🛡️ Governance",
    "decisions": "🧭 Decisions",
}


def _category_index_file(root_path: str, category: str) -> str:
    """Stub category index: a ``leji-index`` block declaring the category's source
    directory as the governed content."""
    title = _CATEGORY_INDEX_TITLES.get(category, category)
    return (
        f"# {title}\n\n"
        f"This index lists the {category} content of the layer. Content lives where it sits; "
        f"this file declares what counts as {category} context.\n\n"
        "```leji-index\n"
        f"- path: {join_under_root(root_path, category + '/')}\n"
        "```\n"
    )


def _build_manifest(answers: InitAnswers) -> Manifest:
    template = json.loads(_read_template("leji.json"))
    r = answers.root_path
    layout = answers.layout or default_layout(r)
    manifest: Manifest = {
        "$schema": template.get("$schema"),
        "leji": "1.0",
        "name": answers.name,
        "description": answers.description,
        "rootPath": r,
        "bootProfilePath": layout.boot_profile_path,
        "categories": {},
        "owners": {
            "primary": (
                {"name": answers.owner_name, "contact": answers.owner_contact}
                if answers.owner_contact
                else {"name": answers.owner_name}
            )
        },
        "conformance": {
            "claimedLevel": answers.level,
            "claimedAt": dt.datetime.now(dt.timezone.utc).date().isoformat(),
        },
    }
    # Emit a machine block only for paths that differ from their spec default (a
    # collision-resolved alternate from `adopt`); otherwise resolvers find files at the
    # defaults. A fresh init, or an adopt with no collisions, emits none.
    default = default_layout(r)
    machine: dict[str, str] = {}
    if layout.index_path != default.index_path:
        machine["indexPath"] = layout.index_path
    if layout.changelog_path != default.changelog_path:
        machine["changelogPath"] = layout.changelog_path
    if layout.agents_dir != default.agents_dir:
        machine["agentProfilesPath"] = layout.agents_dir
    if machine:
        manifest["machine"] = machine
    for category in answers.categories:
        manifest["categories"][category] = {"indexes": [f"{layout.context_dir}{category}.md"]}
    return manifest


def _build_boot_profile(answers: InitAnswers) -> str:
    text = _read_template("boot-profile.md")
    text = text.replace(
        "<One paragraph: what this repository/product is, who it serves, what stage it is at.>",
        answers.description,
    )
    r = answers.root_path

    # Rewrite the template's docs/ prefixes for the chosen root (join_under_root('.', '')
    # is '', so a "." root yields context-index.json, not .context-index.json).
    text = text.replace("docs/", join_under_root(r, ""))
    # The template names the default profiles directory and index. A layout that moved
    # either must name the moved path, so the boot profile and the manifest agree. Only
    # the code spans are matched, so a longer path that contains a default is never
    # touched, and the swap runs after the root rewrite, which would mangle a chosen
    # path under a root whose name contains `docs/`.
    chosen = answers.layout or default_layout(r)
    default = default_layout(r)
    for before, after in (
        (default.agents_dir, chosen.agents_dir),
        (default.index_path, chosen.index_path),
    ):
        if before != after:
            text = text.replace(f"`{before}`", f"`{after}`")

    if answers.level == "core":
        # The index ships at every level, so its routing sentence and its regenerate
        # duty both stay: a core scaffold that denied the index would leave the
        # adopter no instruction for the `leji index --check` gate `leji ci` writes.
        # Only the changelog line goes, since the changelog is an `indexed` artifact.
        text = re.sub(r"- Append an entry to `[^`]*context-changelog\.json`[^\n]*\n", "", text)
    if answers.mode == "solo":
        # Route identity and writing work to the solo starters. Inserted after the
        # root rewrite (the routes carry final paths); one placeholder line stays
        # for the task types the onboarding discovers. Count 1 mirrors Node's
        # first-occurrence String.replace.
        identity_route = f"- identity, positioning, or public claims → `{join_under_root(r, 'domain/')}identity.md`"
        style_route = (
            "- writing or outward-facing communication → "
            f"`{join_under_root(r, 'practice/')}writing-style.md`"
        )
        text = text.replace(
            "- \\<task type> → \\<paths or category>\n- \\<task type> → \\<paths or category>\n",
            f"{identity_route}\n{style_route}\n- \\<task type> → \\<paths or category>\n",
            1,
        )
    return text


# A string written into YAML frontmatter must read back as the same string. A plain
# scalar cannot carry every string: a leading indicator, a colon before a space, a
# space before `#`, an outer space and a control character each change the value or
# break the document, and a reader resolves some plain words to a number, a boolean
# or null. Such a string is written double-quoted. So is every word the type-word
# pattern below holds, some of which the three SDKs' readers keep as text; its comment
# says why. A string is written plain, as given, only when a plain scalar carries it
# and the pattern does not hold it. The choice is made on the string alone, so the
# three SDKs write the same bytes.
_YAML_NOT_RAW_POINTS = frozenset((0x2028, 0x2029, 0xFFFE, 0xFFFF))
_YAML_LEADING_INDICATORS = ",[]{}#&*!|>'\"%@`"
# The words the pattern holds: the YAML 1.2 core nulls, booleans and numbers, which the
# frontmatter readers of the three SDKs type as other than a string (a number with no
# finite value, such as `.inf`, they keep as text, as they do quoted), and the YAML 1.1
# numbers and the merge and value keys, which the Python reader of release 1.5.2 and
# earlier resolves: quoting them keeps a layer written now reading the same there. The
# YAML 1.1 words such as `yes`, and dates, are not here, because the three readers keep
# them as strings, and so does that Python reader. The Node and Go SDKs hold the same
# pattern.
_YAML_TYPE_WORD = re.compile(
    r"~|null|Null|NULL|true|True|TRUE|false|False|FALSE"
    r"|[-+]?[0-9]+|0o[0-7]+"
    r"|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)"
    r"|[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+"
    r"|[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*"
    r"|<<|="
)
# The template's two `requiredRead` entries, which the builder composes.
_CORE_READS = "  - docs/boot-profile.md\n  - docs/governance/\n"


def _yaml_not_raw(ch: str) -> bool:
    """A code point YAML takes only escaped: a C0 or C1 control, DEL, a line or paragraph
    separator, a noncharacter at the end of the BMP, or an unpaired surrogate."""
    c = ord(ch)
    return c <= 0x1F or 0x7F <= c <= 0x9F or c in _YAML_NOT_RAW_POINTS or 0xD800 <= c <= 0xDFFF


def _yaml_plain_safe(s: str) -> bool:
    if s == "" or _YAML_TYPE_WORD.fullmatch(s):
        return False
    if any(_yaml_not_raw(ch) for ch in s):
        return False
    if s.startswith(" ") or s.endswith((" ", ":")):
        return False
    if s[0] in _YAML_LEADING_INDICATORS:
        return False
    # A lone `-` or `?` opens a nested collection, as one before a space does.
    if s[0] in "-?:" and (len(s) < 2 or s[1] == " "):
        return False
    return ": " not in s and " #" not in s


def _yaml_scalar(s: str) -> str:
    """A string as one YAML scalar: plain where that reads back as the string,
    double-quoted otherwise."""
    if _yaml_plain_safe(s):
        return s
    body = "".join(
        "\\" + ch if ch in ('"', "\\") else f"\\u{ord(ch):04x}" if _yaml_not_raw(ch) else ch
        for ch in s
    )
    return f'"{body}"'


def _build_core_profile(answers: InitAnswers) -> str:
    # Every role reads the boot profile the layer declares, so a layout that moved it
    # lists the moved one.
    layout = answers.layout or default_layout(answers.root_path)
    second = join_under_root(
        answers.root_path, "governance/" if "governance" in answers.categories else "decisions/"
    )
    reads = f"  - {_yaml_scalar(layout.boot_profile_path)}\n  - {_yaml_scalar(second)}\n"

    # The template's other text takes both rewrites, root and owner. The two entries
    # take neither: a rewrite run over a composed path changes a root that holds `docs/`.
    # The owner fill stays for the escalation line, which names a person: a profile that
    # shipped `<ownerName>` would be the placeholder the lint exists to catch.
    def fill(part: str) -> str:
        part = part.replace("docs/", join_under_root(answers.root_path, ""))
        return part.replace("<ownerName>", _owner_in_prose(answers.owner_name))

    return reads.join(fill(part) for part in _read_template("agents/core.md").split(_CORE_READS))


def _build_first_decision(answers: InitAnswers) -> str:
    today = dt.datetime.now(dt.timezone.utc).date().isoformat()
    indexed_line = (
        "manifest, boot profile, category content, decision records, generated index, machine changelog"
        if answers.level == "indexed"
        else "manifest, boot profile, category content, decision records"
    )
    return f"""---
id: adopt-leji
title: Adopt the Leji context layer
status: accepted
date: {today}
deciders:
  - {_yaml_scalar(answers.owner_name)}
---

# Adopt the Leji context layer

## Context

This repository takes a shared, versioned context layer: one record of how it works, kept in the repository and read by people and agents alike.

## Decision

Adopt Leji at the `{answers.level}` level: {indexed_line}.

## Consequences

Context changes ride the same review gate as the work that surfaces them, and {_owner_in_prose(answers.owner_name)} owns the layer. Agent entrypoints point at the context layer rather than carrying their own copy: the portable `AGENTS.md` pointer where the scaffold writes one, and vendor entrypoints only where `leji adopt --wire-adapters` converts them with your consent.
"""


def _build_changelog(answers: InitAnswers, written: list[str]) -> str:
    changelog = {
        "$schema": "https://leji.org/schemas/v1.0/context-changelog.schema.json",
        "schemaVersion": "1.0",
        "entries": [
            {
                "id": "seed-layer",
                "date": dt.datetime.now(dt.timezone.utc).date().isoformat(),
                "type": "added",
                "summary": "Seeded the context layer with leji init.",
                "paths": written,
                "proposedBy": "leji init",
                "approvedBy": answers.owner_name,
            }
        ],
    }
    return json.dumps(changelog, indent=2, ensure_ascii=False) + "\n"


def _build_brief(answers: InitAnswers) -> str:
    """The transient onboarding brief, rewritten for the chosen root
    (join_under_root('.', '') is '', so a "." root yields `context/...`, never
    `.context/`) and stamped with the working mode so the agent runs the right
    interview without re-asking. The workspace paths it names are root-relative
    already and need no rewriting."""
    return (
        _read_template("onboarding-brief.md")
        .replace("<root>/", join_under_root(answers.root_path, ""))
        .replace("<mode>", answers.mode)
    )


#: Path of the transient onboarding brief: the workspace role of the unified root
#: ``.leji/``, under a dot-directory so it is excluded from the index, the viewer,
#: and the changelog. Root-relative whatever rootPath is.
BRIEF_PATH = f"{WORK_REL}/onboarding-brief.md"


#: The CI workflow paths, relative to the repository root.
CI_WORKFLOW_PATH = ".github/workflows/leji.yml"
GITLAB_CI_PATH = ".gitlab-ci.yml"
CIRCLECI_CONFIG_PATH = ".circleci/config.yml"
AZURE_PIPELINE_PATH = ".azure-pipelines/leji.yml"

_GITLAB_MARKER_START = "# >>> leji ci (managed) >>>"
_GITLAB_MARKER_END = "# <<< leji ci (managed) <<<"

# The npm package name; its presence in the repo's package.json selects the
# local-first CI and hook variants over the `npx @leji-org/leji@1` fallback.
_DEP_NAME = "@leji-org/leji"

# Azure Pipelines does not auto-discover a YAML file (unlike the other three), so
# the file is written but the pipeline still has to be created in Azure DevOps.
AZURE_ACTIVATION_NOTE = (
    "Azure Pipelines does not auto-run this file. Create a pipeline that points at "
    "it (e.g. `az pipelines create --yml-path .azure-pipelines/leji.yml`), and on "
    "Azure Repos add a build-validation branch policy on main for pull-request checks."
)


@dataclass
class HookResult:
    """Result of :func:`ensure_local_hook`: created/updated our managed hook or block,
    left a hook it must not write untouched ("manual", with the block to add), or
    unchanged. ``managed`` says whether the writer owns a standalone hook file
    (".git/hooks" or a custom core.hooksPath dir) or a marker-delimited block inside an
    existing hook."""

    path: str
    action: str  # "created" | "updated" | "unchanged" | "manual"
    snippet: str | None = None  # set only when action == "manual"
    managed: str = "file"  # "file" | "block"
    # Why a "manual" result was returned: "outside-root" (a hooks dir resolving outside
    # the repo) or "non-shell-hook" (an existing hook that is not a POSIX shell script
    # leji can read, so shell lines are never written into it). None otherwise.
    reason: str | None = None
    # With "non-shell-hook" only: the name the hook's #! line runs; `env` and every word
    # after it, when `env` carries another option or names nothing; or "" for a binary
    # file. Bytes outside printable ASCII read as "?".
    interpreter: str | None = None


# The hook body, the husky block and their markers live in the shared generator
# module, so the CI job and the hook transcribe one table.
_HOOK_MARKER = HOOK_MARKER
_HUSKY_MARKER_START = HUSKY_MARKER_START
_HUSKY_MARKER_END = HUSKY_MARKER_END


def _hooks_path_config(root: str) -> str | None:
    """The configured ``core.hooksPath`` for the repo at ``root``, or ``None`` when
    unset. Run from the repo root (git -C) so local, global, and system scopes
    resolve; an argv array, never a shell string. Used ONLY to decide husky-shape;
    the write location comes from ``_git_hooks_dir``."""
    try:
        out = subprocess.run(
            ["git", "-C", root, "config", "core.hooksPath"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        return out or None
    except (subprocess.CalledProcessError, OSError):
        return None


def _git_hooks_dir(root_abs: Path) -> Path | None:
    """The effective hooks directory git would run, resolved absolute against
    ``root_abs``, or ``None`` when there is no repository, or git gave no answer.
    ``git rev-parse --git-path hooks`` is authoritative: it honors core.hooksPath scoping
    and tilde expansion (``~/hooks`` -> ``$HOME/hooks``), and works in linked worktrees
    where ``.git`` is a file."""
    try:
        out = subprocess.run(
            ["git", "-C", str(root_abs), "rev-parse", "--git-path", "hooks"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
    except (subprocess.CalledProcessError, OSError):
        return None
    if out == "":
        return None
    hooks = Path(out)
    if not hooks.is_absolute():
        hooks = root_abs / hooks
    # Lexical normalization only (matches Node path.resolve / Go filepath.Clean);
    # os.path.normpath, never Path.resolve() which touches the filesystem.
    return Path(os.path.normpath(str(hooks)))


def _husky_shape(root_abs: Path, hooks_path: str | None) -> str | None:
    """The husky shape of the configured hooks path: ``"underscore"`` for husky v9
    (``.husky/_``), ``"direct"`` for husky v8 (``.husky``), or ``None`` when not
    husky-shaped or unset. Decides block-vs-file routing and (with the resolved hooks
    dir) the ``.husky/pre-commit`` user-file target."""
    if hooks_path is None:
        return None
    resolved = Path(hooks_path)
    if not resolved.is_absolute():
        resolved = root_abs / hooks_path
    resolved = Path(os.path.normpath(str(resolved)))
    if resolved.name == "_" and resolved.parent.name == ".husky":
        return "underscore"
    if resolved.name == ".husky":
        return "direct"
    return None


def _git_dirs(root_abs: Path) -> tuple[Path, Path] | None:
    """Git's own directories for the repo at ``root_abs``, resolved absolute: this
    working tree's git dir and the common dir it shares with every linked worktree.
    Both are read-only queries, and together they are what decides whether a hook
    target is clone-local (personal) rather than committed (shared). ``None`` when
    there is no repository, or git gave no answer."""
    try:
        out = subprocess.run(
            ["git", "-C", str(root_abs), "rev-parse", "--git-dir", "--git-common-dir"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
    except (subprocess.CalledProcessError, OSError):
        return None
    lines = [line.strip() for line in out.split("\n") if line.strip()]
    if len(lines) < 2:
        return None

    def absolute(value: str) -> Path:
        p = Path(value)
        if not p.is_absolute():
            p = root_abs / p
        return Path(os.path.normpath(str(p)))

    return absolute(lines[0]), absolute(lines[1])


@dataclass
class HookReport:
    """The read-only answer `leji start` reports and :func:`ensure_local_hook` would
    act on.

    ``ownership`` says who owns the pre-commit hook this repository would get, decided
    by where the write would actually land rather than by the mechanism that would
    perform it: "personal" under git's own directories AND inside this working tree
    (``.git/hooks``, a ``core.hooksPath`` resolving inside them): per clone, never
    committed, and safe to write; "shared" inside the working tree but not under git's
    directories (husky, a ``githooks/`` hooks path): committed, so a maintainer's call;
    "outside-root" under git's directories but OUTSIDE this working tree (a linked
    worktree, whose hooks live in the common git directory): per clone, but the writer
    refuses to write outside the repository root, so it is reported; "external" anywhere
    else (a global or ``$HOME`` hooks path, a symlink escaping the repository):
    reported, never written; "no-git" when there is no repository to hang a hook on. ``state`` is what stands at that
    target: leji's own managed hook or block ("current"), nothing ("absent"), or a
    hook this tool did not write ("foreign")."""

    ownership: str
    state: str
    # The target, repository-relative when it lies inside the repository, else the
    # absolute path git resolved; empty when there is no repository.
    path: str
    managed: str  # "file" | "block"
    # What a person adds by hand where leji must not write: the block.
    snippet: str
    # True only outside husky, for a hook the interpreter rule refuses (not a POSIX
    # shell script leji can read), which ensure_local_hook never writes.
    non_shell: bool = False


def _hook_text(abs_path: Path) -> str | None:
    """The hook file's bytes, one character per byte (latin-1), or None when nothing
    readable stands there. Read-only: this answers a question, and every write still
    goes through :func:`ensure_local_hook`."""
    try:
        if not abs_path.is_file():
            return None
        return abs_path.read_bytes().decode("latin-1")
    except OSError:
        return None


def hook_status(root: str, runner: list[str] | None = None) -> HookReport:
    """:func:`ensure_local_hook`'s resolve step, without the write: where the managed
    pre-commit hook would go for this repository, who owns that location, and what
    stands there now. The whole point is that a report can be produced without touching
    anything: `leji start` prints it, and only a consented repair goes on to
    :func:`ensure_local_hook`."""
    root_abs = Path(guard_root(root))
    argv = runner if runner is not None else runner_argv(detect_ecosystem(str(root_abs)))
    hooks_dir = _git_hooks_dir(root_abs)
    dirs = _git_dirs(root_abs)
    if hooks_dir is None or dirs is None:
        return HookReport(
            ownership="no-git", state="absent", path="", managed="file", snippet=husky_block(argv)
        )
    # Git reports an absolute core.hooksPath as configured, so one spelled through the
    # root as the command was given it lies under that spelling, which the checks below,
    # holding the resolved root, do not hold: it is moved onto the resolved root, and
    # only then. A hooks directory already under the resolved root, or under neither,
    # is passed on as git reported it.
    hooks_dir = (
        root_abs / hooks_dir.relative_to(os.path.abspath(root))
        if Path(os.path.abspath(root)) != root_abs
        and hooks_dir.is_relative_to(os.path.abspath(root))
        else hooks_dir
    )
    git_dir, common_dir = dirs
    shape = _husky_shape(root_abs, _hooks_path_config(str(root_abs)))
    target = hooks_dir.parent / "pre-commit" if shape == "underscore" else hooks_dir / "pre-commit"
    # Git's directories are tested FIRST: an ordinary .git/hooks also lies inside the
    # working tree, and it is per-clone state, not something a commit can carry. A
    # clone-local target that nonetheless falls outside this working tree (a linked
    # worktree's shared hooks directory) is reported rather than offered: the writer
    # refuses everything outside the repository root, so offering it would promise a
    # write that cannot happen.
    in_repo = resolved_within_root(str(root_abs), target)
    clone_local = resolved_within_root(str(git_dir), target) or resolved_within_root(
        str(common_dir), target
    )
    if clone_local:
        ownership = "personal" if in_repo else "outside-root"
    elif in_repo:
        ownership = "shared"
    else:
        ownership = "external"
    # The installer's own tests, in the installer's order: outside husky, leji's
    # standalone file first, then the interpreter, then the block, so a hook the
    # command refuses to write never reads as current.
    existing = _hook_text(target)
    state = "foreign"
    non_shell = False
    standalone = False
    if existing is None:
        state = "absent"
    elif shape:
        state = "current" if _carries_hook_block(existing) else "foreign"
    elif not _carries_hook_block(existing) and _is_standalone_hook(existing):
        state, standalone = "current", True
    elif _hook_interpreter(existing) is not None:
        non_shell = True
    else:
        state = "current" if _carries_hook_block(existing) else "foreign"
    managed = "block" if shape else "file" if existing is None or standalone else "block"
    shown = str(PurePosixPath(target.relative_to(root_abs))) if in_repo else to_posix(str(target))
    return HookReport(
        ownership=ownership,
        state=state,
        path=shown,
        managed=managed,
        snippet=husky_block(argv),
        non_shell=non_shell,
    )


def ensure_local_hook(root: str, runner: list[str] | None = None) -> HookResult:
    """Write a managed pre-commit hook running the same checks CI runs, so drift is
    caught before a commit instead of at the pipeline. The write location is git's
    effective hooks dir (``rev-parse --git-path hooks``); core.hooksPath decides
    whether a husky repo gets a managed block in the user-editable ``.husky/pre-commit``
    (v8/v9) or a standalone managed hook is written. A hooks dir resolving outside the
    repo (a global core.hooksPath) is never written. The snippet comes back for a
    manual hand-add, as does an existing unmanaged hook."""
    root_abs = Path(guard_root(root))
    hooks_dir = _git_hooks_dir(root_abs)
    if hooks_dir is None:
        raise RuntimeError(
            "not a git repository; hooks need one"
            if git_answer(str(root_abs)) == "no-repository"
            else f"{GIT_NO_ANSWER}; hooks need a repository git can read"
        )
    # As in hook_status: an absolute core.hooksPath spelled through the root as given is
    # moved onto the resolved root the writers are handed, and nothing else is moved.
    hooks_dir = (
        root_abs / hooks_dir.relative_to(os.path.abspath(root))
        if Path(os.path.abspath(root)) != root_abs
        and hooks_dir.is_relative_to(os.path.abspath(root))
        else hooks_dir
    )
    # The hook runs what a clean install of THIS repository provides: the detected
    # manager's runner when the CLI is actually declared, else the plain binary on
    # PATH. Injectable so a test pins a runner without planting a manifest.
    argv = runner if runner is not None else runner_argv(detect_ecosystem(str(root_abs)))
    shape = _husky_shape(root_abs, _hooks_path_config(str(root_abs)))
    # Husky's user-editable hook is .husky/pre-commit: the hooks dir itself for v8
    # (.husky), its parent for v9 (.husky/_). Only a direct v8 hook is run by git
    # itself, so only it must stay executable.
    if shape == "underscore":
        target = hooks_dir.parent / "pre-commit"
    else:
        target = hooks_dir / "pre-commit"

    # Never write outside the repository; report the computed target and the block to
    # add by hand where the hooks run. The hook is written through the chokepoint,
    # judged on the resolved path at the act, so a target that stopped resolving inside
    # the repository between this check and the write comes back as the same result.
    def manual() -> HookResult:
        return HookResult(
            path=to_posix(str(target)),
            action="manual",
            snippet=husky_block(argv),
            managed="block",
            reason="outside-root",
        )

    if not resolved_within_root(str(root_abs), target):
        return manual()
    rel = str(PurePosixPath(target.relative_to(root_abs)))
    guard_root_abs = guard_root(str(root_abs))
    # The writers are handed the resolved root, so the target is spelled under it: the
    # root as resolved here keeps the letter case it was typed in, which the resolved
    # root's own spelling may not share.
    handed = Path(guard_root_abs) / rel
    if shape:
        return _ensure_husky_block(guard_root_abs, handed, rel, shape == "direct", manual, argv)
    return _ensure_hook_file(guard_root_abs, handed, rel, manual, argv)


def _ensure_hook_file(
    root_abs: str,
    hook_abs: Path,
    rel: str,
    manual: Callable[[], HookResult],
    runner: list[str],
) -> HookResult:
    """Write/refresh the managed pre-commit hook at ``hook_abs`` outside husky. Absent,
    the standalone file is created; leji's own standalone file is refreshed whole; a
    hook that is not a POSIX shell script leji can read is never touched, and the block
    comes back to add by hand; any other hook keeps its own lines and gets the block,
    replaced in place when it carries one and inserted after its ``#!`` line when not.

    The hook's own bytes decide whether it is ours to rewrite, so they come from the
    verified read: an entry standing at the hook path that cannot be verified as a
    regular file inside the repository is reported for a hand-add, never merged. They
    are carried one character per byte, so every byte outside the block is written back
    as it was, whatever its encoding."""
    body = hook_body(runner)
    hook_read = verified_target_read(root_abs, str(hook_abs), None)
    if hook_read.status == "refused":
        return manual()
    if hook_read.status != "regular":
        if not write_file_guarded(root_abs, str(hook_abs), None, body, mode=0o755).ok:
            return manual()
        return HookResult(path=rel, action="created", managed="file")
    existing = hook_read.data.decode("latin-1")
    if not _carries_hook_block(existing) and _is_standalone_hook(existing):
        # A standalone hook is run by git itself, so a non-executable file is given its
        # execute bits; byte-current, that is a mode-only correction reported updated.
        if existing == body.encode("utf-8").decode("latin-1"):
            if _is_executable(hook_abs):
                return HookResult(path=rel, action="unchanged", managed="file")
            if not _add_exec_bits(root_abs, hook_abs):
                return manual()
            return HookResult(path=rel, action="updated", managed="file")
        if not write_file_guarded(root_abs, str(hook_abs), None, body, mode=0o755).ok:
            return manual()
        if not _is_executable(hook_abs) and not _add_exec_bits(root_abs, hook_abs):
            return manual()
        return HookResult(path=rel, action="updated", managed="file")
    block = husky_block(runner)
    interpreter = _hook_interpreter(existing)
    if interpreter is not None:
        return HookResult(
            path=rel,
            action="manual",
            snippet=block,
            managed="block",
            reason="non-shell-hook",
            interpreter=interpreter,
        )
    carried = block.encode("utf-8").decode("latin-1")
    if _carries_hook_block(existing):
        merged = _merge_managed_block(existing, carried, _HUSKY_MARKER_START, _HUSKY_MARKER_END)
    else:
        merged = _insert_hook_block(existing, carried)
    return _write_hook_block(root_abs, hook_abs, rel, existing, merged, True, manual)


def _is_executable(abs_path: Path) -> bool:
    """Whether the file has any executable bit set."""
    try:
        return bool(abs_path.stat().st_mode & 0o111)
    except OSError:
        return False


def _ensure_husky_block(
    root_abs: str,
    hook_abs: Path,
    rel: str,
    require_exec: bool,
    manual: Callable[[], HookResult],
    runner: list[str],
) -> HookResult:
    """Merge the managed block into a husky hook file at ``hook_abs``, following the
    GitLab managed-block rules: replace an existing block in place (unchanged if
    byte-identical), append it after one blank line to a file without it, or create
    the file as ``#!/bin/sh`` + block (mode 0755) when absent. The rest of a
    user-authored husky hook is left untouched. ``require_exec`` (a direct ``.husky``
    hook git runs itself): a file with no execute bit gets them, and a byte-current one
    is a mode-only correction reported ``updated``.

    The user's own hook is merged, so its bytes come from the verified read: what the
    merge judged is what the rewrite is based on."""
    block = husky_block(runner)
    hook_read = verified_target_read(root_abs, str(hook_abs), None)
    if hook_read.status == "refused":
        return manual()
    if hook_read.status != "regular":
        if not write_file_guarded(
            root_abs, str(hook_abs), None, "#!/bin/sh\n" + block, mode=0o755
        ).ok:
            return manual()
        return HookResult(path=rel, action="created", managed="block")
    existing = hook_read.data.decode("latin-1")
    carried = block.encode("utf-8").decode("latin-1")
    merged = _merge_managed_block(existing, carried, _HUSKY_MARKER_START, _HUSKY_MARKER_END)
    return _write_hook_block(root_abs, hook_abs, rel, existing, merged, require_exec, manual)


# The five shells whose scripts a #! line may name for the block to be written in.
_POSIX_SHELLS = ("sh", "bash", "dash", "ksh", "zsh")


def _carries_hook_block(text: str) -> bool:
    """Whether ``text`` carries a managed hook block: a start marker with an end marker
    after it."""
    return _managed_block_span(text, _HUSKY_MARKER_START, _HUSKY_MARKER_END) is not None


def _is_standalone_hook(text: str) -> bool:
    """Whether ``text`` opens with the head every release writes for the standalone hook:
    ``#!/bin/sh``, then the standalone marker, each ending LF or CRLF. A marker anywhere
    else does not make a hook leji's to rewrite whole."""
    lines = text.split("\n", 2)
    if len(lines) < 3:
        return False
    return (
        lines[0].removesuffix("\r") == "#!/bin/sh" and lines[1].removesuffix("\r") == _HOOK_MARKER
    )


def _printable(word: str) -> str:
    """``word`` with every character outside printable ASCII (0x21 to 0x7E) read as ``?``."""
    return "".join(c if 0x21 <= ord(c) <= 0x7E else "?" for c in word)


def _hook_interpreter(text: str) -> str | None:
    """What the hook's first line runs, or None for a POSIX shell script leji can write
    the block into: a ``#!`` line naming ``sh``, ``bash``, ``dash``, ``ksh`` or ``zsh``,
    directly or through ``env`` with only ``-i`` words, then one ``-``, then
    ``NAME=value`` words before it, in the order ``env`` reads them; a ``#!`` line
    naming nothing; or no ``#!`` line and no NUL byte, which git runs through ``sh``.
    Anything else is refused, and the text returned is what the result reports: the
    name; ``env`` and every word after it, when ``env`` carries another option or names
    nothing; or ``""`` for a binary file."""
    nl = text.find("\n")
    first = text if nl == -1 else text[:nl]
    first = first.removesuffix("\r")
    if not first.startswith("#!"):
        return "" if "\0" in text else None
    words = [w for w in first[2:].replace("\t", " ").split(" ") if w != ""]
    if not words:
        return None

    def base(w: str) -> str:
        return w[w.rfind("/") + 1 :] or w

    name = base(words[0])
    if name == "env":
        i = 1
        while i < len(words) and words[i] == "-i":
            i += 1
        if i < len(words) and words[i] == "-":
            i += 1
        while i < len(words) and not words[i].startswith("-") and words[i].find("=") > 0:
            i += 1
        if i == len(words) or words[i].startswith("-"):
            return " ".join(_printable(w) for w in ["env", *words[1:]])
        name = base(words[i])
    if name in _POSIX_SHELLS:
        return None
    return _printable(name)


def _insert_hook_block(text: str, block: str) -> str:
    """``text`` with the block after its ``#!`` line and before its own lines, one blank
    line between them; with no ``#!`` line, the block first. Line endings are not
    touched."""
    if text == "":
        return block
    head = ""
    rest = text
    if text.startswith("#!"):
        nl = text.find("\n")
        head = text + "\n" if nl == -1 else text[: nl + 1]
        rest = "" if nl == -1 else text[nl + 1 :]
    return head + block if rest == "" else head + block + "\n" + rest


def _add_exec_bits(root_abs: str, hook_abs: Path) -> bool:
    """Give a hook git runs itself the execute bits it lacks: one for each class that
    can read it, and always the owner's, so no read or write bit is added or removed.
    The mode is read after any write, so the set-id bits are as that write left them."""
    try:
        m = hook_abs.stat().st_mode & 0o7777
    except OSError:
        return False
    return chmod_guarded(root_abs, str(hook_abs), None, m | ((m & 0o444) >> 2) | 0o100).ok


def _write_hook_block(
    root_abs: str,
    hook_abs: Path,
    rel: str,
    existing: str,
    merged: str,
    require_exec: bool,
    manual: Callable[[], HookResult],
) -> HookResult:
    """Write a merged hook in place (its inode and mode are kept) when its bytes changed,
    then, where git runs it itself (``require_exec``), add the execute bits it lacks:
    either is ``updated``, neither ``unchanged``. A refused write or chmod is the
    hand-add result."""
    if merged != existing:
        if not write_file_guarded(root_abs, str(hook_abs), None, merged.encode("latin-1")).ok:
            return manual()
    elif not require_exec or _is_executable(hook_abs):
        return HookResult(path=rel, action="unchanged", managed="block")
    if require_exec and not _is_executable(hook_abs) and not _add_exec_bits(root_abs, hook_abs):
        return manual()
    return HookResult(path=rel, action="updated", managed="block")


#: The CI providers targeted by ``leji ci``.
CiProvider = str


def ci_provider_from_remote(url: str | None) -> str | None:
    """Infer the CI provider from a git remote URL: github.com hosts GitHub Actions,
    any gitlab host (gitlab.com or self-managed) GitLab CI, Azure DevOps hosts
    Azure Pipelines. Returns None when the remote names none of them (CircleCI is
    not remote-inferable)."""
    if not url:
        return None
    u = url.lower()
    if "github.com" in u:
        return "github"
    if "gitlab" in u:
        return "gitlab"
    if "dev.azure.com" in u or "visualstudio.com" in u:
        return "azure"
    return None


#: What :func:`ensure_ci_workflow` did.
CiAction = str


@dataclass
class CiResult:
    """What :func:`ensure_ci_workflow` did, for the command to report."""

    provider: str
    path: str
    action: str  # "created" | "updated" | "unchanged" | "manual"
    snippet: str | None = None  # set only when action == "manual"
    note: str | None = None  # set only when action == "created" for azure
    # Why a whole file was left "manual": it carries the generator's marker line and
    # was edited since ("edited"), or it carries none ("foreign"). None otherwise.
    reason: str | None = None


# Local-first CI: a repo that declares @leji-org/leji installs its lockfile-pinned
# deps and runs the local bin (`npx --no-install` fails loudly rather than fetch a
# floating version); a repo without one falls back to `npx @leji-org/leji@1`, which
# pins the SDK to its current major (@1): additive-only within a major so a valid
# layer stays valid, and a breaking major never reaches adopter CI without a bump.


def _managed_block_span(text: str, start_marker: str, end_marker: str) -> tuple[int, int] | None:
    """The ``[start, end)`` span of the first managed block in ``text``, or ``None`` if
    none. The block ends at the first end marker after the first start marker, through
    its line, and opens at the last start marker before that end marker: an earlier start
    marker has no end marker of its own, and it is kept with the lines after it."""
    first = text.find(start_marker)
    if first == -1:
        return None
    end_idx = text.find(end_marker, first)
    if end_idx == -1:
        return None
    start = text.rfind(start_marker, first, end_idx)
    nl = text.find("\n", end_idx)
    end = len(text) if nl == -1 else nl + 1
    return (start, end)


def _strip_managed_blocks(text: str, start_marker: str, end_marker: str) -> str:
    """Remove every managed block from ``text`` (drops duplicates left after the first),
    then every start marker a later end marker would pair with, through the end of its
    line, so the next run finds nothing to pair and deletes no line between them. Every
    other byte is kept."""
    out: list[str] = []
    rest = text
    while True:
        span = _managed_block_span(rest, start_marker, end_marker)
        if span is None:
            out.append(rest)
            break
        start, end = span
        out.append(rest[:start])
        rest = rest[end:]
    joined = "".join(out)
    last_end = joined.rfind(end_marker)
    if last_end == -1:
        return joined
    kept: list[str] = []
    pos = 0
    while True:
        s = joined.find(start_marker, pos)
        if s == -1 or s > last_end:
            kept.append(joined[pos:])
            return "".join(kept)
        kept.append(joined[pos:s])
        nl = joined.find("\n", s)
        pos = len(joined) if nl == -1 else nl + 1


def _merge_managed_block(text: str, block: str, start_marker: str, end_marker: str) -> str:
    """Insert/replace a marker-delimited managed block, byte-exactly. Replaces the
    first managed block and drops any later duplicate managed blocks, so the file is
    left with exactly one; a block-less file gets the block appended after one blank
    line; an empty file becomes the block."""
    span = _managed_block_span(text, start_marker, end_marker)
    if span is not None:
        start, end = span
        return text[:start] + block + _strip_managed_blocks(text[end:], start_marker, end_marker)
    if text == "":
        return block
    return text + ("\n" if text.endswith("\n") else "\n\n") + block


def _merge_gitlab_block(text: str, block: str) -> str:
    """Insert/replace the managed block in an existing ``.gitlab-ci.yml``, byte-exactly."""
    return _merge_managed_block(text, block, GITLAB_MARKER_START, GITLAB_MARKER_END)


def _write_failure_message(rel: str, e: OSError) -> str:
    """A deterministic, OS-text-free message for a failed CI-file write, keeping stderr
    byte-identical across the Node, Go, and Python SDKs."""
    if isinstance(e, PermissionError):
        return f'cannot write "{rel}": permission denied'
    return f'cannot write "{rel}"'


def _write_file_atomic(root_abs: Path, abs_path: Path, rel: str, contents: str | bytes) -> None:
    """Write ``abs_path`` atomically (a file of its own, then a rename, inside the write
    chokepoint) so an interrupted write never leaves a partial file. On failure that file
    is removed and a deterministic, OS-text-free error is raised so the three SDKs report
    I/O failures identically."""
    try:
        verdict = write_file_atomic_guarded(
            guard_root(str(root_abs)), str(abs_path), _init_role(rel), contents
        )
    except OSError as e:
        raise InitPathError(_write_failure_message(rel, e)) from e
    _guarded_or_refuse(rel, verdict)


# Legacy aliases retained for any external callers of the original single-provider API.
build_ci_workflow = build_github_workflow


def ensure_ci_workflow(root: str, provider: str, report: EcosystemReport | None = None) -> CiResult:
    """Add a CI workflow running ``leji validate`` (the ``leji ci`` command), with the
    job the repository's own package manager needs. GitHub, CircleCI and Azure own
    whole files: created when absent, REPLACED when the file standing there is one leji
    generated (this release or an earlier one), and left untouched with a hand-add
    snippet when it is foreign or was edited. GitLab owns a marker-delimited block
    inside the shared ``.gitlab-ci.yml`` and merges it. Deterministic text
    (byte-identical across SDKs). Refuses a symlink that escapes root."""
    root_abs = Path(guard_root(root))
    # Local-first: a repository that DECLARES the CLI and carries its manager's lock
    # evidence installs its own locked dependencies and runs the local binary; every
    # other state takes the fallback that needs no manifest.
    detected = report if report is not None else detect_ecosystem(str(root_abs))
    job = resolve_ci_job(detected, provider)
    # Every arm decides what stands at its target through the verified read, never
    # through a pathname check: ``Path.exists()`` follows symlinks, so a dangling link
    # at the workflow path reads as absent and the create lands at the link's
    # destination. None is the create path; a verified regular file is judged by its
    # bytes; a standing entry that cannot be verified is the same refusal a write to it
    # would be.
    root_real = guard_root(str(root_abs))

    def whole_file(rel: str, snippet: str, note: str | None = None) -> CiResult:
        """Create, replace what we own, or hand back a snippet."""
        abs_path = Path(root_real) / rel
        _assert_no_symlink_escape(root_abs, abs_path, rel)
        content = build_ci_file(provider, job)
        existing = _read_merge_source(root_real, abs_path, rel)
        if existing is None:
            _write_file_atomic(root_abs, abs_path, rel, content)
            return CiResult(provider=provider, path=rel, action="created", note=note)
        # Everything this generator writes, and every file behind a registered digest, is
        # UTF-8, so a file whose bytes are not cannot be leji's. Both tests read the file
        # with CRLF as LF, so a converted copy of leji's own file is not an edit; the
        # reason a file is left alone is still taken from the file as read.
        text = _utf8_text_or_none(existing)
        as_lf = None if text is None else _crlf_as_lf(text)
        if as_lf == content:
            return CiResult(provider=provider, path=rel, action="unchanged")
        if as_lf is None or not is_leji_generated(provider, as_lf):
            return CiResult(
                provider=provider,
                path=rel,
                action="manual",
                snippet=snippet,
                reason=ci_manual_reason(existing),
            )
        _write_file_atomic(root_abs, abs_path, rel, content)
        return CiResult(provider=provider, path=rel, action="updated")

    if provider == "github":
        return whole_file(CI_WORKFLOW_PATH, build_github_workflow(job))
    if provider == "gitlab":
        abs_path = Path(root_real) / GITLAB_CI_PATH
        _assert_no_symlink_escape(root_abs, abs_path, GITLAB_CI_PATH)
        block = build_gitlab_block(job)
        # The merge is a read-then-write of one target, so the bytes come from the
        # verified read: the file the rule judged is the file that is read and then
        # rewritten.
        text = _read_merge_source(root_real, abs_path, GITLAB_CI_PATH)
        if text is None:
            _write_file_atomic(root_abs, abs_path, GITLAB_CI_PATH, block)
            return CiResult(provider=provider, path=GITLAB_CI_PATH, action="created")
        # Unchanged when the merge would leave the file, read with CRLF as LF, as it is.
        # Otherwise what is written is the merge of the bytes as read, as for any file.
        as_lf = _crlf_as_lf(text)
        if _merge_gitlab_block(as_lf, _as_byte_text(block)) == as_lf:
            return CiResult(provider=provider, path=GITLAB_CI_PATH, action="unchanged")
        merged = _merge_gitlab_block(text, _as_byte_text(block))
        source_valid = _utf8_text_or_none(text) is not None
        _write_file_atomic(root_abs, abs_path, GITLAB_CI_PATH, _writable(merged, source_valid))
        return CiResult(provider=provider, path=GITLAB_CI_PATH, action="updated")
    if provider == "circleci":
        return whole_file(CIRCLECI_CONFIG_PATH, build_circleci_snippet(job))
    if provider != "azure":
        # Unreachable from the CLI (it validates first); guards direct helper callers so
        # an unknown provider errors consistently across the three SDKs.
        raise InitPathError(f'unknown provider "{provider}"')
    # The activation note is created-only: a re-run on an existing file stays quiet.
    return whole_file(AZURE_PIPELINE_PATH, build_azure_pipeline(job), AZURE_ACTIVATION_NOTE)


def _reject_non_finite(_: str) -> object:
    """parse_constant hook: reject NaN/Infinity/-Infinity so the strict JSON parse
    matches TS (JSON.parse) and Go (encoding/json), which forbid non-finite constants
    Python's json.loads would otherwise accept."""
    raise ValueError("non-finite JSON constant")


# A name (also the agent-profile `id` and the agents-map key) and a role must be
# kebab identifiers: matches the agent-profile schema's id pattern and is safe as a
# path segment. A token can still be a word YAML resolves (`true`, `null`, `123`), so
# the profile's head writes each through the scalar rule.
_AGENT_TOKEN_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")


def _assert_agent_token(label: str, value: str) -> None:
    if not _AGENT_TOKEN_RE.fullmatch(value):
        raise RuntimeError(
            f"{label} must be lowercase letters, digits, and single dashes "
            f'(e.g. "thought-partner"); got "{value}"'
        )


def build_agent_profile(
    name: str, role: str, host_id: str | None, boot_profile_path: str, core_profile_path: str
) -> str:
    """Starter agent profile. Body keyed off role: ``reviewer`` (default) keeps the
    review posture; any other role gets a neutral template. ``host`` is optional (omitted
    for a host-agnostic resident agent). Frontmatter satisfies the agent-profile schema
    (id/name/role/requiredRead/mustAskWhen)."""
    host_line = f"host: {host_id}\n" if host_id else ""
    host_note = f" (host `{host_id}`)" if host_id else ""
    head = f"""---
id: {_yaml_scalar(name)}
name: {_yaml_scalar(name)}
role: {_yaml_scalar(role)}
{host_line}inherits: core
"""
    if role == "reviewer":
        return (
            head
            + f"""purpose: Independent review of proposed context-layer changes before a person approves.
requiredRead:
  - {_yaml_scalar(boot_profile_path)}
  - {_yaml_scalar(core_profile_path)}
mustAskWhen:
  - a proposal weakens an invariant or guardrail
  - a change to settled behavior lacks a decision record
---

# {name}

A second agent{host_note} that reviews context-layer proposals against the spec and this
layer's own rules before a person approves. Inherits the core posture; it never loosens it.

## Review focus

- The proposal matches how this team actually works (domain, system, governance).
- Placeholders are gone and claims are grounded in the repository.
- A change to settled behavior carries a decision record.
"""
        )
    return (
        head
        + f"""requiredRead:
  - {_yaml_scalar(boot_profile_path)}
  - {_yaml_scalar(core_profile_path)}
mustAskWhen:
  - a change would weaken an invariant or guardrail
  - a change to settled behavior lacks a decision record
---

# {name}

The `{role}` agent{host_note} bound to this context layer. Inherits the core posture
from the boot profile and core profile; it never loosens it.

## Responsibilities

- TODO: describe what this agent is responsible for.
- TODO: list what it may do unprompted and what needs a human gate.
"""
    )


# Guidance for the `default` binding: selecting a role profile there is not the same
# as loading it, a distinction the key's name invites readers to miss. Written-only,
# like the CI activation note: a re-run that binds nothing stays terse.
AGENTS_DEFAULT_NOTE = (
    "agents.default selects a role profile; it does not load it. If its instructions "
    "must apply before every task, fold them into the boot profile; otherwise keep the "
    "profile role-scoped and engage it through the relevant protocol."
)


@dataclass
class AgentResult:
    """What :func:`add_agent` did, for the command to report. Each artifact is
    independently idempotent: a ``*_created``/``manifest_changed`` of False means
    it was already there. ``note`` is advisory text the caller surfaces verbatim
    (set when the ``default`` binding is written)."""

    name: str
    role: str
    host_id: str | None  # None for a host-agnostic resident agent (no --host)
    profile_path: str
    profile_created: bool
    manifest_changed: bool
    note: str | None = None


def _core_profile_entry(root_abs: Path, root_real: str, manifest: Manifest) -> str:
    """The core profile a new agent profile lists: the path of the one profile in the
    layer's profile set whose ``id`` is ``core``, the one its ``inherits: core`` resolves
    to, or ``<root>agents/core.md`` when the set holds none or more than one. Each file is
    read through the command's verified read and decoded strictly, so a file outside the
    repository, one in a ``.leji/`` role or one that is not UTF-8 is passed over the same
    way in every SDK. Both of the command's targets are judged before this runs, so
    nothing here may become a new way for it to fail: a read or scan error reads as no
    profile."""
    fallback = join_under_root(manifest["rootPath"], "agents/core.md")

    def read(rel: str) -> str | None:
        try:
            found = verified_target_read(root_real, str(rooted(root_real, rel)), None)
            if found.status != "regular":
                return None
            # Strict, with a leading byte-order mark kept, as the other SDKs decode it.
            return found.data.decode("utf-8")
        except Exception:  # noqa: BLE001 - any read failure is no text, as in the other SDKs
            return None

    try:
        profiles = scan_profile_set_with(str(root_abs), manifest, read)
    except Exception:  # noqa: BLE001 - any scan failure is today's entry, as in the other SDKs
        return fallback
    cores = [p for p in profiles if (p.frontmatter or {}).get("id") == "core"]
    return cores[0].rel_path if len(cores) == 1 else fallback


def add_agent(
    root: str,
    manifest: Manifest,
    host: str | None,
    name: str,
    role: str | None = None,
) -> AgentResult:
    """Wire a named agent into an existing layer (the ``leji agent`` command): write a
    starter profile and bind the agent in leji.json via an in-place text edit. --host
    pins the profile to an external CLI; without it, a host-agnostic resident agent.
    Never writes a vendor file (those are migrated, never created). Never overwrites an
    existing profile; re-running is a no-op."""
    root_abs = Path(guard_root(root))
    role = role or "reviewer"
    _assert_agent_token("agent name", name)
    _assert_agent_token("agent role", role)
    host_id: str | None = None
    if host:
        host_id_resolved = resolve_host_id(host)
        spec = (
            next((s for s in HOST_SPECS if s.id == host_id_resolved), None)
            if host_id_resolved
            else None
        )
        if not spec:
            known = ", ".join(s.id for s in HOST_SPECS)
            raise RuntimeError(f'unknown host "{host}"; known: {known}')
        host_id = spec.id

    base = effective_agent_profiles_path(manifest)
    profile_rel = (base if base.endswith("/") else f"{base}/") + f"{name}.md"
    root_real = guard_root(str(root_abs))
    profile_abs = rooted(root_real, profile_rel)

    # Both halves of this command are judged BEFORE either is written: binding an agent
    # means a profile file and a manifest edit, and a run that can only do one of them
    # must do neither. The manifest is read through the verified read (its bytes are
    # spliced and written straight back), so a target that cannot be verified as a
    # regular file inside the repository refuses the whole command with nothing written.
    # ``absent`` refuses too: this command edits a manifest, it never creates one.
    manifest_abs = Path(root_real) / "leji.json"
    manifest_read = verified_target_read(root_real, str(manifest_abs), None)
    if manifest_read.status != "regular":
        raise InitPathError(
            'refusing to write through a symlink that escapes the target: "leji.json"'
        )
    original = manifest_read.text()
    text, _ = bind_agent_in_manifest_text(original, name, profile_rel)
    manifest_changed = text != original

    # The profile half is judged next, still before either write: a pathname check
    # follows symlinks, so a dangling link at the profile name reads as absent and the
    # write lands at the link's destination. Only ``absent`` is written; a verified
    # regular file is the never-overwrite skip this command has always made; anything
    # else standing there refuses the whole command with nothing written.
    profile_read = verified_target_read(root_real, str(profile_abs), None)
    if profile_read.status == "refused":
        raise InitPathError(
            f'refusing to write through a symlink that escapes the target: "{profile_rel}"'
        )
    profile_created = profile_read.status == "absent"

    if profile_created:
        profile = build_agent_profile(
            name,
            role,
            host_id,
            manifest["bootProfilePath"],
            _core_profile_entry(root_abs, root_real, manifest),
        )
        _guarded_or_refuse(
            profile_rel, write_file_guarded(root_real, str(profile_abs), None, profile)
        )
    if manifest_changed:
        _guarded_or_refuse(
            "leji.json", write_file_guarded(root_real, str(manifest_abs), None, text)
        )

    return AgentResult(
        name=name,
        role=role,
        host_id=host_id,
        profile_path=profile_rel,
        profile_created=profile_created,
        manifest_changed=manifest_changed,
        note=AGENTS_DEFAULT_NOTE if name == "default" and manifest_changed else None,
    )


def _plan_with_index_truth(plan: list[PlanEntry], index_rel: str) -> list[PlanEntry]:
    """Leji owns the generated index and regenerates it, so an existing one is
    replaced rather than skipped. ``build_write_plan`` classifies any existing path as
    ``skip-exists``, which would promise a file is left alone that ``write_index``
    then rewrites; this restates that one entry truthfully."""
    return [
        PlanEntry(
            rel=e.rel,
            status="overwrite",
            note="regenerated from the category index files",
        )
        if e.rel == index_rel and e.status == "skip-exists"
        else e
        for e in plan
    ]


def _assert_clean_working_tree(root: str) -> None:
    """Refuse to mutate a dirty working tree: the "git restore cleanly undoes Leji's
    writes" safety net only holds if the tree started clean, so a dirty tree is refused
    rather than entangling our writes with the user's uncommitted work. A non-git
    directory has no such net and is allowed (how a fresh layer bootstraps before
    ``git init``). Callers skip this under dry_run."""
    if working_tree_clean(root) is False:
        raise RuntimeError(
            "the working tree has uncommitted changes; commit or stash them first "
            "so this stays cleanly reversible (preview with --dry-run)"
        )


def init_layer(
    directory: str,
    yes: bool = False,
    name: str | None = None,
    level: str | None = None,
    dry_run: bool = False,
    agent: str | None = None,
    mode: str | None = None,
    # Skip generating the portable `AGENTS.md` pointer (written by default when
    # absent; an existing file is never touched).
    no_agents: bool = False,
    # The invocation's notice state for the self-managed `.leji/.gitignore`, which this
    # command ensures when it creates the onboarding workspace. None means a context
    # local to this call.
    ignore_context: LejiIgnoreContext | None = None,
    # The form a question is shown in, given the question as composed. A default the
    # person accepts is the value itself, not this form. Without it a question is shown
    # as composed.
    question_text: Callable[[str], str] | None = None,
) -> InitResult:
    """Bootstrap a context layer. Interactive unless ``yes``. Refuses to run
    when leji.json already exists; overwrites no existing file except the generated
    index, which it regenerates."""
    # Flag values are checked before anything on disk is read, the way the CLI
    # parser rejects --mode/--level.
    if agent:
        _assert_agent_host(agent)
    root = Path(guard_root(directory))
    if (root / "leji.json").exists():
        raise RuntimeError(
            "leji.json already exists here; init refuses to overwrite an existing layer"
        )
    if not dry_run:
        _assert_clean_working_tree(str(root))
    detected = detect_hosts(str(root))
    answers = (
        _default_answers(directory, name, level, mode)
        if yes
        else _prompt(directory, name, level, mode, question_text)
    )
    answers.categories = _normalize_categories(answers.categories, answers.mode)
    # Validate the chosen root and every derived write path against the schema
    # relative-path rule and assert containment, BEFORE writing anything.
    _reject_unsafe_rel(answers.root_path, "context root")
    # The manifest schema's relative-path pattern is ECMAScript, where "." matches no
    # line feed, carriage return, U+2028 or U+2029, so a root holding one fails the
    # schema and the reference's guard refuses it; Python's "." stops at the line feed
    # alone. A context layer written under such a root fails `leji validate`, so the
    # root is refused here, as unsafe, before anything is written.
    if any(ch in answers.root_path for ch in "\n\r\u2028\u2029"):
        raise InitPathError(
            f"context root {answers.root_path!r} is not a safe relative path "
            "(no absolute paths, '..', './', or backslashes)"
        )
    _safe_target(root, answers.root_path, "context root")
    # The same place and the same exit as the path guard, and for the same reason: a
    # root that cannot be scaffolded correctly is refused before anything is written.
    if not _index_can_name_root(answers.root_path):
        # The root is echoed in JSON's form, which escapes U+0000 to U+001F. U+007F and
        # U+0080 to U+009F are terminal controls it leaves as they are, so they take the same
        # form text output writes, and a lone surrogate, a byte that is not UTF-8, is U+FFFD.
        quoted = re.sub(
            r"[\x7f-\x9f\ud800-\udfff]",
            lambda m: "\ufffd" if m.group() > "\x9f" else f"\\u{ord(m.group()):04x}",
            json.dumps(answers.root_path, ensure_ascii=False),
        )
        raise InitPathError(
            f"context root {quoted} is not a path "
            'a leji-index entry can name: an entry\'s path ends at a "#" that follows a space '
            "or a tab"
        )
    manifest = _build_manifest(answers)
    for key in ("bootProfilePath",):
        _safe_target(root, manifest[key], f"manifest.{key}")
    for category in answers.categories:
        for cpath in manifest["categories"][category]["indexes"]:
            _safe_target(root, cpath, f"categories.{category}")
    r = answers.root_path
    layout = answers.layout or default_layout(r)

    # Assemble the files init owns, in write order. leji.json comes first so the
    # overwrite guard is effective on a retry after an interrupted run.
    writes: list[PlannedWrite] = [
        PlannedWrite("leji.json", json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    ]
    writes.append(PlannedWrite(manifest["bootProfilePath"], _build_boot_profile(answers)))
    # The portable discovery adapter: a pointer-only AGENTS.md so any host that
    # auto-loads it cold-starts into the boot profile. Default-on; --no-agents
    # skips it, and an existing file is never touched (it stays in wont_modify).
    if not no_agents and not (root / PORTABLE_ADAPTER).is_file():
        boot_rel = manifest["bootProfilePath"]
        redirect = _redirect_called_for(root, boot_rel, _plan_creates(root, boot_rel))
        writes.append(PlannedWrite(PORTABLE_ADAPTER, redirect))
    for category in answers.categories:
        if category == "decisions":
            continue
        stub = CATEGORY_STUBS[category]
        writes.append(
            PlannedWrite(
                f"{join_under_root(r, category + '/')}{stub['file']}",
                _category_stub(stub["title"], stub["summary"], stub["body"]),
            )
        )
    if answers.mode == "solo":
        # Solo starters live in their category directories, so the existing
        # category index files govern them with no extra wiring.
        for category, starter_file, template in _SOLO_STARTERS:
            writes.append(
                PlannedWrite(
                    f"{join_under_root(r, category + '/')}{starter_file}",
                    _read_template(template),
                )
            )
    writes.append(
        PlannedWrite(
            f"{join_under_root(r, 'decisions/')}0001-adopt-leji.md",
            _build_first_decision(answers),
        )
    )
    # Write a stub index file per category so the manifest's `indexes` resolve to
    # real, populated content.
    for category in answers.categories:
        writes.append(
            PlannedWrite(f"{layout.context_dir}{category}.md", _category_index_file(r, category))
        )
    writes.append(PlannedWrite(f"{layout.agents_dir}core.md", _build_core_profile(answers)))
    writes.append(PlannedWrite(BRIEF_PATH, _build_brief(answers)))
    if answers.level == "indexed":
        # The changelog records the paths seeded; compute from the planned set
        # (everything except the changelog and the generated index). Dot-paths
        # (the transient `.leji/` brief) are excluded from the governed machine
        # surface, so they never seed the changelog.
        seeded = sorted(
            w.rel for w in writes if not any(seg.startswith(".") for seg in w.rel.split("/"))
        )
        writes.append(
            PlannedWrite(effective_changelog_path(manifest), _build_changelog(answers, seeded))
        )

    # Foreign entrypoint files Leji detects but will never modify.
    wont_modify = [rel for rel in KNOWN_VENDOR_FILES if (root / rel).is_file()]
    # The index is generated at every level, not only at `indexed`. `leji index
    # --check` is a CI gate for any layer, so a scaffold that omits the index hands
    # the adopter a red first run on the documented happy path. The changelog stays
    # gated: it is an `indexed` requirement, and seeding one at `core` over-scaffolds.
    index_rel = effective_index_path(manifest)
    plan = _plan_with_index_truth(
        build_write_plan(str(root), [*writes, PlannedWrite(index_rel, "")], wont_modify),
        index_rel,
    )

    if dry_run:
        return InitResult(
            written=[],
            manifest=manifest,
            mode=answers.mode,
            plan=plan,
            dry_run=True,
            detected=detected,
            root=str(root),
        )

    written: list[str] = []
    root.mkdir(parents=True, exist_ok=True)
    # The tracked-file preflight and the `.leji/` ignore run BEFORE any write at
    # all, so the private onboarding workspace can never land in git and a failed
    # preflight leaves the tree untouched.
    _assert_leji_workspace_private(str(root))
    _ensure_leji_gitignored(root)
    # leji.json is created exclusively ("x" / O_EXCL): it closes the check-then-write
    # race and refuses to follow a symlink at the final component, so a concurrent
    # init or a planted symlink cannot be overwritten or escaped.
    _write_manifest_exclusive(root, root / "leji.json", writes[0].content, "init")
    written.append("leji.json")
    # The changelog is held back until the index generates cleanly. Seeding it off a
    # tree that cannot be indexed would leave a layer claiming `indexed` with a
    # changelog, no index, and a `leji.json` that blocks re-running `init`.
    changelog_rel = effective_changelog_path(manifest) if answers.level == "indexed" else None
    for w in writes[1:]:
        if w.rel == changelog_rel:
            continue
        _write_file_once(root, w.rel, w.content, written)
    # The onboarding workspace is a `.leji/` role and now exists, so the tool ignores its
    # own tree from inside: the nested counterpart to the root `.gitignore` line above,
    # and the one that covers a layer whose root file never received it.
    _ensure_leji_ignore_or_refuse(str(root), ignore_context)

    # The whole of the `leji index` rule, not half of it: write_index declines to
    # write on a hard generation finding, so the file is not claimed, the dependent
    # changelog is not seeded, and the findings travel out for the caller to report.
    index = write_index(str(root), manifest)
    if not has_errors(index.findings):
        written.append(index_rel)
        changelog = next((w for w in writes[1:] if w.rel == changelog_rel), None)
        if changelog is not None:
            _write_file_once(root, changelog.rel, changelog.content, written)

    return InitResult(
        written=sorted(written),
        findings=index.findings,
        manifest=manifest,
        mode=answers.mode,
        plan=plan,
        dry_run=False,
        detected=detected,
        root=str(root),
    )


# --- adoption (existing repositories) ---

DOCS_CANDIDATES = ["docs/", "doc/", "documentation/"]


def pick_docs_root(dir_names: list[str]) -> str | None:
    """Choose the docs root from a set of directory names, as a pure function of it.

    Exact spelling first, then the lowest remaining name. Both halves are needed: a
    case-sensitive filesystem may hold several variants at once, and directory-entry
    order is not guaranteed, so taking the first match found would make the recorded
    rootPath depend on the order a read happened to return. Kept separate from the
    filesystem so the ordering rule is testable against an injected set.
    """
    for candidate in DOCS_CANDIDATES:
        want = candidate.rstrip("/")
        matches = sorted(n for n in dir_names if n.lower() == want.lower())
        if not matches:
            continue
        hit = next((n for n in matches if n == want), matches[0])
        return f"{hit}/"
    return None


def _detect_docs_root(root: Path) -> str | None:
    """The existing docs directory named as it is on disk, or None.

    Matching is case-insensitive and the answer is the real entry, which are two
    halves of one defect: testing ``(root / "docs").is_dir()`` succeeds on a
    case-insensitive filesystem when the directory is actually ``Docs``, and
    returning the candidate rather than the entry then recorded a rootPath that does
    not match disk. ``is_dir()`` follows symlinks, because a documentation root is
    allowed to be a directory symlink. Each entry is guarded separately because
    ``is_dir()`` propagates a permission error, which would abort detection where
    the other SDKs skip the entry.
    """

    def _is_dir(p: Path) -> bool:
        try:
            return p.is_dir()
        except OSError:
            return False

    try:
        entries = list(root.iterdir())
    except OSError:
        return None
    return pick_docs_root([e.name for e in entries if _is_dir(e)])


@dataclass
class AdoptResult(InitResult):
    detected_root: str = ""
    # Vendor files whose content was migrated into the layer.
    migrated: list[str] = field(default_factory=list)
    # A non-redirecting vendor file remains, so the layer is not yet
    # core-conformant.
    draft: bool = False
    # The run wired adapters into a layer that already existed (--wire-adapters on
    # a repository with a leji.json) instead of adopting a new one.
    wired_only: bool = False
    # Vendor entrypoints converted to redirects by this run.
    wired: list[str] = field(default_factory=list)
    # Vendor entrypoints this run added to `vendorAdapters` in leji.json
    # (`--wire-adapters` on an existing context layer only).
    recorded: list[str] = field(default_factory=list)
    # The index file of the `governance` category this run added to leji.json
    # (`--wire-adapters` on an existing context layer only).
    governance_index: str | None = None
    # Archives this run relied on that no category in leji.json selects, so they are
    # outside the context layer (`--wire-adapters` on an existing context layer only).
    archives_outside_layer: list[str] = field(default_factory=list)


def _longest_backtick_run(content: str) -> int:
    """Longest run of consecutive backticks anywhere in ``content`` (0 if none)."""
    longest = 0
    for run in re.findall(r"`+", content):
        longest = max(longest, len(run))
    return longest


def _migration_doc(source_rel: str, content: str) -> str:
    summary = (
        f"Agent instructions migrated verbatim from {source_rel}; refine into the right categories."
    )
    # Fence the migrated content so raw HTML/Markdown is shown verbatim, never rendered:
    # the migration cannot inject script into the Docsify preview (a local trusted-content
    # viewer, not a sandbox; other layer docs are still rendered as authored).
    # Fence is one backtick longer than the longest run in the content.
    fence = "`" * max(3, _longest_backtick_run(content) + 1)
    return (
        f"---\nsummary: {summary}\n---\n\n# Imported agent instructions ({source_rel})\n\n"
        f"<!-- Migrated by `leji adopt` from {source_rel}. Split this into "
        "domain/system/practice/governance "
        f"as appropriate; the original file is unchanged. -->\n\n"
        f"{fence}\n{content.strip()}\n{fence}\n"
    )


def _adopt_existing_decision(answers: InitAnswers, migrated: list[str]) -> str:
    today = dt.datetime.now(dt.timezone.utc).date().isoformat()
    return f"""---
id: adopt-existing-agent-context
title: Adopt existing agent instructions into the context layer
status: accepted
date: {today}
deciders:
  - {_yaml_scalar(answers.owner_name)}
---

# Adopt existing agent instructions into the context layer

## Context

This repository already carried agent configuration ({", ".join(migrated)}). That content is team knowledge that belonged in the context layer, not in a per-tool file.

## Decision

Its content was migrated into the layer (see `{join_under_root(answers.root_path, "governance/")}`). The original file(s) were left unchanged; converting them to one-line redirects is a separate, consented step (`leji adopt --wire-adapters`).

## Consequences

The context layer is the single source of truth. Until the vendor entrypoints redirect, the layer does not claim core conformance.
"""


def adopt_layer(
    directory: str,
    yes: bool = False,
    dry_run: bool = False,
    wire_adapters: bool = False,
    agent: str | None = None,
    name: str | None = None,
    mode: str | None = None,
    # Skip generating the portable `AGENTS.md` pointer (written by default when
    # absent; an existing file keeps the migrate/--wire-adapters flow).
    no_agents: bool = False,
    # The invocation's notice state for the self-managed `.leji/.gitignore`, which this
    # command ensures when it creates the onboarding workspace. None means a context
    # local to this call.
    ignore_context: LejiIgnoreContext | None = None,
) -> AdoptResult:
    """Bring Leji into an existing repository: reuse an existing docs root, migrate any
    vendor entrypoints into the layer (originals untouched), and seed the scaffold.
    Refuses when a layer already exists. With ``wire_adapters``, converts the present
    entrypoints to redirects (a consented overwrite after migration); otherwise the
    result is an adoption draft, not yet core-conformant."""
    if agent:
        _assert_agent_host(agent)
    root = Path(guard_root(directory))
    if (root / "leji.json").exists():
        # `adopt --yes` prints `leji adopt --wire-adapters` as the step that finishes
        # an adoption draft, and by then the layer exists. Refusing the flag here left
        # that repository non-conformant with no command that could fix it, so the
        # flag wires adapters into the layer already on disk and scaffolds nothing.
        if wire_adapters:
            return _wire_adapters_into_layer(root, dry_run)
        raise RuntimeError(
            "leji.json already exists here; this repository already has a Leji layer"
        )
    if not dry_run:
        _assert_clean_working_tree(str(root))
    detected = detect_hosts(str(root))
    detected_root = _detect_docs_root(root) or "docs/"
    _reject_unsafe_rel(detected_root, "context root")

    # A vendor file that cannot be verified as a regular file inside the repository is
    # neither read, migrated, nor converted: it is treated as absent.
    vendor = _verified_vendor_files(root)
    vendor_present = list(vendor.keys())

    base = re.sub(r"^-|-$", "", re.sub(r"[^a-z0-9]+", "-", root.name.lower()))
    # Working mode is flag-only for adopt (adopt never reads stdin); omitted
    # means `team`.
    working_mode = _assert_mode(mode) if mode else "team"
    # Resolve every scaffold path against existing content so adopt never clobbers.
    # The viewer dir (.leji/, reserved and gitignored) is generated by `leji viewer`,
    # not scaffolded here, so nothing collides at adopt time.
    adopt_layout = _resolve_layout(str(root), detected_root)
    # Vendor files are judged against a redirect to the boot profile this layer will
    # declare, the one `leji validate` checks them against, not the default name.
    boot_rel = adopt_layout.boot_profile_path
    redirect = _redirect_called_for(root, boot_rel, _plan_creates(root, boot_rel))
    # Migrate any vendor file that is not Leji's own redirect to this boot profile, so
    # its content is archived before --wire-adapters overwrites it. Leji's redirect, in
    # either form, or an empty file has nothing to preserve.
    to_migrate = [
        rel
        for rel in vendor_present
        if vendor[rel].strip() and not is_leji_redirect(vendor[rel], boot_rel)
    ]
    categories: list[str] = ["domain", "system"]
    if to_migrate:
        categories.append("governance")
    categories.append("decisions")
    answers = InitAnswers(
        name=name or f"{base}-context",
        description="Shared context layer for this repository.",
        root_path=detected_root,
        owner_name=_git_config("user.name") or _UNNAMED_OWNER,
        owner_contact=_git_config("user.email") or "",
        categories=_normalize_categories(categories, working_mode),
        level="core",
        mode=working_mode,
        layout=adopt_layout,
    )

    manifest = _build_manifest(answers)
    r = answers.root_path
    layout = answers.layout or default_layout(r)

    # Convert only EXISTING vendor entrypoints (never create new) that aren't already the
    # redirect this run writes; each is in to_migrate above or is Leji's own redirect in
    # the other form, so no content is lost.
    to_convert = (
        [rel for rel in vendor_present if vendor[rel].strip() != redirect.strip()]
        if wire_adapters
        else []
    )
    if to_convert:
        manifest["vendorAdapters"] = to_convert

    writes: list[PlannedWrite] = [
        PlannedWrite("leji.json", json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    ]
    writes.append(PlannedWrite(manifest["bootProfilePath"], _build_boot_profile(answers)))
    # The portable discovery adapter, only when no AGENTS.md exists: a present one
    # keeps the migrate/--wire-adapters flow (its content is archived first).
    if not no_agents and not (root / PORTABLE_ADAPTER).is_file():
        writes.append(PlannedWrite(PORTABLE_ADAPTER, redirect))
    for category in answers.categories:
        if category == "decisions":
            continue
        stub = CATEGORY_STUBS[category]
        writes.append(
            PlannedWrite(
                f"{join_under_root(r, category + '/')}{stub['file']}",
                _category_stub(stub["title"], stub["summary"], stub["body"]),
            )
        )
    if answers.mode == "solo":
        # Solo starters are collision-safe: an existing identity.md or
        # writing-style.md is skipped (skip-exists), never overwritten.
        for category, starter_file, template in _SOLO_STARTERS:
            writes.append(
                PlannedWrite(
                    f"{join_under_root(r, category + '/')}{starter_file}",
                    _read_template(template),
                )
            )
    writes.append(
        PlannedWrite(
            f"{join_under_root(r, 'decisions/')}0001-adopt-leji.md",
            _build_first_decision(answers),
        )
    )
    # Write a stub index file per category so the manifest's `indexes` resolve to
    # real, populated content.
    for category in answers.categories:
        writes.append(
            PlannedWrite(f"{layout.context_dir}{category}.md", _category_index_file(r, category))
        )
    writes.append(PlannedWrite(f"{layout.agents_dir}core.md", _build_core_profile(answers)))
    writes.append(PlannedWrite(BRIEF_PATH, _build_brief(answers)))

    migrated: list[str] = []
    migration_doc_by_vendor: dict[str, str] = {}
    planned_rels = {w.rel for w in writes}
    for rel in to_migrate:
        base_slug = re.sub(
            r"^-|-$",
            "",
            re.sub(
                r"[^a-z0-9]+",
                "-",
                re.sub(r"\.md$", "", Path(rel).name, flags=re.IGNORECASE).lower(),
            ),
        )
        # Disambiguate against both the planned write set and disk, so the migrated copy
        # is never skipped by _write_file_once (a skip then --wire-adapters overwrite would
        # lose the original). The on-disk half is decided on the standing entry, never by
        # ``Path.exists()``, which follows symlinks: a dangling candidate would read as a
        # free name and the archive would be written at the link's missing destination.
        # Any standing entry is occupied and the next name is tried (the rule
        # ``_archive_path`` mirrors).
        slug = base_slug
        doc_rel = f"{join_under_root(r, 'governance/')}imported-{slug}.md"
        n = 2
        while doc_rel in planned_rels or not nothing_stands_at(
            str(rooted(root, strip_slash(doc_rel)))
        ):
            slug = f"{base_slug}-{n}"
            doc_rel = f"{join_under_root(r, 'governance/')}imported-{slug}.md"
            n += 1
        planned_rels.add(doc_rel)
        writes.append(PlannedWrite(doc_rel, _migration_doc(rel, vendor[rel])))
        migration_doc_by_vendor[rel] = doc_rel
        migrated.append(rel)
    if migrated:
        writes.append(
            PlannedWrite(
                f"{join_under_root(r, 'decisions/')}0002-adopt-existing-agent-context.md",
                _adopt_existing_decision(answers, migrated),
            )
        )

    for rel in to_convert:
        note = _REDIRECT_UPDATE_NOTE if is_leji_redirect(vendor[rel], boot_rel) else None
        writes.append(PlannedWrite(rel, redirect, note))

    wont_modify = [rel for rel in vendor_present if rel not in to_convert]
    # Same reasoning as `init`: the generated index ships with every adoption so the
    # `leji ci` gate passes on the first run.
    index_rel = effective_index_path(manifest)
    plan = _plan_with_index_truth(
        build_write_plan(
            str(root), [*writes, PlannedWrite(index_rel, "")], wont_modify, to_convert
        ),
        index_rel,
    )
    draft = any(boot_rel not in vendor[rel] for rel in wont_modify)

    if dry_run:
        return AdoptResult(
            written=[],
            manifest=manifest,
            mode=answers.mode,
            plan=plan,
            dry_run=True,
            detected=detected,
            root=str(root),
            detected_root=detected_root,
            migrated=migrated,
            draft=draft,
            wired=to_convert,
        )

    written: list[str] = []
    root.mkdir(parents=True, exist_ok=True)
    # The tracked-file preflight and the `.leji/` ignore run BEFORE any write at
    # all, so the private onboarding workspace can never land in git and a failed
    # preflight leaves the tree untouched.
    _assert_leji_workspace_private(str(root))
    _ensure_leji_gitignored(root)
    _write_manifest_exclusive(root, root / "leji.json", writes[0].content, "adopt")
    written.append("leji.json")
    convert = set(to_convert)
    for w in writes[1:]:
        if w.rel in convert:
            # Never overwrite a vendor entrypoint until its migrated copy is on disk:
            # if the migration write was skipped, leave the original untouched rather
            # than replacing it with a redirect and losing its content.
            vendor_doc_rel = migration_doc_by_vendor.get(w.rel)
            if vendor_doc_rel is not None and vendor_doc_rel not in written:
                continue
            abs_path = _safe_target(Path(guard_root(str(root))), w.rel, "write path")
            _guarded_or_refuse(
                w.rel,
                write_file_guarded(
                    guard_root(str(root)), str(abs_path), _init_role(w.rel), w.content
                ),
            )
            written.append(w.rel)
        else:
            _write_file_once(root, w.rel, w.content, written)
    # The onboarding workspace is a `.leji/` role and now exists, so the tool ignores its
    # own tree from inside: the nested counterpart to the root `.gitignore` line above,
    # and the one that covers a layer whose root file never received it.
    _ensure_leji_ignore_or_refuse(str(root), ignore_context)

    # Same rule as `leji index`: the file is claimed only when it was written, and
    # the findings travel out so the caller reports them and fails.
    index = write_index(str(root), manifest)
    if not has_errors(index.findings):
        written.append(index_rel)

    return AdoptResult(
        written=sorted(written),
        findings=index.findings,
        manifest=manifest,
        mode=answers.mode,
        plan=plan,
        dry_run=False,
        detected=detected,
        root=str(root),
        detected_root=detected_root,
        migrated=migrated,
        draft=draft,
        wired=to_convert,
    )


def _archive_path(root: Path, root_path: str, vendor_rel: str, doc: str) -> tuple[str, bool]:
    """Where a vendor entrypoint's content is archived under ``governance/``, and whether
    this run writes it: the first free ``imported-<slug>.md``, which this run writes
    (``True``), or the name where this exact migration doc, with CRLF read as LF on both
    sides, is already on disk (the normal case, ``adopt`` having archived it on the first
    pass), which this run reuses (``False``). Mirrors the slug and disambiguation rules
    ``adopt_layer`` uses."""
    base_slug = re.sub(
        r"^-|-$",
        "",
        re.sub(
            r"[^a-z0-9]+",
            "-",
            re.sub(r"\.md$", "", Path(vendor_rel).name, flags=re.IGNORECASE).lower(),
        ),
    )
    root_real = guard_root(str(root))
    n = 1
    while True:
        slug = base_slug if n == 1 else f"{base_slug}-{n}"
        rel = f"{join_under_root(root_path, 'governance/')}imported-{slug}.md"
        abs_path = rooted(root_real, strip_slash(rel))
        # The candidate is judged on the standing entry and, when one stands, on its
        # verified bytes: a pathname existence check follows symlinks, so a dangling
        # candidate link would read as free and the write would follow it to its missing
        # destination. Nothing standing is free; the identical archive is already on
        # disk; anything else (different bytes, or a standing entry this run cannot
        # verify) is occupied, and the next name is tried.
        if nothing_stands_at(str(abs_path)):
            return rel, True
        standing = verified_target_read(root_real, str(abs_path), None)
        # The doc wraps the vendor file as read: on a converting checkout the vendor file's
        # own lines in it keep CRLF while leji's lines around them are LF, and the archive
        # on disk has CRLF on every line. So both sides are read with CRLF as LF. The
        # archive is still decoded strictly, and CR and LF are one byte each in UTF-8, so
        # the reading admits nothing but line endings.
        if standing.status == "regular" and _crlf_as_lf(standing.text()) == _crlf_as_lf(doc):
            return rel, False
        n += 1


@dataclass
class _JsonMember:
    """A member of a JSON object in the manifest's text: its key, decoded; where the key's
    opening quote stands; where its value starts; and the position just past the value."""

    key: str
    key_at: int
    value_at: int
    value_end: int


@dataclass
class _WiringManifest:
    """The manifest the second step edits: its text, the value every decision reads, and
    the members of its root object and of ``categories``, with the root's closing brace."""

    text: str
    parsed: Manifest
    root: list[_JsonMember]
    root_close: int
    categories: list[_JsonMember]


# JSON whitespace, exactly: space, tab, LF and CR.
_JSON_WS = " \t\n\r"
_JSON_SHORT_ESCAPES = {
    '"': '"',
    "\\": "\\",
    "/": "/",
    "b": "\b",
    "f": "\f",
    "n": "\n",
    "r": "\r",
    "t": "\t",
}
_JSON_HEX4 = re.compile(r"[0-9a-fA-F]{4}")


def _manifest_edit_refused() -> RuntimeError:
    return RuntimeError(
        "leji.json: the manifest's text could not be edited in place to record this run; "
        "nothing was written"
    )


def _json_skip_ws(text: str, at: int) -> int:
    """The position of the first character at or after ``at`` that is not JSON
    whitespace."""
    i = at
    while i < len(text) and text[i] in _JSON_WS:
        i += 1
    return i


def _json_string_at(text: str, at: int) -> tuple[str, int]:
    """The string whose opening quote is at ``at``, with its escapes decoded as the parser
    decodes them, and the position just past its closing quote. A high and a low
    surrogate escape in sequence decode to the one code point they spell."""
    if text[at : at + 1] != '"':
        raise _manifest_edit_refused()
    out: list[str] = []
    i = at + 1
    while i < len(text) and text[i] != '"':
        if text[i] != "\\":
            out.append(text[i])
            i += 1
        elif text[i + 1 : i + 2] == "u" and _JSON_HEX4.fullmatch(text, i + 2, i + 6):
            unit = int(text[i + 2 : i + 6], 16)
            i += 6
            if (
                0xD800 <= unit <= 0xDBFF
                and text[i : i + 2] == "\\u"
                and _JSON_HEX4.fullmatch(text, i + 2, i + 6)
                and 0xDC00 <= int(text[i + 2 : i + 6], 16) <= 0xDFFF
            ):
                low = int(text[i + 2 : i + 6], 16)
                out.append(chr(0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)))
                i += 6
            else:
                out.append(chr(unit))
        elif text[i + 1 : i + 2] in _JSON_SHORT_ESCAPES:
            out.append(_JSON_SHORT_ESCAPES[text[i + 1]])
            i += 2
        else:
            raise _manifest_edit_refused()
    if i >= len(text):
        raise _manifest_edit_refused()
    return "".join(out), i + 1


def _json_value_end(text: str, at: int) -> int:
    """The position just past the JSON value that starts at ``at``. An object or an array
    is skipped through its own members, so a key inside a string or a nested object is
    never read as one of the members the edit reads."""
    c = text[at : at + 1]
    if c == '"':
        return _json_string_at(text, at)[1]
    if c == "{":
        return _json_object_members(text, at)[1] + 1
    if c == "[":
        return _json_array_ends(text, at)[1] + 1
    # A number, `true`, `false` or `null` runs to the next separator or whitespace.
    i = at
    while i < len(text) and text[i] not in ",]}" + _JSON_WS:
        i += 1
    if i == at:
        raise _manifest_edit_refused()
    return i


def _json_object_members(text: str, at: int) -> tuple[list[_JsonMember], int]:
    """The members of the object whose opening brace is at ``at``, in order, and the
    position of its closing brace."""
    if text[at : at + 1] != "{":
        raise _manifest_edit_refused()
    members: list[_JsonMember] = []
    i = _json_skip_ws(text, at + 1)
    if text[i : i + 1] == "}":
        return members, i
    while True:
        key, key_end = _json_string_at(text, i)
        colon = _json_skip_ws(text, key_end)
        if text[colon : colon + 1] != ":":
            raise _manifest_edit_refused()
        value_at = _json_skip_ws(text, colon + 1)
        value_end = _json_value_end(text, value_at)
        members.append(_JsonMember(key, i, value_at, value_end))
        i = _json_skip_ws(text, value_end)
        if text[i : i + 1] == "}":
            return members, i
        if text[i : i + 1] != ",":
            raise _manifest_edit_refused()
        i = _json_skip_ws(text, i + 1)


def _json_array_ends(text: str, at: int) -> tuple[list[int], int]:
    """The position just past each element of the array whose opening bracket is at
    ``at``, and the position of its closing bracket."""
    if text[at : at + 1] != "[":
        raise _manifest_edit_refused()
    ends: list[int] = []
    i = _json_skip_ws(text, at + 1)
    if text[i : i + 1] == "]":
        return ends, i
    while True:
        end = _json_value_end(text, i)
        ends.append(end)
        i = _json_skip_ws(text, end)
        if text[i : i + 1] == "]":
            return ends, i
        if text[i : i + 1] != ",":
            raise _manifest_edit_refused()
        i = _json_skip_ws(text, i + 1)


def _unique_json_members(members: list[_JsonMember], where: str) -> None:
    """Refuse a member name the object repeats, compared decoded: an edit made by position
    and a parser that keeps the last member could act on different members of one name.
    The first repeat in text order is named."""
    seen: set[str] = set()
    for m in members:
        if m.key in seen:
            raise RuntimeError(
                f"leji.json: the key {json.dumps(m.key, ensure_ascii=False)} appears more "
                f"than once {where}, so the manifest cannot be edited in place to record this "
                "run; nothing was written"
            )
        seen.add(m.key)


def _ascii_lower(s: str) -> str:
    return "".join(chr(ord(c) + 32) if "A" <= c <= "Z" else c for c in s)


def _governance_index_target(root: Path, parsed: Manifest, planned: list[str]) -> tuple[str, bool]:
    """The index file of the ``governance`` category this run creates, and whether this run
    writes it: in the directory of the context layer's first index file, the first of
    ``governance.md``, ``governance-2.md``, ... that is free. A name is occupied when it is
    the last segment of a path the manifest declares or this run writes, ASCII letters
    compared without regard to case, whatever the directory, so a filesystem that folds
    case can never make the two one file. Otherwise it is judged on disk by
    ``_archive_path``'s rule: nothing standing there is free and is written; a verified
    regular file holding the index file's bytes, each CRLF read as LF on both sides, is
    free and is reused; anything else is occupied."""
    first: str | None = None
    for category in _CATEGORY_ORDER:
        indexes = (parsed["categories"].get(category) or {}).get("indexes") or []
        if indexes:
            first = indexes[0]
            break
    if first is None:
        raise _manifest_edit_refused()
    directory = first[: first.rfind("/") + 1]
    declared = [
        effective_index_path(parsed),
        effective_changelog_path(parsed),
        effective_agent_profiles_path(parsed),
        effective_decision_records_path(parsed),
        parsed["bootProfilePath"],
        *(p for m in parsed["categories"].values() for p in (m or {}).get("indexes") or []),
        *planned,
    ]
    taken = {_ascii_lower(_normalize_entry_path(p).rsplit("/", 1)[-1]) for p in declared}
    wanted = _category_index_file(parsed["rootPath"], "governance").encode("utf-8")
    root_real = guard_root(str(root))
    n = 1
    while True:
        name = "governance.md" if n == 1 else f"governance-{n}.md"
        n += 1
        if name in taken:
            continue
        rel = directory + name
        abs_path = _safe_target(Path(root_real), rel, "governance index file")
        if nothing_stands_at(str(abs_path)):
            return rel, True
        standing = verified_target_read(root_real, str(abs_path), None)
        # Compared as bytes, each CRLF read as LF on both sides, so a standing file that
        # is not UTF-8 is occupied rather than a failed decode.
        same = standing.data.replace(b"\r\n", b"\n") == wanted.replace(b"\r\n", b"\n")
        if standing.status == "regular" and same:
            return rel, False


def _manifest_text_for_wiring(data: bytes) -> _WiringManifest:
    """The manifest's text as the second step edits it and the value every decision
    reads: decoded as UTF-8 with nothing replaced, parsed, held to the loaders' rule that
    every string is a well-formed Unicode scalar sequence, and scanned, refusing a member
    name repeated in the root object or in ``categories``."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise RuntimeError(
            "leji.json is not valid UTF-8, so it cannot be edited in place to record this "
            "run; nothing was written"
        ) from None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        raise _manifest_edit_refused() from None
    if not all_strings_scalar(parsed):
        raise _manifest_edit_refused()
    root, root_close = _json_object_members(text, _json_skip_ws(text, 0))
    _unique_json_members(root, "in the manifest root")
    categories = next((m for m in root if m.key == "categories"), None)
    if categories is None:
        raise _manifest_edit_refused()
    members, _ = _json_object_members(text, categories.value_at)
    _unique_json_members(members, 'in "categories"')
    return _WiringManifest(text, parsed, root, root_close, members)


def _wiring_recorded_in_manifest_text(
    wiring: _WiringManifest, recorded: list[str], governance_index: str | None
) -> str:
    """The manifest's text with this run's record inserted, and nothing else changed: the
    ``governance`` category, when ``governance_index`` names the index file this run
    creates, before ``decisions`` (or before the first category when ``decisions`` is not
    mapped); and ``recorded`` at the end of ``vendorAdapters``, which is added as the last
    root member when absent. Every character of the text stays, in order, and the added
    lines end as the line before the root's closing brace ends, so a CRLF manifest stays
    CRLF. The edited text must parse to exactly the intended change."""
    text = wiring.text

    def ws_start(end: int) -> int:
        """Where the run of JSON whitespace that ends at ``end`` starts."""
        i = end
        while i > 0 and text[i - 1] in _JSON_WS:
            i -= 1
        return i

    nl = "\r\n" if "\r\n" in text[ws_start(wiring.root_close) : wiring.root_close] else "\n"
    inserts: list[tuple[int, str]] = []
    if governance_index is not None:
        anchor = next((m for m in wiring.categories if m.key == "decisions"), None)
        if anchor is None and wiring.categories:
            anchor = wiring.categories[0]
        if anchor is None:
            raise _manifest_edit_refused()
        sep = text[ws_start(anchor.key_at) : anchor.key_at]
        member = [
            '"governance": {',
            '      "indexes": [',
            "        " + json.dumps(governance_index, ensure_ascii=False),
            "      ]",
        ]
        inserts.append((anchor.key_at, nl.join(member) + nl + "    }," + sep))
    if recorded:
        entries = ["    " + json.dumps(rel, ensure_ascii=False) for rel in recorded]
        listed = next((m for m in wiring.root if m.key == "vendorAdapters"), None)
        if listed is None:
            if not wiring.root:
                raise _manifest_edit_refused()
            inserts.append(
                (
                    wiring.root[-1].value_end,
                    "," + nl + '  "vendorAdapters": [' + nl + ("," + nl).join(entries) + nl + "  ]",
                )
            )
        else:
            ends, _ = _json_array_ends(text, listed.value_at)
            if ends:
                inserts.append((ends[-1], "".join("," + nl + e for e in entries)))
            else:
                inserts.append((listed.value_at + 1, nl + ("," + nl).join(entries) + nl + "  "))
    edited = text
    for at, inserted in sorted(inserts, key=lambda x: x[0], reverse=True):
        edited = edited[:at] + inserted + edited[at:]
    want = json.loads(text)
    if governance_index is not None:
        want["categories"]["governance"] = {"indexes": [governance_index]}
    if recorded:
        want["vendorAdapters"] = [*(want.get("vendorAdapters") or []), *recorded]
    try:
        got = json.loads(edited)
    except json.JSONDecodeError:
        raise _manifest_edit_refused() from None
    if got != want:
        raise _manifest_edit_refused()
    return edited


def _wire_adapters_into_layer(root: Path, dry_run: bool) -> AdoptResult:
    """``leji adopt --wire-adapters`` against a repository that already has a layer:
    the second half of the two-step adoption whose first half prints this command.
    Converts every present vendor entrypoint that is not already the redirect the boot
    profile calls for, archiving its content under ``governance/`` first unless it is
    Leji's own redirect in the other form (the same never-lose-content guarantee
    ``adopt`` gives) and skipping the archive when the
    identical migration doc is already there. It then leaves the context layer the
    one-step adoption leaves: leji.json lists the entrypoints it converts in
    ``vendorAdapters``, and where the context layer maps no ``governance`` category and
    the run relies on an archive, it writes the category index file the one-step adoption
    writes and maps the category, so the archive is governed with the rest of the context
    layer. A ``governance`` the context layer already maps is left as the team curated it.
    It scaffolds nothing else.

    The clean-tree check ``adopt`` runs is deliberately skipped: the ``adopt`` run
    this finishes is what left the tree dirty, so requiring a clean tree would
    reinstate the dead end. Content safety comes from the archive, not from git, and
    leji.json is edited in place: every byte it had stays, and it is replaced in one
    rename, so an interrupted run leaves it as it was and undoing a run is deleting what
    it inserted."""
    manifest = load_manifest(str(root)).manifest
    if manifest is None:
        raise RuntimeError(
            "leji.json is not a readable layer manifest; run `leji validate` for detail"
        )
    r = manifest["rootPath"]
    boot_rel = manifest["bootProfilePath"]
    # This run writes no boot profile, so the redirect is the one the boot profile on
    # disk calls for.
    redirect = _redirect_called_for(root, boot_rel, False)
    # A vendor entrypoint that cannot be verified is treated as absent, as in `adopt`.
    vendor = _verified_vendor_files(root)
    vendor_present = list(vendor.keys())
    to_convert = [rel for rel in vendor_present if vendor[rel].strip() != redirect.strip()]

    # Archives first, so a vendor entrypoint is never overwritten before its content
    # is on disk; an empty file, or Leji's own redirect in the other form, has nothing
    # to preserve.
    writes: list[PlannedWrite] = []
    archived: list[str] = []
    # Every archive this run relies on, whether it writes it or finds it already there.
    relied: list[str] = []
    for rel in to_convert:
        content = vendor[rel]
        if not content.strip() or is_leji_redirect(content, boot_rel):
            continue
        doc = _migration_doc(rel, content)
        doc_rel, write = _archive_path(root, r, rel, doc)
        relied.append(doc_rel)
        if not write:
            continue
        writes.append(PlannedWrite(doc_rel, doc))
        archived.append(rel)

    # With something to convert, the manifest is read once more, before any write and
    # under --dry-run too, through the verified read: its bytes decide the record and are
    # the bytes the edit keeps and writes back. A manifest the edit cannot be made on
    # safely is refused whether or not this run would edit it.
    root_real = guard_root(str(root))
    recorded: list[str] = []
    governance: tuple[str, bool] | None = None
    edited: str | None = None
    if to_convert:
        manifest_abs = _safe_target(Path(root_real), "leji.json", "manifest path")
        manifest_read = verified_target_read(root_real, str(manifest_abs), None)
        if manifest_read.status != "regular":
            raise InitPathError(
                'refusing to write through a symlink that escapes the target: "leji.json"'
            )
        wiring = _manifest_text_for_wiring(manifest_read.data)
        listed = wiring.parsed.get("vendorAdapters") or []
        recorded = [rel for rel in to_convert if rel not in listed]
        if relied and "governance" not in wiring.parsed["categories"]:
            governance = _governance_index_target(root, wiring.parsed, [*relied, *to_convert])
        if recorded or governance is not None:
            edited = _wiring_recorded_in_manifest_text(
                wiring, recorded, None if governance is None else governance[0]
            )
    # The manifest names the index file only after the file exists, and an entrypoint is
    # rewritten only after its archive and the manifest are on disk, so a run stopped
    # after any write is finished by running it again.
    if governance is not None and governance[1]:
        writes.append(PlannedWrite(governance[0], _category_index_file(r, "governance")))
    if edited is not None:
        writes.append(PlannedWrite("leji.json", edited))
    for rel in to_convert:
        note = _REDIRECT_UPDATE_NOTE if is_leji_redirect(vendor[rel], boot_rel) else None
        writes.append(PlannedWrite(rel, redirect, note))

    wont_modify = [rel for rel in vendor_present if rel not in to_convert]
    notes: list[str] = []
    if recorded:
        notes.append("list the converted entrypoints in vendorAdapters")
    if governance is not None:
        notes.append(f"map {join_under_root(r, 'governance/')} into the governance category")
    plan = [
        PlanEntry(e.rel, e.status, " and ".join(notes))
        if e.rel == "leji.json" and e.status == "overwrite"
        else e
        for e in build_write_plan(
            str(root),
            writes,
            wont_modify,
            to_convert if edited is None else [*to_convert, "leji.json"],
        )
    ]
    changed: Manifest = dict(manifest)
    if governance is not None:
        changed["categories"] = {
            **manifest["categories"],
            "governance": {"indexes": [governance[0]]},
        }
    if recorded:
        changed["vendorAdapters"] = [*(manifest.get("vendorAdapters") or []), *recorded]
    governance_index = None if governance is None else governance[0]
    # `detected` is empty by construction: wiring finishes an adoption rather than
    # starting one, so this run makes no MCP-install or agent-launch offer.
    if dry_run:
        return AdoptResult(
            written=[],
            manifest=changed,
            mode="team",
            plan=plan,
            dry_run=True,
            detected=[],
            root=str(root),
            detected_root=r,
            migrated=archived,
            draft=False,
            wired_only=True,
            wired=to_convert,
            recorded=recorded,
            governance_index=governance_index,
        )

    written: list[str] = []
    for w in writes:
        abs_path = _safe_target(Path(root_real), w.rel, "write path")
        # The manifest and the category index file are replaced whole by a rename, so an
        # interrupted write leaves the file as it was.
        if w.rel == "leji.json" or w.rel == governance_index:
            verdict = write_file_atomic_guarded(
                root_real, str(abs_path), _init_role(w.rel), w.content.encode("utf-8")
            )
        else:
            verdict = write_file_guarded(root_real, str(abs_path), _init_role(w.rel), w.content)
        _guarded_or_refuse(w.rel, verdict)
        written.append(w.rel)
    index_findings: list[Finding] = []
    outside: list[str] = []
    if to_convert:
        # The context layer as `leji index` reads it after these writes. The stored index
        # is written when this run archived, when it mapped governance, or when the
        # reader's own check finds it stale for any reason, so a retry after an interrupted
        # run brings it current; then it is checked again, since a write can leave an index
        # the check still rejects. Whether an archive is in the context layer is the
        # generated index's answer, read whatever its findings.
        reloaded = load_manifest(str(root))
        if reloaded.manifest is None:
            index_findings.extend(reloaded.findings)
        else:
            layer = reloaded.manifest
            generated = generate_index(str(root), layer)
            indexed = {e["path"] for e in (generated.index or {}).get("entries", [])}
            outside = [rel for rel in relied if rel not in indexed]
            if archived or governance is not None or check_index(str(root), layer).stale:
                index = write_index(str(root), layer)
                index_findings.extend(index.findings)
                if not has_errors(index.findings):
                    written.append(effective_index_path(layer))
                    after = check_index(str(root), layer)
                    if after.stale:
                        index_findings.extend(after.findings)
    return AdoptResult(
        written=sorted(written),
        findings=index_findings,
        manifest=changed,
        mode="team",
        plan=plan,
        dry_run=False,
        detected=[],
        root=str(root),
        detected_root=r,
        migrated=archived,
        draft=False,
        wired_only=True,
        wired=to_convert,
        recorded=recorded,
        governance_index=governance_index,
        archives_outside_layer=outside,
    )


def entering_adopted(result: AdoptResult) -> str:
    """Post-adopt guidance, printed by the CLI."""
    if result.wired_only:
        return _entering_wired(result)
    lines = [entering_the_layer(result.manifest, result.mode)]
    if result.migrated:
        lines.extend(
            [
                "",
                f"Migrated {', '.join(result.migrated)} into "
                + f"{join_under_root(result.manifest['rootPath'], 'governance/')} "
                + "(originals untouched); refine into the right categories.",
            ]
        )
    if result.draft:
        lines.extend(
            [
                "",
                "This is an adoption draft: NOT yet core-conformant, because an existing vendor entrypoint",
                "does not redirect to the boot profile (the spec requires it). Finish with:",
                "",
                "   leji adopt --wire-adapters   # convert them to redirects (their content is already migrated)",
            ]
        )
    return "\n".join(lines)


def _entering_wired(result: AdoptResult) -> str:
    """What ``adopt --wire-adapters`` reports when it wired an existing layer."""
    if not result.wired:
        return "Every vendor entrypoint already redirects to the boot profile; nothing to wire."
    lines = [
        f"Wired {', '.join(result.wired)} to redirect to {result.manifest['bootProfilePath']}."
    ]
    governance_dir = join_under_root(result.manifest["rootPath"], "governance/")
    if result.recorded:
        lines.append(f"Listed {', '.join(result.recorded)} in vendorAdapters in leji.json.")
    if result.migrated or result.governance_index:
        lines.append("")
    if result.migrated:
        lines.append(
            f"Archived their previous content in {governance_dir}; refine into the right categories."
        )
    if result.governance_index:
        lines.append(
            "Mapped the governance category in leji.json (index file "
            + f"{result.governance_index}): everything in {governance_dir} is now part of the "
            + "context layer."
        )
    if result.archives_outside_layer:
        lines.extend(
            [
                "",
                f"{', '.join(result.archives_outside_layer)} outside the context layer: no "
                + "category in leji.json selects them. To include them, add them, or "
                + f"{governance_dir}, to an index file of a category, then run leji index.",
            ]
        )
    lines.extend(
        ["", "The layer should now be core-conformant. Confirm with:", "", "   leji validate"]
    )
    return "\n".join(lines)


# --- handoff offer (post-scaffold) ---

# CLI hosts that accept an inline prompt argument, so Leji can launch the handoff
# (`claude "..."`, `codex "..."`). Directory-style IDE hosts (Cursor, Windsurf) and
# unverified prompt syntaxes (Gemini) are left out; when only those are present the
# offer is skipped. Mirrors the commands in entering_the_layer.
PROMPT_HOST_IDS = ("claude-code", "codex")


@dataclass
class LaunchResult:
    """Outcome of spawning an agent: ``started`` is False when the process never
    started (e.g. binary not found); a non-None ``error`` with ``started`` True
    means it ran but did not finish cleanly (non-zero exit or signal)."""

    started: bool
    error: str | None = None
    # The child's captured standard output, set only for a captured run
    # (``RunOptions.capture``); empty otherwise.
    stdout: str = ""


@dataclass(frozen=True)
class RunOptions:
    """Bounds for one child run. ``quiet`` suppresses child output (the MCP presence
    check); ``capture`` reads stdout back instead (bounded by ``timeout_ms`` and
    ``max_bytes``, with stdin closed and stderr discarded), which is what the preflight
    version probe needs; ``env`` adds the read-only, offline variables a probe runs
    under."""

    quiet: bool = False
    capture: bool = False
    timeout_ms: int = 0
    max_bytes: int = 0
    env: dict[str, str] | None = None


_DEFAULT_RUN_OPTIONS = RunOptions()


@dataclass
class HandoffIO:
    """Injectable I/O for the handoff offer, so the interactive flow (prompting
    and launching a child process) is deterministically testable."""

    read_line: Callable[[str, str], str]
    # launch(bin, prompt_arg, cwd, host_args): cwd anchors the agent at the layer
    # root so a relative prompt path resolves (matters for `leji start --root
    # <dir>`); a None cwd uses the current directory. Host flags (from
    # `leji start -- <flags>`) go before the prompt argument.
    launch: Callable[[str, str, str | None, list[str] | None], LaunchResult]
    # run(bin, args, cwd, opts): run a host subcommand (the MCP presence check /
    # register) or a bounded probe from cwd, per RunOptions. Defaulted so the
    # handoff-only flow (and its test fakes) need not supply it; production wiring
    # sets it in _default_handoff_io.
    run: Callable[[str, list[str], str | None, RunOptions], LaunchResult] | None = None
    # print_line(line): a line that carries text from the repository or from git,
    # printed by the caller's rule. Without one the line is printed as it is. The
    # launch always receives the prompt and the arguments unchanged.
    print_line: Callable[[str], None] | None = None


@dataclass
class _PromptHost:
    id: str
    bin: str
    name: str


@dataclass(frozen=True)
class StartHost:
    """The host `leji start` targets, resolved before the preflight runs so the report
    can name it before the launch takes the terminal."""

    id: str
    bin: str
    name: str


def _exported(host: _PromptHost | None) -> StartHost | None:
    return None if host is None else StartHost(id=host.id, bin=host.bin, name=host.name)


def _internal(host: StartHost | None) -> _PromptHost | None:
    return None if host is None else _PromptHost(id=host.id, bin=host.bin, name=host.name)


# How much the probe reads at a time when the cap still allows it.
_PROBE_READ_CHUNK = 4096
# How long a captured run reads on after its direct child has exited on its own, for
# bytes a process the child started is still writing. A run whose pipe has already
# closed returns at once and never waits on it.
_PROBE_GRACE_S = 0.5
# One turn of the capture's loop: the longest it waits for bytes before it looks at the
# child, the clock and a held interrupt again.
_PROBE_TICK_S = 0.05


def _end_probe(proc: subprocess.Popen[bytes]) -> None:
    """Stop the probe while its direct child still runs, then reap it.

    What ending a run reaches. On POSIX the probe starts a session of its
    own and so leads its own process group, and a bound ends the probe's process group
    while the direct child is still running: the cap and the deadline are only real if
    nothing the probe started survives them holding the pipe. A descendant that has moved
    to another process group is not reached. On Windows it ends the direct child. The
    Node and Go CLIs end the direct child only. After the child has exited on its own
    nothing is signalled, here or there: the run reads on for ``_PROBE_GRACE_S``, closes
    its end, and returns the child's exit."""
    if proc.poll() is not None:
        return
    try:
        if sys.platform != "win32":
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        else:
            proc.kill()
    except (OSError, ProcessLookupError):
        proc.kill()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:  # pragma: no cover - the kill above is unconditional
        pass


def _hold_interrupt(seen: list[int]) -> Callable[..., object] | None:
    """Hold SIGINT for a captured run, so that no ``KeyboardInterrupt`` can arrive
    between the probe starting and the run holding it, or inside its cleanup. Each
    delivery is recorded in ``seen`` instead, and the handler it replaced is returned.

    Only ``signal.default_int_handler``, the handler that raises ``KeyboardInterrupt``,
    is held, and only in the main thread, the one Python runs handlers in. SIGINT ignored
    stays ignored, SIGINT at its default action still ends the process, and any other
    handler stays installed and runs when the signal arrives; then ``None`` is returned."""
    if threading.current_thread() is not threading.main_thread():
        return None
    if signal.getsignal(signal.SIGINT) is not signal.default_int_handler:
        return None

    def held(signum: int, _frame: object) -> None:
        seen.append(signum)

    signal.signal(signal.SIGINT, held)
    return signal.default_int_handler


def _release_interrupt(previous: Callable[..., object] | None, seen: list[int]) -> None:
    """Give back what ``_hold_interrupt`` held. The handler is restored first, so a
    delivery from here on is its own, and then one held delivery is replayed through it,
    which raises the ``KeyboardInterrupt`` it would have raised. Several deliveries during
    the hold replay as that one, as a process not held would raise one."""
    if previous is None:
        return
    signal.signal(signal.SIGINT, previous)
    if seen:
        previous(seen[0], None)


def _probe_readable(fd: int, selector: selectors.BaseSelector | None, timeout_s: float) -> bool:
    """Wait at most ``timeout_s`` for the probe's pipe. True means a read will not block,
    which covers the pipe having closed. On POSIX the run's selector waits; on Windows,
    where ``select`` takes no pipes, ``PeekNamedPipe`` answers: bytes available, or a
    broken pipe, is readable, and nothing means the turn is slept."""
    if sys.platform == "win32":
        import _winapi
        import msvcrt

        try:
            available = _winapi.PeekNamedPipe(msvcrt.get_osfhandle(fd), 0)[0]
        except OSError:
            return True
        if available:
            return True
        time.sleep(timeout_s)
        return False
    assert selector is not None  # the run registers one on POSIX
    return bool(selector.select(timeout_s))


def _capture_run(
    bin_name: str,
    args: list[str],
    cwd: str | None,
    opts: RunOptions,
    grace_s: float = _PROBE_GRACE_S,
) -> LaunchResult:
    """The bounded probe: stdin closed so nothing can prompt, stderr discarded, output
    and wall time bounded. Both bounds are enforced WHILE the child runs, not after it
    finishes: the read stops at the cap and the probe is ended on the spot, so a program
    that streams forever can neither fill this process's memory nor sit on the pipe
    until the deadline. Exceeding either bound comes back as a failed run, which every
    caller treats as a failed probe.

    The result is the direct child's own exit. Once it has exited, the run reads on for
    at most ``grace_s``, never past the deadline, and then closes its end of the pipe,
    whatever still holds the other end. ``grace_s`` is an argument for the tests, which
    need a grace far longer than their other times.

    One loop in the calling thread does all of it, so there is no reader to outlive the
    run, and the pipe is closed on every return."""
    # ``env`` REPLACES the environment; nothing of this process's is inherited.
    env = dict(opts.env) if opts.env is not None else None
    seen: list[int] = []
    # Held from before the probe exists until after it is ended and reaped, so an
    # interrupt cannot leave it running.
    previous = _hold_interrupt(seen)
    proc: subprocess.Popen[bytes] | None = None
    selector: selectors.BaseSelector | None = None
    captured = bytearray()
    capped = False
    timed_out = False
    try:
        try:
            proc = subprocess.Popen(  # no shell
                [bin_name, *args],
                cwd=cwd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                env=env,
                # Its own session, so ending the probe ends everything it started: a
                # shim that backgrounds a child would otherwise hold the pipe open (and
                # keep running) after the run is cut off.
                start_new_session=os.name != "nt",
            )
        except OSError as e:
            return LaunchResult(started=False, error=str(e))
        assert proc.stdout is not None  # stdout=PIPE always gives one
        fd = proc.stdout.fileno()
        if sys.platform != "win32":
            selector = selectors.DefaultSelector()
            selector.register(fd, selectors.EVENT_READ)
        # One instant on a clock that only moves forward, not a count of polls, which
        # drifts with every turn that takes longer than its tick.
        deadline_at = time.monotonic() + opts.timeout_ms / 1000 if opts.timeout_ms else None
        grace_at: float | None = None
        closed = False
        while not seen:
            wait = _PROBE_TICK_S
            for at in (deadline_at, grace_at):
                if at is not None:
                    wait = min(wait, max(0.0, at - time.monotonic()))
            if closed:
                time.sleep(wait)
            elif _probe_readable(fd, selector, wait):
                # Read UNBUFFERED, never more than one byte past what the cap still
                # allows, so the first byte past the cap arrives on its own and the cap
                # is decided the moment it is passed.
                allowance = _PROBE_READ_CHUNK
                if opts.max_bytes:
                    allowance = min(allowance, opts.max_bytes - len(captured) + 1)
                try:
                    chunk = os.read(fd, allowance)
                except OSError:
                    chunk = b""
                if not chunk:
                    closed = True
                # Exactly ``max_bytes`` is not overflow: the cap is the most that may be
                # held, and the whole read that would pass it is refused, as in the
                # other two SDKs.
                elif opts.max_bytes and len(captured) + len(chunk) > opts.max_bytes:
                    capped = True
                    break
                else:
                    captured.extend(chunk)
            if grace_at is None and proc.poll() is not None:
                grace_at = time.monotonic() + grace_s
            now = time.monotonic()
            if grace_at is not None:
                # After the exit the result is the exit, whatever ends the reading.
                if closed or now >= grace_at or (deadline_at is not None and now >= deadline_at):
                    break
            elif deadline_at is not None and now >= deadline_at:
                timed_out = True
                break
    finally:
        # Each step runs whatever the one before it raised, so a failed kill cannot leave
        # the pipe open or the interrupt held; the first exception is the one re-raised.
        first: BaseException | None = None

        def attempt(step: Callable[[], object]) -> None:
            nonlocal first
            try:
                step()
            except BaseException as e:  # noqa: BLE001 - kept and re-raised once cleanup has run
                if first is None:
                    first = e

        if proc is not None:
            ended = proc
            attempt(lambda: _end_probe(ended))
        if selector is not None:
            attempt(selector.close)
        if proc is not None and proc.stdout is not None:
            attempt(proc.stdout.close)
        # Last, so a held interrupt is raised only once the probe is ended and reaped.
        attempt(lambda: _release_interrupt(previous, seen))
        if first is not None:
            raise first

    if capped:
        return LaunchResult(started=True, error="probe output exceeded the cap")
    if timed_out:
        return LaunchResult(started=True, error="timed out")
    code = proc.returncode
    return LaunchResult(
        started=True,
        error=None if code == 0 else f"exit {code}",
        stdout=captured.decode("utf-8", errors="replace"),
    )


def _default_handoff_io() -> HandoffIO:
    """Real handoff I/O: a stdin prompt and a stdio-inherit subprocess."""

    def read_line(question: str, fallback: str) -> str:
        try:
            return read_answer(f"{question} [{fallback}]: ").strip()
        except EOFError:
            return ""

    def launch(
        bin_name: str,
        prompt_arg: str,
        cwd: str | None = None,
        host_args: list[str] | None = None,
    ) -> LaunchResult:
        # cwd anchors the agent at the layer root so a relative prompt path
        # resolves (matters for `leji start --root <dir>`). Host flags (from
        # `leji start -- <flags>`) go before the prompt argument.
        try:
            # no shell
            proc = subprocess.run([bin_name, *(host_args or []), prompt_arg], cwd=cwd, check=False)
        except OSError as e:
            return LaunchResult(started=False, error=str(e))
        return LaunchResult(
            started=True, error=None if proc.returncode == 0 else f"exit {proc.returncode}"
        )

    def run(
        bin_name: str,
        args: list[str],
        cwd: str | None = None,
        opts: RunOptions = _DEFAULT_RUN_OPTIONS,
    ) -> LaunchResult:
        if opts.capture:
            return _capture_run(bin_name, args, cwd, opts)
        stdio = subprocess.DEVNULL if opts.quiet else None
        try:
            proc = subprocess.run(  # no shell
                [bin_name, *args], cwd=cwd, stdin=stdio, stdout=stdio, stderr=stdio, check=False
            )
        except OSError as e:
            return LaunchResult(started=False, error=str(e))
        return LaunchResult(
            started=True, error=None if proc.returncode == 0 else f"exit {proc.returncode}"
        )

    return HandoffIO(read_line=read_line, launch=launch, run=run)


def _prompt_capable_hosts(detected: list[DetectedHost]) -> list[_PromptHost]:
    """Detected hosts (on PATH) that can be launched with an inline prompt, ranked
    (``detected`` is already strongest-first)."""
    out: list[_PromptHost] = []
    for h in detected:
        if not h.on_path or h.id not in PROMPT_HOST_IDS:
            continue
        spec = next((s for s in HOST_SPECS if s.id == h.id), None)
        if spec:
            out.append(_PromptHost(h.id, spec.bins[0], spec.name))
    return out


def _resolve_prompt_host(agent: str) -> _PromptHost | None:
    """The launchable host an ``--agent`` value names (id or alias), or None when it
    names none. Detection state is irrelevant: the value is either a host Leji can
    launch or it is not."""
    host_id = resolve_host_id(agent)
    spec = (
        next((s for s in HOST_SPECS if s.id == host_id), None)
        if host_id and host_id in PROMPT_HOST_IDS
        else None
    )
    return _PromptHost(spec.id, spec.bins[0], spec.name) if spec else None


def _assert_agent_host(agent: str) -> _PromptHost:
    """Reject an ``--agent`` value naming no launchable host, the way ``--mode`` and
    ``--level`` reject unknown values: the accepted set is named and the command
    fails. Silently accepting it made ``--agent nosuchhost`` behave as if the flag
    were never passed."""
    host = _resolve_prompt_host(agent)
    if host is None:
        launchable = ", ".join(PROMPT_HOST_IDS)
        raise RuntimeError(f'--agent must be a launchable host ({launchable}); got "{agent}"')
    return host


def _pick_from_multiple(hosts: list[_PromptHost], io: HandoffIO) -> _PromptHost | None:
    """Ask which of several detected hosts to launch (numbered), or None. Launching is a
    side effect, so it requires an explicit in-range number; empty/n/junk/out-of-range all
    skip and fall back to the printed instructions."""
    print("\nDetected coding agents on your PATH:")
    for i, h in enumerate(hosts, 1):
        print(f"   {i}) {h.name}")
    a = io.read_line("Which agent? (number, or Enter to skip)", "skip").lower()
    if a in ("", "n", "no"):
        return None
    if a.isdigit() and 1 <= int(a) <= len(hosts):
        return hosts[int(a) - 1]
    return None


def _choose_host(hosts: list[_PromptHost], prompt_arg: str, io: HandoffIO) -> _PromptHost | None:
    """Ask which detected host to hand off to (or None): a single host confirms
    [y/N]; several are numbered via :func:`_pick_from_multiple`."""
    if len(hosts) == 1:
        h = hosts[0]
        a = io.read_line(
            f'Hand the scaffold to {h.name} now ({h.bin} "{prompt_arg}")?', "y/N"
        ).lower()
        # Launching an agent is a side effect, so it takes a typed yes: an empty line
        # and the end of input both decline, as they do in the numbered menu.
        return h if a in ("y", "yes") else None
    return _pick_from_multiple(hosts, io)


# Characters every assumed shell reads as themselves outside quotes.
_AS_TYPED = re.compile(r"[A-Za-z0-9_./:+=-]+")
# A backslash a shell reads: before another, before a single quote, before a control
# character, or at the end of the word.
_READ_BACKSLASH = r"\\(?=[\\'\x00-\x1f\x7f-\x9f]|\Z)"


def _quote_argument(value: str, windows: bool) -> str:
    """One word of a printed command as one argument for the platform's shell.

    Letters, digits and _ - . / : + = are printed as they are, unless the word begins
    with = or, on Windows, begins with - and holds a period. Any other word is in double
    quotes while nothing in it is read inside them. On Windows, PowerShell's backtick
    goes before each $, backtick and typographic double quote, and each double quote is
    doubled; elsewhere a word holding a double quote, $, a backtick, ! or a backslash a
    shell reads is single-quoted instead, with each such backslash written outside the
    quotes.
    """
    if (
        _AS_TYPED.fullmatch(value)
        and not value.startswith("=")
        and not (windows and value.startswith("-") and "." in value)
    ):
        return value
    if windows:
        escaped = re.sub("[$`“”„]", lambda m: "`" + m.group(), value)
        return '"' + escaped.replace('"', '""') + '"'
    if not re.search('["$`!]', value) and not re.search(_READ_BACKSLASH, value):
        return f'"{value}"'
    quoted = re.sub(
        f"'|{_READ_BACKSLASH}", lambda m: "'\\''" if m.group() == "'" else "'\\\\'", value
    )
    return f"'{quoted}'"


def _host_command(bin_: str, prompt_arg: str, host_args: list[str] | None) -> str:
    """``<bin> <args…> <prompt>`` as a person would paste it: each argument and the
    prompt quoted for the shell of the platform this runs on."""
    windows = sys.platform == "win32"
    words = [*(host_args or []), prompt_arg]
    return " ".join([bin_, *(_quote_argument(w, windows) for w in words)])


def _launch_host(
    host: _PromptHost,
    prompt_arg: str,
    io: HandoffIO,
    cwd: str | None = None,
    host_args: list[str] | None = None,
) -> bool:
    """Launch a chosen host with ``prompt_arg`` from ``cwd``. Returns True only on a
    clean exit; a spawn failure or a non-zero/signalled exit returns False so the
    caller can fall back to printed instructions."""
    line = f"Starting {host.name}: {_host_command(host.bin, prompt_arg, host_args)}"
    print()
    if io.print_line is not None:
        io.print_line(line)
    else:
        print(line)
    print()
    res = io.launch(host.bin, prompt_arg, cwd, host_args)
    if not res.started:
        print(f"\nleji: could not start {host.bin} ({res.error}).", file=sys.stderr)
        return False
    # Started but exited non-zero or was killed (e.g. Ctrl-C): did not finish
    # cleanly, so fall back to the printed instructions.
    return res.error is None


@dataclass
class McpOfferOutcome:
    """How the handoff should proceed after the MCP offer resolved its target host:
    follow its own flow (``"default"``), launch the host the user already picked there
    (``"launch"``), or suppress the handoff entirely (``"skip"``, the user declined
    the pick)."""

    next: str = "default"  # "default" | "launch" | "skip"
    host: _PromptHost | None = None  # the picked host when next == "launch"


def handoff_offer(
    manifest: Manifest,
    detected: list[DetectedHost],
    interactive: bool,
    io: HandoffIO | None = None,
    agent: str | None = None,
    cwd: str | None = None,
    mcp: McpOfferOutcome | None = None,
) -> bool:
    """Offer to hand the scaffold to a detected agent and launch it. Interactive only
    (a TTY and not --yes). ``agent`` forces a specific launchable host, else detected
    hosts drive the offer. ``cwd`` anchors the launch at the layer root so the brief's
    relative path resolves under `leji init/adopt --dir <x>` run from elsewhere. ``mcp``
    is the offer's outcome: a pick that already happened there is honored here, so the
    registered MCP server and the launched agent never diverge. Returns True when an
    agent launched and finished cleanly, else False to fall back to the printed
    instructions."""
    if not interactive:
        return False
    io = io or _default_handoff_io()
    mcp = mcp or McpOfferOutcome()
    prompt_arg = f"Read ./{BRIEF_PATH} and follow it."
    if agent:
        chosen: _PromptHost | None = _assert_agent_host(agent)
    elif mcp.next == "skip":
        # The user declined the host pick during the MCP offer; don't re-ask.
        return False
    elif mcp.next == "launch":
        # The pick already happened during the MCP offer; launch the same host.
        chosen = mcp.host
    else:
        hosts = _prompt_capable_hosts(detected)
        if not hosts:
            return False
        chosen = _choose_host(hosts, prompt_arg, io)
    if chosen is None:
        return False
    return _launch_host(chosen, prompt_arg, io, cwd)


@dataclass
class McpOfferOptions:
    """Options for :func:`offer_mcp_install`, the pre-handoff MCP registration offer."""

    # Absolute layer root: the cwd for the check/register, so a project-scoped write
    # (Claude's `.mcp.json`) lands in this repository.
    root: str
    detected: list[DetectedHost]
    # A real TTY and not --yes; the offer never fires otherwise.
    interactive: bool
    io: HandoffIO | None = None
    # --agent: force a specific launchable host (claude-code/codex); None detects.
    agent: str | None = None


def offer_mcp_install(opts: McpOfferOptions) -> McpOfferOutcome:
    """Before the init/adopt handoff launches an agent, offer to register the local Leji
    MCP server for the launchable host, so the launched session gains native spec +
    validation tools. Interactive only, and skipped when the server is already registered
    (a quiet presence check), so it never nags or fires in scripts/CI. With several hosts
    detected the pick happens ONCE, here, and the returned outcome carries it into
    :func:`handoff_offer`, so the registered MCP server and the launched agent never
    diverge. Never raises: a failed check or register falls back to a printed manual
    command."""
    default = McpOfferOutcome()
    if not opts.interactive:
        return default
    io = opts.io or _default_handoff_io()
    # Resolve the one host this session targets: --agent forces it, a single
    # detected host is it, several ask (numbered, same as the handoff pick).
    target: _PromptHost | None = None
    picked = False
    if opts.agent:
        target = _resolve_prompt_host(opts.agent)
        # An unknown --agent stays default: handoff_offer raises the proper error.
        if target is None:
            return default
    else:
        hosts = _prompt_capable_hosts(opts.detected)
        if not hosts:
            return default
        if len(hosts) == 1:
            target = hosts[0]
        else:
            target = _pick_from_multiple(hosts, io)
            if target is None:
                return McpOfferOutcome(next="skip")
            picked = True
    outcome = McpOfferOutcome(next="launch", host=target) if picked else default
    spec = next((s for s in HOST_SPECS if s.id == target.id), None)
    if spec is None or not spec.mcp_add:
        return outcome
    if io.run is None:
        # A handoff-only IO can't run the check/register. Skip the offer rather than
        # raise (the "never raises" contract); production always wires run.
        return outcome
    # Skip the offer when already registered (clean exit), so re-running init/adopt never
    # re-nags, but say so: a silent skip is indistinguishable from the offer being
    # broken. A failed check (e.g. an older host CLI) falls through to the offer.
    if spec.mcp_check:
        chk = io.run(target.bin, spec.mcp_check, opts.root, RunOptions(quiet=True))
        if chk.started and chk.error is None:
            print(
                f"Leji MCP server already registered for {target.name}; skipping the install offer."
            )
            return outcome
    scope_note = (
        " (writes ~/.codex config, user-level)"
        if target.id == "codex"
        else " (writes .mcp.json here; commit it to share with your team)"
    )
    answer = io.read_line(
        f"Register the Leji MCP server for {target.name} so the agent can retrieve "
        f"the spec and validate natively?{scope_note}",
        "y/N",
    ).lower()
    # The register writes host configuration, so it takes a typed yes.
    if answer not in ("y", "yes"):
        return outcome
    res = io.run(target.bin, spec.mcp_add, opts.root, RunOptions())
    argv = f"{target.bin} {' '.join(spec.mcp_add)}"
    if not res.started:
        print(
            f"\nleji: could not run {target.bin} ({res.error}); register it manually:\n   {argv}",
            file=sys.stderr,
        )
        return outcome
    if res.error is None:
        print(f"Registered the Leji MCP server for {target.name}.")
    else:
        print(
            f"{target.bin} did not register cleanly; it may already be present, "
            f"or add it manually:\n   {argv}"
        )
    return outcome


def entering_the_layer(manifest: Manifest, mode: str = "team") -> str:
    """Post-init guidance, printed by the CLI. The team copy is unchanged from
    pre-mode releases; solo swaps one sentence to name the interview."""
    brief = BRIEF_PATH
    how = (
        [
            "The brief teaches the agent the Leji spec and points it at this repo: it reads your",
            "code, interviews you for identity and writing style (answer in text or drop files),",
            "and fills in real context. Prefer to do it yourself?",
        ]
        if mode == "solo"
        else [
            "The brief teaches the agent the Leji spec and points it at this repo: it reads your",
            "code, asks what it cannot infer, and fills in real context. Prefer to do it yourself?",
        ]
    )
    return "\n".join(
        [
            "",
            "The scaffold is in place, but the content is still placeholder. Hand it to your agent",
            "to populate from your actual repository:",
            "",
            f'   claude "Read ./{brief} and follow it."',
            f'   codex "Read ./{brief} and follow it."',
            "",
            *how,
            "Edit the seeded documents directly. Either way, check progress with:",
            "",
            "   leji validate --content   # placeholder / thin-content warnings",
            "   leji conformance          # the level reached and what is next",
        ]
    )


# --- the onboarding approval guard ---

# The onboarding approval guard: a transient Claude Code PreToolUse hook that
# counters the ask-prompt pattern. AskUserQuestion stays blocked until the
# proposal is written to .leji/work/proposal.md AND printed as message
# text; the corrective message lands at the action boundary, where instruction
# reliably reaches the model. Self-disabling once the onboarding brief is gone;
# the finalize step removes it entirely.
PROPOSAL_MARKER = "# Proposal for approval"


def _approval_guard_script(leji_rel: str) -> str:
    """The guard script, byte-identical to the Node SDK's."""
    leji_json = json.dumps(leji_rel)
    marker_json = json.dumps(PROPOSAL_MARKER)
    return (
        "#!/usr/bin/env node\n"
        "// Leji onboarding approval guard (transient; Claude Code PreToolUse hook on\n"
        "// AskUserQuestion). The approval prompt stays blocked until the proposal is\n"
        "// written to " + leji_rel + "/proposal.md AND printed as plain message text.\n"
        "// Self-disabling: once the onboarding brief is gone it always allows.\n"
        "// Removed at finalize; safe to delete at any time.\n"
        "import fs from 'node:fs';\n"
        "import path from 'node:path';\n"
        "\n"
        "const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };\n"
        "const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();\n"
        "const lejiDir = path.join(root, " + leji_json + ");\n"
        "if (read(path.join(lejiDir, 'onboarding-brief.md')) === null) process.exit(0);\n"
        "const MARKER = " + marker_json + ";\n"
        "const proposal = read(path.join(lejiDir, 'proposal.md'));\n"
        "let printed = false;\n"
        "if (proposal !== null && proposal.includes(MARKER)) {\n"
        "   let stdin = '';\n"
        "   try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* no hook input */ }\n"
        "   let transcriptPath = null;\n"
        "   try { transcriptPath = JSON.parse(stdin).transcript_path ?? null; } catch { /* not json */ }\n"
        "   const transcript = transcriptPath ? read(transcriptPath) : null;\n"
        "   if (transcript === null) {\n"
        "      printed = true; // no transcript to inspect: the artifact stands as evidence\n"
        "   } else {\n"
        '      // "Printed" means the reply itself carries the proposal: the marker must\n'
        "      // appear in one of the last few assistant text blocks, not in a plan,\n"
        "      // a file diff, or the artifact alone.\n"
        "      const texts = [];\n"
        "      for (const line of transcript.trim().split('\\n')) {\n"
        "         let entry;\n"
        "         try { entry = JSON.parse(line); } catch { continue; }\n"
        "         if (entry.type !== 'assistant') continue;\n"
        "         const chunk = (entry.message?.content ?? [])\n"
        "            .filter((b) => b.type === 'text')\n"
        "            .map((b) => b.text)\n"
        "            .join('\\n');\n"
        "         if (chunk.trim() !== '') texts.push(chunk);\n"
        "      }\n"
        "      printed = texts.slice(-3).some((c) => c.includes(MARKER));\n"
        "   }\n"
        "}\n"
        "if (printed) process.exit(0);\n"
        "console.error(\n"
        "   'Approval blocked by the Leji onboarding guard: write the full proposal to ' +\n"
        "   "
        + leji_json
        + " + '/proposal.md (first line \"' + MARKER + '\"), print that same ' +\n"
        "   'content as plain text in your reply, then retry this question unchanged.',\n"
        ");\n"
        "process.exit(2);\n"
    )


#: What :func:`ensure_approval_guard` did.
GuardAction = str  # "installed" | "unchanged"


def ensure_approval_guard(
    root: str, root_path: str, ignore_context: LejiIgnoreContext | None = None
) -> GuardAction:
    """Write the guard script under the onboarding workspace (`.leji/work/hooks/`)
    and merge its PreToolUse entry into .claude/settings.json (created if absent,
    other settings preserved). Idempotent: an existing guard entry is left untouched.
    ``root_path`` no longer selects the workspace (it is one root-relative tree)
    and is kept only so the exported signature holds. ``ignore_context`` is the
    invocation's notice state for the self-managed `.leji/.gitignore`, which this
    function ensures because it creates `.leji/work/hooks/`; None means a context local
    to this call."""
    del root_path
    root_abs = Path(guard_root(root))
    leji_rel = WORK_REL
    script_rel = f"{leji_rel}/hooks/approval-guard.mjs"
    script_abs = Path(guard_root(str(root_abs))) / script_rel
    _assert_no_symlink_escape(root_abs, script_abs, script_rel)

    settings_rel = ".claude/settings.json"
    settings_abs = Path(guard_root(str(root_abs))) / settings_rel
    _assert_no_symlink_escape(root_abs, settings_abs, settings_rel)
    settings: dict[str, object] = {}
    # The settings file is parsed, merged, and written back, so its bytes come from the
    # verified read rather than from the pathname the merge later writes to.
    not_json = f"{settings_rel} is not valid JSON; fix it before installing the onboarding guard"
    read = _read_merge_source(guard_root(str(root_abs)), settings_abs, settings_rel)
    # A file that is not UTF-8 is not JSON, and the merge writes a re-serialized document,
    # so the only way to keep its bytes is to write nothing. The test runs before the
    # whitespace test, which on the byte string would read a lone byte 0xa0 as empty.
    existing = "" if read is None else _utf8_text_or_none(read)
    if existing is None:
        raise RuntimeError(not_json)
    if existing.strip() != "":
        try:
            parsed = json.loads(existing)
        except ValueError:
            parsed = None
        if not isinstance(parsed, dict):
            raise RuntimeError(not_json)
        settings = parsed
    hooks = settings.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        hooks = {}
        settings["hooks"] = hooks
    pre = hooks.setdefault("PreToolUse", [])
    if not isinstance(pre, list):
        pre = []
        hooks["PreToolUse"] = pre
    present = any(
        "approval-guard.mjs" in str(h.get("command", ""))
        for e in pre
        if isinstance(e, dict)
        for h in (e.get("hooks") or [])
        if isinstance(h, dict)
    )
    _write_file_atomic(root_abs, script_abs, script_rel, _approval_guard_script(leji_rel))
    # `.leji/work/hooks/` now exists: this is a role establisher like any other.
    _ensure_leji_ignore_or_refuse(str(root_abs), ignore_context)
    if present:
        return "unchanged"
    pre.append(
        {
            "matcher": "AskUserQuestion",
            "hooks": [{"type": "command", "command": f'node "$CLAUDE_PROJECT_DIR/{script_rel}"'}],
        }
    )
    _write_file_atomic(
        root_abs,
        settings_abs,
        settings_rel,
        json.dumps(settings, indent=2, ensure_ascii=False) + "\n",
    )
    return "installed"


@dataclass
class GuardOfferOptions:
    """Options for :func:`offer_approval_guard`: the consent-gated install offer,
    made only when the resolved launch host is Claude Code (the host whose prompt
    pattern the guard counters)."""

    root: str
    root_path: str
    detected: list[DetectedHost]
    interactive: bool
    agent: str | None = None
    io: HandoffIO | None = None
    #: The invocation's notice state for the self-managed ``.leji/.gitignore``, passed
    #: through to the install this offer nests.
    ignore_context: LejiIgnoreContext | None = None


def offer_approval_guard(opts: GuardOfferOptions) -> None:
    """Offer the onboarding approval guard for a Claude Code handoff. Silent when
    non-interactive or the host is not Claude Code; says so when already installed
    (a silent skip is indistinguishable from broken)."""
    if not opts.interactive:
        return
    host_id: str | None = None
    if opts.agent:
        host_id = resolve_host_id(opts.agent)
    else:
        hosts = _prompt_capable_hosts(opts.detected)
        if len(hosts) == 1:
            host_id = hosts[0].id
        elif len(hosts) > 1 and any(h.id == "claude-code" for h in hosts):
            host_id = "claude-code"
    if host_id != "claude-code":
        return
    io = opts.io or _default_handoff_io()
    answer = io.read_line(
        "Add the temporary onboarding guard for Claude Code, in this repository only? "
        "It has the agent print its proposal before asking for approval. Writes two "
        "project-local files (a hook entry in this repo’s .claude/settings.json, "
        "a script in the gitignored .leji/work/ workspace); nothing outside this repository "
        "is touched, and the finalize step removes both",
        "y/N",
    ).lower()
    # The guard writes two files here, so it takes a typed yes.
    if answer not in ("y", "yes"):
        return
    action = ensure_approval_guard(opts.root, opts.root_path, opts.ignore_context)
    print(
        "Onboarding guard added (this repository only: .claude/settings.json hook + "
        ".leji/work/hooks/approval-guard.mjs; removed at finalize)."
        if action == "installed"
        else "Onboarding guard already present in this repository; refreshed the script."
    )


# --- start (enter an existing layer) ---

# Outcome of `enter_layer`: an agent launched cleanly, fell back to the printed
# commands (nothing to launch), or the boot profile is missing/invalid.
StartOutcome = str  # "launched" | "fallback" | "boot-missing"


@dataclass
class StartOptions:
    """Options for :func:`enter_layer` (the `leji start` command)."""

    root: str
    manifest: Manifest
    detected: list[DetectedHost]
    # --agent: force a specific launchable host (claude-code/codex); empty/None detects.
    agent: str | None = None
    # A real TTY and not --yes; required to launch an interactive agent.
    interactive: bool = False
    # Extra arguments passed verbatim to the launched host binary, before the
    # prompt (from `leji start -- <flags>`, e.g. Claude Code's --chrome).
    host_args: list[str] | None = None
    io: HandoffIO | None = None
    # The host the caller already resolved, so the preflight report can name it before
    # the launch takes the terminal. Used only when ``host_resolved`` is True;
    # otherwise :func:`enter_layer` resolves one itself, as before. A None ``host``
    # with ``host_resolved`` True is an explicit "no host", which falls back to the
    # printed commands.
    host: StartHost | None = None
    host_resolved: bool = False


def boot_profile_ready(root: str, manifest: Manifest) -> bool:
    """Whether the manifest's boot profile is a safe relative path that actually
    exists: the one condition `leji start` refuses to run under, checked before
    anything is reported or launched."""
    boot_rel = manifest["bootProfilePath"]
    return bool(_REL_PATH_RE.match(boot_rel)) and os.path.isfile(
        rooted(os.path.abspath(root), boot_rel)
    )


def resolve_start_host(
    detected: list[DetectedHost],
    agent: str | None = None,
    interactive: bool = False,
    io: HandoffIO | None = None,
) -> StartHost | None:
    """Which host `leji start` targets: ``--agent`` forces one, a single detected
    prompt-capable host is it, and several ask (interactive only). Split out of
    :func:`enter_layer` so the preflight can report on the host this run has actually
    selected. Raises on an unknown or non-launchable ``--agent``, as before."""
    if agent:
        return _exported(_assert_agent_host(agent))
    hosts = _prompt_capable_hosts(detected)
    if len(hosts) == 1:
        return _exported(hosts[0])
    if len(hosts) > 1 and interactive:
        return _exported(_pick_from_multiple(hosts, io or _default_handoff_io()))
    return None


def start_hosts(detected: list[DetectedHost]) -> list[StartHost]:
    """The detected hosts `leji start` could launch, ranked: what the preflight names
    when several are present and none was picked."""
    return [h for h in (_exported(p) for p in _prompt_capable_hosts(detected)) if h is not None]


def _boot_prompt(boot_rel: str) -> str:
    """The prompt `leji start` hands the agent: point it at the boot profile."""
    return f"Read ./{boot_rel}, follow it, and tell me when you're ready."


def enter_layer(opts: StartOptions) -> StartOutcome:
    """`leji start`: boot a coding agent into an existing layer, pointed at the boot
    profile. One host launches directly; several prompt; --agent forces a launchable
    host. Launches from the layer root so the relative boot path resolves. Returns
    'launched' on a clean run, 'fallback' when nothing launches (no host, non-interactive,
    or launch failed), or 'boot-missing' when the boot path is unsafe or absent. Raises on
    an unknown/non-launchable --agent (usage error → exit 2)."""
    root = os.path.abspath(opts.root)
    if not boot_profile_ready(root, opts.manifest):
        return "boot-missing"
    io = opts.io or _default_handoff_io()
    prompt_arg = _boot_prompt(opts.manifest["bootProfilePath"])

    # A caller that already resolved the host (the preflight names it before the
    # launch) passes it in; otherwise it is resolved here, as before.
    if opts.host_resolved:
        host = _internal(opts.host)
    else:
        host = _internal(resolve_start_host(opts.detected, opts.agent, opts.interactive, io))

    if host is None or not opts.interactive:
        return "fallback"
    return "launched" if _launch_host(host, prompt_arg, io, root, opts.host_args) else "fallback"


def entering_via_boot(manifest: Manifest, host_args: list[str] | None = None) -> str:
    """Printed when `leji start` launches nothing (no agent, non-interactive, or a
    failed launch): the copy-paste commands to enter the layer via the boot
    profile."""
    prompt_arg = _boot_prompt(manifest["bootProfilePath"])
    # Host flags the user asked for (leji start -- <flags>) stay in the printed
    # commands, so the copy-paste path launches what the direct path would have.
    return "\n".join(
        [
            "",
            "No coding agent was launched. To enter this context layer, run one of:",
            "",
            f"   {_host_command('claude', prompt_arg, host_args)}",
            f"   {_host_command('codex', prompt_arg, host_args)}",
            "",
            "Each points the agent at the boot profile, which loads the team context before any work.",
        ]
    )
