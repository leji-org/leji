"""Every read the mounts commands make under ``.leji/mounts`` (the managed store, a cache
entry's projection and sidecar, the completion marker) resolves its path by the
containment walk from the layer root, and acts on the location the walk returns. Each
site is driven here under a root reached through a link, with a link in the repository
that climbs out of it, enters ``outside/``, steps back and names the moved original. Each
case runs twice, with ``outside/`` present and with it removed, and the outcome is the
same both times: the one the site gives a store, an entry or a marker that is not there.

A link at ``.leji`` is committed. A link at or below ``.leji/mounts`` is left untracked,
as it stands in a working tree or an unpacked archive.

Mirrors packages/sdk/test/mounts-walk.test.ts.
"""

from __future__ import annotations

import ast
import builtins
import hashlib
import io
import json
import os
import shutil
import stat
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from helpers.copytree import copy_tree
from helpers.pathlib_accessor import route_pathlib_through_os

import leji
from leji import mounts as mounts_module
from leji.fsx import guard_root
from leji.manifest import Manifest, load_manifest
from leji.mounts import (
    MountDecl,
    cache_key_for,
    federation_enforcement,
    hydrate_mounts,
    locate_mount,
    mount_status,
    normalize_source,
    object_source_candidates,
    pin_ref_for,
    select_comparison,
    verify_projection,
    witness_ref_for,
)
from leji.validate import mount_projection_dir, validate_layer

REPO_ROOT = Path(__file__).resolve().parents[3]
HOST_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "core-context"
SIBLING_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "product-context"
SRC_DIR = Path(leji.__file__).parent

WINDOWS = sys.platform == "win32"
POSIX_ONLY = pytest.mark.skipif(WINDOWS, reason="POSIX only: the links here are POSIX links")
AS_ROOT = pytest.mark.skipif(
    not WINDOWS and os.geteuid() == 0,
    reason="running as root: a directory closed to listing is still listed",
)

NAME = "acme-product-context"
SOURCE = "https://github.com/acme/product-context"
_IDENTITY = normalize_source(SOURCE)
assert _IDENTITY is not None
IDENTITY: str = _IDENTITY
WITNESS = "refs/heads/main"
STORE_HASH = hashlib.sha256(IDENTITY.encode("utf-8")).hexdigest()

NO_SOURCE = "no reachable object store holds the pin (declare a hint, or pass --fetch)"
NOT_HYDRATED = (
    f'mount "{NAME}" is required by --federation=available but is not hydrated; '
    "run `leji mounts hydrate`"
)
NOT_VERIFIED = (
    "projection present but not verified: it does not match its pin, "
    "or verification prerequisites are unavailable"
)


def git(cwd: Path, *args: str) -> str:
    env = dict(os.environ)
    env.pop("GIT_DIR", None)
    env.update(
        GIT_AUTHOR_NAME="Leji Fixtures",
        GIT_AUTHOR_EMAIL="fixtures@leji.org",
        GIT_COMMITTER_NAME="Leji Fixtures",
        GIT_COMMITTER_EMAIL="fixtures@leji.org",
        GIT_CONFIG_NOSYSTEM="1",
    )
    return subprocess.run(
        ["git", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", *args],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def put(directory: Path, rel: str, body: str) -> None:
    p = directory.joinpath(*rel.split("/"))
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(body, encoding="utf-8")


def manifest_of(root: str | Path) -> Manifest:
    manifest = load_manifest(str(root)).manifest
    assert manifest is not None, "the fixture has a manifest"
    return manifest


def settle(f: Callable[[], object]) -> object:
    """The value, or the error kind it raised."""
    try:
        return f()
    except FileNotFoundError:
        return ("raised", "ENOENT")
    except OSError as e:
        return ("raised", repr(e))


# --- the fixture ----------------------------------------------------------------


@dataclass
class Template:
    directory: Path
    pin: str
    key: str


@pytest.fixture(scope="module")
def template(tmp_path_factory: pytest.TempPathFactory) -> Template:
    """The sibling repository and the hydrated host, built once and copied for each case:
    the sibling's one commit, the host's mount pinned to it with a hint naming it, the
    mount hydrated through the SDK, and a managed store built with plain git, as the
    parity harness builds one. The sibling also pins a directory ``sub/`` holding ``x``,
    a file ``f`` beside it and a link ``l`` to ``f``."""
    directory = Path(os.path.realpath(tmp_path_factory.mktemp("mounts-walk-template")))
    sibling = directory / "sibling"
    copy_tree(SIBLING_EXAMPLE, sibling)
    put(sibling, "sub/x", "below a pinned directory\n")
    put(sibling, "f", "a pinned file\n")
    if not WINDOWS:
        (sibling / "l").symlink_to("f")
    git(sibling, "init", "-q", "-b", "main")
    git(sibling, "add", "-A")
    git(sibling, "commit", "-q", "-m", "seed")
    pin = git(sibling, "rev-parse", "HEAD")
    R = directory / "repo"
    copy_tree(HOST_EXAMPLE, R)
    mp = R / "leji.json"
    m = json.loads(mp.read_text(encoding="utf-8"))
    m["federation"]["mounts"][0]["pin"] = pin
    m["federation"]["mounts"][0]["trackingRef"] = WITNESS
    mp.write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")
    put(R, ".leji/mounts.local.json", json.dumps({"mounts": {NAME: {"repo": "../sibling"}}}) + "\n")
    hydrated = hydrate_mounts(str(R), manifest_of(R))
    assert [o["status"] for o in hydrated.outcomes] == ["hydrated"], "the template hydrates"
    store = R / ".leji" / "mounts" / "store" / STORE_HASH
    git(directory, "init", "--bare", "-q", str(store))
    git(store, "fetch", "-q", str(sibling), f"+{WITNESS}:{witness_ref_for(IDENTITY, WITNESS)}")
    git(store, "update-ref", pin_ref_for(IDENTITY, pin), pin)
    (store / "FETCH_HEAD").unlink(missing_ok=True)
    return Template(directory, pin, cache_key_for(IDENTITY, pin))


@dataclass
class Layer:
    """One case: ``base/`` holding the layer ``repo/``, the sibling, a link
    ``via -> repo`` that every function is given as its root, and ``outside/`` with one
    file in it."""

    base: Path
    R: Path
    via: Path
    outside: Path
    sibling: Path
    key: str
    mount: MountDecl


@dataclass
class Planted:
    """What a case plants: the paths left untracked, written to the repository's own
    exclude file before its commit, and the paths committed."""

    untracked: list[str] = field(default_factory=list)
    committed: list[str] = field(default_factory=list)


def layer(
    tpl: Template, at: Path, plant: Callable[[Layer], Planted] = lambda t: Planted()
) -> Layer:
    base = Path(os.path.realpath(at))
    shutil.copytree(tpl.directory, base, symlinks=True)
    R = base / "repo"
    (base / "via").symlink_to("repo", target_is_directory=True)
    outside = base / "outside"
    put(outside, "sentinel.txt", "outside the repository\n")
    t = Layer(
        base,
        R,
        base / "via",
        outside,
        base / "sibling",
        tpl.key,
        MountDecl(name=NAME, source=SOURCE, pin=tpl.pin, tracking_ref=WITNESS),
    )
    planted = plant(t)
    git(R, "init", "-q", "-b", "main")
    exclude = R / ".git" / "info" / "exclude"
    exclude.parent.mkdir(parents=True, exist_ok=True)
    with open(exclude, "a", encoding="utf-8") as f:
        f.write("".join(f"/{rel}\n" for rel in planted.untracked))
    git(R, "add", "-A")
    if planted.committed:
        git(R, "add", "-f", "--", *planted.committed)
    git(R, "commit", "-q", "-m", "the layer")
    for rel in planted.untracked:
        assert git(R, "ls-files", "--", rel) == "", f"{rel} is not tracked"
    for rel in planted.committed:
        assert git(R, "ls-files", "--", rel) == rel, f"{rel} is tracked"
    return t


def at_place(t: Layer, place: str) -> str:
    """A place in the layer, with the cache key and the store's hash filled in."""
    return place.replace("<key>", t.key).replace("<hash>", STORE_HASH)


def linked_at(
    place: str, no_hint: bool = False, no_cache: bool = False
) -> Callable[[Layer], Planted]:
    """The link planted at ``place``: committed at ``.leji``, untracked anywhere below
    it. What stood there moves to ``kept``, and the link's text climbs out of the
    repository, enters ``outside/``, steps back and names ``kept``. The hint, or the
    whole cache, is removed first where a case asks."""

    def plant(t: Layer) -> Planted:
        if no_hint:
            (t.R / ".leji" / "mounts.local.json").unlink()
        if no_cache:
            shutil.rmtree(t.R / ".leji" / "mounts" / "cache")
        rel = at_place(t, place)
        abs_path = t.R.joinpath(*rel.split("/"))
        abs_path.rename(t.R / "kept")
        abs_path.symlink_to("../" * len(rel.split("/")) + "outside/../repo/kept")
        if rel == ".leji":
            return Planted(untracked=["kept"], committed=[rel])
        return Planted(untracked=[rel, "kept"])

    return plant


Check = Callable[[Layer], object]


def same_per_place(
    tpl: Template,
    tmp_path: Path,
    places: list[str],
    plant: Callable[[str], Callable[[Layer], Planted]],
    check: Check,
    expected: object,
) -> None:
    """Assert, for each place, one outcome with ``outside/`` present and with it removed."""
    got: dict[str, dict[str, object]] = {}
    want: dict[str, dict[str, object]] = {}
    for n, place in enumerate(places):
        present = layer(tpl, tmp_path / f"{n}-present", plant(place))
        absent = layer(tpl, tmp_path / f"{n}-absent", plant(place))
        shutil.rmtree(absent.outside)
        got[place] = {"present": check(present), "absent": check(absent)}
        want[place] = {"present": expected, "absent": expected}
    assert got == want


def tree_of(directory: Path) -> list[str]:
    """Every path under ``directory`` with its kind and bytes, links by their text,
    following nothing, so a write anywhere in the case (inside or outside) shows."""
    out: list[str] = []
    for current, dirs, files in os.walk(directory):
        for name in sorted(dirs + files):
            p = Path(current) / name
            rel = os.path.relpath(p, directory)
            if p.is_symlink():
                out.append(f"{rel} -> {os.readlink(p)}")
            elif p.is_dir():
                out.append(f"{rel}/")
            else:
                out.append(f"{rel} {hashlib.sha256(p.read_bytes()).hexdigest()}")
    return sorted(out)


def hydrate_outcome(t: Layer) -> object:
    """One hydration over the case: each mount's status and detail, and whether the
    case's tree moved, inside or outside."""
    before = tree_of(t.base)
    r = hydrate_mounts(str(t.via), manifest_of(t.via))
    assert r.fatal is None, "hydration ran"
    return {
        "outcomes": [(o["status"], o.get("detail")) for o in r.outcomes],
        "unchanged": before == tree_of(t.base),
    }


# --- the completion marker, and the validators ----------------------------------------

MARKER_PLACES = [
    ".leji",
    ".leji/mounts",
    ".leji/mounts/cache",
    ".leji/mounts/cache/<key>",
    ".leji/mounts/cache/<key>/projection",
    ".leji/mounts/cache/<key>/projection/complete",
]


def marker_reads(t: Layer) -> dict[str, object]:
    """What every reader of the marker says of one case."""
    root = str(t.via)
    manifest = manifest_of(root)
    status = mount_status(root, manifest)[0]
    integrity = mount_status(root, manifest, check_integrity=True)[0]
    located = locate_mount(root, manifest, NAME)
    return {
        "status": (status["present"], status["verified"]),
        "integrity": (integrity["present"], integrity["verified"]),
        "locate": (
            located["present"],
            located["verified"],
            located["path"],
            located.get("detail"),
        ),
        "enforcement": [
            f.message for f in federation_enforcement(root, manifest, "available", None)
        ],
        "projection_dir": mount_projection_dir(
            root, {"name": NAME, "source": SOURCE, "pin": t.mount.pin}
        ),
        "unavailable": [
            f.severity for f in validate_layer(root).findings if f.rule == "mount-unavailable"
        ],
    }


@pytest.fixture(scope="module")
def marker_cells(
    template: Template, tmp_path_factory: pytest.TempPathFactory
) -> dict[str, dict[str, dict[str, object]]]:
    """The readers' answers per marker place, read once and shared by the tests below."""
    if WINDOWS:
        return {}
    at = tmp_path_factory.mktemp("mounts-walk-marker")
    cells: dict[str, dict[str, dict[str, object]]] = {}
    for n, place in enumerate(MARKER_PLACES):
        present = layer(template, at / f"{n}-present", linked_at(place))
        absent = layer(template, at / f"{n}-absent", linked_at(place))
        shutil.rmtree(absent.outside)
        cells[place] = {"present": marker_reads(present), "absent": marker_reads(absent)}
    return cells


def marker_row(cells: dict[str, dict[str, dict[str, object]]], key: str, expected: object) -> None:
    got = {p: {s: cells[p][s][key] for s in ("present", "absent")} for p in MARKER_PLACES}
    want = {p: {"present": expected, "absent": expected} for p in MARKER_PLACES}
    assert got == want


@POSIX_ONLY
def test_mounts_walk_a_marker_through_a_link_out_and_back_is_not_present_in_status(
    marker_cells: dict[str, dict[str, dict[str, object]]],
) -> None:
    marker_row(marker_cells, "status", (False, None))
    marker_row(marker_cells, "integrity", (False, None))


@POSIX_ONLY
def test_mounts_walk_a_marker_through_a_link_out_and_back_is_not_present_in_locate(
    marker_cells: dict[str, dict[str, dict[str, object]]],
) -> None:
    marker_row(marker_cells, "locate", (False, False, None, None))


@POSIX_ONLY
def test_mounts_walk_a_marker_through_a_link_out_and_back_is_not_hydrated_under_federation(
    marker_cells: dict[str, dict[str, dict[str, object]]],
) -> None:
    marker_row(marker_cells, "enforcement", [NOT_HYDRATED])


@POSIX_ONLY
def test_mounts_walk_a_marker_through_a_link_out_and_back_is_unavailable_to_validate(
    marker_cells: dict[str, dict[str, dict[str, object]]],
) -> None:
    marker_row(marker_cells, "projection_dir", None)
    marker_row(marker_cells, "unavailable", ["warning"])


@POSIX_ONLY
def test_mounts_walk_hydrate_over_a_leji_linked_out_and_back_finds_no_object_store(
    template: Template, tmp_path: Path
) -> None:
    same_per_place(
        template,
        tmp_path,
        [".leji"],
        linked_at,
        hydrate_outcome,
        {"outcomes": [("unavailable", NO_SOURCE)], "unchanged": True},
    )


# The entry reads as not there, so hydration goes on to establish its staging directory
# there, which the guarded creation refuses as it refuses any destination through such a
# link.
@POSIX_ONLY
def test_mounts_walk_hydrate_over_a_cache_directory_linked_out_and_back_cannot_establish_it(
    template: Template, tmp_path: Path
) -> None:
    same_per_place(
        template,
        tmp_path,
        [".leji/mounts", ".leji/mounts/cache", ".leji/mounts/cache/<key>"],
        linked_at,
        hydrate_outcome,
        {
            "outcomes": [("error", "the cache entry destination could not be established")],
            "unchanged": True,
        },
    )


# The staging directory stands in the real entry directory, and the publish's rename of a
# directory onto the link fails as no destination standing would.
@POSIX_ONLY
def test_mounts_walk_hydrate_over_a_projection_linked_out_and_back_cannot_publish_it(
    template: Template, tmp_path: Path
) -> None:
    same_per_place(
        template,
        tmp_path,
        [".leji/mounts/cache/<key>/projection"],
        linked_at,
        hydrate_outcome,
        {
            "outcomes": [("error", "the projection could not be published into the cache")],
            "unchanged": True,
        },
    )


@POSIX_ONLY
def test_mounts_walk_hydrate_over_a_marker_linked_out_and_back_reports_the_entry_incomplete(
    template: Template, tmp_path: Path
) -> None:
    same_per_place(
        template,
        tmp_path,
        [".leji/mounts/cache/<key>/projection/complete"],
        linked_at,
        hydrate_outcome,
        {
            "outcomes": [
                ("error", "the cache entry is incomplete and is not repaired automatically")
            ],
            "unchanged": True,
        },
    )


# --- the managed store ------------------------------------------------------------

STORE_PLACES = [".leji/mounts/store", ".leji/mounts/store/<hash>"]


def no_hint(place: str) -> Callable[[Layer], Planted]:
    return linked_at(place, no_hint=True)


@POSIX_ONLY
def test_mounts_walk_a_store_through_a_link_out_and_back_is_not_an_object_source(
    template: Template, tmp_path: Path
) -> None:
    same_per_place(
        template,
        tmp_path,
        [*STORE_PLACES, ".leji/mounts"],
        no_hint,
        lambda t: [c.kind for c in object_source_candidates(str(t.via), t.mount, IDENTITY)[0]],
        [],
    )


@POSIX_ONLY
def test_mounts_walk_a_store_through_a_link_out_and_back_leaves_the_plain_cache_unverifiable(
    template: Template, tmp_path: Path
) -> None:
    same_per_place(
        template,
        tmp_path,
        STORE_PLACES,
        no_hint,
        lambda t: verify_projection(str(t.via), t.mount),
        None,
    )


@POSIX_ONLY
def test_mounts_walk_hydrate_with_no_cache_entry_finds_no_store_through_a_link_out_and_back(
    template: Template, tmp_path: Path
) -> None:
    same_per_place(
        template,
        tmp_path,
        STORE_PLACES,
        lambda place: linked_at(place, no_hint=True, no_cache=True),
        lambda t: hydrate_outcome(t)["outcomes"],  # type: ignore[index]
        [("unavailable", NO_SOURCE)],
    )


@POSIX_ONLY
def test_mounts_walk_a_store_through_a_link_out_and_back_holds_no_managed_witness(
    template: Template, tmp_path: Path
) -> None:
    def check(t: Layer) -> object:
        report = mount_status(str(t.via), manifest_of(t.via))[0]["pinReport"]
        assert isinstance(report, dict)
        return {
            "selection": select_comparison(str(t.via), t.mount, WITNESS).reason,
            "report": (report["state"], report["reason"]),
        }

    same_per_place(
        template,
        tmp_path,
        [*STORE_PLACES, ".leji/mounts"],
        no_hint,
        check,
        {"selection": "mount-pin-unavailable", "report": ("unknown", "mount-pin-unavailable")},
    )


@POSIX_ONLY
def test_mounts_walk_a_store_through_a_link_out_and_back_gives_way_to_the_hint(
    template: Template, tmp_path: Path
) -> None:
    def check(t: Layer) -> object:
        s = select_comparison(str(t.via), t.mount, WITNESS)
        return (s.reason, s.comparison_repository, s.witness_provenance)

    same_per_place(
        template, tmp_path, [".leji/mounts/store"], linked_at, check, (None, "hint", "unmanaged")
    )


# --- the sidecar ------------------------------------------------------------------


@POSIX_ONLY
def test_mounts_walk_a_sidecar_through_a_link_out_and_back_does_not_match_the_pin(
    template: Template, tmp_path: Path
) -> None:
    def check(t: Layer) -> object:
        def located() -> object:
            r = locate_mount(str(t.via), manifest_of(t.via), NAME)
            path = r["path"]
            return {**r, "path": None if path is None else str(path).replace(str(t.via), "<via>")}

        return {
            "verified": settle(lambda: verify_projection(str(t.via), t.mount)),
            "locate": settle(located),
        }

    same_per_place(
        template,
        tmp_path,
        [".leji/mounts/cache/<key>/projection/metadata.json"],
        linked_at,
        check,
        {
            "verified": False,
            "locate": {
                "name": NAME,
                "sourceIdentity": IDENTITY,
                "pin": template.pin,
                "present": True,
                "verified": False,
                "path": os.path.join(
                    "<via>", ".leji", "mounts", "cache", template.key, "projection"
                ),
                "detail": NOT_VERIFIED,
            },
        },
    )


# --- a plain .leji/mounts reads as up to date ---------------------------------------


def plain_reads(root: str, mount: MountDecl) -> dict[str, object]:
    """What the readers say of a layer whose ``.leji/mounts`` is plain, under ``root`` as
    given."""
    manifest = manifest_of(root)
    status = mount_status(root, manifest, check_integrity=True)[0]
    report = status["pinReport"]
    assert isinstance(report, dict)
    located = locate_mount(root, manifest, NAME)
    selection = select_comparison(root, mount, WITNESS)
    return {
        "status": (
            status["present"],
            status["verified"],
            report["state"],
            report["comparisonRepository"],
            report["witnessProvenance"],
        ),
        "locate": (located["present"], located["verified"], located["path"]),
        "selection": (selection.comparison_repository, selection.witness_provenance),
        "projection_dir": mount_projection_dir(
            root, {"name": NAME, "source": SOURCE, "pin": mount.pin}
        ),
        "enforcement": federation_enforcement(root, manifest, "available", None),
        "hydrate": [o["status"] for o in hydrate_mounts(root, manifest).outcomes],
    }


def plain_as_today(root: str, key: str) -> dict[str, object]:
    """The same readers on a plain layer today. ``locate`` reports the projection as
    spelled under the root as given, and the validators under the resolved root, never
    as the location."""
    spelled = os.path.normpath(os.path.join(root, ".leji", "mounts", "cache", key, "projection"))
    resolved = str(Path(guard_root(root)) / ".leji" / "mounts" / "cache" / key / "projection")
    return {
        "status": (True, True, "up-to-date", "managed-store", "managed"),
        "locate": (True, True, spelled),
        "selection": ("managed-store", "managed"),
        "projection_dir": resolved,
        "enforcement": [],
        "hydrate": ["cached"],
    }


@POSIX_ONLY
def test_mounts_walk_a_plain_mounts_directory_reads_as_up_to_date_under_a_linked_and_a_relative_root(
    template: Template, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    t = layer(template, tmp_path / "case")
    assert plain_reads(str(t.via), t.mount) == plain_as_today(str(t.via), t.key)
    monkeypatch.chdir(t.base)
    assert plain_reads("via", t.mount) == plain_as_today("via", t.key)


@POSIX_ONLY
def test_mounts_walk_a_mounts_directory_linked_inside_the_repository_reads_as_a_plain_one(
    template: Template, tmp_path: Path
) -> None:
    def plant(t: Layer) -> Planted:
        (t.R / ".leji" / "mounts").rename(t.R / "kept")
        (t.R / ".leji" / "mounts").symlink_to("../kept")
        return Planted(untracked=[".leji/mounts", "kept"])

    t = layer(template, tmp_path / "case", plant)
    assert plain_reads(str(t.via), t.mount) == plain_as_today(str(t.via), t.key)


# A path the walk accepts and finds missing is a location like any other, so a layer with
# nothing hydrated and no store reads as it does today, with no error.
@POSIX_ONLY
def test_mounts_walk_an_unhydrated_layer_with_no_store_reads_as_not_present(
    template: Template, tmp_path: Path
) -> None:
    def plant(t: Layer) -> Planted:
        shutil.rmtree(t.R / ".leji" / "mounts")
        return Planted()

    t = layer(template, tmp_path / "case", plant)
    root = str(t.via)
    assert {
        "present": mount_status(root, manifest_of(root))[0]["present"],
        "sources": [c.kind for c in object_source_candidates(root, t.mount, IDENTITY)[0]],
        "projection_dir": mount_projection_dir(
            root, {"name": NAME, "source": SOURCE, "pin": t.mount.pin}
        ),
        "verified": verify_projection(root, t.mount),
    } == {"present": False, "sources": ["hint"], "projection_dir": None, "verified": False}


# A missing sidecar is not a refused walk: its location is read, and the read's error is the
# caller's, as it is today.
@POSIX_ONLY
def test_mounts_walk_a_published_entry_with_no_sidecar_is_still_a_file_error(
    template: Template, tmp_path: Path
) -> None:
    def plant(t: Layer) -> Planted:
        (t.R / ".leji" / "mounts" / "cache" / t.key / "projection" / "metadata.json").unlink()
        return Planted()

    t = layer(template, tmp_path / "case", plant)
    assert settle(lambda: verify_projection(str(t.via), t.mount)) == ("raised", "ENOENT")


# The walk follows up to 255 links, each judged before it is followed, where the
# platform's own limit is 32 or 40.
@POSIX_ONLY
def test_mounts_walk_a_mounts_directory_through_a_chain_of_64_links_inside_is_found(
    template: Template, tmp_path: Path
) -> None:
    def plant(t: Layer) -> Planted:
        (t.R / ".leji" / "mounts").rename(t.R / "kept")
        (t.R / "chain").mkdir()
        for i in range(1, 64):
            (t.R / "chain" / str(i)).symlink_to("../kept" if i == 63 else str(i + 1))
        (t.R / ".leji" / "mounts").symlink_to("../chain/1")
        return Planted(untracked=[".leji/mounts", "chain", "kept"])

    t = layer(template, tmp_path / "case", plant)
    root = str(t.via)
    status = mount_status(root, manifest_of(root), check_integrity=True)[0]
    assert (status["present"], status["verified"]) == (True, True)
    assert (
        mount_projection_dir(root, {"name": NAME, "source": SOURCE, "pin": t.mount.pin}) is not None
    )


# The walk lists each directory it passes to spell the location, so a directory the run can
# enter but not list leaves the location unsettled.
@POSIX_ONLY
@AS_ROOT
def test_mounts_walk_a_cache_directory_the_run_can_enter_but_not_list_reads_as_not_there(
    template: Template, tmp_path: Path
) -> None:
    t = layer(template, tmp_path / "case")
    cache = t.R / ".leji" / "mounts" / "cache"
    cache.chmod(0o111)
    try:
        root = str(t.via)
        assert (
            mount_status(root, manifest_of(root))[0]["present"],
            mount_projection_dir(root, {"name": NAME, "source": SOURCE, "pin": t.mount.pin}),
        ) == (False, None)
    finally:
        cache.chmod(0o755)


# --- the comparison types each entry of the projection without following it -----------

#: Reparse tags as CPython's ``os.lstat`` reports them on Windows: a junction is
#: ``S_IFDIR`` with the mount-point tag, and another name surrogate keeps its own tag.
_MOUNT_POINT = 0xA0000003
_OTHER_SURROGATE = 0xA000001D


def walk_trees(at: Path) -> tuple[str, str]:
    """A staging tree and a projection tree with the same content: a directory ``sub``
    holding ``x``, a file ``f`` beside it and a link ``l`` to ``f``."""
    staging, projection = at / "staging", at / "projection"
    for d in (staging, projection):
        put(d, "sub/x", "below a pinned directory\n")
        put(d, "f", "a pinned file\n")
        if not WINDOWS:
            (d / "l").symlink_to("f")
    return str(staging), str(projection)


@dataclass
class _Stub:
    """Retypes entries of the projection by name, as CPython types a reparse point on
    Windows, and records every listing and read under it."""

    projection: str
    typed: dict[str, tuple[int, int]] = field(default_factory=dict)
    readlink: dict[str, bytes] = field(default_factory=dict)
    calls: list[tuple[str, str]] = field(default_factory=list)

    def rel(self, p: Any) -> str | None:
        q = os.fsdecode(os.fspath(p))
        r = os.path.relpath(q, self.projection)
        if r == ".." or r.startswith(".." + os.sep) or os.path.isabs(r):
            return None
        return r.replace(os.sep, "/")

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        lstat, listdir, readlink, read_bytes = os.lstat, os.listdir, os.readlink, Path.read_bytes

        def fake_lstat(p: Any, *a: Any, **k: Any) -> Any:
            r = self.rel(p)
            if r is not None:
                self.calls.append(("lstat", r))
                if r in self.typed:
                    mode, tag = self.typed[r]
                    return SimpleNamespace(st_mode=mode, st_reparse_tag=tag)
            return lstat(p, *a, **k)

        def fake_listdir(p: Any = ".") -> Any:
            r = self.rel(p)
            if r is not None:
                self.calls.append(("listdir", r))
            return listdir(p)

        def fake_readlink(p: Any, *a: Any, **k: Any) -> Any:
            r = self.rel(p)
            if r is not None:
                self.calls.append(("readlink", r))
                if r in self.readlink:
                    text = self.readlink[r]
                    return text if isinstance(p, bytes) else os.fsdecode(text)
            return readlink(p, *a, **k)

        def fake_read_bytes(path: Path) -> bytes:
            r = self.rel(path)
            if r is not None:
                self.calls.append(("read", r))
            return read_bytes(path)

        monkeypatch.setattr(os, "lstat", fake_lstat)
        monkeypatch.setattr(os, "listdir", fake_listdir)
        monkeypatch.setattr(os, "readlink", fake_readlink)
        monkeypatch.setattr(Path, "read_bytes", fake_read_bytes)

    def through(self, entry: str) -> list[tuple[str, str]]:
        """The listings of ``entry`` and the reads of it or below it."""
        return [
            (fn, r)
            for fn, r in self.calls
            if (fn == "listdir" and r == entry)
            or (fn == "read" and (r == entry or r.startswith(entry + "/")))
        ]


def compared(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    typed: dict[str, tuple[int, int]],
    readlink: dict[str, bytes] | None = None,
) -> tuple[bool, _Stub]:
    staging, projection = walk_trees(tmp_path)
    s = _Stub(projection, typed, readlink or {})
    s.install(monkeypatch)
    try:
        return mounts_module._trees_equal(staging, projection), s
    finally:
        monkeypatch.undo()


# (a) A junction at a pinned directory: a link, never descended.
def test_mounts_walk_a_junction_at_a_pinned_directory_is_not_descended(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    eq, s = compared(tmp_path, monkeypatch, {"sub": (stat.S_IFDIR | 0o755, _MOUNT_POINT)})
    assert (eq, s.through("sub")) == (False, [])


# (b) Another name surrogate at a pinned directory: another location, never descended.
def test_mounts_walk_another_location_at_a_pinned_directory_is_not_descended(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    eq, s = compared(tmp_path, monkeypatch, {"sub": (stat.S_IFDIR | 0o755, _OTHER_SURROGATE)})
    assert (eq, s.through("sub")) == (False, [])


# (c) Another name surrogate at a pinned file: a mismatch before anything is read.
def test_mounts_walk_another_location_at_a_pinned_file_is_a_mismatch_and_is_not_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    eq, s = compared(tmp_path, monkeypatch, {"f": (stat.S_IFREG | 0o644, _OTHER_SURROGATE)})
    assert (eq, s.through("f")) == (False, [])


# (d) A junction at a pinned link: a link, compared by its text, and nothing is followed.
@POSIX_ONLY
def test_mounts_walk_a_junction_at_a_pinned_link_is_compared_by_its_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    eq, s = compared(
        tmp_path, monkeypatch, {"l": (stat.S_IFDIR | 0o755, _MOUNT_POINT)}, {"l": b"f"}
    )
    assert (eq, s.through("l")) == (True, [])


@POSIX_ONLY
def test_mounts_walk_a_tree_as_pinned_matches_and_a_link_compares_by_its_text(
    tmp_path: Path,
) -> None:
    staging, projection = walk_trees(tmp_path)
    assert mounts_module._trees_equal(staging, projection) is True
    link = Path(projection) / "l"
    link.unlink()
    link.symlink_to("sub/x")
    assert mounts_module._trees_equal(staging, projection) is False


@pytest.mark.skipif(not WINDOWS, reason="Windows only: a junction is a Windows reparse point")
def test_mounts_walk_junction_on_windows(
    template: Template, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import _winapi

    base = Path(os.path.realpath(tmp_path)) / "case"
    shutil.copytree(template.directory, base, symlinks=True)
    R = base / "repo"
    outside = base / "outside"
    projection = R / ".leji" / "mounts" / "cache" / template.key / "projection"
    shutil.copytree(projection / "sub", outside / "sub")
    shutil.rmtree(projection / "sub")
    _winapi.CreateJunction(str(outside / "sub"), str(projection / "sub"))
    mount = MountDecl(name=NAME, source=SOURCE, pin=template.pin, tracking_ref=WITNESS)
    s = _Stub(str(projection))
    s.install(monkeypatch)
    try:
        verified = verify_projection(str(R), mount)
    finally:
        monkeypatch.undo()
    assert (verified, s.through("sub")) == (False, [])


# --- nothing outside is read --------------------------------------------------------


def _under(p: str, directory: str) -> bool:
    return p == directory or p.startswith(directory.rstrip(os.sep) + os.sep)


@dataclass
class _Call:
    """One filesystem call the recorder saw: the case and the operation that made it, the
    entry point, the path it named, whether the root's own resolution was on its stack,
    and whether the entry point follows a final link."""

    at: int
    op: str
    fn: str
    path: str
    root: bool
    follows: bool


@dataclass
class _GitRun:
    at: int
    op: str
    args: list[str]
    cwd: str | None


#: The ``os`` entry points the recorder replaces, and whether each follows a final link.
_FOLLOWS = {
    "lstat": False,
    "readlink": False,
    "stat": True,
    "listdir": True,
    "open": True,
    "scandir": True,
}


@dataclass
class _Recorder:
    """Replaces the ``os`` entry points, ``os.path.realpath``, the builtin and ``io``
    opens, the ``pathlib`` reads and ``subprocess.run``, and records every call an
    operation makes, case by case."""

    calls: list[_Call] = field(default_factory=list)
    gits: list[_GitRun] = field(default_factory=list)
    at: int = -1
    op: str | None = None

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        for name, follows in _FOLLOWS.items():
            monkeypatch.setattr(os, name, self._wrap(f"os.{name}", getattr(os, name), follows))
        monkeypatch.setattr(
            os.path, "realpath", self._wrap("os.path.realpath", os.path.realpath, True)
        )
        monkeypatch.setattr(builtins, "open", self._wrap("open", builtins.open, True))
        monkeypatch.setattr(io, "open", self._wrap("io.open", io.open, True))
        for name in ("open", "read_text", "read_bytes"):
            monkeypatch.setattr(Path, name, self._wrap(f"Path.{name}", getattr(Path, name), True))
        route_pathlib_through_os(monkeypatch)
        run = subprocess.run

        def recorded_run(args: Any, *a: Any, **k: Any) -> Any:
            if self.op is not None and isinstance(args, list) and args and args[0] == "git":
                self.gits.append(_GitRun(self.at, self.op, [str(x) for x in args], k.get("cwd")))
            return run(args, *a, **k)

        monkeypatch.setattr(subprocess, "run", recorded_run)

    def _wrap(self, fn: str, original: Callable[..., Any], follows: bool) -> Callable[..., Any]:
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            path = args[0] if args else kwargs.get("path", kwargs.get("file"))
            self.record(fn, path, follows and kwargs.get("follow_symlinks", True))
            return original(*args, **kwargs)

        return wrapper

    def record(self, fn: str, path: Any, follows: bool) -> None:
        if self.op is None or not isinstance(path, (str, os.PathLike)):
            return
        p = os.fspath(path)
        if not isinstance(p, str):
            return
        names: list[str] = []
        frame = sys._getframe(1)
        while frame is not None:
            names.append(frame.f_code.co_name)
            frame = frame.f_back  # type: ignore[assignment]
        self.calls.append(_Call(self.at, self.op, fn, p, "_resolve_root" in names, follows))

    def run(self, at: int, ops: dict[str, Callable[[], object]]) -> dict[str, object]:
        results: dict[str, object] = {}
        for name, op in ops.items():
            self.at, self.op = at, name
            try:
                results[name] = op()
            except Exception as e:  # noqa: BLE001 - a raise is an answer here
                results[name] = ("raised", repr(e))
            finally:
                self.op = None
        return results


def _simulate(
    t: Layer,
    lstat: Callable[[str], os.stat_result],
    readlink: Callable[[str], str],
    p: str,
    follow_final: bool,
) -> list[str]:
    """Every location a kernel following the links in ``p`` by hand from the root would
    reach. A path spelled through the root as the functions received it starts at the
    resolved root, since that link is the root's own; any other path is reached as is."""
    R, via = str(t.R), str(t.via)

    def on_root(q: str) -> str | None:
        if _under(q, via):
            return R + q[len(via) :]
        return q if _under(q, R) else None

    start = on_root(p)
    if start is None:
        return [p]
    rest = [n for n in start[len(R) :].split(os.sep) if n]
    loc = R
    out: list[str] = []
    hops = 0
    while rest:
        name = rest.pop(0)
        if name == ".":
            continue
        if name == "..":
            loc = os.path.dirname(loc)
            out.append(loc)
            if not _under(loc, R):
                return out
            continue
        nxt = os.path.join(loc, name)
        out.append(nxt)
        try:
            st: os.stat_result | None = lstat(nxt)
        except (OSError, ValueError):
            st = None
        if st is not None and stat.S_ISLNK(st.st_mode) and (rest or follow_final) and hops < 300:
            hops += 1
            target = readlink(nxt)
            if os.path.isabs(target):
                entered = on_root(target)
                if entered is None:
                    out.append(target)
                    return out
                rest[0:0] = [n for n in entered[len(R) :].split(os.sep) if n]
                loc = R
            else:
                rest[0:0] = [n for n in target.split(os.sep) if n]
            continue
        loc = nxt
    return out


def _link_free_inside(t: Layer, p: str) -> bool:
    """True when ``p`` lies inside the root and no name on its way down from the root is a
    link."""
    q = os.path.abspath(p)
    R, via = str(t.R), str(t.via)
    if _under(q, via):
        q = R + q[len(via) :]
    if not _under(q, R):
        return False
    loc = R
    for name in [n for n in q[len(R) :].split(os.sep) if n]:
        loc = os.path.join(loc, name)
        if os.path.islink(loc):
            return False
    return True


def _swap_case(name: str) -> str:
    return "".join(c.lower() if c.isupper() else c.upper() for c in name)


def _named_exception(t: Layer, top: str, c: _Call) -> str | None:
    """The recorder's named exceptions, each with its reason. Each is a call the readers
    make before any read under the role."""
    R = str(t.R)
    parent = os.path.dirname(c.path)
    if (
        c.fn == "os.lstat"
        and os.path.basename(c.path) == ".git"
        and _under(R, parent)
        and parent != R
    ):
        return (
            "an lstat of a .git entry in a directory above the root, before any read under the role"
        )

    def askable(d: str) -> bool:
        # The root, a directory on the way down to it from the repository's top, or a
        # link-free directory inside it.
        return (_under(d, top) and _under(R, d)) or _link_free_inside(t, d)

    if c.fn in ("os.listdir", "os.scandir") and askable(c.path):
        return "a listing of such a directory, before any read under the role"
    if c.fn == "os.lstat" and askable(parent):
        name = os.path.basename(c.path)
        if _swap_case(name) != name and _swap_case(name) in os.listdir(parent):
            return (
                "an lstat of a name in the other letter case there, before any read under the role"
            )
    return None


READERS = [
    "mounts status --check-integrity",
    "mounts locate",
    "validate --federation=available",
    "the validators",
    "validate",
    "the object sources",
    "the managed witness",
    "the integrity check",
]


def _reader_ops(root: str, manifest: Manifest, mount: MountDecl) -> dict[str, Callable[[], object]]:
    """Each reader the recorder drives, over one case."""
    projection_mount = {"name": NAME, "source": SOURCE, "pin": mount.pin}
    return {
        "mounts status --check-integrity": lambda: [
            (s["present"], s["verified"])
            for s in mount_status(root, manifest, check_integrity=True)
        ],
        "mounts locate": lambda: locate_mount(root, manifest, NAME)["present"],
        "validate --federation=available": lambda: len(
            federation_enforcement(root, manifest, "available", None)
        ),
        "the validators": lambda: mount_projection_dir(root, projection_mount),
        "validate": lambda: len(validate_layer(root).findings),
        "the object sources": lambda: len(object_source_candidates(root, mount, IDENTITY)[0]),
        "the managed witness": lambda: select_comparison(root, mount, WITNESS).reason,
        "the integrity check": lambda: verify_projection(root, mount),
        "hydrate": lambda: [o["status"] for o in hydrate_mounts(root, manifest).outcomes],
    }


@dataclass
class _Case:
    t: Layer
    #: The planted link, spelled under the resolved root; None for the plain case.
    link: str | None
    ops: list[str]


def _recorder_cases(tpl: Template, at: Path) -> list[_Case]:
    cases = [_Case(layer(tpl, at / "plain"), None, [*READERS, "hydrate"])]

    def linked(place: str, ops: list[str] | None = None, **opts: bool) -> None:
        t = layer(tpl, at / f"case-{len(cases)}", linked_at(place, **opts))
        link = str(t.R.joinpath(*at_place(t, place).split("/")))
        cases.append(_Case(t, link, ops or [*READERS, "hydrate"]))

    for place in MARKER_PLACES:
        linked(place)
    linked(".leji/mounts/cache/<key>/projection/metadata.json")
    for place in STORE_PLACES:
        linked(place, no_hint=True)
    # With no cache entry, hydration looks the store up as an object source.
    for place in STORE_PLACES:
        linked(place, ["hydrate"], no_hint=True, no_cache=True)
    return cases


def _recorder_canary(rec: _Recorder, directory: Path) -> None:
    """Each replaced entry, called once on a known path, must be recorded, and the
    pathlib and os.path tests the readers make must reach one: a read some other way
    would otherwise pass unseen."""
    known = directory / "known.txt"
    known.write_text("known\n", encoding="utf-8")
    link = directory / "known-link"
    link.symlink_to("known.txt")
    probes: dict[str, tuple[Callable[[], object], str]] = {
        "os.lstat": (lambda: os.lstat(known), "os.lstat"),
        "os.readlink": (lambda: os.readlink(link), "os.readlink"),
        "os.stat": (lambda: os.stat(known), "os.stat"),
        "os.listdir": (lambda: os.listdir(directory), "os.listdir"),
        "os.scandir": (lambda: list(os.scandir(directory)), "os.scandir"),
        "open": (lambda: open(known, encoding="utf-8").close(), "open"),
        "Path.read_bytes": (lambda: known.read_bytes(), "Path.read_bytes"),
        "Path.read_text": (lambda: known.read_text(encoding="utf-8"), "Path.read_text"),
        "Path.is_file": (known.is_file, "os.stat"),
        "os.path.isfile": (lambda: os.path.isfile(known), "os.stat"),
        "os.path.isdir": (lambda: os.path.isdir(directory), "os.stat"),
    }
    missed: list[str] = []
    for name, (probe, entry) in probes.items():
        rec.calls.clear()
        rec.run(-1, {"canary": probe})
        if not any(c.fn.startswith(entry) for c in rec.calls):
            missed.append(name)
    rec.calls.clear()
    rec.gits.clear()
    assert missed == [], f"the recorder does not see: {missed}"


@POSIX_ONLY
def test_mounts_walk_no_read_under_the_role_goes_through_a_link_out_of_the_repository(
    template: Template, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cases = _recorder_cases(template, tmp_path)
    tops = [os.path.realpath(git(c.t.R, "rev-parse", "--show-toplevel")) for c in cases]
    canary = Path(os.path.realpath(tmp_path)) / "canary"
    canary.mkdir()
    cwd = Path(os.path.realpath(tmp_path)) / "cwd"
    cwd.mkdir()
    monkeypatch.chdir(cwd)
    lstat, readlink = os.lstat, os.readlink
    rec = _Recorder()
    rec.install(monkeypatch)
    _recorder_canary(rec, canary)
    results: list[dict[str, object]] = []
    for n, c in enumerate(cases):
        ops = _reader_ops(str(c.t.via), manifest_of(c.t.via), c.t.mount)
        results.append(rec.run(n, {name: ops[name] for name in c.ops}))
    calls, gits = list(rec.calls), list(rec.gits)
    monkeypatch.undo()
    # The canary: the plain case is seen, so a recorder the modules do not see fails here.
    assert any(c.at == 0 for c in calls), "the recorder saw a filesystem call"
    assert any(g.at == 0 for g in gits), "the recorder saw a git process"
    assert results[0]["mounts status --check-integrity"] == [(True, True)], (
        "the plain case verifies"
    )
    problems: list[str] = []
    for c in calls:
        case = cases[c.at]
        t, base = case.t, str(case.t.base)
        if not os.path.isabs(c.path) or not _under(c.path, base):
            continue
        where = f"case {c.at}, {c.op}: {c.fn}({os.path.relpath(c.path, base)})"
        # 1. Nothing is named through the link, and the link itself only by the walk.
        if case.link is not None:
            via, R = str(t.via), str(t.R)
            spelled = R + c.path[len(via) :] if _under(c.path, via) else c.path
            if _under(spelled, case.link) and spelled != case.link:
                problems.append(f"{where} goes through the link")
            if spelled == case.link and c.fn not in ("os.lstat", "os.readlink"):
                problems.append(f"{where} names the link")
        # 2. Nothing outside is named or reached. The declared hint names a repository
        # that may stand outside the root by design.
        if _under(c.path, str(t.outside)):
            problems.append(f"{where} names the outside directory")
        if c.root or _under(c.path, str(t.sibling)):
            continue
        if _named_exception(t, tops[c.at], c) is not None:
            continue
        for reached in _simulate(t, lstat, readlink, c.path, c.follows):
            if not _under(reached, str(t.R)):
                problems.append(f"{where} reaches {os.path.relpath(reached, base)}")
                break
    # 3. Git runs in the root as the functions received it, in the declared hint, in the
    # repository's top directory (a git process made before any read under the role), or
    # in a directory the walk reached with no link.
    for g in gits:
        if g.at < 0:
            continue
        t = cases[g.at].t
        i = g.args.index("-C") if "-C" in g.args else -1
        d = g.args[i + 1] if i >= 0 else g.cwd
        if d is None:
            continue
        judged = (
            d == str(t.via)
            or _under(os.path.abspath(d), str(t.sibling))
            or d == tops[g.at]
            or _link_free_inside(t, d)
        )
        if not judged:
            problems.append(f"case {g.at}, {g.op}: git runs in {d}")
    found = sorted(set(problems))
    assert found == [], "\n".join(found)


# --- the role's paths are spelled only where the reads take the walk -------------------


def _spellings(module: str) -> tuple[list[str], list[str]]:
    """Each spelling of a role path in a module, as the function it is in, the builder,
    and the call it is handed to (a join is looked through), or "spelled" when it is
    handed to none; and the functions that test a file."""
    tree = ast.parse((SRC_DIR / module).read_text(encoding="utf-8"))
    builders = {"_store_dir", "_projection_dir", "mounts_dir"}
    joins = {"_join", "os.path.join"}
    spellings: list[str] = []
    file_tests: list[str] = []

    def literal_join(node: ast.AST) -> bool:
        text = ast.unparse(node)
        return (
            text.count("'.leji'") == 1
            and "'mounts'" in text
            and (
                isinstance(node, ast.Call)
                and ast.unparse(node.func) in joins
                or isinstance(node, ast.BinOp)
                and isinstance(node.left, ast.BinOp)
                and ast.unparse(node.left).endswith("'.leji'")
            )
        )

    def visit(node: ast.AST, fn: str, handed: list[str]) -> None:
        if isinstance(node, ast.FunctionDef):
            fn, handed = node.name, []
        what = None
        if isinstance(node, ast.Call):
            name = ast.unparse(node.func)
            if name in builders:
                what = name
            if name == "os.path.isfile":
                file_tests.append(fn)
        if what is None and literal_join(node):
            what = "'.leji', 'mounts'"
        if what is not None:
            spellings.append(f"{fn}: {what} -> {handed[-1] if handed else 'spelled'}")
        if isinstance(node, ast.Call):
            name = ast.unparse(node.func)
            inner = handed if name in joins else [*handed, name]
            visit(node.func, fn, handed)
            for child in [*node.args, *(k.value for k in node.keywords)]:
                visit(child, fn, inner)
            return
        if isinstance(node, ast.stmt):
            handed = []
        for child in ast.iter_child_nodes(node):
            visit(child, fn, handed)

    visit(tree, "<module>", [])
    return sorted(spellings), file_tests


def test_mounts_walk_a_role_path_is_spelled_only_to_be_walked_created_or_reported() -> None:
    spellings, file_tests = _spellings("mounts.py")
    assert spellings == sorted(
        [
            # The marker's test, which takes the location form.
            "cache_entry_published: _projection_dir -> _marker_published",
            # The guarded creation, which judges its own destination.
            "check_pin_reachability: mounts_dir -> _establish_mounts_dir",
            # The cache directory, handed only to the guarded creation of its staging
            # directory.
            "hydrate_mounts: mounts_dir -> spelled",
            # The path `locate` reports, never read.
            "locate_mount: _projection_dir -> spelled",
            # The builders' own definitions, and the store's guarded creation.
            "_projection_dir: mounts_dir -> spelled",
            "retain_pin_in_store: _store_dir -> _establish_mounts_dir",
            "_store_dir: mounts_dir -> spelled",
            # The store's location.
            "_store_location: _store_dir -> resolved_under_root",
            # A pathspec handed to git, never opened; and the location form.
            "tracked_cache_files: '.leji', 'mounts' -> spelled",
            "tracked_cache_files: mounts_dir -> resolved_under_root",
            # The projection's location and the sidecar's.
            "verify_projection: _projection_dir -> resolved_under_root",
            "verify_projection: _projection_dir -> resolved_under_root",
        ]
    )
    # The one file test of the role's paths is the marker's, on its location.
    assert file_tests == ["_marker_published"]


def test_mounts_walk_the_validators_marker_test_takes_the_markers_location() -> None:
    tree = ast.parse((SRC_DIR / "validate.py").read_text(encoding="utf-8"))
    fn = next(
        n
        for n in ast.walk(tree)
        if isinstance(n, ast.FunctionDef) and n.name == "mount_projection_dir"
    )
    located = [
        n.targets[0].id
        for n in ast.walk(fn)
        if isinstance(n, ast.Assign)
        and isinstance(n.targets[0], ast.Name)
        and isinstance(n.value, ast.Call)
        and ast.unparse(n.value.func) == "resolved_under_root"
    ]
    tested = [
        ast.unparse(n.func.value)
        for n in ast.walk(fn)
        if isinstance(n, ast.Call)
        and isinstance(n.func, ast.Attribute)
        and n.func.attr == "is_file"
    ]
    assert located == ["marker"]
    assert tested == ["Path(marker)"]
