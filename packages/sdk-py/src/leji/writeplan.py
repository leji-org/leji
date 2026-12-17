"""Write-plan model and renderer, mirroring the Node SDK's lib/writeplan.ts.

Leji writes only the files it owns and never overwrites; the plan makes that
contract visible before a single byte is written (the preview / ``--dry-run``
surface).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from .fsx import resolved_within_root, rooted

PlanStatus = Literal["create", "skip-exists", "wont-modify", "overwrite"]


@dataclass
class PlannedWrite:
    """A file Leji intends to write, with its content."""

    rel: str
    content: str
    note: str | None = None
    """What an overwrite of this file does, where the conversion note does not say it."""


@dataclass
class PlanEntry:
    """One classified path in a write plan."""

    rel: str
    status: PlanStatus
    note: str | None = None


def build_write_plan(
    root_abs: str,
    writes: list[PlannedWrite],
    wont_modify: list[str] | None = None,
    overwrite: list[str] | None = None,
) -> list[PlanEntry]:
    """Classify each intended write against the filesystem: ``create`` when absent,
    ``skip-exists`` when present (Leji refuses to overwrite), ``wont-modify`` for
    foreign files Leji will not touch, and ``overwrite`` for paths the user has
    explicitly consented to overwrite (e.g. converting a vendor entrypoint to a
    redirect after migrating its content)."""
    allow_overwrite = set(overwrite or [])
    entries: list[PlanEntry] = []
    for w in writes:
        # Walked from the root before the test: a path through a link that leaves the
        # root is not present here, and the guarded write that follows refuses it.
        target = rooted(root_abs, w.rel)
        exists = resolved_within_root(root_abs, target) and target.exists()
        if exists and w.rel in allow_overwrite:
            entries.append(
                PlanEntry(
                    rel=w.rel,
                    status="overwrite",
                    note=(
                        w.note
                        if w.note is not None
                        else "convert to a boot-profile redirect (content migrated first)"
                    ),
                )
            )
        else:
            entries.append(PlanEntry(rel=w.rel, status="skip-exists" if exists else "create"))
    for rel in wont_modify or []:
        entries.append(
            PlanEntry(
                rel=rel,
                status="wont-modify",
                note="existing file, read-only input; Leji will not modify it",
            )
        )
    return entries


_LABEL: dict[str, str] = {
    "create": "create     ",
    "skip-exists": "skip       ",
    "wont-modify": "leave as-is",
    "overwrite": "overwrite  ",
}


def render_write_plan(entries: list[PlanEntry]) -> str:
    """Render a write plan as a human-readable preview block."""
    creates = sum(1 for e in entries if e.status == "create")
    skips = sum(1 for e in entries if e.status == "skip-exists")
    overwrites = sum(1 for e in entries if e.status == "overwrite")
    untouched = [e for e in entries if e.status == "wont-modify"]
    lines = ["Plan:"]
    for e in entries:
        if e.status == "wont-modify":
            continue
        lines.append(f"   {_LABEL[e.status]} {e.rel}")
    if untouched:
        lines.extend(["", "Will NOT modify (existing files Leji learns from, never rewrites):"])
        for e in untouched:
            lines.append(f"   {_LABEL[e.status]} {e.rel}")
    overwrite_part = f", {overwrites} to convert (with your consent)" if overwrites > 0 else ""
    lines.extend(
        [
            "",
            f"Summary: {creates} to create, {skips} already present (left untouched){overwrite_part}.",
        ]
    )
    return "\n".join(lines)
