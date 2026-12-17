"""leji: reference SDK for the Leji specification (https://leji.org).

It gives the same results as the `@leji-org/leji` npm package and the Go SDK on every
case the shared fixture suite and the parity harness check.
"""

from .badge import (
    DEFAULT_BADGE_OUT,
    OUT_RULE,
    BadgeResult,
    badge_label,
    badge_markdown,
    badge_run,
    render_badge,
)
from .changelog import CompactResult, compact_changelog, serialize_changelog
from .conformance import ConformanceResult, conformance_report, render_explain
from .dependency import dependency_add_failed, offer_dependency
from .detect import (
    HOST_SPECS,
    DetectedHost,
    DetectResult,
    HostSpec,
    adapter_content,
    detect_hosts,
    detect_layer,
    render_detect,
    resolve_host_id,
)
from .ecosystem import (
    detect_ecosystem,
    render_ecosystem_block,
    render_ecosystem_line,
    runner_argv,
)
from .export_cmd import BuildResult, build_viewer
from .findings import Finding, Severity, sort_findings, summarize
from .freshness import FreshnessReport, freshness_report
from .indexgen import check_index, generate_index, write_index
from .init_cmd import (
    AdoptResult,
    AgentResult,
    InitResult,
    StartOptions,
    add_agent,
    adopt_layer,
    ensure_ci_workflow,
    enter_layer,
    entering_via_boot,
    handoff_offer,
    init_layer,
)
from .layout import LEJI_IGNORE_REL
from .leji_ignore import (
    LEJI_IGNORE_CONTENT,
    LEJI_IGNORE_NOTICE,
    LejiIgnoreContext,
    LejiIgnoreOutcome,
    ensure_leji_ignore_file,
    new_leji_ignore_context,
)
from .manifest import Manifest, claimed_level, load_manifest
from .route import (
    LIVE_STATUSES,
    RoutedDecision,
    RoutedDocument,
    RoutedMount,
    RouteInput,
    RouteResult,
    route,
)
from .schemas import SDK_VERSION, SUPPORTED_LINES
from .serve_cmd import open_browser, serve_viewer
from .status import DanglingEntry, StatusReport, status_report
from .validate import check_changelog_append_only, content_findings, validate_layer
from .viewer_cmd import (
    ViewerResult,
    build_sidebar,
    generate_viewer,
    render_overview,
    resolve_viewer_port,
)
from .writeplan import PlanEntry, PlannedWrite, build_write_plan, render_write_plan

__version__ = SDK_VERSION

__all__ = [
    "DEFAULT_BADGE_OUT",
    "HOST_SPECS",
    "LEJI_IGNORE_CONTENT",
    "LEJI_IGNORE_NOTICE",
    "LEJI_IGNORE_REL",
    "LIVE_STATUSES",
    "OUT_RULE",
    "SDK_VERSION",
    "SUPPORTED_LINES",
    "AdoptResult",
    "AgentResult",
    "BadgeResult",
    "BuildResult",
    "CompactResult",
    "ConformanceResult",
    "DanglingEntry",
    "DetectResult",
    "DetectedHost",
    "Finding",
    "FreshnessReport",
    "HostSpec",
    "InitResult",
    "LejiIgnoreContext",
    "LejiIgnoreOutcome",
    "Manifest",
    "PlanEntry",
    "PlannedWrite",
    "RouteInput",
    "RouteResult",
    "RoutedDecision",
    "RoutedDocument",
    "RoutedMount",
    "Severity",
    "StartOptions",
    "StatusReport",
    "ViewerResult",
    "adapter_content",
    "add_agent",
    "adopt_layer",
    "badge_label",
    "badge_markdown",
    "badge_run",
    "build_sidebar",
    "build_viewer",
    "build_write_plan",
    "check_changelog_append_only",
    "check_index",
    "claimed_level",
    "compact_changelog",
    "conformance_report",
    "content_findings",
    "dependency_add_failed",
    "detect_ecosystem",
    "detect_hosts",
    "detect_layer",
    "ensure_ci_workflow",
    "ensure_leji_ignore_file",
    "enter_layer",
    "entering_via_boot",
    "freshness_report",
    "generate_index",
    "generate_viewer",
    "handoff_offer",
    "init_layer",
    "load_manifest",
    "new_leji_ignore_context",
    "offer_dependency",
    "open_browser",
    "render_badge",
    "render_detect",
    "render_ecosystem_block",
    "render_ecosystem_line",
    "render_explain",
    "render_overview",
    "render_write_plan",
    "resolve_host_id",
    "resolve_viewer_port",
    "route",
    "runner_argv",
    "serialize_changelog",
    "serve_viewer",
    "sort_findings",
    "status_report",
    "summarize",
    "validate_layer",
    "write_index",
]
