# Changelog

## 1.5.4 · 2026-12-26

### Changed

- **Conformance, validate and freshness read the whole profile set**: every profile under
  `machine.agentProfilesPath` and every file the `agents` map names. `leji conformance`
  counts a core profile bound from elsewhere, and `leji validate` no longer reports
  `profile-required` when the only valid profiles are bound from elsewhere. A bound file in
  the profiles directory that the directory scan skips, a link or a README, is read the same
  way, so `leji validate` now reports one that is not a valid profile. Two other results
  change. **In the Python and Go CLIs, a context layer that claims `governed` and has no
  valid profile with `role: core` no longer verifies as `governed`**, as already in the Node
  CLI: it verifies as `indexed` when its other items pass, and `leji conformance` exits 1.
  **`leji freshness` reports a passed horizon on a profile bound outside the profiles
  directory**: such a context layer may see new `freshness-expired` warnings, which
  `leji freshness --strict` turns into errors. In the Python CLI, `leji validate` and
  `leji conformance` now report a profile bound outside the profiles directory whose path is
  too long for the file system, as in Node and Go; before, they stopped with exit 2 and no
  report. Requested in #40.
- **`leji init` starts with topic pages.** A new context layer has five index pages named for
  topics, fewer where you leave categories out at the questions of `leji init`: 📦 Product (💼
  Business in solo mode), 🔧 Engineering, 🗂️ Work, 🛡️ Guardrails and 🧭 Decisions, each assigned
  to its category in `leji.json`. `leji adopt` writes the same pages. Enter at the practice or
  the governance question of `leji init` now means yes; before, it meant no. Where a plain
  folder `docs/governance/` already exists, its documents join the context layer when you
  press Enter or answer yes at the governance question, and when `leji adopt` imports an
  entrypoint, as before. With `leji init --yes`, or where `leji adopt` imports nothing, the
  folder is left out of the index, no Guardrails page is written, and one line says so. Where
  a link, a file or a folder in another letter case, such as `docs/Governance/`, stands there
  instead and there is an entrypoint to import, the `leji adopt` that would create the context
  layer now ends before it writes. Existing context layers are not changed. Requested in #37.
- **`leji init` and `leji adopt` leave your existing folders and files alone.** They still add
  the line `.leji/` to `.gitignore`, and `--wire-adapters` still converts entrypoints and
  updates the context layer's own `leji.json` and generated index. They now choose the names
  they place under the context root against what stands there, letter case ignored for all but
  the boot profile's name. An existing folder with a topic's name (`product/`, or `business/`
  in solo mode, `engineering/`, `work/` or `decisions/`) is left out of the context layer's
  index, though `leji export` still publishes its pages as before, and the first free name of
  `leji-<topic>/`, `<topic>-2/` and so on is used. For a topic the new context layer has, one
  line says so, and how to include the folder. A command that cannot tell what stands at those
  names ends before it writes. Where a page's name is taken by a folder, or by a link that is
  broken or leads outside the repository, the command and its `--dry-run` now report it in
  most cases before anything is written; before, the command stopped partway. `leji init` no
  longer declares an existing page under `docs/context/`, or overwrites an existing
  `docs/context-index.json`. A context layer whose records are not in `decisions/` under its
  context root declares `machine.decisionRecordsPath`. `leji init` still keeps a boot profile
  that stands, and the onboarding brief now says it is the team's. The description you give is
  written as typed, and where the system category is declined the boot profile no longer names
  `invariants.md`. In the Python and Go CLIs, a byte order mark at the start of an entrypoint
  no longer counts as its text, as already in the Node CLI: one that holds only `leji`'s
  redirect after it, or nothing, is not imported. Requested in #41.
- **`leji init` uses the folder that is there.** Where the repository has a `Docs/` folder and
  no `docs/`, the context layer goes under `Docs/`, as with `leji adopt`. It stays under
  `docs/` where a known entrypoint names `docs/boot-profile.md` and does not name
  `Docs/boot-profile.md`; one that leads to a file in `.leji/` does not count. The same holds
  for a context root you name, where it is a single folder. `.leji` and `.git` are never
  respelled. Requested in #41.
- **`leji init` and `leji adopt` write a new onboarding brief where one is left from an
  earlier run,** as `.leji/work/onboarding-brief-2.md` or the next free number, and point the
  agent to it. One line names both. A name that a broken entrypoint link leads to is not used.
  A run ends before it writes where the earlier brief shares its file with one that `leji`
  edits, or where that cannot be told. The onboarding guard is not written over a brief.
  Before, the agent was given the earlier one, or the command stopped after it had written
  `leji.json`. Requested in #41.
- **The viewer's overview map and page label name a category as the sidebar does.** A category
  whose index pages show one label in the sidebar has that label in the map and at the top of
  its pages, its emoji included: an index page titled `# 📦 Product` gives `📦 Product · 3 docs`
  and `📦 Product`. A category with several labels keeps its fixed name, such as `📖 Domain`,
  and so does one with an entry in `viewer.categoryEmojis`, an empty one included. The map
  leaves out brackets, backticks and `|`, which a diagram cannot hold, and shows the fixed
  name where nothing else is left of a title, or only one `?`. Two limits: the page label
  shows a title's Markdown marks as typed, and one very long word with no break shrinks the
  map. The sidebar itself is unchanged. After the update, and after you change such a title,
  start `leji view` again, and run `leji export` again for a site you host. Requested in #42.
- **The viewer's page label stays on one line, clear of the heading when text is enlarged.** A
  title too long for it ends in an ellipsis. With an emoji in the title, the label can still
  touch the space around the heading on a narrow screen. Requested in #42.
- **Dependencies refreshed**, as `docs/decisions/0008-dependency-pinning-and-refresh.md`
  requires: `@modelcontextprotocol/sdk` to 1.32.3 in `@leji-org/mcp`; `regexp2` to v1.12.0,
  `jsonschema/v6` to v6.0.3 and `golang.org/x/text` to v0.45.0 in the Go SDK; `ruff` to 0.17.8
  and `mypy` to 2.5.0 in the Python package's `dev` extra. The MCP server now stops checking a
  list in a malformed request once it has found ten faults there, so its error can name fewer of
  them; the error code and its form are the same. For a `roles` list in `leji.json` that holds
  both `"1"` and `1`, the Go CLI no longer reports a duplicate beside the wrong type; the three
  CLIs now agree.

### Fixed

- **A command stops when it cannot tell which file or folder a path means.** On some disks,
  `leji` could take another entry of the same folder for the one a path below the root named.
  It now stops before it writes or reads there. If that stops a path of your own, spell its
  names as the folder holds them. For the root itself, `leji` uses the folder its path opens.
  Affected: the Node CLI 1.5.3, and the Python and Go CLIs 1.4.0 to 1.5.3.
- **On Windows, a name that ends in a dot or a space is refused, and letter case is read as
  the folder reads it.** A command asked for such a path now stops, and `leji export` leaves
  such a page out. In a folder set to tell letter case apart, a file that is not there is now
  created under its own name, and one whose name differs only in letter case keeps its
  content; where two or more such names stand already, the command stops. Affected: the three
  SDKs, through 1.5.3 for a name that ends in a dot or a space, and 1.5.3 alone for letter
  case.
- **`.leji/` is recognized under another spelling.** A command now checks whether the disk
  takes another spelling for `leji`'s private folder. If it does, the command refuses to write
  or clear there, and the viewer and the export leave the folder out. If a command refuses for
  this reason, rename the folder to `.leji`. On a disk that tells the two names apart, a
  folder of your own such as `.LEJI/` works as before, but `leji` no longer creates one
  itself. Affected: the three SDKs through 1.5.3.
- **What `leji` publishes no longer names documents in its private folder.** Everything under
  `.leji/` but `.leji/viewer/` is private, and its files were never served or exported.
  Details of such a document, such as its title, could still reach the index, the viewer and
  the export. They are now left out. `leji index` reports what it leaves out with the warning
  `index-entry-missing`, and an export stops with exit 2, before it clears anything, when the
  stored index it would copy still holds such an entry. **After the update, run `leji index`,
  remove `.leji/viewer` once, and export again**: pages an earlier release generated stay on
  your machine until then. An index you committed, or an export you host, keeps what it holds
  until you replace it, so look through both for titles and summaries you did not mean to
  publish. If you removed or changed such an entry, or what it leads to, before the update, an
  old summary or id can still pass to a page of your own: write `id` and `summary` in that
  page's frontmatter, or remove the stored index before you run `leji index`. A document of
  your own can get a new id or summary in this step; to keep the old ones, write them in its
  frontmatter. To publish a document that is under `.leji/`, move it out. Affected: the three
  SDKs through 1.5.3.
- **`leji.json` is not read from `leji`'s private folder.** Every command that reads
  `leji.json` now stops and writes nothing where it leads there, as it does where it leads out
  of the repository. The error is `leji.json leads into leji's private folder`, or, where a
  failed read leaves that unknown, `the place of leji.json could not be checked`; `leji adopt`
  answers in its own words. The Node and Python CLIs also do not hand such a repository to the
  `leji` installed in it. **If you see this error, put a `leji.json` that may be published in
  its place, run `leji index`, and export again.** What was published before stays until you
  replace it: check `overview.md` in your context root too, which no command rewrites. Update
  a `leji` installed in the repository as well. A `leji.json` that is a file, or a link to
  another file of the repository, works as before. Affected: the three SDKs through 1.5.3.
- **`leji export` checks its output folder more closely before it clears it.** It refuses a
  folder that is your context root, holds it or is inside it, however the path is written, for
  `--out` and for a `.leji/dist` that is a link, and checks again just before it clears. It is
  also stricter about which folder it takes for an earlier export, and refuses one it cannot
  read. If your `.leji/dist` is a link and is now refused, remove the link, or pass `--out`
  with a folder outside the context root. Where the context root is the whole repository there
  is no such folder: remove the link, leave out `--out`, and the export writes to `.leji/dist`
  itself, as before. When only the last check refuses, the output folder is left as it was in
  most cases, but the viewer in `.leji/viewer/` has been generated again, with `overview.md`
  if the context layer had none. Affected: the three SDKs through 1.5.3; for the folder that
  cannot be read, the Python CLI only on Python 3.14 and later.
- **`leji viewer` generates its files only in its own folder, `.leji/viewer/`.** As before, it
  also adds `.leji/.gitignore`, and `overview.md` in your context root, where there is none.
  The viewer and the export, which generates it first, now stop with an error where that
  folder, or a file they write in it, leads to another place, and write nothing there. If you
  see this error, remove the link. The first check comes before anything is written; where a
  single file leads elsewhere, the rest of the viewer is generated, but the command still
  fails. Affected: the three SDKs from 1.2.0 to 1.5.3.
- **`leji adopt --wire-adapters` no longer replaces your document when an entrypoint links to
  it.** An entrypoint, such as `CLAUDE.md`, that is a link to a document of your own, or is
  reached through one, is now not converted, and the run does not add it to `vendorAdapters`;
  one already listed there stays. Unless the document is already the redirect, one line, under
  `--dry-run` too but not with `--json`, names it and says how to wire the entrypoint. Where
  the document does not name the boot profile, the closing text says the context layer is not
  yet core-conformant. A link to another entrypoint, a known one or one `leji.json` lists in
  `vendorAdapters`, is converted as before, and so is every entrypoint reached through no
  link. In some other cases where a run would replace such a document, or cannot tell whether
  it would, it now stops with an error. If an earlier release replaced a document of yours,
  look for its text under `governance/` in your context root and in your git history. In a
  repository that already has a context layer, a `leji.json` that cannot be edited in place
  ends the run where an entrypoint would be left with that line, as where one is converted.
  `leji adopt --wire-adapters` no longer says `originals untouched` of the entrypoints it
  converted. Affected: the three SDKs through 1.5.3.
- **The Node CLI keeps the text of an entrypoint that is not UTF-8.** `leji adopt` archived
  such an entrypoint with a replacement character (U+FFFD) where it could not read a byte, so
  those characters were lost once `--wire-adapters` replaced the entrypoint. The archive now
  holds the entrypoint's own bytes, as already in the Go CLI. The Python CLI stops on such a
  file with exit 2, as before. Affected: the Node CLI through 1.5.3.
- **`leji agent` binds the agent whatever the layout of `agents`.** An empty `agents`
  (`{}`), or one with an entry on the line of its opening brace, got the binding outside the
  map or in a second `agents` member, so the command printed `Bound agent` over a
  `leji.json` that did not parse, failed the schema, or did not hold the binding. The edit now
  finds the member itself, so a minified manifest binds too, and nothing is written unless
  the new manifest parses, passes the schema and reads the binding. **A manifest that repeats
  `agents` and otherwise loads is now refused with exit 2**, also where the last one already
  holds the binding: `"agents" appears more than once; keep one and run leji agent again`.
  Affected: the three SDKs through 1.5.3.
- **`leji agent` writes no second profile for a name `leji.json` binds to another file.** It
  wrote one at the default path and said there was nothing to do, and `leji validate` then
  failed on the repeated profile id. The command now names the bound file and writes
  nothing. **Where no readable file stands at the bound path, it exits 2**, and nothing is
  written. A name bound to the default path still gets its missing profile. Affected: the
  three SDKs through 1.5.3.
- **`leji agent` refuses a `leji.json` that is not valid UTF-8**, with exit 2 and nothing
  written: `leji.json is not valid UTF-8; nothing was written`. The Node CLI wrote the file
  back with the byte replaced, and the Go CLI edited a file it could not fully read.
  Affected: the Node and Go SDKs through 1.5.3; the Python CLI stopped with its own message.
- **`leji doctor`, `leji start`, `leji init` and `leji adopt` no longer wait on a host that
  does not answer.** A host's own registration query (`claude mcp get leji`, `codex mcp get
  leji`) had no time limit, so a host that never answered held the command. The query now has
  10 seconds. A host that does not answer is reported as such, never as unregistered: the MCP
  row reads `claude mcp get leji did not answer within 10 s`, with status `unresolved` and no
  fix, and `leji doctor` then exits 1. Where another host registers the server, or, for Claude
  Code, a `.mcp.json` at the repository root does, the row stays `ok` and also names the host
  that did not answer. `leji init` and `leji adopt` print the same line and skip the
  registration offer.
- **`leji ci` asks for a Go version that can install leji.** The job written for a Go project
  asked for Go 1.24, and the leji module needs Go 1.26.6 since 1.4.1 and Go 1.26.12 since
  1.5.3. The GitLab and CircleCI images, and `actions/setup-go@v7` in the GitHub job since
  1.5.2, keep Go from downloading a newer version, so a job that installs leji 1.4.1 or later
  failed. The three jobs now ask for the current stable Go: `go-version: 'stable'` on GitHub,
  the `golang:1` image on GitLab and CircleCI. **A Go project runs `leji ci` again**, with
  its `--provider`, to refresh the file; a GitHub or CircleCI file you edited is left alone,
  with the job printed to add by hand. A project on a pre-release Go, or whose runner keeps an
  old copy of the image, sets its own version. The Azure job is unchanged. Affected: the
  GitHub job written by 1.5.2 and 1.5.3, and the GitLab and CircleCI jobs written by 1.4.0 to
  1.5.3.
- **`leji init --dir` and `leji adopt --dir` name the owner from the repository they set
  up.** The three CLIs read `user.name` and `user.email` from the repository the command ran
  in, so a context layer made from another repository could name the wrong owner in
  `leji.json`, the core agent profile and the first decision record. A directory that does
  not exist yet takes the identity of the repository it will be in. Outside any repository
  the global git identity is still used.
- **`leji ci --hooks` adds no second block** to a pre-commit that already runs
  `leji validate` and `leji index --check` from its own lines: the hook is left as it is
  (`--json`: `unchanged`, `managed` `none`, `reason` `runs-checks`), and `leji doctor` and
  `leji start` read it as ready. Before, both checks could run twice on a commit. The rule
  compares exact commands, in the three SDKs; `leji ci --help` states it. On Windows, a
  second run no longer reports an unchanged hook as `updated`. Requested in #36.

## 1.5.3 · 2026-12-18

### Added

- **An adopters page on leji.org.** `/adopters/`, in the site's six languages, lists the
  public repositories that carry a `leji.json` at their root. To be listed, open one pull
  request that adds a name and the repository URL to `packages/site/src/data/adopters.ts`.
  A listing says that the repository carries a context layer; what it conforms to stays the
  repository's own claim. Requested in #32.
- **`profile-read-missing`** (warning): `leji validate` reports each `requiredRead` entry
  that names nothing, at the agent profile that lists it: `does not exist`,
  `escapes the layer root`, `is not a directory` (a trailing slash on a file), or
  `is neither a file nor a directory`. Entries resolve from the repository root, as index
  entries do; an inherited entry is reported once, where it is listed. A warning does not
  change the exit status. The Python CLI no longer exits 2 on an index entry holding a NUL
  character, and reports `index-entry-missing` as the other two do. Requested in #33.
- **`document-frontmatter`** (error): a governed document whose frontmatter does not parse
  is reported with the reader's message (`unterminated frontmatter block`,
  `frontmatter is not a YAML mapping`, `invalid YAML: ...`). Since 1.0.0 such a document was
  silently read as declaring nothing, so its `kind`, `id`, `freshness` and other fields went
  unread. **A context layer that passed can now fail: `leji validate` exits 1.** Close or
  repair the block, or remove it. A document that opens with a `---` line has always opened
  a frontmatter block; begin it with another line to keep a horizontal rule. Agent profiles
  and decision records keep `profile-frontmatter` and `decision-frontmatter`.
- **`freshness-invalid`** (error), and one rule for what counts as a review horizon. A
  `freshness.reviewAfter` is a horizon only when the schemas' date pattern accepts it
  (`YYYY-MM-DD`, ASCII digits, month 01 to 12, day 01 to 31). `leji route`, `leji freshness`
  and `leji index` now all read it by that rule. Before, `route` compared any string as text,
  `freshness` counted `2020-13-45` as a date, and `index` wrote values that `leji validate`
  then refused. Any other value is no horizon (`leji route --json` prints
  `reviewAfter: null`). `leji validate` reports such a value on an intent document, an empty
  value included. **A context layer with such a value now fails: `leji validate` exits 1.**
- **The adapter line says what a session reads again when it continues from a summary.** The
  one-line redirect Leji writes to `AGENTS.md` and the vendor entrypoints now adds: "If this
  conversation begins with a summary of earlier work, read that file's 'Resuming from a
  summary' section before any other step." The boot profile template gains that section,
  narrower than a first start. An existing context layer is unchanged; to opt in, add the
  section to its boot profile and run `leji adopt --wire-adapters`. Leji recognizes its
  earlier one-line redirect as its own and never archives it as migrated content. No finding
  changes.

### Changed

- **The Go floor moves to 1.26.12.** `packages/sdk-go/go.mod` declares `go 1.26.12` (up from
  `go 1.26.6`), the toolchain CI builds and tests on, which carries the security fixes of Go
  1.26.9 to 1.26.12. It is a strict minimum for anyone who builds the module from source:
  `go install github.com/leji-org/leji/packages/sdk-go/cmd/leji@v1.5.3`, `go get -tool` of the
  same path, or importing the SDK as a library. The published release binaries carry no
  toolchain requirement and are unaffected. With Go 1.26.6 to 1.26.11, the default
  `GOTOOLCHAIN=auto` downloads a newer toolchain through `GOPROXY`, verified by the checksum
  database (this fails where `GOSUMDB=off` or the proxy serves no toolchains), and
  `GOTOOLCHAIN=local`, which a repackaged Go may make its default, refuses the module:
  install Go 1.26.12 or newer, or use a release binary. A module that imports the SDK, or
  pins the CLI with `go get -tool`, has its own `go` line raised to at least `go 1.26.12`.
  `CONTRIBUTING.md`, the README and the site's quickstart state the new floor.
- **Dependencies refreshed**, as `docs/decisions/0008-dependency-pinning-and-refresh.md`
  requires. The pins that ship move: `yaml` to 2.9.1 in `@leji-org/leji`, which bounds
  recursive merge-key aliases, and `@modelcontextprotocol/sdk` to 1.32.2 in `@leji-org/mcp`.
  The lockfile's high and critical advisories are resolved, the development tools,
  release-path pins and GitHub Actions SHAs are current, and the npm, Python and Go audits
  ran.
- **The viewer's text tones follow `viewer.theme.primary`.** A context layer that sets a
  primary gets its body links, inline code and headings in a shade of that hue that reads at
  4.5:1, instead of the fixed Leji green: darkened in the light scheme, where inline code and
  code panels sit on a light tint of the primary, and lightened in the dark scheme. In the
  light scheme an authored `viewer.theme.link` still colors body links and inline code in
  place of that shade when it reads at 4.5:1. That ratio is now measured on the tinted
  background too, and a link color that falls short there is reported as a warning
  (`viewer-theme-link-contrast`). Headings take a new `--leji-heading` token. The powered-by
  link takes a new `--leji-mark` token and keeps Leji's own color. Mermaid edge labels get a
  background of their own. A context layer with no primary renders as before, apart from
  that label background and the powered-by link. The manifest schema's descriptions of
  `viewer.theme.primary`, `viewer.theme.link` and `viewer.mermaid` say the same; no field or
  constraint changed. Requested in #26.
- **`leji doctor` and `leji start` infer the host from the registrations they find.** With
  several agent hosts on PATH and no `--agent`, each host's registration query runs, and a
  `.mcp.json` at the repository root naming the `leji` server counts as Claude Code's
  registration. The
  MCP row reads `registered for <hosts>` and counts as ready. Requested in #28.
- **An unknown route in the viewer renders a not-found page.** Viewer generation writes
  `_routes.json`, the list of the pages an export carries, and `_404.md` beside
  `_sidebar.md`; a route the list does not name renders `_404.md` without requesting a
  missing file. `leji export` carries both files under `content/`. `leji view` answers with
  its own list of the pages it serves, which includes a page or directory reached through a
  link that stays inside the content root. An export does not carry such a page, as before,
  so there its route renders the not-found page. The one exception is an agent profile that
  inherits, reached through such a link, whether bound in `agents` or found under
  `agentProfilesPath`: the export writes its resolved page, and its route renders it.
  Requested in #27.
- **`leji ci --hooks` adds its block to a pre-commit hook it did not write.** An existing
  hook in a committed hooks directory or `.git/hooks` gets the two gates as one marked block
  after its `#!` line, replaced in place on a re-run (a husky hook, at its end); its own
  lines are kept byte for byte and still decide the commit after the gates. Outside husky, a
  hook whose `#!` runs anything but `sh`, `bash`, `dash`, `ksh` or `zsh`, and a binary hook,
  are left alone with the block printed (`--json`: `non-shell-hook`). `--json` no longer
  reports `foreign-hook`. A hooks directory outside the repository is still never written,
  and what is printed to add by hand is now the block, not a whole hook file. `leji doctor`
  and `leji start` read a hook holding the block as ok. Requested in #31.
- **An offer runs only on a typed `y` or `yes`.** The questions `leji init`, `leji adopt`
  and `leji start` ask before running your package manager's add command (which runs its
  install scripts as you), registering the MCP server, adding the onboarding guard, handing
  off to an agent or installing the pre-commit hook showed `[Y/n]` and took an empty line,
  or the end of input, as yes. They now show `[y/N]`, and anything but `y` or `yes`
  declines. `--yes`, `--json` and an input that is not a terminal are unchanged. In the Node
  CLI, input that ends at an offer declines the rest, where it exited 13. Library callers
  with their own line reader get the same rule. Affected: the three CLIs, 1.2.0 to 1.5.2.
- **`leji init` refuses a context root that no category index can name.** A `leji-index`
  entry's path ends at a `#` after a space or a tab, so a root such as `ctx #1` got a
  scaffold that failed its own `leji validate`. `leji init` now stops before writing
  anything, exit 2, under `--dry-run` and `--json` too:
  `context root "ctx #1/" is not a path a leji-index entry can name: ...`. The Python and Go
  CLIs likewise refuse a root holding a carriage return, U+2028 or U+2029. Affected:
  `leji init`, 1.3.0 to 1.5.2 (from 1.0.0 for those three characters).
- **A governed README counts for `index-entry-empty`.** A directory whose only file is a
  `README.md` the same index lists as a file entry no longer warns. Requested in #30.
- **On Linux, a path check confirms most names without listing their directory.** Where a
  directory holds a name as given, the three CLIs confirm it by asking the open directory for
  that name and for the same name with its letters' case swapped. For those names, the cost of
  a path check no longer grows with the size of the directories on the path, and the Python and
  Go CLIs no longer list the directories above the repository root. A case-variant spelling is
  still judged as the file it opens. These are still read from the listing, as before:
  - a name outside ASCII, or one holding `K`, `;` or a backtick;
  - a name in a directory that answers to both spellings, and the names after it in the same
    check;
  - every path on macOS and Windows.
- **leji.org.** The translated specification pages carry the English heading ids, so a
  fragment names the same section in every language, and the language switcher keeps the
  fragment when it changes language. The Japanese and Simplified Chinese pages follow one
  spacing convention, checked at test and build time.

### Fixed

- **Containment never follows a link out of the context layer's root.** Every check now
  walks a path from the root, reading each link's target before following it, and refuses
  at the first step that leaves, reading nothing outside. A link that leaves the root and
  comes back (`docs/probe.md -> ../../elsewhere/../repo/docs/real.md`) is the escape
  whatever stands outside (`path-escapes-root`, `escapes the layer root`, `artifact-parse`,
  `manifest-parse`), judged before existence
  (#29), and every write through it is refused. A link loop or a chain of more than 255
  links is refused, a dangling link is judged where the operating system would take it, and
  a trailing slash no longer hides one. **A context layer that validated only because such a
  link led back inside now fails: `leji validate` exits 1.** A link whose target is an
  absolute path stays inside the root only when that path begins with the root, spelled as
  the command was given it or as the root resolves (for `leji badge --out`, only as it
  resolves). The comparison goes name by name and ignores `.` names and the empty names a
  doubled or trailing separator leaves. Letter case counts in every name, except the volume
  name on Windows (such as `C:`). Outside Windows, the Python CLI's `leji validate` now
  exits 0 under a root it can traverse but not list, as the other two do, where it exited 1
  with `leji.json resolves outside the layer root`. On Windows the walk lists each
  directory it passes through, so under such a root all three exit 1. On Windows, three
  things are refused: an entry
  that cannot be classified, a reserved device name such as `NUL`, and a link target whose
  text holds `..` after a name of its own, as in `a/../b`. On Windows a link is judged by
  the target the system stored for it. A relative target keeps its text, so the link in the
  example above is refused for the `..` after a name. The usual way of making a link stores
  an absolute target with its `..` already folded, so one made as `C:\a\..\repo\x.md` is the
  link to `C:\repo\x.md`; a target stored with its `..` is judged as stored. The Go SDK
  follows a junction as a link. The Python SDK joins a path such as `C:/x` under the root.
  In the Go CLI a relative `--root` or `--dir` after a `cd` through a link is read from the
  physical working directory, so its commands write where the other two write. Affected:
  the three SDKs through 1.5.2.
- **Every command walks a path from the root before it follows it.** `leji export`,
  `leji serve`, the viewer, `leji badge`, the changelog history check, the hand-off to a
  repository's own CLI, `create-leji` and the ecosystem report treat a path whose link leaves
  the root as outside the repository: `leji export` and `leji badge --out` refuse it,
  `leji serve` answers 403, the viewer leaves it out, and the hand-off does not run.
  `leji export` checks its output path before it regenerates the viewer. When that check
  refuses the path, the export writes nothing. In the Python CLI a relative `--out` is read
  by its text: `hop/../site` writes `site`. **On a case-insensitive volume the changelog
  history check now finds a changelog spelled in another letter case, so the append-only
  check runs and can fail a run that passed.** Affected: the three SDKs through 1.5.2.
- **The mounts commands and `leji validate` read a mount's store and cache by the same
  walk.** With `.leji`, or anything under `.leji/mounts`, a link out of the repository, they
  ran git in a store outside it and read, and verified, a projection outside it. A cache
  entry reached that way is now a mount that is not hydrated (`mount-unavailable`), and a
  store reached that way is not an object source (without a hint or a submodule, the pin
  reads `mount-pin-unavailable`). On Windows the integrity check no longer descends into a
  junction inside a cached projection. Affected: the three SDKs, 1.3.0 to 1.5.2.
- **`--fetch` keeps a mount's managed store in its own repository.** With the context layer
  inside a git repository, `leji mounts hydrate --fetch`, `leji mounts update-pin --fetch` and
  `leji conformance --federation=verify` fetched the source's objects into that repository's
  `.git` and wrote `refs/leji-pin/...` and `refs/leji-witness/...` there. The store is now
  created as a bare repository at its own path first; `--fetch` stops with
  `the managed store could not be initialized` where that directory already holds a non-bare
  repository or a `HEAD` file. A submodule is an object source only when git reports it as
  its own checkout and repository. With git older than 2.31, declare a hint in
  `.leji/mounts.local.json`. When several `.gitmodules` entries match the source and git
  reports only one of them as its own checkout and repository, that one is used. Earlier
  releases stopped there with `more than one submodule matches the source`. Pins written
  into the outer repository are no longer read: run `leji mounts hydrate --fetch` once. To
  remove the old refs, run this in that repository, and on any remote a mirror push reached:
  `git for-each-ref --format='delete %(refname)' refs/leji-pin refs/leji-witness | git update-ref --stdin`.
  Affected: the three SDKs, 1.3.0 to 1.5.2.
- **The managed store works under `safe.bareRepository=explicit`**, which git's
  documentation names as the default of Git 3.0. The tool passes `-c safe.bareRepository=all`
  on the git commands it runs on the store, once git confirms the directory is itself a git
  directory, and on no other command; it writes no git configuration, and git's ownership
  check stays in force. Under the setting git still refuses a hint that names a bare
  repository: name a checkout, or run `--fetch` once. Affected: the three SDKs, 1.3.0 to
  1.5.2, with git 2.38 or later.
- **Git commands run for federation mounts no longer inherit `GIT_DIR` and the other
  location variables.** With `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY` or
  `GIT_ALTERNATE_OBJECT_DIRECTORIES` naming another repository (git sets some such variables
  itself for the programs it starts), `--fetch` wrote objects, refs or configuration there
  and reported success. The mounts resolver's git commands now run with every `GIT_`
  variable removed except `GIT_CEILING_DIRECTORIES`, `GIT_DISCOVERY_ACROSS_FILESYSTEM`,
  `GIT_EXEC_PATH`, the ssh, proxy, HTTP and SSL transport variables, `GIT_ALLOW_PROTOCOL`,
  `GIT_PROTOCOL_FROM_USER`, the configuration sources (`GIT_CONFIG_GLOBAL`,
  `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_COUNT` with its keys and values)
  and `GIT_TEST_ASSUME_DIFFERENT_OWNER`. `GIT_CONFIG_PARAMETERS` is removed, so the `-c`
  options of a `git` command that started `leji`, `protocol.file.allow=never` included, no
  longer apply: put such a restriction in your configuration files or `GIT_CONFIG_COUNT`. If
  an earlier release ran with a location variable set, remove the refs it wrote with the
  command in the entry above, restore a repository that now reports itself bare with
  `git config core.bare false`, and refill an empty store with `leji mounts hydrate --fetch`.
  Affected: the three SDKs, 1.3.0 to 1.5.2.
- **`leji mounts hydrate` judges a projected link by where it resolves, refuses a sibling's
  own file at `metadata.json` or `complete` at the top of its projection, and writes its cache
  files without following or replacing anything.**
- **`leji export` no longer follows a link or a reparse point while it clears a previous
  export.** On Windows the Python SDK could follow a directory reparse point and delete files
  outside the repository. The export now reads every entry first, enters only plain
  directories, and removes a link or a junction as the entry itself. An entry it cannot
  classify, such as a directory it cannot list or search, stops the export with exit 2 and
  nothing removed (`refusing to write "<target>": it cannot be resolved (permission or I/O
  error); the export is incomplete`): remove that entry and run again. A removal that fails
  in the Python SDK now exits 2, where it was ignored. Affected: the three SDKs through 1.5.2.
- **Git reads the directory the context layer is read from** when `--root` holds `..` after
  a link, as in `x/../repo`. The Node and Go CLIs asked git about the directory reached
  through `x`, which then decided `git-required`, the changelog history check,
  `conformance`'s exit, the dates `index` writes and the provider `ci` infers. Affected: the
  three CLIs through 1.5.2.
- **The text outputs listed here no longer send a control character to the terminal.**
  Findings, the `leji conformance` checklist and `--explain` text, the dangling, unindexed
  and pending lines of `leji status`, the rows of `leji mounts status`, the lines of
  `leji start` and `leji doctor` that name the boot profile or a git hook, the rows of their
  Setup block, `leji init`'s context-root refusal, the `leji: <message>` line that ends a
  command on an error other than a usage error, the lines of `leji mounts update-pin` and
  `leji mounts hydrate`, the name, pin, path and note lines of `leji mounts locate`, the
  stale, shadowed and skipped-README lines of `leji status` and its projection line, the
  upcoming lines of `leji freshness`, the document, record, decision and mount lines of
  `leji route`, the summary line that ends a command's findings, the serving line of
  `leji viewer serve` and `leji view`, the lines of `leji agent`, the context root, the
  plan, the written list and the closing text of `leji adopt`, the hook lines and the origin
  line of `leji ci`, the line that names where `leji export` and `leji viewer build` wrote
  the viewer and their `skipped` lines, the defaults `leji init` shows in its questions and
  the line the installed CLI writes when it cannot run the repository's own copy can carry
  text from a repository, and an escape character in it reached the terminal, which obeyed
  it. These outputs now write U+0000 to U+001F, U+007F and U+0080 to U+009F as `\b`, `\t`,
  `\n`, `\f`, `\r` or `\u` with four lowercase hexadecimal digits, the same bytes in the
  three CLIs for repository text that is valid UTF-8, except a question of `leji init` in
  the Python CLI, written in the encoding of standard output. A byte that is not is written
  as U+FFFD: in a cut-short sequence, the Go and Python CLIs write one per byte, and the
  Node CLI one per sequence for text read from a file and one per byte for a file name. On
  Linux, where a file name can hold such a byte, the Node and Python CLIs read the file
  under its own name, as the Go CLI does, and `--json` writes U+FFFD for the byte, where
  `leji validate` exited 2 in both through 1.5.2. A backslash already in the text is not
  doubled, so read `--json` where the exact string matters; `--json` and the findings are
  unchanged, and so is the exit status, except in the Python CLI when a stream's encoding
  cannot write a line of these outputs other than a question of `leji init`: the line is
  written as UTF-8 and the exit status is the Node and Go CLIs'. A command `leji start`
  prints names the boot profile in the same form; `leji.json` holds the exact path.
  Affected: every release from 1.0.0.
- **The commands `leji start` prints pass each word as one argument in the shells they are
  written for: PowerShell on Windows, and elsewhere `sh`, `bash`, `zsh` and the other POSIX
  shells, and `fish`.** The two commands it prints for entering a context layer, and the one
  it shows as it starts an agent, show an argument given after `--` as typed when it holds
  only letters, digits and characters no shell reads there, and keep the prompt and any other
  argument in double quotes as long as nothing in it is read inside them. Otherwise, on
  Windows each `$`, backtick and typographic double quote takes PowerShell's backtick and each
  double quote is doubled, and elsewhere the word is single-quoted. One limit remains on
  Windows: under Windows PowerShell 5.1 and PowerShell 7.2 and earlier, an argument typed
  after `--` that holds a double quote, is empty, or holds a space and ends in a backslash may
  not reach the agent as typed, and neither may the words after it. Affected: the three
  CLIs, 1.2.0 to 1.5.2.
- **A question that cannot be seen is never answered.** With standard output going to a
  reader that had gone, the Node CLI's `leji adopt` and `leji start` still read an answer to
  each dropped question, so a `y` or an empty line could run the package manager's add
  command or start an agent, and the Python and Go CLIs could read on the same way. The three
  now end at the first question they cannot write and read no answer to it; the Node CLI
  prints `leji: cannot show a question on standard output: <code>` and exits 2. The Python
  CLI now asks on standard output, as the other two do, where at a terminal it asked on
  standard error; a wrapper that read its questions there finds them on standard output.
  Affected: the three CLIs through 1.5.2.
- **Output to a pipe is whole, and a reader that closes early leaves the exit status alone.**
  The Node CLI ended as soon as a command returned, so `leji validate --json | jq .` could
  receive only a prefix (65,536 bytes on macOS). On `leji validate --json | head -c 100`, the
  Python CLI exited 2 or 120 with an error and the Go CLI was ended by SIGPIPE (141). All
  three now write everything a reader takes and exit with the command's own status.
  Affected: 1.0.0 to 1.5.2.
- **The three CLIs read hand-written frontmatter alike.** An unquoted scalar follows the
  YAML 1.2 core schema. `~`, `null`, `Null` and `NULL` read as null. `true`, `True` and
  `TRUE` read as true, and `false`, `False` and `FALSE` as false. Decimal integers, unsigned
  `0o` and `0x` integers and floats read as numbers when the value fits in a double. A
  value too large for a double, such as 310 nines, reads as text. A leading zero does not
  make a number octal: `017` reads as 17. Everything else is text, including `yes`, `no`, a
  date, `.inf`, `.nan`, and the YAML 1.1 forms the Python CLI read as numbers (`0b11`,
  `1_000`, `1:30`). Every mapping key is a string, so `0` and `"0"` are a duplicate key. A
  self-referencing alias, aliases bringing in more than 1,000,000
  values, a nesting past 100 levels
  (`invalid YAML: the frontmatter nests more than 100 levels`) and a character YAML does not
  allow are frontmatter errors in the same words in all three, though a block holding two
  errors is reported for the one each reader meets first. A scalar tagged `!!timestamp` or
  `!!binary` is its text, and a mapping tagged `!!set` is that mapping. Other explicit tags,
  such as `!!omap`, `!!pairs` or a custom tag, still build their values and keys each
  reader's own way: an `!!omap` that gives one key twice is a frontmatter error in the
  TypeScript CLI alone. A number past 2^53 still prints its own way in each CLI wherever a
  finding quotes it. Where a `summary`, `owners` or `tags` now reads differently,
  `leji index --check` reports the index stale once: run `leji index`. In all three CLIs an
  `id` or `kind` tagged either way is read as that text, and the checks on those fields
  apply to it as to any other value. Affected: every release from 1.0.0.
- **The stored index ignores CRLF checkouts.** With `core.autocrlf=true` or an `eol=crlf`
  attribute every governed document hashed differently, so `leji index --check`,
  `leji validate` at `indexed` or higher and leji's pre-commit hook failed with
  `index-stale`. The `contentHash` is now taken with each CRLF read as LF; a document with no
  CRLF hashes as before. An index generated from documents holding CRLF reports
  `index-stale` once: run `leji index`, and move every contributor and CI to this release,
  since an earlier release reads the regenerated index as stale. A move now carries an id
  only from a stored entry whose path is gone, to one document, so a copy beside its
  original gets its own id where `leji index` stopped with `id-duplicate`; `leji index` warns
  `id-vanished` when a moved document's old id leaves the index. Affected: 1.0.0 to 1.5.2.
- **Commands recognize their own files on a CRLF checkout.** `leji ci` read its own workflow
  as edited and never updated it, `leji badge` refused its own badge and exited 2, and
  `leji init` and `leji adopt` added a second `.leji/` line to `.gitignore`. These
  comparisons now read each CRLF as LF, and leji still writes LF. Affected: the Node and Go
  CLIs from 1.2.0, the Python CLI on Linux and macOS from 1.4.0, to 1.5.2.
- **On Windows, the Python CLI reads and writes bytes, not text.** It wrote the files it
  generates with CRLF, so `leji ci` read its own workflow as edited, and it read and copied
  files in text mode, so `leji export` cut short any file holding a `0x1A` byte, every PNG
  among them. A workflow an earlier release wrote on Windows needs no step: `leji ci` reads
  each CRLF as LF (above), so it leaves such a workflow alone when it holds what this
  release writes and updates it when it holds what an earlier release wrote. Affected:
  `leji` from PyPI on Windows, 1.2.0 to 1.5.2.
- **Files that are not valid UTF-8 read alike.** The Python and Go CLIs read a governed
  document, index file, agent profile or decision record holding invalid UTF-8 as the Node
  CLI does, each invalid sequence as one U+FFFD, where the Python CLI exited 2 and the Go CLI
  dropped the whole frontmatter. This does not cover the viewer's pages for agent profiles,
  or the Python CLI's `leji validate` checks of the boot profile, which still exit 2 on such
  a byte. An index the Go CLI wrote for such a document reads stale
  once: run `leji index`, and where it reports `id-duplicate` for an id the document now
  declares, correct that declaration. `leji ci` and `leji init` keep every byte they do not
  own in a `.gitlab-ci.yml` or `.gitignore` that is not UTF-8, and leave such a
  `.claude/settings.json` alone. Affected: the Python CLI from 1.0.0, the Go CLI from 1.1.0,
  to 1.5.2.
- **A lone carriage return, U+2028 and U+2029 are read alike.** A category index entry or a
  `leji-mounts` value holding one names what it spells in the three CLIs, and a fence whose
  info string holds one opens in each. The Node SDK also strips a carriage return that ends a
  document's last line, so a `<div` written last is `render-unsupported` as in the other
  two: **a context layer whose only such construct is on that line now fails
  `leji export --strict` in the Node SDK.** Affected: 1.3.0 to 1.5.2.
- **`leji export`'s rendering check gives one answer in the three CLIs.** The Python and Go
  CLIs take a blank line by the Node CLI's whitespace set and match `<script`, `<pre`,
  `<style` and `<textarea` in ASCII letters only, so a context layer may now pass or fail
  `--strict` there as it does in the Node CLI. A refused strict export closes with
  `failed (N errors, M warnings; strict, the export is not written)`, where it said
  `strict, nothing written`. Affected: 1.4.0 to 1.5.2.
- **Titles and labels are the same in the three CLIs.** A title from a first heading is `#`,
  whitespace, then text on one line; a `#` line with nothing after it is skipped. The
  Python and Go viewers trim labels as the Node viewer does, and an agent profile listed
  through a category index takes its frontmatter `name` as its sidebar label.
- **Scaffolded files name the paths the context layer declares.** `leji adopt` beside an
  existing `docs/boot-profile.md` wrote `docs/leji-boot-profile.md` while its core profile
  listed the older file first in `requiredRead`; `leji agent` listed `<root>boot-profile.md`
  and `<root>agents/core.md` whatever the manifest said. Both now name the declared paths.
  When a default and an alternate name are both taken, the number goes before the extension
  (`docs/boot-profile-2.md`, where `docs/boot-profile.md-2` failed `manifest-schema`).
  Placeholders are written `\<task type>`, so a fresh scaffold passes
  `leji export --strict`; replace one whole, backslash included. The Go CLI's `leji init`
  takes `.` as the context root. Files already written are not changed: correct an affected
  profile by hand, rename a `.md-2` file to end in `.md` and update `bootProfilePath` and
  the `AGENTS.md` redirect, and run `leji adopt --wire-adapters` to rewire an entrypoint.
  Affected: `leji adopt` from 1.3.0 and `leji agent` from 1.2.0, to 1.5.2.
- **Names and paths written into frontmatter and `leji.json` read back as written.** A root,
  path, owner name, or agent name or role that YAML would read as something else (a leading
  `&`, `@` or `#`, a `: ` or ` #`, an outer space, or a word such as `123` or `true`) is
  written as a double-quoted scalar by `leji init`, `leji adopt` and `leji agent`, so the new
  context layer no longer fails `profile-frontmatter` or `decision-frontmatter`; `leji agent`
  writes JSON strings into `leji.json`. Every other value is written as before. The Python
  CLI's `leji agent` now refuses a name or role that ends in a line feed, as the other two
  do, where it accepted one and put the name's line feed into the profile's file name. Files
  already written are not changed: quote an affected entry by hand. Affected: 1.0.0 to 1.5.2.
- **`leji adopt --wire-adapters` on an existing context layer leaves what a one-step adoption
  leaves.** It lists the entrypoints it converts in `vendorAdapters`, and where no
  `governance` category is mapped, writes that category's index and adds it to `leji.json`,
  so the archive under `<root>governance/` is indexed and validated. `leji.json` is edited in
  place, every byte kept; a manifest that repeats a key or is not valid UTF-8 is refused
  before anything is written. A run that converts also brings a stale index up to date, and
  exits 1 when the index cannot be generated. To match by hand, add the converted
  entrypoints to `vendorAdapters`, map `governance`, and run `leji index`. The Go CLI now
  decides what to convert from the bytes it verified, not a second read. Affected: 1.3.0 to
  1.5.2.
- **The Go CLI reads a `leji.json` that names a member twice as the other two do: the last
  one counts.** A manifest the Go CLI passed can now fail, and one it failed can now pass,
  with the findings the other two give. Affected: 1.0.0 to 1.5.2.
- **The Python CLI's `leji index` writes the whole mount record**, where it left out
  `source`, `pin` and `trackingRef` and the index failed `artifact-schema`. Run `leji index`
  once on a context layer whose index it wrote. Affected: 1.3.0 to 1.5.2.
- **On Windows, the Go CLI reads a rooted or drive-relative `--out`**, such as `\site` or
  `C:site`, as the other two do, so one outside the repository is refused where it was
  joined under it. Affected: 1.2.0 to 1.5.2.
- **On Windows, the Go CLI resolves a root reached through a junction**, as the other two
  do. It read the layer's files under such a root as missing or outside it, so `leji export`
  and the other commands that validate the layer first refused it. A root reached through a
  link to an unusual folder name could also be written in the wrong folder. Affected: the
  Go CLI on Windows, 1.4.0 to 1.5.2.
- **`leji start` and `leji doctor` read a declared CLI's version alike.** A probe that
  ignores SIGTERM is killed at its bound, and one that exits 0 while a process it started
  holds its output reads `ok` with its version, in the three CLIs.
- **`leji ci` says when a workflow it generated was edited:** `<path> was generated by leji
  and edited since; not modifying it. Merge this yourself:`, and `--json` carries `reason`,
  `edited` or `foreign`, beside `snippet` when `action` is `manual`.
- **`leji view` serves an agent profile that inherits as its resolved page under every path
  that reaches its file.** A link inside the content root to such a profile, a path through
  a linked folder, a folder whose `index.html` links to one, a start page that is or links
  to one, a profile bound under a name that is not markdown, and such a file in the viewer's
  own folder were answered with the profile's own half. Each now gets the page the profile's
  own path gets: the resolved profile, or its findings when it does not resolve. A file that
  the profiles folder or a binding reaches but that the profile scan does not read gets its
  findings too. While `leji.json` cannot be read, a path that leaves the content root is
  refused where it was answered with findings; a bound profile's own path outside the
  content root keeps its page only while `leji.json` can be read. A profile that does not
  inherit is served as written.
- **`leji init --level` sets the default answer to the level question.** In a run without
  `--yes`, `--level indexed` shows the question as `Claim the indexed level (adds the
  machine changelog)? [Y/n]`, and an empty answer claims `indexed`. A typed `y` or `n`
  decides, with or without the flag. The run asks the same questions in the same order and
  reads one line for each, so piped answers line up as they do without the flag. With
  `--yes`, the flag's level is claimed.
- **Under `--json`, `leji viewer serve` and `leji view` write the serving line to standard
  error.** Standard output carries the JSON document and nothing after it, and a script
  reading it through a pipe receives the whole document while the viewer is serving,
  without having to stop it. The serving line gives the viewer's address, and it is the one
  place a port chosen by `--port 0` is reported. Without `--json` the line is written to
  standard output.
- **The three CLIs read a frontmatter fence that ends in a lone carriage return alike.** A
  line that ends in a carriage return with no line feed after it ends no fence, so such a
  document has no frontmatter in the Python CLI either, as in the TypeScript and Go CLIs:
  `leji validate` reports a decision record or an agent profile written that way as missing
  its frontmatter, and `leji index` and `leji view` take its title from its first heading
  or its file name. An index the Python CLI wrote for such a document reads stale once: run
  `leji index`. Documents with LF or CRLF line endings have the same frontmatter in the three
  CLIs.
- **The TypeScript and Go CLIs read a reference definition on a CRLF line as the Python CLI
  does.**
- **The Python CLI's `leji start --json` and `leji doctor --json` write characters outside
  ASCII as themselves**, as the Node and Go CLIs do. The parsed documents are unchanged.
- **`leji export` writes an agent profile that inherits as the page `leji view` serves for
  it.** The file behind a bound link, a file under the profiles folder that the profile scan
  does not read, and a start page that is such a file were exported as the profile's own
  half. Each is now written as the resolved profile, or as its findings when it does not
  resolve or was not read, so the exported site and the local viewer show the same page. A
  profile's page at its own path, a profile that does not inherit and every other file are
  exported as before, and the export still carries no link.
- **`leji` no longer calls a directory "not a git repository" when git gave no answer.**
  Where a `.git` entry stands at or above the root and git is missing, fails or times out,
  the `changelog-unverifiable` and `git-required` findings, the Git hook row of `leji start`
  and `leji doctor`, and the error of `leji ci --hooks` read
  `git gave no answer here (git is missing, failed or timed out)`. `leji conformance`
  reports its `git` item `unknown` there, not `fail`: no level is verified, and the claim is
  no longer refuted on that item. **A run that exited 1 for this reason alone now exits 0.**
  A directory with no `.git` reads as before, with or without git installed, and so does a
  copy whose one-line `.git` file names a missing directory, unless `GIT_DIR`,
  `GIT_WORK_TREE` or `GIT_COMMON_DIR` is set in the environment. Where git is installed and
  rejects a `.git` in its own words, the outputs read as before; where it rejects one in
  other words, or git is unavailable and the `.git` is a link or names a place that is not
  plainly missing, or git does not confirm a repository while one of those three variables
  is set or an entry on the way up from the root cannot be read, the outputs say git gave no
  answer and the `git` item is `unknown`. The hooks error no longer adds
  `(no .git directory)`.

## 1.5.2 · 2026-09-27

### Added

- **`leji doctor`.** The clone-setup report `leji start` prints, as its own command: the
  same four checks (the declared CLI, the MCP registration for the selected host, the
  shared `.mcp.json`, the pre-commit hook), with nothing offered, written, or launched.
  Exits 1 when the clone is not ready; `--json` carries the same document as `start --json`
  apart from `command`. Requested in #20.
- **`leji validate` warns on a leftover `docs/.leji/`.** A `.leji/` directory under the
  context root that is not the repository's own `.leji/` (the tool tree's location before
  1.4.0) is reported as the warning `legacy-leji-dir` at `<rootPath>/.leji`, with how to
  remove it (`git rm -r --cached` first if tracked). A symlink to the root `.leji/` and a
  `rootPath` of `.` never warn. Warning only: validate's exit, the conformance verdict, the
  MCP tool's success, and the generated hook are unchanged. Requested in #21.
- **Decision records carry their number in the viewer sidebar.** A record whose file name
  starts with its number and a hyphen (`0001-slug.md`) and that declares a frontmatter
  `title` is listed as `0001. Title`, so a reader holding a number finds the record without
  the decisions page. A record labeled from its file name already shows the number and is
  unchanged. Requested in #22.
- **A "From 1.3.x" section in the README's migration notes**, with the seven steps and the
  prompt to hand an agent.

### Changed

- **`leji ci` writes current pins.** The generated workflows use `actions/checkout`,
  `actions/setup-node`, `actions/setup-python` and `actions/setup-go` at `@v7`, Node 24
  (`node-version: '24'`, the `node:24` image on GitLab and CircleCI), and
  `astral-sh/setup-uv@v10.2.0`, an exact release tag because that action no longer
  publishes major tags. Azure Pipelines moves from the deprecated `NodeTool@0` to
  `UseNode@1` with `version: '24.x'`. On GitHub Actions, CircleCI, and Azure Pipelines, a
  workflow file an earlier release generated, unedited, is recognized and replaced with the
  current one on the next `leji ci`, and an edited one is left alone with a snippet, as
  before; on GitLab the generator owns a marked block inside the shared file and replaces
  that block, edits inside it included. This supersedes the 1.4 promise that the Node
  fallback job stays the 1.3.x job line for line. A committed list of the GitHub template's
  action tags, checked in the test suite, fails the build when an emitted tag differs from
  it. Requested in #23.
- **An empty `viewer.theme.primary` now warns.** `primary: ""` raises the
  `viewer-theme-invalid` warning and renders the default accent, as a blank string already
  did and as an empty `link` is reported. A missing key stays silent. Requested in #24.
- **Code comments and docstrings cleaned up** across the SDK sources and tests, the scripts,
  the workflows, and the viewer template, to the house style. No behavior changes; the
  viewer's `viewer-boot.js` differs only in those comments, so the export fixtures re-pin
  it.
- **leji.org and the issue templates.** In the light scheme, the primary button's hover
  ground, links on the code chip, and the section-navigation glyphs clear WCAG AA; the ja
  and zh-hans page templates render no space after full-width punctuation; the issue
  templates share one heading shape; the manifest example's string arrays print on one
  line on the six manifest pages.

### Fixed

- **The e2e runner's preview stays its own child** under an AI-agent environment (Astro
  backgrounds it otherwise), so teardown stops it and a second `npm run e2e` no longer
  refuses to start; after teardown every server's port must be free, or the run fails
  naming the port.
- **Go reads layer files containment-first at the seven single-outcome read sites**, five
  of them through one `fsx.ReadTextWithin`, matching the TypeScript order.
- **The TypeScript CLI sorts paths in byte order** in `status`, `init`, `changelog`, and
  the mounts comparison, as Python and Go already did, so the status report's lists, the
  scaffolded changelog entry's seeded-file list, and a compaction entry's `paths` union
  agree across the three SDKs for names that UTF-16 code units and UTF-8 bytes order
  differently.
- **The three SDKs' test copies of examples and fixtures leave out a local `.leji/`**,
  through one copy helper in TypeScript and in Python and one filter per Go test package,
  so a viewer build left in a developer's checkout no longer changes what the export,
  viewer, and conformance tests see.

## 1.5.1 · 2026-09-17

### Added

- **A dark theme for the viewer, following the operating system.** `leji view` and the
  exported viewer read `prefers-color-scheme` and paint the brand's dark surfaces when the
  reader's system is dark. There is no toggle and no stored choice: one dark stylesheet,
  linked with `media="(prefers-color-scheme: dark)"`, re-values the theme tokens and
  overrides the stock grounds, rules, tones, and syntax colors that read no token, every
  text tone the dark palette declares at 4.5:1 or better on every dark ground.
  `viewer.theme.link` governs the light scheme only, because the guard measures an authored
  color against the light grounds; the dark scheme's link tone is fixed. The authored
  `viewer.theme.primary` keeps its light-scheme role; in dark it colors no text and
  diagrams take a fixed palette. Mermaid diagrams take a palette per scheme and re-render
  from their authored source when the system scheme changes, with no reload. A reader whose
  system is light, on a layer that names no scheme, sees the 1.5.0 viewer unchanged.
  Requested in #14 by Daniel Montilla; the feature request on the record is #16.
- **`viewer.theme.appearance`**: an optional manifest field naming which color scheme the
  viewer renders in. `system` (the default) follows the reader's operating system, as
  above; `light` and `dark` render that scheme on every system. A named scheme is stamped
  on the page's root element and in the `color-scheme` meta, which reads `light dark` where
  the choice stays the reader's; the dark stylesheet is linked under the dark media query
  for `system`, unconditionally for `dark`, and not at all for `light`; the Mermaid
  initializer reads the stamp before the system. A layer that sets nothing renders as
  `system`, its page differing from 1.5.0's by that stylesheet link, the `color-scheme`
  meta, and an inline style block that reads the palette tokens where it restated the same
  light colors, and, where the layer names a link tone, that declaration scoped to the
  light scheme. Additive schema field, `$id` unchanged; the schema page on leji.org
  describes it in six languages. The choice is the layer's: the viewer carries no reader
  control.
- **leji.org follows the operating system's color scheme, and the reader may choose.** One
  dark palette over the site's role tokens, on the viewer's charcoal grounds, every text
  pair at AA; the light and dark palettes ship as their own stylesheets. A control at the
  lower right of every page cycles system, light, and dark in the page's language, keeps
  the choice in the browser where storage allows, and applies it before the first paint. A
  reader whose system is light and has chosen nothing sees the 1.5.0 page with the control
  added and the footer's last row clear of its corner.

### Changed

- **A feature starts as a request.** `CONTRIBUTING.md` gains "Before you build": a bug
  fix, a correction, or a test for behavior the docs already promise is a direct pull
  request; anything that adds behavior, a surface, a dependency, a toolchain path, or a
  manifest field opens as a feature request first, answered normally within 14 days with
  accepted (naming the release it targets), not now (naming what would change that), or
  declined (with the reason kept on the issue). A feature-request issue template and the
  pull request template's request line carry the path, and `ROADMAP.md` at the repository
  root states the direction requests are measured against, linked from `README.md`,
  `CONTRIBUTING.md`, and `GOVERNANCE.md`.

### Fixed

- **The collapsed menu button keeps its own language across a press.** On a translated page
  the header script rewrote the button's accessible name in English on every press; the
  rendered name now stays, and `aria-expanded` carries the state.

## 1.5.0 · 2026-09-14

### Added

- **`decision-number-duplicate`** (error): `leji validate` reports two decision records
  that carry the same leading number, so a renumbering or a copied record cannot leave
  "0017" pointing at two files; padding does not hide it, `0017-a.md` and `17-b.md` are the
  same number. Additive, with no change to any existing rule name or severity.
- **`link-unresolved`** (error): `leji validate` now walks the markdown links of every
  governed document (the boot profile, every indexed document, the agent profiles, the
  decision records) and fails one whose target the layer does not carry, so a rename or a
  move cannot leave a dangling reference. Relative targets resolve against the linking
  document, a leading `/` against `rootPath`, and a directory passes when it holds a
  `README.md`; URLs, `mailto:`, and bare fragments are never judged; a target that leaves
  the layer, by `..` or through a symlink, does not resolve. Links inside fenced blocks and
  code spans are code. Always on, not behind `--content`. Additive, with no change to any
  existing rule name or severity.
- **A set-read guardrail in the scaffolded agent guidance**: the boot profile and core
  profile that `leji init` and `leji adopt` write now tell an agent that when one change
  introduces two or more decision records, the set is read together before it lands, for
  overlap, contradiction, and any record that narrates a state the landed tree will not
  show. Existing layers can copy the sentence; nothing rewrites them.
- **`viewer.theme.link`**: an optional manifest field that colors the viewer's body links
  and inline code, applied only when it reaches 4.5:1 against the inline-code ground, the
  narrower of the two backgrounds those land on. A malformed or too-pale value emits nothing
  and warns (`viewer-theme-link-contrast`), so the fixed accessible tone stays; a layer that
  sets no `link` renders byte-identically to 1.4.1. Additive schema field, `$id` unchanged.
- **A build marker on source-checkout builds**: `--version`, `-v`, and `version` print
  `X.Y.Z+dev.<short-sha>` from a checkout, bare `X.Y.Z` from an installed copy. Released
  binaries stay bare: the Go release build stamps a release flag.
- **A generated decisions index**: a layer that declares a decisions category gets a
  `_decisions.md` page beside the Manifest page, listing every decision record with its
  number, title, status, date, and supersession, all read from the records' own
  frontmatter, so no layer maintains a summary table that lags its records. The sidebar's
  decisions group links it first and `leji export` carries it into the static site.
- **leji.org in five more languages.** Every prose page, the specification pages, and the
  schema reference pages now ship in Spanish, Brazilian Portuguese, Vietnamese, Japanese, and
  Simplified Chinese beside the English page of record, with `hreflang` alternates, a
  language selector, language-aware navigation and footer, and a translation page that says
  how the translations are made and how to report a correction. The specification pages are
  informative renderings: the English text stays the only normative one, and a check on every
  site build fails if any translation has fallen behind its English source.
- **Japanese and Chinese emphasis renders without Markdown's padding space.** In the Japanese
  and Simplified Chinese specification pages, the site's markdown pipeline deletes the
  half-width space Markdown forces around emphasis at a boundary between two CJK characters,
  so the text reads as the language writes it. Headings, links, and code spans keep their
  spaces, and the sources are unchanged.
- **A release-date check on the release path.** `node scripts/version.ts --check --release`
  asserts, on top of version coherence, that the `CHANGELOG.md` heading for the declared
  version is dated `YYYY-MM-DD` and that the matching `CHANGELOG.json` entry, when present,
  names the same day. The pre-publish smoke and the rehearsal run it, so a tag cannot be cut
  past an undated heading, and `RELEASING.md` makes the bump and the stamp one release-day
  step.

### Changed

- **Sidebar groups follow authored `leji-index` order**: a non-alphabetical index reorders
  on upgrade; alphabetizing its entries keeps the previous appearance.
- **The ecosystem scan proves the entry it judged is the entry it reads**, in all three
  SDKs. Each manifest and lockfile directly under a root is judged on its own directory
  entry, then opened through the verified-source chokepoint, and the descriptor must be the
  same regular file a fresh `lstat` of the name reports; the bytes that decide come from that
  descriptor. A name retargeted between the judgment and the open is refused rather than
  read, while a manifest that is merely unopenable stays unreadable as before; the Python
  CLI now takes those bytes from the descriptor too, so its line handling matches the other
  two SDKs.
- **Path order is byte order in the TypeScript SDK.** The scans behind the index check, the
  sidebar, the decisions page, the agent profiles, and the freshness report sort repository
  paths by byte order, as the Python and Go SDKs already did, so a name carrying a character
  above the Basic Multilingual Plane orders the same in all three. No fixture's output
  changes; only such a name could have ordered differently.
- **The CLI reference says what the commands do.** `adopt` names its `--wire-adapters`
  exception; `start` launches from the repository root; `mounts hydrate` no longer claims to
  be the only writer of the witness namespace; `export --strict` says the export destination
  is what stays untouched. Help output moves with it.
- **Three clarifications on the frozen 1.0 specification line, no requirement changed.**
  `conformance.md` states what the boot-profile item's machine check covers (the identity,
  loading, and posture headings, reported as a `boot-profile-sections` warning on every
  `validate`) and what rides the opt-in content lint; `context-layer.md` requirement 4 and
  the manifest schema's `rootPath` description name the viewer's `homepage`, `logo`, and
  `favicon` as the one path convention written relative to the context root; `governance.md`
  reads "the owner tends the system's health". Every translation follows.

### Fixed

- **The site builds from any working directory.** Pages find the repository by walking up to
  `leji.json` instead of assuming Astro's working directory, so `astro build` from the
  repository root reads the same schemas and specification as a build from the site package.

## 1.4.1 · 2026-08-26

A hardening release. The CLI keeps its own generated tree out of git, the viewer takes the
brand's typography, the federation commands say which act failed and how to recover, and the
release path is pinned end to end under a recorded refresh policy. No normative specification
change and no schema constraint change (one description string is clarified); the spec stays on
the frozen v1.0 line and all reference packages move to 1.4.1 together.

### Added

- **A recorded dependency pinning and refresh policy**, at
  `docs/decisions/0008-dependency-pinning-and-refresh.md`: which dependency classes are pinned
  exactly and which stay compatible ranges, that every release refreshes the exact pins and
  re-pins actions to current SHAs, and a 90-day floor that runs the refresh even when no
  release is cut. `SECURITY.md` carries the matching public commitment: reports acknowledged
  and triaged on a best-effort basis, typically within 7 days; a forward-only patch release
  where a compatible fix exists; patches on the latest minor line only.
- **A scheduled dependency audit** (`.github/workflows/dependency-audit.yml`): monthly, and on
  any change to a dependency manifest, `npm audit` runs over the root lockfile at high or
  above, `pip-audit` over the Python SDK's resolved runtime closure, and `govulncheck` over the
  Go SDK. The scanners are pinned like everything else on the release path.
- **A pin check for the release path**, `scripts/check-release-pins.sh`: it refuses `@latest`,
  `--upgrade`, a `pip install` or `npm install -g` without an exact version, a `go-version`
  that lacks a patch component or disagrees with the module's own `go` directive, and a
  `uses:` without a 40-hex SHA. Contributors get it as a stage of the pre-push hook; CI runs
  it as its own job, with a self-test that proves each rule still fires, and the pre-publish
  smoke runs it in layer 0. Alongside it, the PyPI upload's own `twine check --strict` now
  runs on the gates that come before a tag: in the pre-publish smoke, in CI on every pull
  request, and in the pre-push hook when a `release/*` or `rc/*` ref is pushed. The
  tag-triggered release workflow runs the same check once more on the distribution it built,
  so the upload action is never the first thing to see a rejection.
- **A browser smoke suite** at `packages/e2e` (Playwright on Chromium) over the served viewer,
  an exported tree, and the site, so the live and static renderings are checked against one
  set of assertions: `npm run e2e` locally, a `ui-smoke` job in CI that keeps traces and
  screenshots on failure. It is a private workspace and ships in no published package.

### Changed

- **The layer map is rendered, not written.** `overview.md` is seeded once and never
  rewritten after that: the map between its `leji:generated-map` markers is substituted
  when the page is read, by `leji view` and by `leji export`, so reindexing a layer
  changes `context-index.json` and leaves the committed page alone. Nothing rewrites an
  existing file, and a map an earlier version left in your `overview.md` is now ignored
  at render. To clear it by hand, delete every line between
  `<!-- leji:generated-map:start -->` and `<!-- leji:generated-map:end -->`.
- **The CLI ignores its own directory from inside.** The first time a command creates a role
  under `.leji/` (`mounts/`, `viewer/`, `dist/`, `work/`), it writes `.leji/.gitignore` holding
  exactly `*`, so a repository whose root `.gitignore` never received the `.leji/` line commits
  none of that tree either. `leji init` and `leji adopt` still add the root line. An existing
  `.leji/.gitignore` is left byte-identical and never merged, with one notice per invocation on
  stderr (on stderr under `--json` too, never in the document), so your own file is kept by
  being left alone. The write refuses like every other: a symlinked `.leji`, or an entry that
  is not a regular file, is never written through.
- **The generated tree and the local hints file are documented** in the root and SDK READMEs:
  the four `.leji/` roles, that none of it is committed, and that `.leji/mounts.local.json` is
  a per-machine hints file the CLI reads and never writes. Migrating from an earlier version:
  if that hints file was committed, untrack it with `git rm --cached .leji/mounts.local.json`
  and keep the bare `.leji/` line at the root, since onboarding refuses while anything under
  `.leji/` is tracked and the nested ignore file takes precedence over a negation written at
  the root; a `docs/.leji/` tree left by 1.3.x is unused in 1.4.x and can be deleted. With the
  hints file uncommitted, a fresh clone hydrates through the resolver store or the manifest's
  remote URLs, so a pinned commit has to be reachable on its remote.
- **The viewer takes the brand's typography.** Headings and emphasis, body copy, and a muted
  tone are declared once as `--leji-text`, `--leji-text-body`, and `--leji-text-muted`, and
  replace the stock theme's neutral greys throughout the shell and the content. Body links and
  inline code now take the fixed accessible green `--leji-link` (`#007D59`, AA on white and on
  the inline-code ground) instead of the accent, so contrast holds for every value of
  `viewer.theme.primary`; the chrome (navigation, active sidebar entries, search highlights,
  the progress bar) still takes the accent, and the accent's own fallback is Leji green rather
  than the stock docsify green, so a context layer that declares none is rendered in the brand
  color. The manifest schema's description of `viewer.theme.primary` says the same: it drives
  the viewer chrome, active states, and diagram accents, and body text does not follow it. The
  field's validation is unchanged.
- **leji.org ships analytics-free.** The site source loads nothing third-party: the analytics
  script, and its origin in `img-src`, `script-src`, and `connect-src`, appear only when a
  build sets both `PUBLIC_ANALYTICS_SCRIPT` and `PUBLIC_ANALYTICS_SITE`. `public/_headers`
  carries a first-party-only policy to match. A deployment adds its own analytics, and the
  Trust page states it that way.
- **The published floors are exercised.** CI runs the Python SDK at 3.10, 3.12, and 3.14 (the
  `requires-python` floor, the version the rest of CI uses, and the newest classifier) and the
  MCP server on Node 22 and 24, the floor its `engines.node` declares. The pre-publish smoke
  installs the SDK, `create-leji`, and the MCP server tarballs into a Node 22 container and
  drives all three there, and its result line says so when Docker is absent and the leg is
  skipped. The Go SDK is built and tested at Go 1.26.6, which is now also the floor its
  `go.mod` declares, so every floor named here is a floor CI exercises.
- **The Go floor moves to 1.26.6.** `packages/sdk-go/go.mod` declares `go 1.26.6` (up from
  `go 1.23`), and `golang.org/x/text` moves to v0.41.0 with it. Building the Go SDK, or
  `go install`ing the `leji` binary from source, now needs Go 1.26.6 or newer: it is a strict
  minimum, so an older 1.26 patch downloads the matching toolchain automatically under Go's
  default `GOTOOLCHAIN=auto` and fails under `GOTOOLCHAIN=local`. The published release
  binaries are unaffected, since they carry no toolchain requirement. `CONTRIBUTING.md` and the
  Go setup script state the new floor.
- **The test suites pin what they used to sample**: the badge and canary suites in all three
  SDKs share one directory-snapshot helper held to a golden fixture, the capture-cap test
  asserts bytes and termination rather than elapsed time, and the homepage's hero transcript is
  pinned to what the CLI actually prints.

### Fixed

- **`mounts update-pin --fetch` names the act that failed.** A `--fetch` run observes the
  declared source in three acts (retain the current pin, refresh the witness, retain the
  target) and a refusal reported only the rule. Findings now carry an optional `detail` string,
  serialized immediately after `message`, reading `<act>: <reason>` with the act named as
  `current pin`, `target`, or `witness`; the human line appends the same as
  `(detail: <act>: <reason>)`. Where the current pin is the act that failed, the message also
  gives the route forward: run without `--fetch` against a local hint that holds the current
  pin and the target with complete ancestry, or pass `--to <oid> --allow-non-fast-forward`
  against such a hint to move past an upstream that rewrote its history.
- **`mounts hydrate --fetch` reports the same detail** on its per-mount findings, so a
  hydration that could not establish the store or refresh the witness says which act it was and
  what the resolver ran into. Neither command's flow changes: a failed act still refuses.
- **The viewer's meta CSP no longer claims `frame-ancestors`.** A `<meta>` policy cannot
  deliver that directive, so the browser ignored it and logged an error on every page.
  `leji viewer serve` still sends it as a response header. A static host serving an export from
  `.leji/dist/` sets that directive itself, the way this repository's site does in
  `packages/site/public/_headers`.
- **The pre-commit secret scan sees non-ASCII paths.** The staged list reached the scanner
  through `git diff --cached --name-only`, which octal-quotes a non-ASCII path, so those files
  failed `lstat` and went unscanned. The hook pipes the `-z` form straight into `xargs -0`
  instead. The pre-push hook now also runs every stage and exits once, so a missing tool skips
  its own stage and never the ones after it.

## 1.4.0 · 2026-08-21

The OSS feature program: export, badge, pin updates, rendering parity, a unified `.leji/`
layout, ecosystem-aware adoption, and the hand-off that keeps every clone on one CLI
version. No normative specification or schema change; the spec stays on the frozen v1.0 line and all
reference packages move to 1.4.0 together.

### Added

- **`leji export`** generates the complete, self-contained static site from a context
  layer: the same content the local viewer serves, hostable on any static host, subpaths
  included, no build step and no network path. `leji viewer build` is a co-equal name for
  the same operation. Output lands in `.leji/dist/`; a consolidated
  `third-party-licenses.txt` ships with every generated tree.
- **`leji badge`** emits a deterministic, self-attested conformance badge: the SVG is
  scored locally by `leji conformance`, byte-identical on rerun, with one markdown line
  that embeds it. The badge face reads `Leji 1.0 · <level>`; the full self-attestation
  claim rides the SVG title, its accessible label, and the markdown alt text, and the
  linked page explains it. No registry, no endpoint, no account.
- **`leji mounts update-pin`** completes the federation lifecycle: it moves a declared
  mount pin with the witness comparison in hand, fast-forward by default with a narrow
  audited override, fetching from the declared source only.
- **Rendering parity**: the supported markdown subset is documented at
  `adoption/rendering.md`, export lints the out-of-subset constructs, and rendering
  fixtures (sample repos with canonical golden trees) join the shared suite so any
  renderer can verify against identical expectations.
- **Ecosystem-aware adoption**: `leji init` and `leji adopt` detect the repository's
  package manager (npm, pnpm, yarn, bun; uv, poetry, pdm, pipenv, pip; Go 1.24 tools) and,
  on your explicit consent, run that manager's own add command so the Leji CLI is declared
  as a tracked dev dependency and a clean install brings it. Hooks and generated CI run
  the CLI through the manager the repository actually uses.
- **The pinned-CLI hand-off**: inside a repository that declares the Leji CLI and has it
  installed, the installed Node and Python executables run that copy for every
  invocation, so a person typing `leji`, the hooks, CI, and every teammate use one
  version. Eligibility is decided on verified evidence only; `LEJI_NO_LOCAL` (any value)
  opts out; the Go CLI does not hand off (use `go tool leji`). Note for Python upgraders:
  an already-installed console script gains the hand-off after a reinstall, which rebakes
  the entry point.
- **`leji start` preflight**: on an adopted repository, `start` first prints a terse Setup
  block (the repository's CLI, your agent's MCP registration, the team `.mcp.json`, the
  git hook) with `ok` / `you` / `team` ownership words, exact fix commands, and TTY-only
  status color, then offers the personal repairs and launches. `--json` gives the same
  checks as one scriptable document.
- **Grouped CLI help** generated from one shared description in all three SDKs, with an
  agent-ready page at leji.org linked from every badge.
- **`create-leji` is a one-time smart bootstrap**: `npm create leji` routes a new
  repository to `init` and an adopted one to `adopt`, with honest scaffold starters.

### Changed

- **Contexing, LLC is disclosed as steward.** `GOVERNANCE.md` names the steward and its
  independence commitments, the Trust page carries the stewardship story, and the
  trademark policy is published at `/trademark/`; contributor terms with DCO sign-off
  land alongside. Vuong Nguyen remains creator and editor; conformance requires no
  steward product or service, as before.
- **One `.leji/` directory** at the repository root with role subdirectories (`mounts/`,
  `viewer/`, `dist/`, `work/`); the mounts cache is structurally unservable and
  unexportable.
- **Write-path hardening**: every user-influenceable write in the three SDKs goes through
  a chokepoint that judges root containment and the `.leji/` role rule immediately before
  the act; the check-before-act contract is documented at `docs/practice/trust-boundary.md`.
- **Viewer accent validation** is strict hex (3, 4, 6, or 8 digits).
- The CI matrix adds a Node 22/24 leg and a named Windows regressions job.

### Fixed

- **In-page relative links stay inside the viewer's router** instead of escaping to the
  server, live and static-exported alike.
- **Relative image paths in governed markdown resolve against their document**, raw-HTML
  `img` sources included, with containment enforced at render time.
- **`leji start` explains an `agents.default` binding at bind time** (`leji agent` teaches
  the boot semantics; a binding alone never loads a profile, per spec rule 2).
- **`--check-integrity` help and behavior agree**: verification stages in the OS temp
  directory, exactly as the help text says.

## 1.3.1 · 2026-07-31

A patch release for two Windows-only defects, plus a documentation pass. No specification,
schema, or manifest change; the spec stays on the frozen v1.0 line and all reference packages
move to 1.3.1 together.

### Fixed

- **The viewer served nothing under `/content/` on Windows.** Route keys were derived with
  `path.normalize`, which follows the host platform and rewrote separators to backslashes, so
  every `/content/*` request missed its mount and 404ed while the app shell loaded normally. Route
  keys are now canonicalized with POSIX semantics in all three SDKs.
- **Adoption recorded a guessed docs-root casing.** Detection tested for `docs/` and returned the
  candidate it searched for, so a directory named `Docs` produced a `rootPath` that did not match
  disk on a case-insensitive filesystem, and was missed entirely on a case-sensitive one.
  Detection now reports the directory as it is named on disk, matching case-insensitively and
  preferring an exact spelling.
- **A request target beginning with `//` was parsed as protocol-relative** by the Node viewer,
  moving its first path segment into the host, so `//content/x.md` 404ed where the other SDKs
  served it.

### Changed

- **Federation has its own guide** at `/federation/`: the sibling mount model, the pinned
  `federation.mounts` declaration, the `leji mounts` commands, and what `federated` conformance
  requires.
- **The adoption guide is staged**, from scaffold to a context layer an agent reads, with the
  edge cases behind disclosures rather than in the main path.
- **Documentation corrections**: the layer projection closure, `federated` conformance
  conditions, category index selectors, what validation enforces, record routing, the `agents`
  map, and the MCP server's capability and network claims now match the specification and the
  reference SDK.

## 1.3.0 · 2026-07-30

The content-model revision and the GA freeze of the specification. **Spec 1.0 is declared GA at
this release**: the line is frozen from here, so any incompatible change ships as a new line. All
reference packages move to 1.3.0 together.

**Migrating a 1.2 manifest**: replace each `categories.<id>.paths` with `categories.<id>.indexes`
pointing at one or more index markdown files (e.g. `docs/context/<id>.md`), and declare the old
content paths inside each file's fenced `leji-index` block. `leji validate` confirms the result;
`leji index` regenerates the context index.

### Added

- **`leji status`**: an informational health report over the context layer. Reports markdown under
  the context root that no category index lists, index entries whose path does not resolve,
  stored-index paths the index files no longer resolve to, shadowed selectors, skipped READMEs, and
  whether the layer at `HEAD` would project completely if a host mounted it. Report-only by default;
  `--strict` fails the run for CI.
- **`leji route`**: prints the slice of governed context a task's scope selects per the Task routing
  algorithm, given `--paths`, `--categories`, and `--topics`: the expanded and signalled categories,
  each governed document with its review horizon and expiry, the record candidates, the live
  decisions routed to the task, and the sibling mounts the topic and category signals match.
- **`leji mounts hydrate`**: materializes each declared mount's layer projection at its pin into the
  gitignored cache, resolved from a local object store and offline by default; `--fetch` establishes
  the resolver-managed store. The only mutating mounts command.
- **`leji mounts status`**: read-only availability plus an ancestry-aware pin report against the
  witness ref (up-to-date, behind N, ahead, diverged, unrelated, or unknown); `--check-integrity`
  re-derives the projection and compares it byte for byte against the cache.
- **`leji mounts locate`**: prints where a reader should read one mount from, with its pin and
  whether the bytes are present and verified this run.

### Changed

- **Categories map to curated index files**, not content paths. An index file is markdown carrying
  `leji-index` blocks that list directories or single files, so content stays where it lives and one
  directory can feed more than one category. `categories.<id>.paths` is removed.
- **Intent and records**: every governed document is `intent`, kept current and carrying freshness
  horizons, or a `record`, dated evidence a later state supersedes. Records are governed like intent
  but never certified as latest, and horizons on them are a validation error.
- **Federation reworked to resolver-hydrated pinned mounts**: a mount declares a `source` and a full
  commit `pin` rather than a path, and `leji mounts hydrate / status / locate` materialize, compare
  and locate a sibling's projection without committing anything into the host. The projection is the
  **closure** of what the sibling's manifest makes readable (boot profile, machine artifacts,
  category indexes, bound agent profiles, and indexed governed paths, wherever they live), and
  `leji status` reports whether the layer at `HEAD` would project completely if a host mounted it.
- **Task routing: path scope selects, it no longer expands.** A task path selects the entries it
  reaches and signals their category; only an explicitly named category expands its documents.
- **Conformance outcomes are four, and distinct**: `fail`, process-attested `manual`, `unknown` for
  evidence this run could not obtain, and not-applicable for a conditional item. Conformance judges
  the directory it is given, so a copy outside its repository fails `core` rather than verifying it.
- **Optional `actors` in the manifest**: a role may name several eligible participants, each with a
  command template per role, because one participant can need a different invocation in different
  roles. Optional, and a profile's own `host` / `invocation` still serve the simple case. Both
  command surfaces follow one template rule: `<prompt>` is schema-required and stands as its own
  unquoted shell word, substituted one-pass into exactly one argument.
- **Solo working mode**: `--mode solo` on `init` / `adopt` seeds identity and writing-style starters
  and runs an owner interview in the onboarding brief, with raw artifacts confined to a transient
  gitignored workspace.
- **Portable `AGENTS.md` pointer**, written when none exists, so the cross-host entrypoint convention
  cold-starts an agent into the context layer with no content outside it.
- **MCP install offer** during `init` / `adopt`, so a launched session starts with native spec and
  validation tools.
- **Scaffolds carry a generated index at every level**, so the CI job `leji ci` writes passes on the
  first run.
- **`leji ci` is provider-aware and pinned**: the provider is inferred from the origin remote,
  `--hooks` installs a local mirror that respects `core.hooksPath`, and generated CI prefers a
  repository's lockfile-pinned install over `npx @leji-org/leji@1`.
- **`agents.default` is a directory entry, not a load order**, with a validator warning when a boot
  profile loads that path.
- **Viewer, evolved**: a live sidebar, a Reference drawer over ungoverned files, per-page
  classification, vendored webfonts, and a generated `📄 Manifest` page rendering `leji.json` with a
  federation view.
- **CLI ergonomics and parity**: every value flag accepts `--flag=value`, and invalid `--level`,
  numeric range and unknown-option errors read identically across the three SDKs.

## 1.2.0 · 2026-06-19

Schema and naming hardening before public launch and adoption, plus new surfaces. The
spec stays on the v1.0 line; all reference packages move to 1.2.0 together.

- **MCP server** (`@leji-org/mcp`): serves the spec and schemas and runs `validate` /
  `conformance` as read-only tools, so a coding agent reaches Leji natively.
- **New commands**: `leji agent`, `leji start`, and `leji ci` (GitHub, GitLab, CircleCI, or Azure DevOps via `--provider`).
- **Reworked viewer**: `leji viewer` (+ `viewer serve` / `viewer build`, `view`): a
  contained, themeable viewer. Replaces the old `leji docs`.
- **Pre-adoption hardening**: finalized the manifest schema and viewer naming, and closed
  security gaps in the viewer export, while the spec has no public adopters yet.

## 1.1.0 · 2026-06-18

Agent onboarding. New commands and flags let an AI agent bring a repository into a
context layer and hand off cleanly. The specification and schemas are unchanged
(still the v1.0 line); all three SDKs move to 1.1.0 together. Backward compatible.

- **`leji adopt`**: adopt an existing repository. Reuses its `docs/` root and
  migrates vendor files (`CLAUDE.md`, `AGENTS.md`) into the layer, originals untouched.
- **`leji detect`** and **`init --agent <host>`**: detect installed coding agents
  (Claude Code, Codex, Copilot, Gemini, Cursor, Windsurf) and wire a one-line
  redirect, never overwriting an existing file.
- **`init`** writes an onboarding brief that walks an agent through filling the
  layer; **`--dry-run`** previews every write first.
- **`validate --content`** flags placeholder, thin, and owner-unconfirmed content;
  **`conformance --explain`** says what reaching the next level takes.
- **`leji changelog compact`** folds old changelog entries; undeclared machine
  paths resolve to their `rootPath` defaults, so a minimal `leji.json` just works.

## 1.0.0 · 2026-06-12

Initial public release. Everything ships together as one coherent v1: the
specification, the schemas, and the reference tooling.

- **Specification 1.0.0**: 9 normative documents covering the context layer,
  the boot profile, content categories, decision records, the machine-readable
  surface, distribution, conformance, versioning, and governance, plus
  adoption guides and rationale.
- **Schemas v1.0 line**: 5 JSON Schemas (draft 2020-12) for the manifest
  (`leji.json`), context index, context changelog, agent-profile frontmatter,
  and decision-record frontmatter, published at
  `https://leji.org/schemas/v1.0/`.
- **Reference SDKs 1.0.0**: `@leji-org/leji` on npm (TypeScript), `leji` on PyPI
  (Python), and the Go module `github.com/leji-org/leji/packages/sdk-go`,
  behaviorally identical: `validate`, `index` / `index --check`,
  `changelog check`, `freshness`, `conformance`, interactive `init`, and a
  `docs` viewer generator (Docsify vendored locally, no CDN) with a localhost
  preview server, with shared exit codes and findings, tested against one
  shared fixture suite.
- **`create-leji` 1.0.0**: `npm create leji` bootstraps a context layer from
  the templates.
- **Templates and examples**: copyable starters (manifest, boot profile, core
  and role agent profiles, decision record) and two reference context layers
  (monorepo, multi-repo setup) that validate clean with the SDKs.

Patches and additive changes ride SemVer from here. `CHANGELOG.json` is the machine
mirror of this release record; changes to this repository's own context layer are
recorded in `docs/context-changelog.json`.
