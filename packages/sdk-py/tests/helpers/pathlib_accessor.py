"""Python 3.10's pathlib reaches the filesystem through an accessor that bound ``os.stat``,
``os.listdir`` and its other entries when pathlib was imported, so a recorder that replaces
those names in ``os`` does not see pathlib's calls there. From 3.11 pathlib looks each name
up when it calls it. Shared by the recorders that replace ``os`` names to observe every
call."""

import io
import os
import pathlib
import sys
from collections.abc import Callable
from typing import Any

import pytest

#: Each accessor entry a recorder observes, and the module that holds its name.
_ENTRIES: dict[str, Any] = {
    "stat": os,
    "listdir": os,
    "scandir": os,
    "readlink": os,
    "open": io,
    "realpath": os.path,
}


def _at_call_time(module: Any, name: str) -> Callable[..., Any]:
    def call(*args: Any, **kwargs: Any) -> Any:
        return getattr(module, name)(*args, **kwargs)

    return call


def route_pathlib_through_os(monkeypatch: pytest.MonkeyPatch) -> None:
    """On Python 3.10, make each accessor entry call the module's name of the same name,
    looked up at each call as 3.11 and later do, so pathlib reaches whatever the test put
    there. ``monkeypatch`` undoes it with the rest. From 3.11 there is nothing to route."""
    if sys.version_info >= (3, 11):
        return
    accessor = pathlib._NormalAccessor  # type: ignore[attr-defined]
    for name, module in _ENTRIES.items():
        monkeypatch.setattr(accessor, name, staticmethod(_at_call_time(module, name)))
