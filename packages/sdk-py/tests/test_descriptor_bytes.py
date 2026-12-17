"""The Python SDK's raw descriptors read and write the bytes on disk, on every platform.

Windows opens a descriptor in text mode unless the open asks for binary mode: a raw read
then drops the carriage return of each line ending and stops at the first ``0x1a`` byte,
and a raw write adds a carriage return before each line feed. The verified read and the
export's descriptor copy move bytes with ``os.read`` and ``os.write``, so their opens ask
for binary mode. These tests have no counterpart in the Node or Go suites, because neither
runtime's file API has a text mode.

Every source is written with ``write_bytes()`` and every result is read back with
``read_bytes()``, so the tests' own file handling never translates. On Linux and macOS
these pin the bytes read and written today; only a run on Windows shows a translating
descriptor, and the source scan below makes one visible on any host.
"""

from __future__ import annotations

import ast
import os
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import pytest

from leji import export_cmd, fsx
from leji.fsx import open_verified_source, read_all, verified_target_read, write_file_atomic_guarded
from leji.leji_ignore import ensure_leji_ignore_file

SRC_DIR = Path(__file__).resolve().parents[1] / "src" / "leji"

#: Each one crosses a byte a text-mode descriptor changes. The last is longer than the
#: 64 KiB chunk both read loops use, with its ``0x1a`` past the first chunk.
CONTENTS: dict[str, bytes] = {
    "line_feeds": b"a\nb\n",
    "carriage_return_line_feeds_and_0x1a": b"a\r\nb\x1ac\n",
    "png_signature": b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR",
    "past_one_chunk": b"x\r\n" * 30000 + b"\x1a" + b"tail\n",
}


def _root(tmp_path: Path) -> Path:
    """A temp repository root, realpath-resolved (macOS hands out /var -> /private/var)."""
    return Path(os.path.realpath(tmp_path))


def _source(root: Path, name: str, content: bytes) -> Path:
    path = root / "docs" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return path


def _through_the_target_read(root: Path, path: Path) -> bytes:
    read = verified_target_read(str(root), str(path), None)
    assert read.status == "regular"
    return read.data


def _through_the_source_descriptor(root: Path, path: Path) -> bytes:
    src = open_verified_source(str(path), lambda real: real == str(path), str(root))
    assert src.fd is not None
    try:
        return read_all(src.fd)
    finally:
        os.close(src.fd)


READERS: dict[str, Callable[[Path, Path], bytes]] = {
    "verified_target_read": _through_the_target_read,
    "open_verified_source": _through_the_source_descriptor,
}


@pytest.mark.parametrize("content_name", list(CONTENTS))
@pytest.mark.parametrize("reader_name", list(READERS))
def test_a_verified_read_returns_every_byte(
    tmp_path: Path, reader_name: str, content_name: str
) -> None:
    root = _root(tmp_path)
    content = CONTENTS[content_name]
    path = _source(root, content_name, content)
    assert READERS[reader_name](root, path) == content


@pytest.mark.parametrize("content_name", list(CONTENTS))
def test_the_export_copy_writes_every_byte(tmp_path: Path, content_name: str) -> None:
    root = _root(tmp_path)
    content = CONTENTS[content_name]
    path = _source(root, content_name, content)
    dest = root / ".leji" / "dist" / "content" / content_name
    src = open_verified_source(str(path), lambda real: real == str(path), str(root))
    assert src.fd is not None
    try:
        export_cmd._copy_from_descriptor(src.fd, root, dest)
    finally:
        os.close(src.fd)
    assert dest.read_bytes() == content


@pytest.mark.parametrize(
    ("standing", "outcome"),
    [
        (b"*\n", "present"),
        (b"*\r\n", "present"),
        (b"*\r", "left-as-is"),
        (b"*\n\x1a!keep\n", "left-as-is"),
    ],
    ids=[
        "its_own_bytes",
        "carriage_return_line_feed",
        "a_lone_carriage_return",
        "a_rule_after_0x1a",
    ],
)
def test_a_standing_ignore_file_is_judged_by_its_bytes(
    tmp_path: Path, standing: bytes, outcome: str
) -> None:
    root = _root(tmp_path)
    path = root / ".leji" / ".gitignore"
    path.parent.mkdir()
    path.write_bytes(standing)
    assert ensure_leji_ignore_file(str(root)) == outcome
    assert path.read_bytes() == standing


@pytest.mark.parametrize(
    "content",
    [b"a\r\nb\r\n", b"a\nb\n", b"a\r\nb\nc\x1ad\r\n"],
    ids=["carriage_return_line_feeds", "line_feeds", "mixed_with_0x1a"],
)
def test_a_file_read_and_written_back_keeps_every_byte(tmp_path: Path, content: bytes) -> None:
    root = _root(tmp_path)
    path = _source(root, "kept.txt", content)
    read = verified_target_read(str(root), str(path), None)
    assert read.status == "regular"
    assert write_file_atomic_guarded(str(root), str(path), None, read.text()).ok
    assert path.read_bytes() == content


def test_the_module_binary_flag_is_the_platform_flag() -> None:
    # The scan below checks that the flag is spelled at each open; this checks that the
    # spelling carries the platform's bit, so a constant set to zero fails on Windows.
    assert fsx._O_BINARY == getattr(os, "O_BINARY", 0)


def test_a_descriptor_opened_without_the_binary_flag_is_translated_where_the_platform_has_one(
    tmp_path: Path,
) -> None:
    # What the opens above guard against, measured on the platform the run is on: where
    # the platform has a text mode, a descriptor opened without the flag does not read
    # the file's bytes and does not write the bytes given. It asserts that the bytes
    # differ, not what the runtime makes of them.
    root = _root(tmp_path)
    source = root / "source.bin"
    source.write_bytes(b"a\r\nb\x1ac\n")
    fd = os.open(str(source), os.O_RDONLY)
    try:
        read = read_all(fd)
    finally:
        os.close(fd)
    target = root / "target.bin"
    fd = os.open(str(target), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    try:
        os.write(fd, b"a\nb\n")
    finally:
        os.close(fd)
    if hasattr(os, "O_BINARY"):
        assert read != b"a\r\nb\x1ac\n"
        assert target.read_bytes() != b"a\nb\n"
    else:
        assert read == b"a\r\nb\x1ac\n"
        assert target.read_bytes() == b"a\nb\n"


def test_a_child_process_pipe_is_read_as_bytes() -> None:
    # The way leji reads a child's output: a raw read of the descriptor of the pipe
    # ``Popen`` made, which needs no flag of its own because the binary file object
    # ``Popen`` wraps around it sets binary mode on that descriptor.
    child = "import sys\nsys.stdout.buffer.write(b'a\\r\\nb\\x1ac\\n')\nsys.stdout.buffer.flush()\n"
    proc = subprocess.Popen(
        [sys.executable, "-c", child], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE
    )
    assert proc.stdout is not None
    try:
        assert proc.wait(timeout=30) == 0
        assert os.read(proc.stdout.fileno(), 64) == b"a\r\nb\x1ac\n"
    finally:
        proc.stdout.close()


# A check that fails on any host: on Linux and macOS the binary flag is 0, so a raw
# descriptor opened without it reads and writes the same bytes as one opened with it,
# and this scan is what shows the difference on such a host. A call to ``os.open`` is a
# hit when both hold:
#
# - its flags do not carry the binary flag: no name or attribute ending in ``O_BINARY``
#   is an operand of the flags' top-level ``|`` (one nested in another operator, or
#   masked, does not count). Flags that are one name are read at every assignment to
#   that name in the same function, and each must carry it;
# - its descriptor may move bytes raw. Only two uses are known not to: a call that moves
#   no bytes (``os.fstat``, ``os.close``, ``os.fchmod``, ``os.fsync``), and the first
#   argument of ``os.fdopen`` or ``open`` with a binary mode, since a file object sets
#   binary mode on the descriptor it is handed. Any other use, a raw read or write or
#   the descriptor returned to a caller among them, is taken as moving bytes raw.
#
# The scan is bounded to ``os.open``; the source audit names every other way this SDK
# reaches a raw write.

_MOVES_NO_BYTES = frozenset({"fstat", "close", "fchmod", "fsync"})
_SCOPES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.Module)


class _DescriptorScan:
    """One module's raw ``os.open`` calls, judged by the rule above."""

    def __init__(self, tree: ast.Module) -> None:
        self.tree = tree
        self.modules: set[str] = set()
        self.functions: dict[str, str] = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name == "os":
                        self.modules.add(alias.asname or "os")
            elif isinstance(node, ast.ImportFrom) and node.module == "os" and node.level == 0:
                for alias in node.names:
                    self.functions[alias.asname or alias.name] = alias.name
        self.parents: dict[ast.AST, ast.AST] = {
            child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)
        }

    def _os_function(self, call: ast.Call) -> str | None:
        func = call.func
        if (
            isinstance(func, ast.Attribute)
            and isinstance(func.value, ast.Name)
            and func.value.id in self.modules
        ):
            return func.attr
        return self.functions.get(func.id) if isinstance(func, ast.Name) else None

    def _scope(self, node: ast.AST) -> ast.AST:
        here = self.parents.get(node)
        while here is not None and not isinstance(here, _SCOPES):
            here = self.parents.get(here)
        return here if here is not None else self.tree

    def _flags_carry(self, flags: ast.expr, scope: ast.AST) -> bool:
        if _carries(flags):
            return True
        if not isinstance(flags, ast.Name):
            return False
        stores = [
            node
            for node in ast.walk(scope)
            if isinstance(node, ast.Name)
            and node.id == flags.id
            and not isinstance(node.ctx, ast.Load)
            and self._scope(node) is scope
        ]
        owners = [self.parents[store] for store in stores]
        assigned = [o for o in owners if isinstance(o, (ast.Assign, ast.AnnAssign))]
        return (
            bool(assigned)
            and all(isinstance(o, (ast.Assign, ast.AnnAssign, ast.AugAssign)) for o in owners)
            and all(o.value is not None and _carries(o.value) for o in assigned)
            and all(isinstance(o.op, ast.BitOr) for o in owners if isinstance(o, ast.AugAssign))
        )

    def _moves_no_bytes(self, use: ast.expr) -> bool:
        call = self.parents.get(use)
        if not isinstance(call, ast.Call) or not call.args or call.args[0] is not use:
            return False
        name = self._os_function(call)
        if name in _MOVES_NO_BYTES:
            return True
        builtin_open = isinstance(call.func, ast.Name) and call.func.id == "open" and name is None
        if name != "fdopen" and not builtin_open:
            return False
        mode = call.args[1] if len(call.args) > 1 else None
        for keyword in call.keywords:
            if keyword.arg == "mode":
                mode = keyword.value
        return isinstance(mode, ast.Constant) and isinstance(mode.value, str) and "b" in mode.value

    def _may_move_bytes_raw(self, call: ast.Call, scope: ast.AST) -> bool:
        holder = self.parents.get(call)
        if not (
            isinstance(holder, ast.Assign)
            and len(holder.targets) == 1
            and isinstance(holder.targets[0], ast.Name)
        ):
            return not self._moves_no_bytes(call)
        name = holder.targets[0].id
        uses = [
            node
            for node in ast.walk(scope)
            if isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, ast.Load)
        ]
        return any(not self._moves_no_bytes(use) for use in uses)

    def hits(self) -> list[tuple[int, str]]:
        found: list[tuple[int, str]] = []
        for call in ast.walk(self.tree):
            if not isinstance(call, ast.Call) or self._os_function(call) != "open":
                continue
            flags: ast.expr | None = call.args[1] if len(call.args) > 1 else None
            for keyword in call.keywords:
                if keyword.arg == "flags":
                    flags = keyword.value
            scope = self._scope(call)
            if flags is not None and self._flags_carry(flags, scope):
                continue
            if self._may_move_bytes_raw(call, scope):
                where = getattr(scope, "name", "(top level)")
                found.append((call.lineno, where))
        return found


def _operands(flags: ast.expr) -> list[ast.expr]:
    """The operands of the expression's top-level ``|``, however it is grouped."""
    if isinstance(flags, ast.BinOp) and isinstance(flags.op, ast.BitOr):
        return _operands(flags.left) + _operands(flags.right)
    return [flags]


def _carries(flags: ast.expr) -> bool:
    return any(
        (isinstance(op, ast.Name) and op.id.endswith("O_BINARY"))
        or (isinstance(op, ast.Attribute) and op.attr.endswith("O_BINARY"))
        for op in _operands(flags)
    )


def test_no_raw_descriptor_is_opened_without_the_binary_flag() -> None:
    files = sorted(SRC_DIR.rglob("*.py"))
    assert files, "the scan loaded no source files"
    hits = [
        f"{path.relative_to(SRC_DIR).as_posix()}:{line} {where}"
        for path in files
        for line, where in _DescriptorScan(ast.parse(path.read_text(encoding="utf-8"))).hits()
    ]
    assert hits == [], (
        f"a descriptor that may move bytes raw, opened without the binary flag: "
        f"{', '.join(hits)}\n"
        "Add the module's binary flag (fsx._O_BINARY) as an operand of the flags' top-level |, "
        'or hand the descriptor to a binary file object (os.fdopen(fd, "wb")) and to nothing else.'
    )
