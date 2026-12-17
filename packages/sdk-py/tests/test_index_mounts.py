"""`leji index` on a context layer that declares mounts: the mount records it writes
(mirrors the Node and Go SDKs, whose indexes the committed examples hold)."""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from pathlib import Path

import pytest
from helpers.copytree import copy_tree

from leji.cli import main

REPO_ROOT = Path(__file__).resolve().parents[3]
HOST = REPO_ROOT / "examples" / "multi-repo" / "core-context"
PLAIN = REPO_ROOT / "examples" / "monorepo"
INDEX = Path("docs") / "context-index.json"

# Every key the index schema defines for a mount record, in the order the Node and Go
# SDKs write them. Written out here rather than imported, so the test does not agree
# with the list it checks by construction.
MOUNT_KEYS = [
    "name",
    "source",
    "pin",
    "trackingRef",
    "owner",
    "role",
    "categories",
    "topics",
    "requiredWhen",
]

# The values a regenerated index may hold apart from the committed one: `generatedAt`
# is the run's time, the generator's `version` is the installed package's, and
# `lastModified` is today's date outside git.
VOLATILE = re.compile(r'"(generatedAt|lastModified|version)": "[^"]*"')


def _copy(src: Path, tmp_path: Path) -> Path:
    root = tmp_path / "layer"
    copy_tree(src, root)
    return root


def _stable(text: str) -> str:
    return VOLATILE.sub(lambda m: f'"{m.group(1)}": "<VOLATILE>"', text)


def _written(root: Path) -> str:
    return (root / INDEX).read_text(encoding="utf-8")


def _without_tracking_ref(mount: dict) -> None:
    del mount["trackingRef"]


def _required_keys_and_owner_contact(mount: dict) -> None:
    for key in ["trackingRef", "role", "categories", "topics", "requiredWhen"]:
        del mount[key]
    mount["owner"] = {"name": "Product team", "contact": "product@acme.example"}


def test_index_writes_every_mount_key_in_order_and_its_own_check_passes(tmp_path: Path) -> None:
    root = _copy(HOST, tmp_path)
    assert main(["index", "--root", str(root)]) == 0
    mount = json.loads(_written(root))["mounts"][0]
    assert list(mount) == MOUNT_KEYS
    assert main(["index", "--check", "--root", str(root)]) == 0


def test_index_with_mounts_is_the_committed_one(tmp_path: Path) -> None:
    root = _copy(HOST, tmp_path)
    assert main(["index", "--root", str(root)]) == 0
    assert _stable(_written(root)) == _stable((HOST / INDEX).read_text(encoding="utf-8"))


@pytest.mark.parametrize(
    ("edit", "keys", "owner_keys"),
    [
        (_without_tracking_ref, [k for k in MOUNT_KEYS if k != "trackingRef"], ["name"]),
        (
            _required_keys_and_owner_contact,
            ["name", "source", "pin", "owner"],
            ["name", "contact"],
        ),
    ],
    ids=["no trackingRef", "required keys, owner with a contact"],
)
def test_index_leaves_out_the_mount_keys_the_manifest_does_not_declare(
    tmp_path: Path,
    edit: Callable[[dict], None],
    keys: list[str],
    owner_keys: list[str],
) -> None:
    root = _copy(HOST, tmp_path)
    # Rewritten the way the other manifest-editing tests do it: this is test input,
    # not output whose bytes are compared.
    path = root / "leji.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    edit(manifest["federation"]["mounts"][0])
    path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    assert main(["index", "--root", str(root)]) == 0
    mount = json.loads(_written(root))["mounts"][0]
    assert list(mount) == keys
    assert list(mount["owner"]) == owner_keys
    assert main(["index", "--check", "--root", str(root)]) == 0


def test_index_without_mounts_is_the_committed_one(tmp_path: Path) -> None:
    root = _copy(PLAIN, tmp_path)
    assert main(["index", "--root", str(root)]) == 0
    written = _written(root)
    assert "mounts" not in json.loads(written)
    assert _stable(written) == _stable((PLAIN / INDEX).read_text(encoding="utf-8"))
