"""The generated CI job and the pre-commit hook body.

One table, one job resolution, four renderers. Every cell an adopter's pipeline
runs is stated here rather than assembled at the call site, so the three SDKs
transcribe data instead of re-deriving prose, and a reviewer reads the matrix.
Transcribed from the TypeScript reference (``packages/sdk/src/commands/init.ts``).
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass

from .ecosystem import DEP_NAME, EcosystemReport, manager_runner_argv

# Every provider `leji ci` generates for, in a fixed order.
CI_PROVIDERS = ["github", "gitlab", "circleci", "azure"]


@dataclass(frozen=True)
class CiManagerCell:
    """One package manager's CI facts. ``pip_bootstrap`` names a tool that has to be
    installed with pip wherever the provider offers no dedicated setup action;
    ``unpinned`` names a bootstrap tool the job installs unpinned, disclosed in one
    comment line."""

    runtime: str
    install: str
    pip_bootstrap: str = ""
    unpinned: str = ""


# Manager -> install command and runtime. The runner argv is NOT duplicated here:
# it comes from the detection report, which owns the one runner table. Insertion
# order is the enumeration order the goldens depend on.
CI_MANAGERS: dict[str, CiManagerCell] = {
    "npm": CiManagerCell(runtime="node", install="npm ci"),
    "pnpm": CiManagerCell(
        runtime="node", install="corepack enable && pnpm install --frozen-lockfile"
    ),
    "yarn": CiManagerCell(
        runtime="node", install="corepack enable && yarn install --frozen-lockfile"
    ),
    "bun": CiManagerCell(runtime="bun", install="bun install --frozen-lockfile"),
    "uv": CiManagerCell(runtime="python", install="uv sync --locked", pip_bootstrap="uv"),
    "poetry": CiManagerCell(
        runtime="python", install="pip install poetry && poetry install", unpinned="poetry"
    ),
    "pdm": CiManagerCell(
        runtime="python", install="pip install pdm && pdm install", unpinned="pdm"
    ),
    "pipenv": CiManagerCell(
        runtime="python", install="pip install pipenv && pipenv install --dev", unpinned="pipenv"
    ),
    "go": CiManagerCell(runtime="go", install="go mod download"),
}


@dataclass
class CiJob:
    """The one job a provider renders: what to set up, what to install, what to run."""

    runtime: str
    install: list[str]
    runner: list[str]
    unpinned: str = ""
    uv_action: bool = False
    local: bool = False


# The CLI as CI reaches it when the repository does not declare it: version-pinned
# to the current major, which is additive-only, so a valid layer stays valid and a
# breaking major never reaches adopter CI without a bump.
CI_FALLBACK_NODE = ["npx", "-y", f"{DEP_NAME}@1"]
CI_FALLBACK_PY_INSTALL = "pip install 'leji>=1,<2'"
CI_FALLBACK_GO_INSTALL = "go install github.com/leji-org/leji/packages/sdk-go/cmd/leji@latest"


def resolve_ci_job(report: EcosystemReport, provider: str) -> CiJob:
    """Which job this repository gets. Local-first: a repository that DECLARES the CLI
    and has the manager's lock evidence installs its own locked dependencies and runs
    the local binary. Everything else (undeclared, unlocked, ambiguous, unsupported,
    unreadable, refused evidence, several ecosystems, none) takes the fallback for its
    ecosystem, which needs no manifest and no lockfile."""
    selected = report.selected
    cell = CI_MANAGERS.get(selected.manager) if selected is not None and selected.manager else None
    if (
        selected is not None
        and cell is not None
        and selected.direct_declared
        and selected.lock_evidenced
        and selected.runner
    ):
        # uv is the one manager with a first-party setup action; everywhere else it is
        # pip-installed like poetry/pdm/pipenv, and disclosed the same way.
        uv_action = provider == "github" and cell.pip_bootstrap == "uv"
        bootstrap = cell.pip_bootstrap if cell.pip_bootstrap and not uv_action else ""
        install = f"pip install {bootstrap} && {cell.install}" if bootstrap else cell.install
        return CiJob(
            runtime=cell.runtime,
            install=[install],
            runner=list(selected.runner),
            unpinned=cell.unpinned or bootstrap,
            uv_action=uv_action,
            local=True,
        )
    ecosystem = report.all[0].ecosystem if len(report.all) == 1 else None
    if ecosystem == "python":
        return CiJob(runtime="python", install=[CI_FALLBACK_PY_INSTALL], runner=["leji"])
    if ecosystem == "go":
        return CiJob(runtime="go", install=[CI_FALLBACK_GO_INSTALL], runner=["leji"])
    # Node, several ecosystems, and none alike: the job that needs no package manager.
    return CiJob(runtime="node", install=[], runner=list(CI_FALLBACK_NODE))


# The generator schema version. Bumped when the generated shape changes, so the
# marker says which generation wrote a file; pre-1.4 output is implicitly v1.
CI_GENERATOR_VERSION = "2"
CI_MARKER_PREFIX = "# generated by leji ci (managed)"
CI_MARKER = f"{CI_MARKER_PREFIX} v{CI_GENERATOR_VERSION}"

GITLAB_MARKER_START = "# >>> leji ci (managed) >>>"
GITLAB_MARKER_END = "# <<< leji ci (managed) <<<"


def _unpinned_note(job: CiJob) -> str:
    """The one disclosure line for a job that installs a bootstrap tool unpinned."""
    if not job.unpinned:
        return ""
    return f"# {job.unpinned} is installed unpinned here; pin it if your project pins it."


def _github_setup(job: CiJob) -> list[str]:
    """GitHub Actions setup steps for a runtime, already at the steps' indentation."""
    if job.runtime == "node":
        return [
            "      - uses: actions/setup-node@v7",
            "        with:",
            "          node-version: '24'",
        ]
    if job.runtime == "bun":
        return ["      - uses: oven-sh/setup-bun@v2"]
    if job.runtime == "python":
        lines = [
            "      - uses: actions/setup-python@v7",
            "        with:",
            "          python-version: '3.12'",
        ]
        if job.uv_action:
            lines.append("      - uses: astral-sh/setup-uv@v10.2.0")
        return lines
    return ["      - uses: actions/setup-go@v7", "        with:", "          go-version: 'stable'"]


def build_github_workflow(job: CiJob) -> str:
    note = _unpinned_note(job)
    runner = " ".join(job.runner)
    lines = [
        CI_MARKER,
        "name: leji",
        "on: [push, pull_request]",
        "jobs:",
        "  validate:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v7",
        *_github_setup(job),
        *([f"      {note}"] if note else []),
        *[f"      - run: {cmd}" for cmd in job.install],
        f"      - run: {runner} validate",
        f"      - run: {runner} index --check",
    ]
    return "\n".join(lines) + "\n"


def _ci_image(runtime: str) -> str:
    """The container image a job runs in on the image-based providers."""
    return {"node": "node:24", "bun": "oven/bun:1", "python": "python:3.12"}.get(
        runtime, "golang:1"
    )


def build_gitlab_block(job: CiJob) -> str:
    note = _unpinned_note(job)
    runner = " ".join(job.runner)
    # `.pre` is always available. Without an explicit stage GitLab assigns `test`, and
    # a pipeline whose own `stages:` list omits `test` rejects the whole configuration,
    # so the generated job would break an existing pipeline it was merged into.
    lines = [
        GITLAB_MARKER_START,
        "leji-validate:",
        "  stage: .pre",
        f"  image: {_ci_image(job.runtime)}",
        "  script:",
        *([f"    {note}"] if note else []),
        *[f"    - {cmd}" for cmd in job.install],
        f"    - {runner} validate",
        f"    - {runner} index --check",
        GITLAB_MARKER_END,
    ]
    return "\n".join(lines) + "\n"


def _circleci_job(job: CiJob) -> list[str]:
    """CircleCI job steps, shared by the full config and the hand-add snippet."""
    note = _unpinned_note(job)
    runner = " ".join(job.runner)
    return [
        "jobs:",
        "  leji-validate:",
        "    docker:",
        f"      - image: {_ci_image(job.runtime)}",
        "    steps:",
        "      - checkout",
        *([f"      {note}"] if note else []),
        *[f"      - run: {cmd}" for cmd in job.install],
        f"      - run: {runner} validate",
        f"      - run: {runner} index --check",
        "workflows:",
        "  leji:",
        "    jobs:",
        "      - leji-validate",
    ]


def build_circleci_config(job: CiJob) -> str:
    return "\n".join([CI_MARKER, "version: 2.1", *_circleci_job(job)]) + "\n"


def build_circleci_snippet(job: CiJob) -> str:
    """The jobs + workflows fragment to add by hand to an existing CircleCI config.
    No marker: it is pasted into a file leji does not own."""
    return "\n".join(_circleci_job(job)) + "\n"


def _azure_setup(job: CiJob) -> list[str]:
    """Azure Pipelines setup tasks for a runtime, at the steps' indentation."""
    if job.runtime == "node":
        return ["  - task: UseNode@1", "    inputs:", "      version: '24.x'"]
    if job.runtime == "bun":
        return [
            "  - task: UseNode@1",
            "    inputs:",
            "      version: '24.x'",
            "  - script: npm install -g bun",
            "    displayName: install bun",
        ]
    if job.runtime == "python":
        return ["  - task: UsePythonVersion@0", "    inputs:", "      versionSpec: '3.12'"]
    return ["  - task: GoTool@0", "    inputs:", "      version: '1.24'"]


def build_azure_pipeline(job: CiJob) -> str:
    note = _unpinned_note(job)
    runner = " ".join(job.runner)
    install_lines: list[str] = []
    for cmd in job.install:
        install_lines.extend([f"  - script: {cmd}", "    displayName: install"])
    lines = [
        CI_MARKER,
        "trigger:",
        "  - main",
        "pool:",
        "  vmImage: ubuntu-latest",
        "steps:",
        *_azure_setup(job),
        *([f"  {note}"] if note else []),
        *install_lines,
        f"  - script: {runner} validate",
        "    displayName: leji validate",
        f"  - script: {runner} index --check",
        "    displayName: leji index --check",
    ]
    return "\n".join(lines) + "\n"


def build_ci_file(provider: str, job: CiJob) -> str:
    """The whole file a provider writes for a job; GitLab's is the block it owns
    inside a shared file."""
    if provider == "github":
        return build_github_workflow(job)
    if provider == "gitlab":
        return build_gitlab_block(job)
    if provider == "circleci":
        return build_circleci_config(job)
    return build_azure_pipeline(job)


def _ci_job_variants(provider: str) -> list[tuple[str, CiJob]]:
    """Every job this generator can produce, in a fixed order: the nine local manager
    cells, then the three ecosystem fallbacks."""
    out: list[tuple[str, CiJob]] = []
    for manager, cell in CI_MANAGERS.items():
        uv_action = provider == "github" and cell.pip_bootstrap == "uv"
        bootstrap = cell.pip_bootstrap if cell.pip_bootstrap and not uv_action else ""
        install = f"pip install {bootstrap} && {cell.install}" if bootstrap else cell.install
        out.append(
            (
                f"{manager}-local",
                CiJob(
                    runtime=cell.runtime,
                    install=[install],
                    runner=manager_runner_argv(manager) or ["leji"],
                    unpinned=cell.unpinned or bootstrap,
                    uv_action=uv_action,
                    local=True,
                ),
            )
        )
    out.append(("node-fallback", CiJob(runtime="node", install=[], runner=list(CI_FALLBACK_NODE))))
    out.append(
        (
            "python-fallback",
            CiJob(runtime="python", install=[CI_FALLBACK_PY_INSTALL], runner=["leji"]),
        )
    )
    out.append(
        ("go-fallback", CiJob(runtime="go", install=[CI_FALLBACK_GO_INSTALL], runner=["leji"]))
    )
    return out


def ci_variants() -> list[tuple[str, str, str]]:
    """Every generated artifact of the CURRENT generator: (provider, key, bytes)."""
    out: list[tuple[str, str, str]] = []
    for provider in CI_PROVIDERS:
        for key, job in _ci_job_variants(provider):
            out.append((provider, key, build_ci_file(provider, job)))
    return out


# Digests of every whole file this generator has ever written, so a file leji created
# in an EARLIER release is still recognized as its own and upgraded rather than
# abandoned. Appended at each release; the marker line carries the generator version
# that wrote a file, and these digests carry the ones that predate it.
#
# Keyed by provider, and consulted only for the provider whose path is being written:
# the same bytes are leji's workflow at .github/workflows/leji.yml and somebody
# else's file at .azure-pipelines/leji.yml.
#
# Seeded with the pre-1.4 (1.3.x) variants, which carry no marker at all: two per
# whole-file provider, the local-install job and the `npx @leji-org/leji@1` fallback.
# Each release since appends at pre-flight the digests of its whole-file variants not
# yet registered (GitLab registers none), enumerated by ci_variants() and printed by a
# test, so the next release still recognizes them; while a release is current its
# variants are also compared by bytes, which is strictly stronger.
KNOWN_GENERATED: dict[str, list[str]] = {
    # 1.3.x GitHub Actions: local install, then the npx fallback.
    "github": [
        "ef38ea0bc0daa13b9856ca9abeb5f2229ae2465aeed2f61bd94f557a1806f13d",
        "1c2afeb4d3043f94823ac0c1a254a8735c0fe87844cd454cf8ae07fbfa6588d4",
        # 1.4.0: the twelve job variants, in ciVariants() order.
        "616638c5c1594e8faeb38cd476b9c5e0a4d12889a01b54076a0f8ffceba8a1a8",  # npm-local
        "1b9afce2109d75c86ba3e3b33abd2466d55509d7e46b5ef79a9407d3df566154",  # pnpm-local
        "e16f877d33a5be6e2c720112692167e9442fb5c63a2335f95401b7a891d46e18",  # yarn-local
        "e0819c85b4b3e540472fa5d2a3820ae0c4837a41b66cc97de84581c1b19ede96",  # bun-local
        "7b3d400ea23799ebf26541bffe059db4e9f60021fdf0f783c1f1cfa7a532816d",  # uv-local
        "87089be204a85a61dfcfbcb9f4a9f2ad2f5afc8b00f384d52dfbd81c63e0296f",  # poetry-local
        "48b3c7a1751b65bbea29421e7e952ac8c2720169ff332ea0e277573a2fb582c0",  # pdm-local
        "809d7ee991b8c1182442d93e326d4dc3ad9e0993f91f4da83aac8187c98e90bb",  # pipenv-local
        "e952a6109a05d97adc2791f641f807245c75ba401ced279964b06fcc2987b92e",  # go-local
        "ae3385d9deac83936000100621078011b1918a66237d4ae1ef72770dc677914a",  # node-fallback
        "b0be130068ad150eb7f59a2166a4fc22601e10ec961d2144d4c158602fde1f9c",  # python-fallback
        "91b37a1c14fcc6f237d9600b8f49bb936eb2091f418fe8932fc94cdbfe91454f",  # go-fallback
        # 1.5.2: the variants whose bytes changed, in ciVariants() order.
        "a3423a83e5d672296abaf2f30719225c6f6549b26bdc0c88b78338a1eaad167a",  # npm-local
        "19e84949c43d62eb870962680ddc09b31e7e767202f9a4f2b8752bd80fe2c669",  # pnpm-local
        "e3ef7ad848e83d02ee269b53f15a5963ec6449afcc2f87d0d19418866b76da52",  # yarn-local
        "f8b37cd81e9aebc9381adababf42420bd0b242111b2a2f5ef82905f5941483f3",  # bun-local
        "fdb1d4c56a82e2f66277710377c60640d020d0895c6e7187b33d9c062b937ac1",  # uv-local
        "de5b52ec185d8c0dc2382c6a42bfe824e556ebc2811b2d7102524e72c3f3b4a2",  # poetry-local
        "dfc90f59d4e7f9255be487c8932b7faed96f652c2b67e82c4eaad941f000213e",  # pdm-local
        "46a68d7597e3f79518652fc61329373939126095cf87625b5e50373ef0e48819",  # pipenv-local
        "c137793dade3e890d6ef8fd1b8bb01994f1f4e1db94c431cbd8fefbcbed9cbdc",  # go-local
        "c875b8ed8744937546c3782b66b5c53791c9bbe9a3a29084cbb0ab5215bef50f",  # node-fallback
        "899b37940bb82da053beff7482c2c82823d3bb4f7d08fb44f780982e54783b28",  # python-fallback
        "39f4e23caaa4b8f3e3de513437bf591cca8c0403fdee2539c0d2bf2eed7a08be",  # go-fallback
        # 1.5.4: the variants whose bytes changed, in ciVariants() order.
        "f562ad26e25773914ebdc1c333e0ee7d6a5b272f7f436e2c7efe12e537317065",  # go-local
        "7dafef6afae23b6dd7c28b438c736c94c4026d3516f587fa6f3c12782dd00f91",  # go-fallback
    ],
    # GitLab owns a marked block inside a shared file, never a whole file, so it
    # recognizes its own output by the markers and registers no digests.
    "gitlab": [],
    "circleci": [
        "99a942be4f0ac62672af68a9d33e17328441e64f3b28b52ff8dafede0a5ce9f0",
        "cf813aa8c65a5efa64500628bc51c73d3ae3a5f56ec47386f5525de0828818d3",
        # 1.4.0: the twelve job variants, in ciVariants() order.
        "e72c78146170d54a4b79326b3a8933ba0ca54bf76be665b45f47009729a864b1",  # npm-local
        "039559039ccda2dca14da3366cb1ca56895f4eaf48a395a7dd75f4a3614dabc1",  # pnpm-local
        "ba5303502b7fc3e70174b163666fe27af855663b2b66900a0e1affcd3ee3290b",  # yarn-local
        "e46e865183f764c1d6bf594e9d074744911221232db2805ea3de3896fa920ce4",  # bun-local
        "4b974432dc0d1939a89e8ca9c130ec16c70e1aeb1252fd5895785018e9e84f98",  # uv-local
        "3cc62af0609c563e0268e632285d28d7365c4ce81652e1c0d9f3f62496f01665",  # poetry-local
        "b519fa8e216b62a8da7ce0f98b53de81dde62f4c3bed924b7fbc59b7b5f8af1f",  # pdm-local
        "6786b3df303d00239170bf0365e7ff66662fcfc0912ea6cd992547e1422eed9a",  # pipenv-local
        "43ca7c5fce284555d5b72a6cd69c153e295ae01f921dd5e2b755e11d4e3e9e8f",  # go-local
        "b82f65f616ec46445e43b8c1680618428cce89ee17e69f0a1e2b94b4ace2fc9b",  # node-fallback
        "0d2135d41e50be5fa6811bdc9aa85fc0ce4110ec918e17c139cd969087834e4b",  # python-fallback
        "704a4b3c3f8880c505e181eed154234e4640cdad5d13a3c9dfe5b4cdcdfbd3d9",  # go-fallback
        # 1.5.2: the variants whose bytes changed, in ciVariants() order.
        "3e60201c032974ad9ffb652741c6e355a635ef933af4e367766bbce5b6f5763c",  # npm-local
        "3514fc7b3edaa77975399253115e387995523f45fcead919787bfc24514a3647",  # pnpm-local
        "aa295426fee81a4742ef91d8e280de5f28e76615b003720155ae468e935ae6fa",  # yarn-local
        "500d6445cf4c117d11177d8d16c548f08d384bfc43f00d8f1f2a0a7c92546c8b",  # node-fallback
        # 1.5.4: the variants whose bytes changed, in ciVariants() order.
        "bfcff49425c3f3a7a96d69c4f92903e169ee6e1c0d4953b26a7434c0decc05a9",  # go-local
        "6d31c0e344f3b13f85b99430938d7e37dae3135d4e36b54640a9d192b7aea084",  # go-fallback
    ],
    "azure": [
        "71fb19e18660e84ec4a2b9364ea6a9dea0ca7aff8bb52ede8d5c3f4d77c68669",
        "7a086e5cd0f2e8a2e67b925ec54b8e8febb1bca016e1893c95fd00815d86c63a",
        # 1.4.0: the twelve job variants, in ciVariants() order.
        "9c8127bfb670731eb08089b02a1adecc135bc32524699793e83e23eb4143e4f1",  # npm-local
        "099befce80e7420297583ee3a88bed97f01c073dbb756bbf64ad37b321eb506a",  # pnpm-local
        "5d1f2642c97954b6fca52fa8239534c5633cc3bc512c7946f2515473bde58bb7",  # yarn-local
        "9e60a214631033172e3021d773581f15db14c3e1e05d1673f05d7752ff054b03",  # bun-local
        "c4d041736cedbd2092667480bbaf91711f3696997256456fa276a59660c66555",  # uv-local
        "2913197fc21a1fbf3587695af2b2d2215b6f9966507b542ecc08e44727b5bf2b",  # poetry-local
        "f756c8ea1ff653d4bed01ac60aa9ba26b426936cf19a5be54508a166e66ca6f6",  # pdm-local
        "7a452ce135e706fdada5f953a18bdaafb0fd453650d061b0e07f62e5309d6d58",  # pipenv-local
        "ce1b7546d140ba09838e9af8dab92ecebf75f20c7e7714c2eeb210ab1f1422d3",  # go-local
        "1a4167a0b4b3a5b7528d7a6d0bcefeabd37f617b02f82772fd6c74c148d9e17e",  # node-fallback
        "c9cd3d115cb4f4d9db1b3f523cfbbf1397923df6142c58e5e6c8562ff57fa908",  # python-fallback
        "23679c491cbd53e39ffc5d940de7b97865f1b944bf55ad1bd7e73b8c57520606",  # go-fallback
        # 1.5.2: the variants whose bytes changed, in ciVariants() order.
        "c2e14d6c076c63e6058aa3c13f9389204a0377d83b54d39da37340efe8d16f64",  # npm-local
        "91d78164b559bb47376de4f8de1e37b025251d4a0b84abe5c5e704844a63be79",  # pnpm-local
        "d274d6a580ed136846e40761b5d6ed4d08fef72b97ca96cc8f7bbeff211aaa16",  # yarn-local
        "f055ee28d9b2ece1acaa7abd38929345bbf4c2d755af0e19ab7094994d037218",  # bun-local
        "b0155bcf2499e23f734bc2d635415be4ad2c46ba63eb539249f09e9a212bcb23",  # node-fallback
    ],
}


def is_leji_generated(provider: str, text: str) -> bool:
    """Is this file leji's to replace? Yes when its bytes are one this generator can
    write right now, or when its digest is one an earlier release wrote. A file the
    user edited matches neither, and is left alone with a snippet: editing a generated
    file, or deleting its marker, is the explicit opt-out, and it is honored."""
    for prov, _key, body in ci_variants():
        if prov == provider and body == text:
            return True
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    # Scoped to THIS provider: a file that is leji's at one provider's path is a
    # foreign file at another's, and a foreign file is never replaced.
    return digest in KNOWN_GENERATED.get(provider, [])


def ci_manual_reason(text: str) -> str:
    """Why a file leji will not replace is left alone. A line opening with the marker
    prefix, at any generator version, means leji wrote it and someone edited it since
    ("edited"); without one it is somebody else's ("foreign"). Only labels the result:
    ownership is decided by :func:`is_leji_generated`, never by the marker."""
    if text.startswith(CI_MARKER_PREFIX) or f"\n{CI_MARKER_PREFIX}" in text:
        return "edited"
    return "foreign"


# --- the hook -------------------------------------------------------------

HOOK_MARKER = "# leji pre-commit (managed)"
HUSKY_MARKER_START = "# >>> leji hooks (managed) >>>"
HUSKY_MARKER_END = "# <<< leji hooks (managed) <<<"


def sh_quote(word: str) -> str:
    """One argv element, quoted for ``sh``. Single quotes take everything literally,
    and an embedded quote is closed, escaped, and reopened (``'\\''``), the one escape
    a POSIX shell accepts inside them. The runner comes from the repository's own
    package manager, so it is never interpolated raw into generated shell."""
    return "'" + word.replace("'", "'\\''") + "'"


def _sh_command(runner: list[str]) -> str:
    """The runner argv as one quoted command prefix."""
    return " ".join(sh_quote(word) for word in runner)


def _hook_gates(runner: list[str]) -> str:
    # The failure message is single-quoted for the SHELL: the backticks around
    # `leji index` are literal text, and inside a double-quoted echo sh would run them
    # as a command substitution (regenerating the index the hook just refused a commit
    # over). Never emit an unquoted backtick, "$(", or "$VAR" into generated shell
    # unless expansion is the intent.
    leji = _sh_command(runner)
    return (
        f"{leji} validate || exit 1\n"
        f"{leji} index --check || {{\n"
        "   echo 'leji: stored index is stale; run `leji index` and stage the result.' >&2\n"
        "   exit 1\n"
        "}\n"
    )


def hook_body(runner: list[str]) -> str:
    """The standalone managed pre-commit hook, running the repository's own runner."""
    return (
        "#!/bin/sh\n"
        f"{HOOK_MARKER}\n"
        "# Validate the context layer and refuse a commit that would leave the stored\n"
        "# index stale. Local mirror of the CI gate; delete this file to opt out.\n"
        f"{_hook_gates(runner)}"
    )


def husky_block(runner: list[str]) -> str:
    """The same two gates ``hook_body`` runs, wrapped in markers so the block can be
    merged into a husky repo's hand-authored ``.husky/pre-commit`` without touching its
    rest."""
    return f"{HUSKY_MARKER_START}\n{_hook_gates(runner)}{HUSKY_MARKER_END}\n"
