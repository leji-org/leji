# leji (Go)

Reference SDK and CLI for the [Leji specification](https://leji.org): the open
specification for the shared context layer of AI-native teams.

```bash
go install github.com/leji-org/leji/packages/sdk-go/cmd/leji@latest
# or build a local binary:
#   cd packages/sdk-go && go build -o leji ./cmd/leji

leji init               # bootstrap a context layer interactively
leji validate           # manifest, artifacts, frontmatter, lint rules
leji index              # generate the context index
leji index --check      # fail when the index is stale
leji changelog check    # append-only discipline
leji freshness          # review-horizon report
leji conformance        # score the layer against its claimed level
leji badge              # write the self-attested conformance badge and its markdown
leji status             # report unindexed, dangling, and stale documents
leji route              # show the governed context a task's scope routes to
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

In a Go repository that declares the tool, run the pinned copy with `go tool leji`.

This is the Go reference SDK. It is kept at parity with the `@leji-org/leji` npm
package and the `leji` Python package by the shared `fixtures/` suite and the
byte-level parity harness. The three agree on every case those check, findings
and exit codes included (0 clean, warnings included; 1 a check that did not
pass, with or without a finding; 2 a usage error or an internal failure).
Behavior they do not check can differ. One difference is the hand-off to a
repository's pinned CLI, which the Node and Python CLIs perform and this one
does not, because a Go repository's declared copy is built on demand by the
toolchain rather than installed as an executable: use `go tool leji` above.
All three implementations are tested against one shared fixture suite under
`fixtures/`; the Go SDK's `internal/conformancetest` reproduces that contract
(validate findings, conformance scoring, and index-check staleness) for every
fixture.

Supports spec line **1.0**. Schemas, templates, and `cli.json` for that line are
embedded in the binary (`go:embed`); no network access is needed at runtime.

## Build and test

```bash
cd packages/sdk-go
go build ./...     # clean build
go vet ./...       # clean
gofmt -l .         # prints nothing
go test ./...      # all green, including the shared fixtures
```

The SDK version is a build-time constant defaulting to `1.5.4`; override it with
`-ldflags "-X github.com/leji-org/leji/packages/sdk-go/internal/schemas.SDKVersion=<v>"`.

- Specification: https://leji.org
- Source: https://github.com/leji-org/leji (`packages/sdk-go`)
- License: Apache-2.0
