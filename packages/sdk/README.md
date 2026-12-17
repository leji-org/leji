# leji

Reference SDK and CLI for the [Leji specification](https://leji.org): the open
specification for the shared context layer of AI-native teams.

```bash
npm install -g @leji-org/leji   # or: npx @leji-org/leji / npm create leji
leji init               # bootstrap a context layer interactively
leji validate           # manifest, artifacts, frontmatter, lint rules
leji index              # generate the context index
leji index --check      # fail when the index is stale
leji changelog check    # append-only discipline
leji freshness          # review-horizon report
leji conformance        # score the layer against its claimed level
leji badge              # write the self-attested conformance badge and its markdown
leji status             # unindexed, dangling, and stale documents
leji route              # the governed context a task's scope routes to
leji viewer             # generate the static viewer for the context layer
leji viewer serve       # generate and serve it locally
leji viewer build       # export a self-contained static viewer folder
leji view               # generate, serve, and open it in your browser
leji detect             # find installed agent hosts
leji start              # open the layer in a detected agent host
leji doctor             # report this clone's setup without launching an agent
leji adopt              # map an existing entrypoint into a context layer
leji ci                 # add a validate workflow (--provider github|gitlab|circleci|azure)
leji agent --name <n>   # bind an additional named agent into the layer
leji mounts hydrate     # materialize declared federation mounts into the resolver cache
leji mounts status      # each mount's availability and pin ancestry; --check-integrity also verifies integrity
leji mounts locate      # resolver state for one mount: projection path, pin, verification
leji mounts update-pin  # move one mount's pin, checked against the local witness (--fetch: the source)
leji changelog compact  # fold the oldest changelog entries into one compaction entry
```

See the full command reference (flags, exit codes, examples) at
https://leji.org/cli/.

Inside a repository that declares `@leji-org/leji`, has it installed under
`node_modules`, and whose copy meets the layer's minimum, `leji` runs that copy;
set `LEJI_NO_LOCAL` to any value to run this one. Yarn Plug'n'Play installs no
`node_modules`, so there is no installed copy to run and this one answers.

Kept at parity with the `leji` package on PyPI and the Go SDK. All three
implementations are tested against one shared fixture suite, and they agree on
every case it checks, findings and exit codes included (0 clean, warnings
included; 1 a check that did not pass, with or without a finding; 2 a usage
error or an internal failure). Behavior the suite does not check can differ.
One difference is the hand-off above, which the Node and Python CLIs perform
and the Go CLI does not (there, run the pinned copy with `go tool leji`).
Install whichever matches your toolchain.

Supports spec line **1.0**. Schemas and templates for that line ship inside
the package; no network access is needed.

A programmatic API is exported alongside the CLI:

```js
import { validateLayer, writeIndex, conformanceReport } from '@leji-org/leji';

const { findings } = validateLayer('.');
```

## Generated files

The CLI keeps its disposable working artifacts under one `.leji/` directory at
the repository root, in four roles: `mounts/` (materialized federation mounts),
`viewer/` (generated viewer chrome), `dist/` (exported viewer builds), and
`work/` (the transient onboarding workspace). All of it is machine-local, and
none of it is committed. What the CLI generates for you to keep is not in
there: the context index, the changelog, the badge, and the CI workflow land in
the tree and are committed like everything else. The first time a command
creates one of those roles, the CLI writes `.leji/.gitignore` holding `*` and
a line feed, so the directory ignores itself. An existing `.leji/.gitignore` is
left as it is. The CLI prints a notice on stderr only when that file's content,
with each CRLF read as LF, is not exactly `*` and a line feed. `leji init` and
`leji adopt` also add a bare `.leji/` line to the repository's root
`.gitignore`.

A layer that declares a decisions category also gets a generated Decisions index
page, built from the decision records' own frontmatter (number, title, status,
date, and supersession), linked from the sidebar and carried into `leji export`.

The generated sidebar lists a group's entries in the order its index file
declares them, so the curated order an author writes is the order a reader sees;
a directory entry's documents fill that entry's one position in path order.

`.leji/mounts.local.json` is a per-machine hints file: it points the resolver
at local checkouts of the context layers a federation mounts. The CLI reads it
and never writes it. Do not commit it; a path on one machine is not a path on
another.

Migrating from an earlier version:

- If `.leji/mounts.local.json` was committed, untrack it with
  `git rm --cached .leji/mounts.local.json`, and keep the bare `.leji/` line in
  the root `.gitignore`. A run of `init` or `adopt` that scaffolds the layer
  refuses while anything under `.leji/` is tracked, and the nested `.leji/.gitignore` takes precedence over
  any negation written at the root.
- A `docs/.leji/` tree left by 1.3.x is unused since 1.4 and can be deleted;
  `leji validate` reports it as `legacy-leji-dir`.

Because the hints file stays uncommitted, a fresh clone hydrates its mounts
through the resolver store or the manifest's remote URLs, so a pinned commit has
to be reachable on its remote.

- Specification: https://leji.org
- Source: https://github.com/leji-org/leji (`packages/sdk`)
- License: Apache-2.0
