"""Reads of the disk that fail in a test, one at a time."""

import builtins
import io
import os
from collections.abc import Callable
from typing import Any, TypeVar

import pytest

T = TypeVar("T")

#: The calls of ``os`` that read the disk.
READS = ["access", "listdir", "lstat", "open", "readlink", "scandir", "stat"]


def disk_fails(patch: pytest.MonkeyPatch, fails: Callable[[str], bool]) -> None:
    """Make each call that reads the disk fail with an I/O error where ``fails`` says so. It
    is told what the call was handed first: a path, or a descriptor."""

    def planted(call: Callable[..., Any]) -> Callable[..., Any]:
        def read(*args: Any, **kwargs: Any) -> Any:
            if fails(str(args[0]) if args else "."):
                raise OSError(5, "planted")
            return call(*args, **kwargs)

        return read

    for name in READS:
        patch.setattr(os, name, planted(getattr(os, name)))
    patch.setattr(io, "open", planted(io.open))
    patch.setattr(builtins, "open", io.open)


def each_read_fails(patch: pytest.MonkeyPatch, act: Callable[[], T]) -> list[T | OSError]:
    """What ``act`` answers with each of its reads of the disk failing once, in turn. An
    answer may be the error the failed read became."""

    def with_failing(nth: int) -> tuple[T | OSError, int]:
        made: list[str] = []

        def fails(at: str) -> bool:
            made.append(at)
            return len(made) == nth

        with patch.context() as planted:
            disk_fails(planted, fails)
            try:
                answer: T | OSError = act()
            except OSError as e:
                answer = e
        return answer, len(made)

    return [with_failing(nth)[0] for nth in range(1, with_failing(0)[1] + 1)]
