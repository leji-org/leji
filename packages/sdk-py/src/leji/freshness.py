"""Freshness horizons report (reviewAfter), mirroring the Node SDK."""

from __future__ import annotations

import datetime as dt
from dataclasses import dataclass

from .diskname import name_key
from .findings import Finding, sort_findings
from .horizon import read_review_after
from .layer import scan_agent_profiles, scan_categories
from .manifest import Manifest


@dataclass
class FreshnessReport:
    expired: list[dict]
    upcoming: list[dict]
    declared: int
    findings: list[Finding]


def freshness_report(root: str, manifest: Manifest, strict: bool = False) -> FreshnessReport:
    """Report-only by default (warnings); --strict raises expired horizons to
    errors. Scans documents directly so it works at any conformance level."""
    today = dt.datetime.now(dt.timezone.utc).date().isoformat()
    horizon = (dt.datetime.now(dt.timezone.utc).date() + dt.timedelta(days=30)).isoformat()

    items: list[dict] = []
    for doc in scan_categories(root, manifest).docs:
        # Freshness is an intent mechanism: records are dated evidence and carry
        # no review horizon (a horizon on a record is a validation error).
        if doc.kind == "record":
            continue
        _, review_after = read_review_after(doc.frontmatter)
        if review_after:
            items.append({"path": doc.rel_path, "reviewAfter": review_after})
    for profile in scan_agent_profiles(root, manifest):
        _, review_after = read_review_after(profile.frontmatter)
        if review_after:
            items.append({"path": profile.rel_path, "reviewAfter": review_after})
    items.sort(key=lambda i: (i["reviewAfter"], name_key(i["path"])))

    expired = [i for i in items if i["reviewAfter"] < today]
    upcoming = [i for i in items if today <= i["reviewAfter"] <= horizon]
    findings = [
        Finding(
            "freshness-expired",
            "error" if strict else "warning",
            f"review horizon {i['reviewAfter']} has passed",
            i["path"],
        )
        for i in expired
    ]
    return FreshnessReport(
        expired=expired, upcoming=upcoming, declared=len(items), findings=sort_findings(findings)
    )
