"""A path a layer authors is appended under the root as text, never joined: a drive, a
leading separator or a UNC prefix in it cannot replace the root, as it can in a ``Path``
or ``os.path.join`` join. One test per caller class feeds an anchored authored
value through the function or command that reads it, and asserts that no call names the
anchored location and that the site gives the verdict the same names get when they are
spelled relative to the root. Two values each: an existing sentinel outside the root,
and an existing file inside it, both spelled absolutely.

The anchor is the host's: on POSIX the leading separator, which a pathlib join also lets
replace the root; on Windows also the drive, with either separator, and the rooted
spelling. A value the schema refuses is fed straight to the reader.

The classes mirror the join sweep; the source audit at the end keeps the sweep closed.
"""

from __future__ import annotations

import ast
import json
import os
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path, PureWindowsPath
from typing import Any

import pytest
from helpers.copytree import copy_tree
from helpers.pathlib_accessor import route_pathlib_through_os

import leji
from leji import conformance, fsx
from leji.changelog import seed_changelog_if_missing
from leji.export_cmd import build_viewer
from leji.fsx import walk_md
from leji.gitutil import git_show_head
from leji.indexgen import write_index
from leji.init_cmd import add_agent, boot_profile_ready
from leji.layer import entry_standing
from leji.layout import role_abs
from leji.manifest import ManifestLoad, load_manifest
from leji.mounts import _submodule_candidates, normalize_source
from leji.serve_cmd import serve_viewer
from leji.validate import _check_boot_profile
from leji.viewer_cmd import _servable_profile_set, generate_viewer
from leji.writeplan import PlannedWrite, build_write_plan

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURES = REPO_ROOT / "fixtures"
WINDOWS = sys.platform == "win32"


def _rooted_text(root: str, rel: str, sep: str) -> str:
    """The text append, looked up by name so a build without it fails the tests that
    use it rather than every test here."""
    append: Callable[[str, str, str], str] = fsx.rooted_text  # type: ignore[attr-defined]
    return append(root, rel, sep)


#: Fixed identity and no machine configuration, so the git repositories these make are
#: the same on every host.
GIT_ENV = {
    "GIT_AUTHOR_NAME": "Leji Fixtures",
    "GIT_AUTHOR_EMAIL": "fixtures@leji.org",
    "GIT_COMMITTER_NAME": "Leji Fixtures",
    "GIT_COMMITTER_EMAIL": "fixtures@leji.org",
    "GIT_CONFIG_NOSYSTEM": "1",
}


class _Calls:
    """Every path the filesystem entry points are handed while a driver runs."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.paths: list[str] = []
        self.on = False
        for name in ("lstat", "stat", "open", "listdir", "scandir", "readlink"):
            monkeypatch.setattr(os, name, self._wrap(getattr(os, name)))
        monkeypatch.setattr(os.path, "realpath", self._wrap(os.path.realpath))
        route_pathlib_through_os(monkeypatch)

    def _wrap(self, original: Callable[..., Any]) -> Callable[..., Any]:
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            if self.on and args and isinstance(args[0], (str, os.PathLike)):
                p = os.fspath(args[0])
                if isinstance(p, str):
                    self.paths.append(p)
            return original(*args, **kwargs)

        return wrapper

    def run(self, driver: Callable[[], object]) -> object:
        self.paths.clear()
        self.on = True
        try:
            return driver()
        except Exception as e:  # noqa: BLE001 - a raise is an answer, compared like any
            return ("raised", type(e).__name__, str(e))
        finally:
            self.on = False

    def canary(self, directory: Path) -> None:
        """Each pathlib call below, made once on a known path, must be recorded: a call
        that reached the filesystem some other way would pass the drivers unseen."""
        directory.mkdir(parents=True)
        known = directory / "known.md"
        known.write_text("# Known\n", encoding="utf-8")
        probes: dict[str, tuple[Callable[[], object], Path]] = {
            "Path.stat": (known.stat, known),
            "Path.lstat": (known.lstat, known),
            "Path.iterdir": (lambda: list(directory.iterdir()), directory),
            "Path.resolve": (known.resolve, known),
        }
        missed: list[str] = []
        for name, (probe, at) in probes.items():
            self.run(probe)
            if str(at) not in self.paths:
                missed.append(name)
        self.paths.clear()
        assert missed == [], f"the recorder does not see: {missed}"


def _under(p: str, directory: str) -> bool:
    a = os.path.normcase(os.path.normpath(p))
    b = os.path.normcase(os.path.normpath(directory))
    return a == b or a.startswith(b.rstrip(os.sep) + os.sep)


def _anchored(p: Path) -> list[str]:
    """The host's anchored spellings of an absolute path."""
    if not WINDOWS:
        return [str(p)]
    text = str(p)
    return [text, text.replace("\\", "/"), text[2:]]


def _relative(value: str) -> str:
    """``value``'s names spelled relative to the root: where text appending puts it."""
    return "/".join(n for n in value.replace("\\", "/").split("/") if n)


def _normalized(answer: object, root: Path, value: str) -> str:
    """An answer with the appended location and the value replaced by placeholders, so
    the answer for the anchored value and for its relative spelling compare."""
    text = repr(answer)
    rel = _relative(value)
    for spelled in (_rooted_text(str(root), rel, os.sep), _rooted_text(str(root), rel, "/")):
        text = text.replace(spelled, "<loc>")
    return text.replace(value, "<v>").replace(rel, "<v>")


def _layer(tmp_path: Path, name: str = "repo") -> Path:
    dest = tmp_path / name
    copy_tree(FIXTURES / "valid-minimal-core", dest)
    return Path(os.path.realpath(dest))


def _manifest(root: Path) -> dict[str, Any]:
    loaded = load_manifest(str(root)).manifest
    assert loaded is not None
    return json.loads(json.dumps(loaded))


def _sentinels(tmp_path: Path, root: Path, directory: bool = False) -> tuple[Path, Path]:
    """An existing sentinel outside the root and one inside it, files or directories."""
    outside = Path(os.path.realpath(tmp_path)) / "outside"
    inside = root / "probe-sentinel"
    for base in (outside, inside):
        base.mkdir(parents=True, exist_ok=True)
        (base / "sentinel.md").write_text("# Sentinel\n", encoding="utf-8")
    if directory:
        return outside, inside
    return outside / "sentinel.md", inside / "sentinel.md"


def _drive(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    fresh: Callable[[Path], Path],
    driver: Callable[[Path, str], object],
    directory: bool = False,
    read_back: Callable[[Path], object] | None = None,
) -> None:
    """Feed each anchored spelling of both sentinels through ``driver``, each in a fresh
    layer, and on POSIX its relative spelling in a twin, and compare. ``read_back`` runs
    after the driver with the recorder off, and its answer is compared with the driver's."""
    calls = _Calls(monkeypatch)
    calls.canary(Path(os.path.realpath(tmp_path)) / "canary")
    for which in ("outside", "inside"):
        for n in range(len(_anchored(tmp_path))):
            run_dir = tmp_path / f"{which}-{n}"
            root = fresh(run_dir)
            out, inn = _sentinels(run_dir, root, directory)
            anchor = out if which == "outside" else inn
            value = _anchored(anchor)[n]
            answer = calls.run(lambda r=root, v=value: driver(r, v))
            if read_back is not None:
                answer = (answer, read_back(root))
            named = [p for p in calls.paths if _under(p, str(anchor))]
            assert named == [], f"{which} {value}: a call names the anchored location: {named}"
            sentinel = anchor / "sentinel.md" if directory else anchor
            assert sentinel.read_text(encoding="utf-8") == "# Sentinel\n", f"{value}: untouched"
            if WINDOWS:
                # A drive name appended under the root is a name Win32 refuses, so the
                # relative spelling is no twin there; that no call names the anchored
                # location is what this host proves.
                continue
            twin_dir = tmp_path / f"{which}-{n}-twin"
            twin_root = fresh(twin_dir)
            _sentinels(twin_dir, twin_root, directory)
            rel = _relative(value)
            twin = calls.run(lambda r=twin_root, v=rel: driver(r, v))
            if read_back is not None:
                twin = (twin, read_back(twin_root))
            assert _normalized(answer, root, value) == _normalized(twin, twin_root, rel), (
                f"{which} {value}: the verdict a relative name under the root gets"
            )


def test_drive_path_layer(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _drive(monkeypatch, tmp_path, _layer, lambda root, v: entry_standing(str(root), v))


def test_drive_path_validate(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def driver(root: Path, v: str) -> object:
        findings: list[Any] = []
        _check_boot_profile(str(root), {**_manifest(root), "bootProfilePath": v}, findings)
        return [(f.rule, f.message) for f in findings]

    _drive(monkeypatch, tmp_path, _layer, driver)


def _with_machine(root: Path, **machine: str) -> dict[str, Any]:
    m = _manifest(root)
    m["machine"] = {**(m.get("machine") or {}), **machine}
    return m


def test_drive_path_indexgen(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def driver(root: Path, v: str) -> object:
        result = write_index(str(root), _with_machine(root, indexPath=v))
        return [(f.rule, f.message) for f in result.findings]

    _drive(monkeypatch, tmp_path, _layer, driver)


def test_drive_path_changelog(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def driver(root: Path, v: str) -> object:
        m = _with_machine(root, changelogPath=v)
        m["conformance"] = {**(m.get("conformance") or {}), "claimedLevel": "indexed"}
        return seed_changelog_if_missing(str(root), m)

    _drive(monkeypatch, tmp_path, _layer, driver)


def test_drive_path_conformance(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # The schema refuses an anchored changelogPath, so the manifest the report reads is
    # handed over directly: the item under test is the changelog join itself.
    def driver(root: Path, v: str) -> object:
        m = _with_machine(root, changelogPath=v)
        m["conformance"] = {**(m.get("conformance") or {}), "claimedLevel": "indexed"}
        monkeypatch.setattr(conformance, "load_manifest", lambda _r: ManifestLoad(m, []))
        items = conformance.conformance_report(str(root)).items
        return [(i.status, i.detail) for i in items if i.id == "changelog"]

    _drive(monkeypatch, tmp_path, _layer, driver)


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-c", "commit.gpgsign=false", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        env={**os.environ, **GIT_ENV, "GIT_CONFIG_GLOBAL": os.devnull},
    )


def _committed_layer(run_dir: Path) -> Path:
    root = _layer(run_dir)
    _sentinels(run_dir, root)
    _git(root, "init", "-q", "-b", "main", ".")
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "-m", "layer")
    return root


def test_drive_path_gitutil(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _drive(monkeypatch, tmp_path, _committed_layer, lambda root, v: git_show_head(str(root), v))


def test_drive_path_fsx(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _drive(monkeypatch, tmp_path, _layer, lambda root, v: walk_md(str(root), v), directory=True)


def test_drive_path_export(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def driver(root: Path, v: str) -> object:
        result = build_viewer(str(root), {**_manifest(root), "rootPath": v})
        exported = root / ".leji" / "dist"
        carried = (
            sorted(str(p.relative_to(exported)) for p in exported.rglob("sentinel.md"))
            if exported.is_dir()
            else []
        )
        return ([(f.rule, f.message) for f in result.findings], carried)

    _drive(monkeypatch, tmp_path, _layer, driver, directory=True)


def test_drive_path_serve(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def driver(root: Path, v: str) -> object:
        server = serve_viewer(str(root), 0, root_rel=v)
        server.server_close()
        return "served"

    _drive(monkeypatch, tmp_path, _layer, driver, directory=True)


def test_drive_path_viewer(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def driver(root: Path, v: str) -> object:
        m = _manifest(root)
        m["viewer"] = {**(m.get("viewer") or {}), "pins": [v]}
        result = generate_viewer(str(root), m)
        return [(f.rule, f.message) for f in result.findings if "pin" in f.rule]

    _drive(monkeypatch, tmp_path, _layer, driver)


def test_drive_path_init_adopt_and_agent(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # The manifest schema refuses a path with a leading separator or a backslash, though not
    # `C:/x`, and the command checks its edited manifest against it before it writes. The
    # item under test is the path join, so that check is set aside.
    monkeypatch.setattr("leji.init_cmd.check_agent_binding", lambda *_: None)

    def driver(root: Path, v: str) -> object:
        return add_agent(str(root), _with_machine(root, agentProfilesPath=v), None, "probe")

    # Where the profile was written is read back with the recorder off. The walk lists
    # every directory under the root, the inside sentinel included, and on the Pythons
    # whose rglob reaches `os.scandir` at call time the recorder would see it.
    def written(root: Path) -> object:
        return sorted(p.name for p in root.rglob("probe.md"))

    _drive(monkeypatch, tmp_path, _layer, driver, directory=True, read_back=written)
    if WINDOWS:
        # `_REL_PATH_RE` refuses a leading separator and a backslash, never `C:/x`.
        def ready(root: Path, v: str) -> object:
            return boot_profile_ready(str(root), {**_manifest(root), "bootProfilePath": v})

        _drive(monkeypatch, tmp_path / "ready", _layer, ready)


def test_drive_path_write_plan(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _drive(
        monkeypatch,
        tmp_path,
        _layer,
        lambda root, v: [e.status for e in build_write_plan(str(root), [PlannedWrite(v, "")])],
    )


_SOURCE = "https://github.com/acme/drive-path-probe"


def _mounting_layer(run_dir: Path) -> Path:
    """A layer whose two sentinel directories are git repositories, which is what a
    submodule match must name."""
    root = _layer(run_dir)
    for repository in _sentinels(run_dir, root, directory=True):
        _git(repository, "init", "-q", ".")
    return root


def test_drive_path_mounts(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    identity = normalize_source(_SOURCE)
    assert identity is not None

    def driver(root: Path, v: str) -> object:
        (root / ".gitmodules").write_text(
            f'[submodule "probe"]\n\tpath = {v}\n\turl = {_SOURCE}\n', encoding="utf-8"
        )
        return _submodule_candidates(str(root), identity)

    _drive(monkeypatch, tmp_path, _mounting_layer, driver, directory=True)


def test_drive_path_layout(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    def driver(root: Path, v: str) -> object:
        m = {**_manifest(root), "agents": {"probe": v}}
        return [p.rel_path for p in _servable_profile_set(str(root), m)]

    _drive(monkeypatch, tmp_path, _layer, driver)


#: The anchors a text append keeps under the root, each beside pathlib's own join, which
#: lets every one of them replace the root.
_ANCHORS = ["C:/x", "c:/x", "C:x", "D:/x", "D:x", "/x", "//srv/share/x", "\\\\srv\\share\\x"]


def test_drive_path_rooted_text_keeps_every_anchor_under_the_root() -> None:
    root = "C:\\root"
    for value in _ANCHORS:
        appended = PureWindowsPath(_rooted_text(root, value, "\\"))
        assert appended.drive == "C:" and appended.parts[:2] == ("C:\\", "root"), value
        assert len(appended.parts) > 2, f"{value}: something is appended"
        joined = PureWindowsPath(root) / value
        if value == "C:x":
            # The root's own drive, unrooted: pathlib drops the drive and keeps the name.
            assert joined == PureWindowsPath("C:\\root\\x"), f"{value}: pathlib drops the drive"
        else:
            assert joined.parts[:2] != ("C:\\", "root"), f"{value}: pathlib's join replaces it"
    from leji import layout

    constants = [getattr(layout, n) for n in dir(layout) if n.endswith("_REL") or n == "LEJI_DIR"]
    for rel in constants:
        assert role_abs("/r", rel) == os.path.join("/r", *rel.split("/")), rel


# --- the sweep ------------------------------------------------------------------
#
# Every join with a second operand in the package (`a / b`, `Path(a, b)`,
# `os.path.join(a, b)`, `posixpath.join(a, b)`, `.joinpath`) is classified: an authored
# operand goes through `rooted` (or `rooted_text`) and is counted per function in
# INCLUDED; every other join is listed in EXCLUDED with the reason it may join. A join in
# neither table fails, as does an included function with fewer appends than recorded.

_CONSTANT = "a constant name"
_LISTED = "a name a directory listing returned"
_DRAWN = "a name the writer draws itself"
_UNDER = "components of a path already formed under the root"
_ARGUMENT = "a command-line argument"
_MACHINE = "an environment value or machine-local configuration"
_GIT = "git's own configuration or output"
_REQUEST = "an HTTP request path the server has already contained"
_ASSET = "a package asset"
_ARITHMETIC = "arithmetic, not a join"
_LINK = "a markdown link target, joined as the other two SDKs join it, and the escape by the walk when spelled outside"
_MOUNT_TREE = (
    "a relative path inside a mounted tree, judged by `_contained_rel_path`; no root is joined"
)
_LEXICAL = "refused unless relative and lexically inside the root on the next line"
_CEILING_NAME = "one name of a ceiling entry from the environment, split so it holds no separator"
_GITFILE = (
    "the path a gitfile names, joined from its directory unnormalized, "
    "as the operating system and git resolve it"
)

#: (module, function): how many `rooted`/`rooted_text` appends the function holds,
#: each an authored operand appended under a root.
INCLUDED: dict[tuple[str, str], int] = {
    ("changelog.py", "compact_changelog"): 2,
    ("changelog.py", "seed_changelog_if_missing"): 1,
    ("conformance.py", "conformance_report"): 1,
    ("export_cmd.py", "build_viewer"): 2,
    ("fsx.py", "walk_md"): 1,
    ("gitutil.py", "git_show_head"): 1,
    ("indexgen.py", "_content_hash"): 1,
    ("indexgen.py", "_stored_index_bytes"): 1,
    ("indexgen.py", "check_index"): 2,
    ("indexgen.py", "write_index"): 1,
    ("init_cmd.py", "_archive_path"): 1,
    ("init_cmd.py", "_resolve_scaffold_path.free"): 1,
    ("init_cmd.py", "_is_default_profile_path"): 2,
    ("init_cmd.py", "_readable_file_stands"): 1,
    ("init_cmd.py", "add_agent"): 1,
    ("init_cmd.py", "adopt_layer"): 1,
    ("init_cmd.py", "boot_profile_ready"): 1,
    ("layer.py", "_collect_selectors"): 3,
    ("layer.py", "_read_bound_profile"): 1,
    ("layer.py", "_scan_frontmatter_artifacts"): 1,
    ("layer.py", "entry_standing"): 1,
    ("layer.py", "read_json_artifact"): 1,
    ("layer.py", "scan_categories"): 1,
    ("layer.py", "scan_decision_records"): 1,
    ("layout.py", "role_abs"): 1,
    ("mounts.py", "_join"): 1,
    ("serve_cmd.py", "serve_viewer"): 1,
    ("validate.py", "_check_actors"): 1,
    ("validate.py", "_check_agents_map"): 1,
    ("validate.py", "_check_boot_agents_default"): 1,
    ("validate.py", "_check_boot_profile"): 1,
    ("validate.py", "_check_categories"): 1,
    ("validate.py", "_check_declared_file"): 1,
    ("validate.py", "_check_legacy_leji_dir"): 1,
    ("validate.py", "_check_links"): 2,
    ("validate.py", "_check_vendor_adapters"): 1,
    ("validate.py", "content_findings"): 2,
    ("validate.py", "mount_surfacing_findings"): 1,
    ("validate.py", "validate_layer"): 2,
    ("viewer_cmd.py", "_assemble_sidebar"): 2,
    ("viewer_cmd.py", "_declares_inherits"): 1,
    ("viewer_cmd.py", "_doc_title"): 1,
    ("viewer_cmd.py", "_resolve_viewer_rel"): 3,
    ("viewer_cmd.py", "_sidebar_label"): 1,
    ("viewer_cmd.py", "generate_viewer"): 1,
    ("viewer_cmd.py", "_route_walk"): 1,
    ("writeplan.py", "build_write_plan"): 1,
}

#: (module, function, the join as written): the reason its operand may be joined.
EXCLUDED: dict[tuple[str, str, str], str] = {
    ("badge.py", "_check_out", "os.path.join(root_abs, *rel.split('/'))"): _ARGUMENT,
    ("detect.py", "_on_path_factory.has_binary", "Path(d) / (bin_name + ext)"): _MACHINE,
    ("detect.py", "detect_hosts", "root_path / f"): _CONSTANT,
    ("detect.py", "detect_hosts", "home / d"): _MACHINE,
    ("ecosystem.py", "_verify", "os.path.join(root_abs, name)"): _CONSTANT,
    ("export_cmd.py", "_clearable_export", "out_abs / 'index.html'"): _CONSTANT,
    ("export_cmd.py", "build_viewer", "os.path.join(root_abs, out_rel)"): _ARGUMENT,
    ("export_cmd.py", "build_viewer", "root_abs / requested[len(received) + 1:]"): _UNDER,
    ("export_cmd.py", "build_viewer", "out_abs / 'content'"): _CONSTANT,
    ("export_cmd.py", "build_viewer.walk_content", "Path(src_dir) / entry.name"): _LISTED,
    ("export_cmd.py", "build_viewer.open_carried", "content_abs / child_rel"): _LISTED,
    ("export_cmd.py", "build_viewer", "out_content / item.rel"): _LISTED,
    ("export_cmd.py", "build_viewer.copy_chrome_tree", "Path(dir_loc) / entry.name"): _LISTED,
    ("export_cmd.py", "build_viewer.copy_chrome_tree", "dest_abs / entry.name"): _LISTED,
    ("export_cmd.py", "build_viewer.copy_named", "Path(viewer_loc) / name"): _CONSTANT,
    ("export_cmd.py", "build_viewer", "out_content / '_sidebar.md'"): _CONSTANT,
    ("export_cmd.py", "build_viewer", "out_content / '_manifest.md'"): _CONSTANT,
    ("export_cmd.py", "build_viewer", "out_content / ROUTES_REL"): _CONSTANT,
    ("export_cmd.py", "build_viewer", "out_content / NOT_FOUND_REL"): _CONSTANT,
    ("export_cmd.py", "build_viewer", "out_content / DECISIONS_REL"): _CONSTANT,
    ("export_cmd.py", "build_viewer", "Path(viewer_loc) / 'assets'"): _CONSTANT,
    ("export_cmd.py", "build_viewer", "out_abs / 'assets'"): _CONSTANT,
    ("export_cmd.py", "build_viewer", "out_abs / 'index.html'"): _CONSTANT,
    ("fsx.py", "_canonical_case", "os.path.join(current, _real_name(current, segment))"): _LISTED,
    ("fsx.py", "resolved_path_under", "os.path.join(ancestor, *names)"): _UNDER,
    ("fsx.py", "walk_md", "os.path.join(directory, name)"): _LISTED,
    ("fsx.py", "walk_md", "Path(abs_path, *below, name)"): _LISTED,
    (
        "fsx.py",
        "write_file_atomic_guarded",
        "os.path.join(dir_abs, os.path.basename(sibling))",
    ): _UNDER,
    (
        "fsx.py",
        "write_file_atomic_guarded.draw",
        "os.path.join(dir_abs, '.' + secrets.token_hex(5)[:9])",
    ): _DRAWN,
    ("gitutil.py", "_resolved_ceiling", "os.path.join(directory, name)"): _CEILING_NAME,
    ("gitutil.py", "_repository_evidence", "os.path.join(directory, '.git')"): _CONSTANT,
    (
        "gitutil.py",
        "_repository_evidence",
        "os.path.join(directory, line[len('gitdir: '):])",
    ): _GITFILE,
    ("init_cmd.py", "_safe_target", "root / rel"): _LEXICAL,
    ("init_cmd.py", "_read_template", "templates_dir() / name"): _ASSET,
    ("init_cmd.py", "_verified_vendor_files", "Path(root_real) / rel"): _CONSTANT,
    (
        "init_cmd.py",
        "_write_manifest_exclusive",
        "os.path.join(root_real, os.path.relpath(abs_path, root_abs))",
    ): _UNDER,
    ("init_cmd.py", "_ensure_leji_gitignored", "Path(root_real) / '.gitignore'"): _CONSTANT,
    ("init_cmd.py", "_git_hooks_dir", "root_abs / hooks"): _GIT,
    ("init_cmd.py", "_husky_shape", "root_abs / hooks_path"): _GIT,
    ("init_cmd.py", "_git_dirs.absolute", "root_abs / p"): _GIT,
    (
        "init_cmd.py",
        "hook_status",
        "root_abs / hooks_dir.relative_to(os.path.abspath(root))",
    ): _GIT,
    ("init_cmd.py", "hook_status", "hooks_dir.parent / 'pre-commit'"): _CONSTANT,
    ("init_cmd.py", "hook_status", "hooks_dir / 'pre-commit'"): _CONSTANT,
    (
        "init_cmd.py",
        "ensure_local_hook",
        "root_abs / hooks_dir.relative_to(os.path.abspath(root))",
    ): _GIT,
    ("init_cmd.py", "ensure_local_hook", "hooks_dir.parent / 'pre-commit'"): _CONSTANT,
    ("init_cmd.py", "ensure_local_hook", "hooks_dir / 'pre-commit'"): _CONSTANT,
    ("init_cmd.py", "ensure_local_hook", "Path(guard_root_abs) / rel"): _UNDER,
    ("init_cmd.py", "_missing_below", "os.path.join(folder, name)"): _UNDER,
    ("init_cmd.py", "_refused_as_written", "os.path.join(root_real, *names[:i + 1])"): _UNDER,
    ("init_cmd.py", "_assert_index_apart.document", "os.path.join(root_real, '')"): _CONSTANT,
    ("init_cmd.py", "_handed_text", "Path(root_real) / target.relative_to(root_abs)"): _UNDER,
    ("init_cmd.py", "_runs_own_checks", "hook_abs.parent / '_' / 'pre-commit'"): _CONSTANT,
    ("init_cmd.py", "_runs_own_checks", "hook_abs.parent / '_'"): _CONSTANT,
    ("init_cmd.py", "ensure_ci_workflow.whole_file", "Path(root_real) / rel"): _CONSTANT,
    ("init_cmd.py", "ensure_ci_workflow", "Path(root_real) / GITLAB_CI_PATH"): _CONSTANT,
    ("init_cmd.py", "add_agent", "Path(root_real) / 'leji.json'"): _CONSTANT,
    ("init_cmd.py", "assert_manifest_utf8", "Path(root_real) / 'leji.json'"): _CONSTANT,
    ("init_cmd.py", "init_layer", "root / 'leji.json'"): _CONSTANT,
    ("init_cmd.py", "init_layer", "root / PORTABLE_ADAPTER"): _CONSTANT,
    ("init_cmd.py", "init_layer", "root / rel"): _CONSTANT,
    ("init_cmd.py", "adopt_layer", "root / 'leji.json'"): _CONSTANT,
    ("init_cmd.py", "adopt_layer", "root / PORTABLE_ADAPTER"): _CONSTANT,
    ("init_cmd.py", "_capture_run", "opts.timeout_ms / 1000"): _ARITHMETIC,
    (
        "init_cmd.py",
        "ensure_approval_guard",
        "Path(guard_root(str(root_abs))) / script_rel",
    ): _CONSTANT,
    (
        "init_cmd.py",
        "ensure_approval_guard",
        "Path(guard_root(str(root_abs))) / settings_rel",
    ): _CONSTANT,
    ("links.py", "resolve_link_target", "os.path.join(layer_root_abs, f'.{cleaned}')"): _LINK,
    (
        "links.py",
        "resolve_link_target",
        "os.path.join(root_abs, posixpath.dirname(from_rel_path), cleaned)",
    ): _LINK,
    ("links.py", "_target_resolves", "abs_path / 'README.md'"): _CONSTANT,
    ("localcli.py", "_resolve", "os.path.join(root_abs, MANIFEST_FILENAME)"): _CONSTANT,
    ("localcli.py", "_declared_manager", "os.path.join(root_abs, name)"): _CONSTANT,
    ("localcli.py", "_project_environment", "os.path.join(root_abs, declared)"): _MACHINE,
    ("localcli.py", "_project_environment", "os.path.join(root_abs, '.venv')"): _CONSTANT,
    (
        "localcli.py",
        "_site_packages_dirs",
        "os.path.join(env_dir, 'Lib', 'site-packages')",
    ): _CONSTANT,
    ("localcli.py", "_site_packages_dirs", "os.path.join(env_dir, 'lib')"): _CONSTANT,
    ("localcli.py", "_site_packages_dirs", "os.path.join(lib, n, 'site-packages')"): _LISTED,
    ("localcli.py", "_installed_version", "os.path.join(site, name)"): _LISTED,
    ("localcli.py", "_installed_version", "os.path.join(candidate, 'METADATA')"): _CONSTANT,
    ("localcli.py", "_installed_console_script", "Path(env_dir) / parts[0] / parts[1]"): _CONSTANT,
    ("localcli.py", "_installed_console_script", "Path(env_dir) / parts[0]"): _CONSTANT,
    ("manifest.py", "linked_manifest_refusal", "os.path.join(root, MANIFEST_FILENAME)"): _CONSTANT,
    ("manifest.py", "linked_manifest_refusal", "os.path.join(root, LEJI_DIR)"): _CONSTANT,
    ("manifest.py", "load_manifest", "root_abs / MANIFEST_FILENAME"): _CONSTANT,
    (
        "mounts.py",
        "_establish_mounts_dir",
        "os.path.join(root_real, os.path.relpath(dir_abs, root))",
    ): _UNDER,
    (
        "mounts.py",
        "_projected_link_refusal",
        "posixpath.join(posixpath.dirname(rel), link_target)",
    ): _MOUNT_TREE,
    ("schemas.py", "_assets_dir", "files('leji').joinpath('_assets')"): _ASSET,
    ("schemas.py", "schemas_dir", "_assets_dir() / 'schemas'"): _ASSET,
    ("schemas.py", "templates_dir", "_assets_dir() / 'templates'"): _ASSET,
    ("schemas.py", "get_validator", "schemas_dir() / f'{name}.schema.json'"): _ASSET,
    ("schemas.py", "load_cli_spec", "_assets_dir() / 'cli.json'"): _ASSET,
    (
        "serve_cmd.py",
        "_SafeViewerHandler._serve_from",
        "os.path.join(mount_root, 'index.html')",
    ): _CONSTANT,
    ("serve_cmd.py", "_SafeViewerHandler._serve_from", "os.path.join(mount_root, norm)"): _REQUEST,
    (
        "serve_cmd.py",
        "_SafeViewerHandler._serve_from",
        "os.path.join(real, 'index.html')",
    ): _CONSTANT,
    (
        "serve_cmd.py",
        "_SafeViewerHandler._serve_overview",
        "os.path.join(self.content_abs, OVERVIEW_REL)",
    ): _CONSTANT,
    ("update_pin.py", "update_pin_run", "Path(root_real) / MANIFEST_FILENAME"): _CONSTANT,
    ("validate.py", "_check_legacy_leji_dir", "rooted(root, base) / '.leji'"): _CONSTANT,
    ("validate.py", "_check_legacy_leji_dir", "Path(root, '.leji')"): _CONSTANT,
    (
        "validate.py",
        "mount_projection_dir",
        "Path(guard_root(root)) / '.leji' / 'mounts' / 'cache' / key / 'projection'",
    ): _CONSTANT,
    (
        "validate.py",
        "mount_projection_dir",
        "Path(guard_root(root)) / '.leji' / 'mounts' / 'cache' / key",
    ): _CONSTANT,
    (
        "validate.py",
        "mount_projection_dir",
        "Path(guard_root(root)) / '.leji' / 'mounts' / 'cache'",
    ): _CONSTANT,
    (
        "validate.py",
        "mount_projection_dir",
        "Path(guard_root(root)) / '.leji' / 'mounts'",
    ): _CONSTANT,
    ("validate.py", "mount_projection_dir", "Path(guard_root(root)) / '.leji'"): _CONSTANT,
    ("validate.py", "mount_projection_dir", "projection / 'complete'"): _CONSTANT,
    ("viewer_cmd.py", "_parse_accent_color", "channel(3) / 255"): _ARITHMETIC,
    ("viewer_cmd.py", "_relative_luminance.linear", "c / 255"): _ARITHMETIC,
    ("viewer_cmd.py", "_relative_luminance.linear", "s / 12.92"): _ARITHMETIC,
    ("viewer_cmd.py", "_relative_luminance.linear", "(s + 0.055) / 1.055"): _ARITHMETIC,
    ("viewer_cmd.py", "_contrast_ratio", "(max(a, b) + 0.05) / (min(a, b) + 0.05)"): _ARITHMETIC,
    ("viewer_cmd.py", "_route_walk.walk", "os.path.join(directory, entry.name)"): _LISTED,
    ("viewer_cmd.py", "_route_walk.walk", "os.path.join(root_real, entry.name)"): _LISTED,
    ("viewer_cmd.py", "_stands_in_profile_set", "os.path.join(directory, entry.name)"): _LISTED,
    ("viewer_cmd.py", "_build_index_html", "templates_dir() / 'viewer' / 'index.html'"): _ASSET,
    ("viewer_cmd.py", "_build_index_html", "templates_dir() / 'viewer'"): _ASSET,
    ("viewer_cmd.py", "generate_viewer.write_viewer_file", "Path(resolved_root) / rel"): _CONSTANT,
    ("viewer_cmd.py", "generate_viewer", "templates_dir() / 'viewer' / 'assets'"): _ASSET,
    ("viewer_cmd.py", "generate_viewer", "templates_dir() / 'viewer'"): _ASSET,
}


def _joins(tree: ast.AST) -> list[tuple[str, str, str]]:
    """Every join the predicate matches, and every append, as (function, kind, text)."""
    found: list[tuple[str, str, str]] = []
    stack: list[str] = []

    def visit(node: ast.AST) -> None:
        named = isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        if named:
            stack.append(node.name)  # type: ignore[attr-defined]
        where = ".".join(stack) or "<module>"
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            found.append((where, "join", ast.unparse(node)))
        elif isinstance(node, ast.Call):
            func = ast.unparse(node.func)
            if func in ("rooted", "rooted_text"):
                found.append((where, "append", ast.unparse(node)))
            elif (
                func in ("os.path.join", "posixpath.join", "Path", "PurePosixPath")
                and (len(node.args) >= 2 or any(isinstance(a, ast.Starred) for a in node.args))
                or isinstance(node.func, ast.Attribute)
                and node.func.attr == "joinpath"
            ):
                found.append((where, "join", ast.unparse(node)))
        for child in ast.iter_child_nodes(node):
            visit(child)
        if named:
            stack.pop()

    visit(tree)
    return found


def test_drive_path_sweep_source_audit() -> None:
    src = Path(leji.__file__).parent
    unclassified: list[str] = []
    appends: dict[tuple[str, str], int] = {}
    seen_excluded: set[tuple[str, str, str]] = set()
    for module in sorted(src.glob("*.py")):
        for where, kind, text in _joins(ast.parse(module.read_text(encoding="utf-8"))):
            if kind == "append":
                key = (module.name, where)
                appends[key] = appends.get(key, 0) + 1
                continue
            entry = (module.name, where, text)
            if entry in EXCLUDED:
                seen_excluded.add(entry)
            else:
                unclassified.append(f"{module.name} {where}: {text}")
    assert unclassified == [], (
        "joins in neither table: append an authored operand with `rooted`, or list the "
        "join in EXCLUDED with its reason:\n" + "\n".join(unclassified)
    )
    short = [
        f"{m} {f}: {n} recorded, {appends.get((m, f), 0)} found"
        for (m, f), n in INCLUDED.items()
        if appends.get((m, f), 0) < n
    ]
    assert short == [], "an included site no longer appends:\n" + "\n".join(short)
    stale = sorted(f"{m} {f}: {t}" for (m, f, t) in EXCLUDED if (m, f, t) not in seen_excluded)
    assert stale == [], "EXCLUDED entries that match no join (delete them):\n" + "\n".join(stale)
