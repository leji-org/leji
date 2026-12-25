"""The role rule under another name for the private tree: which entry a name is, and what
every guard answers for it. The disk's answers are planted, so each case is decided the
same way on every host; the last test asks the host's own disk.

Mirrors packages/sdk/test/layout.test.ts.
"""

from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace
from typing import Any, NamedTuple

import pytest

from leji import layout
from leji.fsx import rm_guarded, write_file_guarded
from leji.layout import TargetVerdict, leji_role, servable_path, writable_target

#: What a lookup of one name answers: a device and file number, or the error it raises.
_Answer = tuple[int, int] | OSError

_ROOT = os.path.abspath(os.path.join(os.sep, "planted", "repo"))
_ONE = (1, 7)


class _Judged(NamedTuple):
    own: TargetVerdict
    plain: TargetVerdict
    served: bool
    role: str


@pytest.fixture
def judged(monkeypatch: pytest.MonkeyPatch) -> Any:
    """The three guards' answers for a path under the planted root, with each name answered
    from ``held`` and absent when it is not there. A lookup that follows a link is an
    error: the stand-in has none."""

    def judge(held: dict[str, _Answer], *rel: str) -> _Judged:
        def lstat(asked: str) -> SimpleNamespace:
            answer = held.get(os.path.relpath(asked, _ROOT))
            if answer is None:
                raise FileNotFoundError(asked)
            if isinstance(answer, OSError):
                raise answer
            return SimpleNamespace(st_dev=answer[0], st_ino=answer[1])

        real = os
        stand_in = SimpleNamespace(sep=os.sep, path=os.path, lstat=lstat)
        monkeypatch.setattr(layout, "os", stand_in)
        try:
            at = os.path.join(_ROOT, *rel)
            return _Judged(
                writable_target(_ROOT, at, ".leji/dist"),
                writable_target(_ROOT, at, None),
                servable_path(_ROOT, at),
                leji_role(_ROOT, at),
            )
        finally:
            monkeypatch.setattr(layout, "os", real)

    return judge


def _is_private(got: _Judged, role: str, what: str) -> None:
    refused = TargetVerdict(role=role)
    assert got == _Judged(refused, refused, False, role), what


def _is_ordinary(got: _Judged, what: str) -> None:
    allowed = TargetVerdict(ok=True)
    assert got[:3] == (allowed, allowed, True), what


def test_role_rule_a_name_that_is_the_same_entry_as_leji_is_the_private_tree(judged: Any) -> None:
    for rel, role in [
        ([".LEJI"], ""),
        ([".LEJI", "dist"], "dist"),
        ([".LEJI", "dist", "index.html"], "dist"),
        ([".LEJI", "viewer", "index.html"], "viewer"),
        ([".LEJI", "mounts", "other", "a.md"], "mounts"),
    ]:
        _is_private(judged({".leji": _ONE, ".LEJI": _ONE}, *rel), role, "/".join(rel))
    # The disk decides, not the letters.
    _is_private(judged({".leji": _ONE, "other": _ONE}, "other", "work", "x"), "work", "any name")


def test_role_rule_a_name_that_is_another_entry_is_a_folder_of_its_own(judged: Any) -> None:
    rows: list[tuple[str, dict[str, _Answer]]] = [
        ("another file number", {".leji": _ONE, ".LEJI": (1, 8)}),
        ("another device", {".leji": _ONE, ".LEJI": (2, 7)}),
        (".leji absent", {".LEJI": _ONE}),
        ("the name absent", {".leji": _ONE}),
    ]
    for what, held in rows:
        _is_ordinary(judged(held, ".LEJI", "dist", "x"), what)


def test_role_rule_a_lookup_that_fails_otherwise_is_the_private_tree(judged: Any) -> None:
    rows: list[dict[str, _Answer]] = [
        {".leji": OSError(5, "planted"), ".LEJI": _ONE},
        {".leji": _ONE, ".LEJI": PermissionError(13, "planted")},
        {".leji": OSError(5, "planted")},
        {".LEJI": OSError(5, "planted")},
        # An entry Windows cannot open has no file number, so nothing tells it apart.
        {".leji": (1, 0), ".LEJI": _ONE},
        {".leji": _ONE, ".LEJI": (1, 0)},
    ]
    for held in rows:
        _is_private(judged(held, ".LEJI", "dist", "x"), "dist", str(held))


#: Unicode's Default_Ignorable_Code_Point as its ranges, the same rows in the three SDKs.
_IGNORABLE = [
    (0xAD, 0xAD),
    (0x34F, 0x34F),
    (0x61C, 0x61C),
    (0x115F, 0x1160),
    (0x17B4, 0x17B5),
    (0x180B, 0x180F),
    (0x200B, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x206F),
    (0x3164, 0x3164),
    (0xFE00, 0xFE0F),
    (0xFEFF, 0xFEFF),
    (0xFFA0, 0xFFA0),
    (0xFFF0, 0xFFF8),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
]


def test_role_rule_where_neither_stands_the_name_decides(judged: Any) -> None:
    # Each range by its ends and its middle, and by the characters on either side of it.
    ignored = [chr(c) for a, b in _IGNORABLE for c in (a, (a + b) // 2, b)]
    assert {"\u200b", "\u00ad", "\ufe0f"} <= set(ignored), "in the planted list"
    beside = [chr(c) for a, b in _IGNORABLE for c in (a - 1, b + 1)]
    for name in [
        ".LEJI",
        ".Leji",
        ".lejI",
        *(f".le{c}ji" for c in ignored),
        "".join(ignored) + ".LEJI",
    ]:
        _is_private(judged({}, name, "dist", "x"), "dist", ascii(name))
    for name in [
        "leji",
        ".lejis",
        ".lej",
        ".lej\u0130",
        ".lej\u0131",
        "docs",
        *(f".le{c}ji" for c in beside),
    ]:
        _is_ordinary(judged({}, name, "dist", "x"), ascii(name))


def test_role_rule_the_exact_name_keeps_its_roles_and_only_the_first_name_is_asked(
    judged: Any,
) -> None:
    held: dict[str, _Answer] = {".leji": _ONE, ".LEJI": _ONE}
    dist = judged(held, ".leji", "dist", "x")
    assert dist == _Judged(TargetVerdict(ok=True), TargetVerdict(role="dist"), False, "dist")
    assert judged(held, ".leji", "viewer", "x").served is True
    role = judged(held, ".leji", "DIST").own
    assert role == TargetVerdict(role="DIST"), "a role is compared exactly"
    _is_ordinary(judged(held, "docs", ".LEJI", "dist"), "a folder further down")
    outside = writable_target(_ROOT, os.path.join(os.path.dirname(_ROOT), ".LEJI"), None)
    assert outside == TargetVerdict(outside_root=True)


def test_role_rule_on_this_disk(tmp_path: Path) -> None:
    root = Path(os.path.realpath(tmp_path)) / "repo"
    other = root / ".LEJI" / "mounts" / "other"
    other.mkdir(parents=True)
    (other / "held.md").write_text("held\n", encoding="utf-8")
    link = os.path.join(".LEJI", "mounts", "other")
    os.symlink(link, root / "docs", target_is_directory=True)
    one = (root / ".leji").exists()
    verdict = TargetVerdict(role="mounts") if one else TargetVerdict(ok=True)
    page = root / "docs" / "new.md"
    assert write_file_guarded(str(root), str(page), None, "x") == verdict, "the write"
    assert page.exists() is not one
    cleared = rm_guarded(str(root), str(root / ".LEJI" / "mounts"), ".leji/mounts")
    assert cleared == verdict, "the clear"
    assert (other / "held.md").exists() is one
    # The first write cannot make the tree under another name.
    fresh = root.parent / "fresh"
    fresh.mkdir()
    assert not write_file_guarded(str(fresh), str(fresh / ".Leji" / "x"), ".leji/dist", "x").ok
    assert os.listdir(fresh) == []
