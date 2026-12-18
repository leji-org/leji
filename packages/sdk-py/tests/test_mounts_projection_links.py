"""Projected links in a mounted sibling, mirroring packages/sdk/test/mounts-projection-links.test.ts."""

import ast
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji.cli import main
from leji.manifest import load_manifest
from leji.mounts import (
    _create_resolver_file_exclusive,
    _projected_link_refusal,
    _publish_cache_entry,
    _resolver_file_name_refusal,
    _write_resolver_file,
    cache_key_for,
    hydrate_mounts,
    locate_mount,
    normalize_source,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
HOST_EXAMPLE = REPO_ROOT / "examples" / "multi-repo" / "core-context"
MOUNTS_SRC = Path(__file__).resolve().parents[1] / "src" / "leji" / "mounts.py"
POSIX_ONLY = pytest.mark.skipif(
    sys.platform == "win32", reason="POSIX only: these links are materialized on disk"
)
NAME = "acme-product-context"
IDENTITY = normalize_source("https://github.com/acme/product-context")
assert IDENTITY is not None


def git(cwd: Path, *args: str, stdin: str | None = None) -> str:
    env = {k: v for k, v in os.environ.items() if k != "GIT_DIR"}
    a = ["git", "-c", "user.name=T", "-c", "user.email=t@example.com", *args]
    r = subprocess.run(a, cwd=cwd, env=env, input=stdin, capture_output=True, text=True, check=True)
    return r.stdout.strip()


def mounted(
    tmp_path: Path,
    links: dict[str, str],
    *,
    root_path: str = "docs/",
    files: dict[str, str] | None = None,
    agents: dict[str, str] | None = None,
) -> tuple[str, Path, str]:
    """A sandbox holding a committed sibling and a host that mounts it at the pin,
    through a hint. The sibling's closure is its boot profile and one category index,
    beside two pages under ``docs/``; ``root_path`` decides the selection. The links
    (path to raw target) are staged straight into the index and committed on top."""
    sibling = tmp_path / "sibling"
    manifest: dict[str, object] = {"leji": "1.0", "name": NAME, "rootPath": root_path}
    manifest["bootProfilePath"] = "meta/boot-profile.md"
    manifest["categories"] = {"domain": {"indexes": ["docs/index/domain.md"]}}
    manifest["owners"] = {"primary": {"name": "Sibling Owner"}}
    if agents is not None:
        manifest["agents"] = agents
    all_files = {"leji.json": json.dumps(manifest) + "\n", "meta/boot-profile.md": "# Boot\n"}
    all_files |= {"docs/index/domain.md": "# Domain index\n", "docs/file.md": "# File\n"}
    all_files |= {"docs/sub/page.md": "# Page\n", **(files or {})}
    for rel, body in all_files.items():
        (sibling / rel).parent.mkdir(parents=True, exist_ok=True)
        (sibling / rel).write_text(body, encoding="utf-8")
    git(sibling, "init", "-q", "-b", "main")
    git(sibling, "add", "-A")
    git(sibling, "commit", "-q", "-m", "seed")
    for rel, target in links.items():
        oid = git(sibling, "hash-object", "-w", "--stdin", stdin=target)
        git(sibling, "update-index", "--add", "--cacheinfo", f"120000,{oid},{rel}")
    git(sibling, "commit", "-q", "--allow-empty", "-m", "links")
    pin = git(sibling, "rev-parse", "HEAD")
    host = tmp_path / "host"
    copy_tree(HOST_EXAMPLE, host)
    mp = host / "leji.json"
    m = json.loads(mp.read_text(encoding="utf-8"))
    m["federation"]["mounts"][0]["pin"] = pin
    mp.write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")
    (host / ".leji").mkdir(parents=True, exist_ok=True)
    (host / ".leji" / "mounts.local.json").write_text(
        json.dumps({"mounts": {NAME: {"repo": "../sibling"}}}) + "\n", encoding="utf-8"
    )
    return str(host), sibling, pin


def hydrate_one(host: str) -> dict:
    manifest = load_manifest(host).manifest
    assert manifest is not None
    return hydrate_mounts(host, manifest).outcomes[0]


def hydrate_cli(host: str, capsys) -> tuple[int, dict]:
    capsys.readouterr()
    code = main(["mounts", "hydrate", "--json", "--root", host])
    return code, json.loads(capsys.readouterr().out)


def state(directory: Path, skip: Path) -> list[str]:
    """Every entry under ``directory`` but ``skip``, with a file's bytes or a link's target."""
    out: list[str] = []
    for d, dirnames, filenames in os.walk(directory):
        dirnames[:] = sorted(n for n in dirnames if Path(d, n) != skip)
        for n in sorted([*filenames, *(x for x in os.listdir(d) if os.path.islink(Path(d, x)))]):
            p = Path(d, n)
            if p.is_symlink():
                out.append(f"{p} -> {os.readlink(p)}")
            elif p.is_file():
                st = os.lstat(p)
                out.append(f"{p} {st.st_mode} {p.read_bytes().hex()}")
    return sorted(set(out))


def cache_entry(host: str, pin: str) -> Path:
    return Path(host) / ".leji" / "mounts" / "cache" / cache_key_for(IDENTITY, pin)


def test_the_projected_link_cases_agree_with_the_shared_table() -> None:
    cases = json.loads(
        (REPO_ROOT / "fixtures" / "projection-links" / "cases.json").read_text(encoding="utf-8")
    )["cases"]
    assert cases
    for c in cases:
        links = [(link["path"], link["target"]) for link in c["links"]]
        assert _projected_link_refusal(c["files"], links, c["selected"]) == c["refusal"], c["name"]


def test_a_chain_of_255_followed_links_is_accepted_and_256_is_refused() -> None:
    def check(n: int) -> str | None:
        chain = [(f"docs/c{i}", "end.md" if i == n else f"c{i + 1}") for i in range(n + 1)]
        return _projected_link_refusal(["docs/end.md"], chain, ["docs"])

    assert check(255) is None
    assert check(256) == "symlink docs/c0 escapes the projection"


@POSIX_ONLY
@pytest.mark.parametrize("name", ["complete", "metadata.json", "COMPLETE"])
def test_a_link_at_a_cache_file_name_is_refused_and_nothing_outside_the_cache_changes(
    tmp_path: Path, capsys, name: str
) -> None:
    host, _sibling, _pin = mounted(tmp_path, {name: "docs/file.md"}, root_path=".")
    before = state(tmp_path, Path(host) / ".leji")
    code, doc = hydrate_cli(host, capsys)
    assert code == 1
    assert doc["ok"] is False
    outcome = doc["outcomes"][0]
    assert [outcome["status"], outcome["detail"]] == [
        "error",
        f"unsupported entry 120000 {name} in the pinned tree",
    ]
    manifest = load_manifest(host).manifest
    assert manifest is not None
    assert locate_mount(host, manifest, NAME)["present"] is False
    assert state(tmp_path, Path(host) / ".leji") == before


@POSIX_ONLY
def test_a_projected_link_is_judged_by_where_it_resolves(tmp_path: Path) -> None:
    host, _s, pin = mounted(
        tmp_path, {"docs/esc.md": "sub/up/../../outside.md", "docs/sub/up": ".."}
    )
    outcome = hydrate_one(host)
    assert [outcome["status"], outcome["detail"]] == [
        "error",
        "symlink docs/esc.md escapes the projection",
    ]
    assert not (cache_entry(host, pin) / "projection").exists()


@POSIX_ONLY
def test_a_path_beneath_a_link_in_another_letter_case_is_refused(tmp_path: Path) -> None:
    host, _s, _p = mounted(tmp_path, {"docs/Dl": "sub", "docs/dl/inner.md": "../file.md"})
    outcome = hydrate_one(host)
    assert [outcome["status"], outcome["detail"]] == [
        "error",
        "unsafe path in the pinned tree: docs/dl/inner.md",
    ]


@POSIX_ONLY
@pytest.mark.parametrize(
    ("plant", "written"),
    [("", True), ("file", False), ("link", False), ("dangling", False), ("dir", False)],
)
def test_the_cache_file_writer_creates_and_refuses_a_name_where_anything_already_stands(
    tmp_path: Path, plant: str, written: bool
) -> None:
    p = tmp_path / "complete"
    (tmp_path / "beside.txt").write_bytes(b"kept")
    if plant == "file":
        p.write_bytes(b"old")
        os.chmod(p, 0o600)
    elif plant in ("link", "dangling"):
        p.symlink_to("beside.txt" if plant == "link" else "absent.txt")
    elif plant == "dir":
        p.mkdir()
    assert _write_resolver_file(str(tmp_path), "complete", b"x") is written
    assert (tmp_path / "beside.txt").read_bytes() == b"kept"
    assert not (tmp_path / "absent.txt").exists()
    if written:
        assert p.read_bytes() == b"x"
    if plant == "file":
        assert p.read_bytes() == b"old"
        assert os.stat(p).st_mode & 0o777 == 0o600
    if plant == "link":
        assert os.readlink(p) == "beside.txt"
    if plant == "dir":
        assert list(p.iterdir()) == []


@POSIX_ONLY
def test_the_exclusive_create_reports_an_occupied_name_and_follows_nothing(tmp_path: Path) -> None:
    (tmp_path / "beside.txt").write_bytes(b"kept")
    (tmp_path / "to-file").symlink_to("beside.txt")
    assert _create_resolver_file_exclusive(str(tmp_path / "to-file"), b"x") is False
    assert (tmp_path / "beside.txt").read_bytes() == b"kept"
    assert os.readlink(tmp_path / "to-file") == "beside.txt"
    (tmp_path / "to-nothing").symlink_to("absent.txt")
    assert _create_resolver_file_exclusive(str(tmp_path / "to-nothing"), b"x") is False
    assert not (tmp_path / "absent.txt").exists()
    (tmp_path / "regular").write_bytes(b"kept")
    assert _create_resolver_file_exclusive(str(tmp_path / "regular"), b"x") is False
    assert (tmp_path / "regular").read_bytes() == b"kept"
    assert _create_resolver_file_exclusive(str(tmp_path / "fresh"), b"x") is True
    assert (tmp_path / "fresh").read_bytes() == b"x"


@POSIX_ONLY
@pytest.mark.parametrize(
    ("name", "kind"),
    [
        ("metadata.json", "link"),
        ("complete", "link"),
        ("complete", "dir"),
        ("metadata.json", "file"),
    ],
)
def test_publication_refuses_anything_at_a_cache_file_name(
    tmp_path: Path, name: str, kind: str
) -> None:
    cache_dir = tmp_path / "entry"
    staging = cache_dir / ".staging"
    (staging / "docs").mkdir(parents=True)
    (staging / "docs" / "file.md").write_bytes(b"# File\n")
    if kind == "link":
        (staging / name).symlink_to("docs/file.md")
    elif kind == "file":
        (staging / name).write_bytes(b"own\n")
    else:
        (staging / name).mkdir()
    r = _publish_cache_entry(str(tmp_path), str(cache_dir), str(staging), "{}\n")
    assert r == ("error", "the projection could not be published into the cache")
    assert list(cache_dir.iterdir()) == [], "no staging and no projection remain"


def test_the_cache_entrys_own_files_are_written_only_through_the_writer() -> None:
    tree = ast.parse(MOUNTS_SRC.read_text(encoding="utf-8"))
    helpers = {"_write_resolver_file", "_create_resolver_file_exclusive"}
    stray: list[str] = []
    written: list[str] = []
    for fn in tree.body:
        if not isinstance(fn, ast.FunctionDef):
            continue
        for node in ast.walk(fn):
            if not isinstance(node, ast.Call):
                continue
            callee = ast.unparse(node.func)
            text = ast.unparse(node)
            writes = callee in ("open", "os.open") or callee.endswith(
                (".write_text", ".write_bytes")
            )
            if (
                writes
                and fn.name not in helpers
                and any(m in text for m in ("metadata.json", "'complete'", "_complete_marker"))
            ):
                stray.append(text)
            if callee == "_write_resolver_file":
                written.append(f"{fn.name}: {ast.unparse(node.args[1])}")
    assert stray == []
    assert written == [
        "_publish_cache_entry: 'metadata.json'",
        "_publish_cache_entry: 'complete'",
        "verify_projection: 'complete'",
        "verify_projection: 'metadata.json'",
    ]


@POSIX_ONLY
def test_a_link_beside_a_directory_the_filesystem_folds_onto_its_name_fails_extraction(
    tmp_path: Path,
) -> None:
    # A pair the case rule keeps apart and a case-insensitive filesystem may not.
    probe = tmp_path / "probe"
    probe.mkdir()
    (probe / "\u00e9").write_bytes(b"")
    if not (probe / "\u00c9").exists():
        pytest.skip("this filesystem keeps \u00e9 and \u00c9 apart, so the shape cannot arise here")
    host, _s, pin = mounted(tmp_path, {"docs/\u00c9": "sub", "docs/\u00e9/inner.md": "../file.md"})
    with pytest.raises(FileExistsError):
        hydrate_one(host)
    entry = cache_entry(host, pin)
    staging = [n for n in os.listdir(entry) if n.startswith(".staging-")]
    assert len(staging) == 1
    assert os.listdir(entry / staging[0] / "docs" / "sub") == ["page.md"]


@POSIX_ONLY
def test_projected_links_that_resolve_inside_are_published_verbatim_and_verify(
    tmp_path: Path,
) -> None:
    links = {
        "docs/back.md": "dl/../file.md",
        "docs/chain.md": "via-dl.md",
        "docs/crit.md": "../meta/boot-profile.md",
        "docs/dangling.md": "sub/missing.md",
        "docs/dl": "sub/",
        "docs/notes.md": "notes:draft.md",
        "docs/self": ".",
        "docs/sub/up.md": "../file.md",
        "docs/via-dl.md": "dl/page.md",
    }
    host, _s, pin = mounted(tmp_path, links)
    assert hydrate_one(host)["status"] == "hydrated"
    projection = cache_entry(host, pin) / "projection"
    for rel, target in links.items():
        assert os.readlink(projection.joinpath(*rel.split("/"))) == target, rel
    manifest = load_manifest(host).manifest
    assert manifest is not None
    assert locate_mount(host, manifest, NAME)["verified"] is True
    assert hydrate_one(host)["status"] == "cached"


def test_leji_status_reports_a_projected_link_that_resolves_outside(tmp_path: Path, capsys) -> None:
    _h, sibling, _p = mounted(
        tmp_path, {"docs/esc.md": "sub/up/../../outside.md", "docs/sub/up": ".."}
    )
    capsys.readouterr()
    main(["status", "--json", "--root", str(sibling)])
    projection = json.loads(capsys.readouterr().out)["projection"]
    assert [projection["state"], projection["detail"]] == [
        "fail",
        "symlink docs/esc.md escapes the projection",
    ]


def test_a_directory_at_a_cache_file_name_is_the_mount_error_and_the_run_goes_on(
    tmp_path: Path, capsys
) -> None:
    host, sibling, pin = mounted(
        tmp_path, {}, root_path=".", files={"complete/held.md": "# Held\n"}
    )
    # A second mount of the same repository at a later commit without the directory.
    git(sibling, "rm", "-r", "-q", "complete")
    git(sibling, "commit", "-q", "-m", "conforming")
    conforming = git(sibling, "rev-parse", "HEAD")
    mp = Path(host) / "leji.json"
    m = json.loads(mp.read_text(encoding="utf-8"))
    m["federation"]["mounts"].append(
        {**m["federation"]["mounts"][0], "name": "acme-second", "pin": conforming}
    )
    mp.write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8")
    hint = {"mounts": {NAME: {"repo": "../sibling"}, "acme-second": {"repo": "../sibling"}}}
    (Path(host) / ".leji" / "mounts.local.json").write_text(
        json.dumps(hint) + "\n", encoding="utf-8"
    )
    code, doc = hydrate_cli(host, capsys)
    assert code == 1
    assert [[o["name"], o["status"], o.get("detail")] for o in doc["outcomes"]] == [
        [NAME, "error", "the projection could not be published into the cache"],
        ["acme-second", "hydrated", None],
    ]
    assert os.listdir(cache_entry(host, pin)) == [], "no projection and no staging remain"


def test_a_drive_qualified_link_target_is_refused_before_extraction(tmp_path: Path) -> None:
    host, _s, pin = mounted(tmp_path, {"docs/l.md": "C:/x"})
    outcome = hydrate_one(host)
    assert [outcome["status"], outcome["detail"], outcome.get("projectionFailed")] == [
        "error",
        "unsafe symlink target in docs/l.md",
        True,
    ]
    assert os.listdir(cache_entry(host, pin)) == []


@POSIX_ONLY
def test_a_link_that_steps_out_of_a_name_the_projection_does_not_create_is_refused(
    tmp_path: Path,
) -> None:
    host, _s, _p = mounted(tmp_path, {"docs/l.md": "missing/../file.md"})
    outcome = hydrate_one(host)
    assert [outcome["status"], outcome["detail"]] == [
        "error",
        "symlink docs/l.md escapes the projection",
    ]


def test_a_link_at_a_cache_file_name_is_refused_even_when_the_closure_is_incomplete(
    tmp_path: Path, capsys
) -> None:
    host, _s, _p = mounted(
        tmp_path,
        {"complete": "docs/file.md"},
        root_path=".",
        agents={"core": "profiles/missing.md"},
    )
    code, doc = hydrate_cli(host, capsys)
    assert code == 1
    outcome = doc["outcomes"][0]
    assert [outcome["status"], outcome["detail"]] == [
        "error",
        "unsupported entry 120000 complete in the pinned tree",
    ]


def test_the_cache_file_name_cases_agree_with_the_shared_table() -> None:
    table = REPO_ROOT / "fixtures" / "projection-links" / "resolver-file-names.json"
    cases = json.loads(table.read_text(encoding="utf-8"))["cases"]
    assert cases
    for c in cases:
        assert _resolver_file_name_refusal(c["mode"], c["path"]) == c["refusal"], c["name"]


@pytest.mark.parametrize("name", ["metadata.json", "complete", "Metadata.JSON"])
def test_a_file_at_the_cache_file_name_is_refused_and_nothing_is_published(
    tmp_path: Path, capsys, name: str
) -> None:
    host, _s, pin = mounted(tmp_path, {}, root_path=".", files={name: '{ "own": true }\n'})
    code, doc = hydrate_cli(host, capsys)
    assert code == 1
    assert doc["ok"] is False
    outcome = doc["outcomes"][0]
    assert [outcome["status"], outcome["detail"], outcome["projectionFailed"]] == [
        "error",
        f"unsupported entry 100644 {name} in the pinned tree",
        True,
    ]
    manifest = load_manifest(host).manifest
    assert manifest is not None
    assert locate_mount(host, manifest, NAME)["present"] is False
    assert os.listdir(cache_entry(host, pin)) == [], "no projection and no staging remain"


def test_a_file_at_both_cache_file_names_is_refused_naming_the_first_listed_complete(
    tmp_path: Path, capsys
) -> None:
    files = {"metadata.json": "{}\n", "complete": "own\n"}
    host, _s, _p = mounted(tmp_path, {}, root_path=".", files=files)
    code, doc = hydrate_cli(host, capsys)
    assert code == 1
    outcome = doc["outcomes"][0]
    assert [outcome["status"], outcome["detail"]] == [
        "error",
        "unsupported entry 100644 complete in the pinned tree",
    ]


def test_a_file_a_manifest_path_puts_at_a_cache_file_name_is_refused(tmp_path: Path) -> None:
    host, _s, _p = mounted(
        tmp_path, {}, agents={"core": "complete"}, files={"complete": "# Core\n"}
    )
    outcome = hydrate_one(host)
    assert [outcome["status"], outcome["detail"]] == [
        "error",
        "unsupported entry 100644 complete in the pinned tree",
    ]


def test_files_at_the_cache_file_names_below_the_top_are_published_as_committed(
    tmp_path: Path,
) -> None:
    files = {
        "docs/metadata.json": '{ "own": true }\n',
        "docs/complete": "own\n",
        "metadata.json": '{ "top": true }\n',
    }
    host, _s, pin = mounted(tmp_path, {}, files=files)
    assert hydrate_one(host)["status"] == "hydrated"
    projection = cache_entry(host, pin) / "projection"
    for rel in ("docs/metadata.json", "docs/complete"):
        assert (projection / rel).read_text(encoding="utf-8") == files[rel], rel
    assert (projection / "metadata.json").read_text(encoding="utf-8") != files["metadata.json"]
    manifest = load_manifest(host).manifest
    assert manifest is not None
    assert locate_mount(host, manifest, NAME)["verified"] is True
    assert hydrate_one(host)["status"] == "cached"


def test_leji_status_reports_a_file_at_a_cache_file_name(tmp_path: Path, capsys) -> None:
    _h, sibling, _p = mounted(tmp_path, {}, root_path=".", files={"metadata.json": "{}\n"})
    capsys.readouterr()
    main(["status", "--json", "--root", str(sibling)])
    projection = json.loads(capsys.readouterr().out)["projection"]
    assert [projection["state"], projection["detail"]] == [
        "fail",
        "unsupported entry 100644 metadata.json in the pinned tree",
    ]


def test_a_file_at_a_cache_file_name_is_refused_even_when_the_closure_is_incomplete(
    tmp_path: Path, capsys
) -> None:
    files = {"complete": "own\n"}
    agents = {"core": "profiles/missing.md"}
    host, _s, _p = mounted(tmp_path, {}, root_path=".", agents=agents, files=files)
    code, doc = hydrate_cli(host, capsys)
    assert code == 1
    outcome = doc["outcomes"][0]
    assert [outcome["status"], outcome["detail"]] == [
        "error",
        "unsupported entry 100644 complete in the pinned tree",
    ]
