"""A document's or profile's review horizon (spec/governance.md, Freshness): the one
reading route, freshness and the index writer share, and the test validate uses to
leave a profile's horizon to the profile schema check, mirroring the Node SDK."""

from __future__ import annotations

import os
import posixpath
import re
from collections.abc import Callable
from typing import Any

from .fsx import rooted
from .layer import scan_profile_set
from .manifest import Manifest

#: The ``freshness.reviewAfter`` pattern of the agent-profile and context-index
#: schemas, byte for byte.
REVIEW_AFTER_PATTERN = r"^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$"

# ``re.ASCII`` makes ``\d`` the ten ASCII digits, and ``fullmatch`` makes the match end
# at the end of the string, never before a final newline, as the schemas read the
# pattern.
_REVIEW_AFTER = re.compile(REVIEW_AFTER_PATTERN, re.ASCII)


def read_review_after(frontmatter: dict[str, Any] | None) -> tuple[bool, str | None]:
    """Whether frontmatter declares ``freshness.reviewAfter`` (whatever its value, None
    included), and the review horizon: that value when it is a string the pattern
    accepts, otherwise None."""
    fr = frontmatter.get("freshness") if isinstance(frontmatter, dict) else None
    if not isinstance(fr, dict) or "reviewAfter" not in fr:
        return False, None
    value = fr["reviewAfter"]
    if isinstance(value, str) and _REVIEW_AFTER.fullmatch(value):
        return True, value
    return True, None


def _identity(root: str, rel_path: str) -> tuple[int, int] | None:
    """The file's device and file number, following links, or None when it cannot be
    read."""
    try:
        st = os.stat(rooted(root, rel_path))
    except OSError:
        return None
    return st.st_dev, st.st_ino


def profile_file_matcher(root: str, manifest: Manifest) -> Callable[[str], bool]:
    """Whether a path in the context layer names a file of the profile set, the files the
    profile checks read: equal to a member's path after ``_normalize_entry_path``'s fold,
    or one file with it by identity, the ``(st_dev, st_ino)`` pair
    ``os.path.samestat`` compares. One file can reach the category scan under a spelling
    the fold does not reach (another letter case or Unicode normalization, a link), and
    the file system that opened both paths is what says they are one file."""
    paths: set[str] = set()
    identities: set[tuple[int, int]] = set()
    for p in scan_profile_set(root, manifest):
        paths.add(posixpath.normpath(p.rel_path))
        ident = _identity(root, p.rel_path)
        if ident is not None:
            identities.add(ident)

    def matches(rel_path: str) -> bool:
        if posixpath.normpath(rel_path) in paths:
            return True
        ident = _identity(root, rel_path)
        return ident is not None and ident in identities

    return matches
