"""A file name read from disk, as the runtime carries it: each byte that is not part of a
valid UTF-8 sequence is the code point U+DC00 plus the byte (``surrogateescape``), the form
the Node SDK carries too. An order and a file's content see the bytes; a writer of text sees
U+FFFD, one for each such byte, as the Go CLI writes. On Windows, where a name is the
platform's string, each function does what its callers did before: a strict encode, or
nothing. Elsewhere a lone surrogate outside U+DC80 to U+DCFF raises in the two encoders."""

from __future__ import annotations

import re
import sys

_WINDOWS = sys.platform == "win32"
_ERRORS = "strict" if _WINDOWS else "surrogateescape"
# The pattern is an escape `re` reads, so this file holds no lone surrogate itself.
_CARRIED = re.compile(r"[\udc80-\udcff]")


def name_key(text: str, strict: bool = False) -> bytes:
    """The name's bytes on disk, the key of every order; ``strict`` encodes strictly on Windows."""
    return text.encode("utf-8", _ERRORS if strict or not _WINDOWS else "surrogatepass")


def shown_name(text: str) -> str:
    """The text a writer shows: each U+DC80 to U+DCFF as U+FFFD."""
    return text if _WINDOWS else _CARRIED.sub("\N{REPLACEMENT CHARACTER}", text)


def text_bytes(text: str) -> bytes:
    """The bytes of generated file content: a carried byte as itself."""
    return text.encode("utf-8", _ERRORS)
