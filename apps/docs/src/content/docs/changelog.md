---
title: Changelog
description: What each release of Metrics Book changes, newest first, and what an existing project must do to upgrade.
---

Each release gets an entry here, newest first, with what it adds, what it changes and what an existing project must do to upgrade. Before a release is tagged, `release.py prepare` writes its entry from merged pull requests for review. The release workflow uses that reviewed entry for the GitHub release and what `mb upgrade` shows. Metrics Book follows [semantic versioning](https://semver.org): a change an existing project would fail is a major version (below 1.0, a minor one, such as 0.1 to 0.2), with an `mb upgrade` migration. The [design](https://github.com/enum-studio/metrics-book/blob/main/docs/specs/2026-10-25-open-data-stack.md) describes every phase in full, with the reasons behind each decision.

## Unreleased

Project format 4: marts are tables in DuckLake.

### Before you upgrade

This core refuses a format 3 project until `mb upgrade` moves it to format 4.
The migration rewrites each `materialized:` that was `"{{ 'external' if
target.type == 'duckdb' else 'table' }}"` to `table`, drops the zstd `options`
line the lake no longer needs, renames `partition_by` to `partitioned_by`, and
replaces `transform/macros/generate_schema_name.sql` when it is still the
shipped format 3 text. It rewrites template copies too, and a copy you had not
edited still counts as unedited. It lists a mart whose materialization it does
not recognise, a view or ephemeral mart on duckdb, which `mb check` now
refuses, and a schema macro you edited, rather than guess. The first run after
the upgrade rebuilds every mart, and no rollback reaches a run published
before it.

`LOAD_DISK_FLOOR_BYTES` is renamed `BUILD_DISK_FLOOR_BYTES`, since the floor
now guards the lake's build steps as well as a load. A value you set under the
old name is ignored and the 2 GiB default applies, so move it to the new name
before you upgrade.

### Access

- A note's narrow is masked like every other data exit. A value a record is
  narrowed to by a dimension carrying a policy tag is masked for a reader
  without the tag, on the page, `GET /api/v1/records/<type>`, MCP and the PDF
  export, as a query shows that dimension: a `sha256` narrow equals the chart's
  value. A `deny` or `null` value is left out of `narrow` and the note stays.
  Each record lists what it masks in `masked_fields`, and the read's
  `audit_event` records the tags unmasked and masked. A filter on a masked
  narrow key is refused with `masked_field_filter`, or `masked_field_denied`
  for `deny`. So is a reader's row rule on a masked narrow key, as a query
  refuses a row rule on a masked column; a record's history refuses it before
  matching, so a match and a miss answer alike. A PDF export folds its notes'
  decision into its own, so its release is rechecked like a stored answer.
- A budget refusal for a period another record holds
  (`records.split_value_case`, `split_and_total`, `split_conflict`,
  `period_overlaps`, `period_taken`) names that record by id, grain and dates,
  and its split by dimension, never by value. `records.split_value_case` now
  suggests reading the record that holds the spelling instead of quoting it.
  A write narrowed by a key a policy tag masks for the writer is refused with
  `masked_field_filter`, or `masked_field_denied` for `deny`. A narrow is
  masked by the tags the served run declares before the catalog sync, as a
  query is. A record's history answers a row rule on a masked key like a
  missing record, and a refused read records its masking decision.
- A dimension with no `reads` edge now takes every tag of its model, which
  masks reads and refuses writes more widely than before.
- A writer can now be refused. A write narrowed by a dimension carrying a
  policy tag the writer may not unmask is refused with `masked_field_filter`,
  or `masked_field_denied` for `deny`, before the row rule is checked, so the
  refusal says nothing of which values the rule allows. A write that passed
  before can fail now.
- `mb check` warns with `policy_tags.narrow_by_tagged` when a record type's
  `attach.narrow_by` names a dimension carrying a policy tag, and with
  `policy_tags.split_by_tagged` when a budget's `split_by` names a breakdown
  bound to one: the budget publishes its split value as `_split_value`, which
  the project must tag itself. Both are warnings, and neither fails the check.

### Design kit

- **The status colours are derived as one family.** Better, warning and worse,
  with their soft grounds, change in every core palette and in every palette
  that extends one. `mb brand theme` no longer writes them: the palette
  resolver derives them on read and the theme reports their contrast. After
  upgrading, run `mb fmt` to refresh each report's palette block
  (`palette.report.stale` names the reports that need it).

## 0.3.2 (2026-12-09)

Money metrics can end in `_local`, and KPI labels can keep their own case.
Project format 3, unchanged, so a 0.3.x project needs no migration:
`mb upgrade 0.3.2` moves its core line, and `mb fmt` moves each report's kit
block to kit 0.3.0.

### Metrics

- **A money metric can end in `_local`,** as the naming standard says for a
  local-currency amount read with a `currency_code` column, such as
  `total_net_sales_excl_vat_local`. `metrics.money_endings` accepted only a
  three-letter currency code after `_excl_vat` or `_incl_vat`, so it refused
  that name. Any three letters still pass, so a project that used a
  workaround such as `_lcy` keeps passing and can rename at its own pace.
  ([#248](https://github.com/enum-studio/metrics-book/pull/248))

### Design kit

- **KPI labels can keep their own case.** `fonts.labels.kpi_case` in the
  brand file takes `none` or `upper`, like `case`, and applies to KPI tile
  labels only; every other label follows `case`. Left out, nothing changes.
  ([#241](https://github.com/enum-studio/metrics-book/pull/241))
- **The kit is version 0.3.0.** `mb fmt` replaces a report's 0.2.0 kit block
  with the 0.3.0 one.
  ([#241](https://github.com/enum-studio/metrics-book/pull/241))

### Site

- The own-UI page is rewritten for readers new to it: what you can build on
  the APIs, and how that compares with embedding a BI tool or building on the
  warehouse. ([#238](https://github.com/enum-studio/metrics-book/pull/238))

## 0.3.1 (2026-12-09)

A fix for restoring backups taken on 0.3.0. Project format 3, unchanged from
0.3.0, so a 0.3.0 project needs no migration: `mb upgrade 0.3.1` moves its core
line only.

### Backups

- **A backup taken on 0.3.0 restores again.** Restore refused every backup
  whose database held `connector_grant_live`, the function migration 0118
  added for connector writes, because the function was missing from restore's
  inventory of known definitions. Restore now skips it like every other known
  function, and the restore inventory's security test names it.
  ([#244](https://github.com/enum-studio/metrics-book/pull/244))

### For contributors

- The templates and verify test shards pass on main again: their fixtures
  follow format 3 and the metric values reply that #220 changed, and `mb check`
  starts a check that needs no Git on a host without Git.
  ([#239](https://github.com/enum-studio/metrics-book/pull/239),
  [#240](https://github.com/enum-studio/metrics-book/pull/240))
- The site's preview images show the current app.
  ([#244](https://github.com/enum-studio/metrics-book/pull/244))

## 0.3.0 (2026-12-09)

Project format 3: every dbt model has one name. Claude and ChatGPT now stay
connected for up to 30 days, a project can run its own frontend on the
published API, and marts whose model sets an alias are served again in
projects that declare policy tags. To upgrade: `mb upgrade 0.3.0`.

### Before you upgrade

This core refuses a format 2 project until `mb upgrade` moves it to format 3.
`mb upgrade 0.3.0 --dry-run` shows the diff first, and the upgrade applies all
of it or none. The migration renames each of the project's own aliased models
to its alias, so every relation in the warehouse keeps its name: it moves the
SQL file, deletes the `alias:` line, and rewrites every `ref()`, unit test
`model:`, staging adapter and `fill:` edit that named the old model.

It lists what it leaves for the agent: an alias set in a model's SQL or in
`dbt_project.yml`, one it cannot apply safely, and each template whose copies
carry an alias. For each template it lists, run `mb templates install <id>`,
which replaces every copy you have not edited. The ecommerce template renames
eight models this way. Then run `mb check`.

The API applies migrations 0117 to 0119 when it starts.
([#233](https://github.com/enum-studio/metrics-book/pull/233))

### dbt models

- **A model has one name.** An alias gave a model a second name: the
  warehouse, AML `table_name` and every query used the alias, while the
  catalog, lineage and `mb check` used the model's name. `mb check` refuses a
  project model whose `alias:` differs from its name (`models.one_name`), with
  the rename that passes. The SQL standard and the model skill say to choose
  one short, precise name within 51 characters.
  ([#233](https://github.com/enum-studio/metrics-book/pull/233))
- **The ecommerce template sets no alias.** Eight models take their former
  alias as their name, such as
  `stg_orders_base__sample_ecommerce_refund_lines` and
  `int_ecommerce_high_level__find_line_unit_costs`. Their tables keep their
  names. ([#233](https://github.com/enum-studio/metrics-book/pull/233))
- **Aliased marts are served under policy tags.** In a project that declares
  policy tags, every query, page, CSV and alert on a mart whose model set an
  alias was refused, because the lineage record named the model and the plan
  read the alias. The record now keeps the relation each mart is served as,
  and the API checks and masks an aliased mart by its model's recorded columns
  and tags. A relation no run in force recorded is still refused.
  ([#225](https://github.com/enum-studio/metrics-book/pull/225))

### Connectors

- **Claude, ChatGPT and Claude Code stay connected for up to 30 days.** They
  dropped the connection after an hour, because the resource metadata did not
  list `offline_access` and so no refresh token was issued. A connector now
  outlives the browser session that approved it and asks for one Reconnect 30
  days after the sign-in that connected it. Sign out everywhere, a password
  reset, a revoke or a disabled client still end it at once. The CLI is
  unchanged. ([#215](https://github.com/enum-studio/metrics-book/pull/215))
- **"My connected apps" opens with "Connect an app",** with numbered steps
  for Claude, ChatGPT, Claude Code, Cursor, Codex and the command line. Home
  links there until a person has connected an app.
  ([#215](https://github.com/enum-studio/metrics-book/pull/215))
- **A connector's writes use its live grant.** The database functions behind
  record writes, alert follow-ups and team alert changes accept a connector
  whose consent stands and whose refresh token is live, as well as a browser
  session. The browser and the CLI still write only on their own session.
  ([#224](https://github.com/enum-studio/metrics-book/pull/224))

### Your own frontend

- **`shell.yml` gets a `ui` block.** It turns the web app off
  (`enabled: false`), turns off sections (`sections: {off: [catalog, goals]}`),
  and points link kinds at the project's own frontend. `mb check` validates
  it and `mb shell` edits it.
- **Off sections are not served,** and the web app hides them from the
  sidebar, home, search and the command menu. Sign-in, `/docs` and every
  `/api` route are always served.
- **Every link carries `link_target`,** and alert emails and Slack messages
  resolve links the same way.
- **The contract is published** at `GET /api/v1/openapi.json` and
  `GET /api/v1/brand.schema.json`. A new guide, "Build your own frontend",
  shows what a custom frontend can and cannot do.
  ([#227](https://github.com/enum-studio/metrics-book/pull/227))

### For contributors

- The API test setup names why it cannot start, such as a test database that
  recorded a renumbered migration, instead of a bare Vitest error.
  ([#234](https://github.com/enum-studio/metrics-book/pull/234))
- The agent eval grader checks its file phase on a copy with its own Git
  repository, so the house style evals pass again.
  ([#235](https://github.com/enum-studio/metrics-book/pull/235))
- A design for DuckLake marts on the duckdb warehouse is in
  `docs/specs/2026-12-09-ducklake-marts.md`.
  ([#232](https://github.com/enum-studio/metrics-book/pull/232))

## 0.2.2 (2026-12-09)

Project format 2. To upgrade: `mb upgrade 0.2.2`.

- Let a shell page entry name its sidebar icon ([#229](https://github.com/enum-studio/metrics-book/pull/229))
- Expect mb init's model folder READMEs in the anonymous sample check ([#228](https://github.com/enum-studio/metrics-book/pull/228))
- Show the current app in every picture on the site ([#226](https://github.com/enum-studio/metrics-book/pull/226))
- Narrow a period annotation's notes by breakdown name, and prove notes stay out where they must ([#223](https://github.com/enum-studio/metrics-book/pull/223))
- Signal the main thread in the upgrade fault driver ([#222](https://github.com/enum-studio/metrics-book/pull/222))
- Show a tab's last answers at once, fresh for a window the project sets ([#221](https://github.com/enum-studio/metrics-book/pull/221))
- Show annotations wherever a metric is read, and on the charts they belong to ([#220](https://github.com/enum-studio/metrics-book/pull/220))
- Serve the brand's favicons at the site root ([#218](https://github.com/enum-studio/metrics-book/pull/218))

## 0.2.1 (2026-12-09)

The first published release of project format 2, with the C library patched
in every image. It carries everything in 0.2.0, which was tagged but never
published: the release scan found CVE-2026-136270 in its images. Project
format 2. To upgrade: `mb upgrade 0.2.1`.

### Before you upgrade

From 0.1.x, read [0.2.0's notes](/docs/changelog/#020-2026-12-09) first.
This core refuses a format 1 project until `mb upgrade 0.2.1` moves it to
format 2, and the migration lists what is left for the project's agent to fix.

### Security

- **glibc patched against CVE-2026-136270** (HIGH) in the api, jobs and
  anfra images: `libc6` and `libc-bin` 2.41-12+deb13u6, from Debian's signed
  security archive.
  ([#214](https://github.com/enum-studio/metrics-book/pull/214))

## 0.2.0 (2026-12-09)

Not published: install 0.2.1, which carries all of it.

Project format 2: the design kit's warnings become refusals, so every page,
report and custom block a project's agent writes is held to the kit, and
text fields get an edge people can see. To upgrade: `mb upgrade 0.2.1`.

### Before you upgrade

This core refuses a format 1 project with "run mb upgrade". `mb upgrade 0.2.1`
moves it to format 2 on a copy and applies all of it or none;
`mb upgrade 0.2.1 --dry-run` shows the diff first. The migration:

- moves the palette's `input` colour, the edge of text fields, selects and
  checkboxes, to the nearest colour at its hue that reaches 3:1 on `surface`.
  On the default palette that is 1.53:1 to 3.00:1 in light and 1.65:1 to
  3.06:1 in dark;
- rewrites a font size or space literal that is exactly a kit token to that
  token, counting rem and em at 16 px;
- writes the palette, look and kit blocks into every report;
- lists what is left for the agent: every kit refusal it could not fix, an
  input colour with no passing shade, dark grounds out of order, and every
  file that is not UTF-8. It never guesses a colour.

Run `mb check` after the upgrade and fix what the migration listed. A project
with a symlinked report, block or palette is refused and left unchanged.
([#202](https://github.com/enum-studio/metrics-book/pull/202))

### Design kit

- **Kit warnings are refusals at format 2.** `mb check` refuses a palette's
  `input` below 3:1 on `surface` (`palette.contrast.input`), dark grounds
  that do not grow lighter (`palette.grounds.order`), a literal where a kit
  token belongs (`kit.literal.*`), a palette role used for the wrong property
  (`kit.role.property`), the kit's composition rules (`kit.compose.*`), and a
  report, block or page that is not UTF-8 (`kit.file.encoding`).
- **Some stay warnings:** a foreign look or kit block, ink below 7:1, and a
  stale kit variant.
  ([#202](https://github.com/enum-studio/metrics-book/pull/202))

### For contributors

- **A project format change below 1.0 ships as a minor version**, such as
  0.1.3 to 0.2.0. From 1.0 on it needs a major one; `release.py check-tag`
  enforces both. ([#210](https://github.com/enum-studio/metrics-book/pull/210))

## 0.1.3 (2026-12-09)

Password sign-in for organisations without a sign-in provider, pipelines
ready for production-sized loads with columns kept out of the warehouse,
partial dbt builds, test details in the catalog, and the design kit across
the app. Project format 1. To upgrade: `mb upgrade 0.1.3`.

### Before you upgrade

Run `mb check` after the upgrade. Three changes can refuse what 0.1.2
accepted, and each refusal names what to change. A fourth sets a new limit.

- **Name every computed field in a query.** Queries now compile with anfra
  0.25's AQL compiler v2, which refuses a computed field it cannot name,
  such as a constant or a metric passed through `relative_period`. `mb check`
  points at each one in a report; the API answers 400 `invalid_query`. No
  number changes.
  ([#204](https://github.com/enum-studio/metrics-book/pull/204))
- **Keep `${` out of warehouse settings and credentials.** anfra now reads
  `${NAME}` as an environment reference, so the runner refuses a value that
  holds it (`data_source_environment_reference`).
  ([#204](https://github.com/enum-studio/metrics-book/pull/204))
- **A look may declare at most 16 font faces** (`brand.font_too_many`).
  ([#206](https://github.com/enum-studio/metrics-book/pull/206))
- **A pipeline package stops after 360 minutes** unless its new
  `pipeline.yml` sets another timeout.
  ([#207](https://github.com/enum-studio/metrics-book/pull/207))

### Sign-in

- **Email and password sign-in.** Turn it on with
  `sign_in: {providers: [password]}`. Nobody signs up and the stack sends no
  email: an admin invites an address and hands over a one-time link from
  `mb access password-link`, which lives 24 hours and also resets a
  forgotten password. Wrong guesses make an address wait longer each time,
  and a browser that signed in before is never held up by someone else's
  guessing. ([#162](https://github.com/enum-studio/metrics-book/pull/162))
- **Sign-in, consent and device pages use the look's font**, shipped in the
  brand image, so the build stays offline.
  ([#206](https://github.com/enum-studio/metrics-book/pull/206))

### Pipelines and builds

- **Large sources load without running out of memory.** dlt's working files
  live on disk instead of in memory, capped by `LOAD_SCRATCH_CEILING_BYTES`
  and `LOAD_DISK_FLOOR_BYTES`. A load past either stops before anything is
  published. ([#207](https://github.com/enum-studio/metrics-book/pull/207))
- **Leave out or pseudonymize columns before they load.**
  `pipelines/<package>/pipeline.yml` names them per resource; neither the
  clear value nor a dropped column reaches the warehouse or a backup.
  Pseudonyms are keyed HMAC-SHA256 under a new generated secret,
  `PIPELINES_PSEUDONYMIZE_KEY`. The same file sets a package's timeout,
  buffer sizes and workers, and `mb check` validates it.
  ([#207](https://github.com/enum-studio/metrics-book/pull/207))
- **Build only part of the dbt project.** A chain takes dbt's own selection,
  for example `mbr run chain --args '{"select": "fct_orders+"}'`, including
  `state:modified+`, and serves every model it skipped from the current
  generation. DuckDB for now; other warehouses refuse a selection.
  ([#196](https://github.com/enum-studio/metrics-book/pull/196))
- **Smaller, faster DuckDB builds.** Runs skip the dbt_project_evaluator
  package, and marts are written as zstd Parquet: the sample's marts went
  from 85.5 MB to 52.9 MB. The performance standard gains a Builds section
  for agents. ([#191](https://github.com/enum-studio/metrics-book/pull/191))
- **anfra 0.25 with AQL compiler v2.** Every pinned total, daily and golden
  answer is unchanged.
  ([#204](https://github.com/enum-studio/metrics-book/pull/204))

### Catalog

- **What each dbt test checks.** On a model's Tests tab each test folds out
  with its description, its rule, what its severity does, the latest run's
  failing row count and message, and its SQL where the project publishes
  model SQL. `mb model tests` prints the same.
  ([#205](https://github.com/enum-studio/metrics-book/pull/205))
- **Describe a model folder with a `README.md`.** The models screen shows
  its first paragraph and the folder's page the whole README. `mb check`
  warns about a folder without one.
  ([#171](https://github.com/enum-studio/metrics-book/pull/171))
- **The metric card reads top to bottom**: what the metric is and why it
  matters, how it is counted, how to use it, then reference details.
  ([#182](https://github.com/enum-studio/metrics-book/pull/182))
- **Dataset descriptions render as Markdown**, as metric cards do.
  ([#180](https://github.com/enum-studio/metrics-book/pull/180))
- **Reports left the Resources menu.** They stay in the sidebar's Reports
  tree. ([#165](https://github.com/enum-studio/metrics-book/pull/165))

### Design kit and the app

- **The app's buttons, tables, focus rings and charts come from the kit**,
  so a report looks like the app beside it. On a phone, controls are 44 px
  tall and chip rows scroll sideways.
  ([#203](https://github.com/enum-studio/metrics-book/pull/203))
- **See a page before calling it done.** `mb kit preview` draws a page or
  report at 375, 768, 1280 and 1920 pixels in light and dark, saves the
  PNGs, and checks contrast, text size, zoom, overflow, tap targets and chart
  labels. `--specimen` shoots every kit component and the sign-in page.
  ([#170](https://github.com/enum-studio/metrics-book/pull/170),
  [#206](https://github.com/enum-studio/metrics-book/pull/206))
- **Open a list card or row from anywhere on it.**
  ([#166](https://github.com/enum-studio/metrics-book/pull/166))
- **A KPI tile's graph shows the value under the pointer**, by touch and
  keyboard too. ([#168](https://github.com/enum-studio/metrics-book/pull/168))
- **One calm notice when a page can't show its numbers**, with the details
  for admins, instead of an error in every block.
  ([#181](https://github.com/enum-studio/metrics-book/pull/181))
- **`mb brand preview` adds a sheet of every colour role** with its
  contrast. ([#206](https://github.com/enum-studio/metrics-book/pull/206))
- **The kit is version 0.2.0.** Reports made with 0.1.2 keep working, and
  `mb fmt` replaces their kit block.
  ([#179](https://github.com/enum-studio/metrics-book/pull/179))

### For contributors

- **A full check run replays green checks whose inputs are byte-identical**,
  and the full run keeps every security test while the rest moves to
  releases. ([#183](https://github.com/enum-studio/metrics-book/pull/183),
  [#200](https://github.com/enum-studio/metrics-book/pull/200))

## 0.1.2 (2026-12-08)

Project format 1. To upgrade: `mb upgrade 0.1.2`. Nothing in a project has to
change by hand: every new check is a warning, and every new setting keeps
today's look when it is left out.

### Design kit for a project's agent

- **One vocabulary for reports and custom blocks.** Every size, space,
  corner, shadow, face and colour is a `--mb-` token, named as Material 3 and
  Apple name theirs. `mb fmt` writes the project's values into each report as
  a look block, and custom blocks get the same tokens. `mb help kit` has a
  crosswalk to Material 3 and Apple.
  ([#122](https://github.com/enum-studio/metrics-book/pull/122),
  [#128](https://github.com/enum-studio/metrics-book/pull/128),
  [#131](https://github.com/enum-studio/metrics-book/pull/131),
  [#133](https://github.com/enum-studio/metrics-book/pull/133),
  [#138](https://github.com/enum-studio/metrics-book/pull/138))
- **The app's components in every report.** `kit.css` holds twelve
  components, such as KPI tiles, tables, trends, buttons and notices, in the
  project's look. `mb fmt` writes it into each report, and
  `mb kit components --json` lists each one with its markup.
  ([#144](https://github.com/enum-studio/metrics-book/pull/144))
- **The app draws its KPI tiles from the same kit.** KPI tiles, their change
  pills, notices and section titles in the app now come from `kit.css`, so a
  report's tile looks like the dashboard beside it. Figures are semibold with
  tabular digits.
  ([#160](https://github.com/enum-studio/metrics-book/pull/160))
- **Warnings where a report skips the kit.** `mb kit check` and `mb check`
  warn on a literal value that should be a token, a palette role used for the
  wrong property, and weak palette contrast, each with a suggestion that
  passes. The core palettes' field edges now reach 3:1.
  ([#135](https://github.com/enum-studio/metrics-book/pull/135))
- **Warnings on a crowded page.** `mb check` warns when a dashboard row holds
  more than eight KPI tiles, or a page has more than one glow or primary
  button. ([#163](https://github.com/enum-studio/metrics-book/pull/163))

### Brand and house style

- **A house style without CSS.** The rail can fill the current row, use
  larger items and size the logo from 12 to 32 pixels, which also sizes the
  logo in the sign-in corner. Tooltips can be inverse, a gradient strip can
  run across the top, and section numbers and KPI tiles take more styles.
  ([#136](https://github.com/enum-studio/metrics-book/pull/136),
  [#141](https://github.com/enum-studio/metrics-book/pull/141),
  [#145](https://github.com/enum-studio/metrics-book/pull/145))
- **Glass.** `material: glass` frosts what floats over the page: the stuck
  filter bar, menus, popovers and the phone top bar. Under the default,
  `solid`, the phone top bar is now solid in the page colour.
  ([#149](https://github.com/enum-studio/metrics-book/pull/149))
- **The core's logo is the filled tile** in light and dark, as on
  metricsbook.io. A project's own logo is untouched.
  ([#151](https://github.com/enum-studio/metrics-book/pull/151))
- **A light-only project keeps a dark rail dark**, and `mb check` measures
  its dark colours and dark logo.
  ([#139](https://github.com/enum-studio/metrics-book/pull/139))

### Sign-in

- **A brand panel with your photo or video.** `sign_in` takes an eyebrow,
  headline and line over the palette's dark colours, or over a photo and a
  silent looping video. `pause_button: false` leaves out the video's pause
  button, and `inset: none` draws the panel edge to edge. The logo now sits
  only in the page's corner, never on the panel, and the headline scales with
  the panel's width.
  ([#141](https://github.com/enum-studio/metrics-book/pull/141),
  [#147](https://github.com/enum-studio/metrics-book/pull/147),
  [#148](https://github.com/enum-studio/metrics-book/pull/148),
  [#150](https://github.com/enum-studio/metrics-book/pull/150),
  [#154](https://github.com/enum-studio/metrics-book/pull/154))
- **Declare the sign-in options in `stack.yml`.**
  `sign_in: {providers: [microsoft, oidc]}` shows exactly those buttons, in
  that order, and the api refuses to start when a declared option has no
  client or a client is set for an undeclared one. A project without the
  block keeps today's behaviour, with a warning at start. `mb help sign_in`
  explains it.
  ([#127](https://github.com/enum-studio/metrics-book/pull/127))
- **A development stack with no provider shows a plain sign-in form.**
  ([#137](https://github.com/enum-studio/metrics-book/pull/137))
- **`mb brand preview` draws the sign-in page as it looks.**
  ([#125](https://github.com/enum-studio/metrics-book/pull/125))

### Fixes

- **Two development stacks on one machine no longer sign each other out.**
  On plain http the session cookie's name carries the port. https is
  unchanged. ([#129](https://github.com/enum-studio/metrics-book/pull/129))
- **The PyPI page shows the README with its pictures.**
  ([#134](https://github.com/enum-studio/metrics-book/pull/134))
- **A project with a large page catalog builds its images.** The page and
  report catalogs reach the api image as files, not build arguments, which
  Linux caps at 128 KiB.
  ([#157](https://github.com/enum-studio/metrics-book/pull/157))
- **`mb marts build` loads a project's seeds before its models**, so a mart
  that reads a seed builds and `mb marts compare` can run.
  ([#158](https://github.com/enum-studio/metrics-book/pull/158))

## 0.1.1 (2026-12-07)

Project format 1. To upgrade: `mb upgrade 0.1.1`. Nothing in a project has to
change by hand.

### Security

- **The API refuses casts to array catalog types.** In 0.1.0 the plan wall
  refused a cast to `regclass`, `regrole` and the other `reg*` types and to
  `xml`, but not to their array types, such as `'{pg_class}'::_regclass`. A
  definition that casts to one could read catalog names on Postgres. It needed
  a definition merged through a reviewed pull request, so callers could not
  write it themselves. The wall now refuses the array types too.
- **`mb check` refuses model SQL that reads beyond its arguments.** A model
  field's or dataset dimension's raw `@sql` that calls a setting, session,
  catalog, file or sequence function, or casts to a `reg*` or `xml` type, is
  refused as `semantic.raw_sql_reads_beyond_arguments`, before it can run in
  the warehouse. The list is the API's plan wall list, so the two cannot
  drift. Read such a value in a dbt model instead.
  ([#116](https://github.com/enum-studio/metrics-book/pull/116))

### Pages

- **A trend can draw its own window.** `window: 13` with `grain: month`
  shows the 13 months ending with the page period's last day, whatever the
  filter bar holds, so a monthly trend under month to date no longer draws one
  point. A month trend now compares with the same months a year earlier
  whenever the page compares, and its comparison line and the Markdown
  export's heading say "Last year" or "Previous period". No metric number
  moves. ([#119](https://github.com/enum-studio/metrics-book/pull/119))

### Sign-in and brand

- **Sign-in looks like the app.** Pill buttons, the shared tokens and the
  project's fonts and radii, in light and dark, with a picture of a person's
  agent answering beside a rising chart from 1024 pixels wide. The page no
  longer shows CLI commands.
  ([#120](https://github.com/enum-studio/metrics-book/pull/120),
  [#121](https://github.com/enum-studio/metrics-book/pull/121))
- **`mb brand theme` makes one coherent theme for light and dark** from one or
  two brand colours, with Material 3 tonal palettes placed in OKLCH. Every
  brand gets the same contrast, and a colour that fails is refused with the
  nearest one at the same hue that passes. `mb help brand` explains it.
  ([#120](https://github.com/enum-studio/metrics-book/pull/120))

### For a project's agent

- **`mb help preview`** and a new section of the project's `AGENTS.md` block
  tell an agent to run the stack and check every screen it changed in a
  browser, at four widths in light and dark, before calling it done.
  `mb upgrade` writes `.claude/launch.json` for Claude Code.
  ([#120](https://github.com/enum-studio/metrics-book/pull/120))

## 0.1.0 (2026-12-06)

The first release. Project format 1.

Install the CLI with `uv tool install metrics-book`, then run `mb init <name>`
to make a project pinned to core 0.1.0. The [quickstart](/docs/quickstart/)
runs the whole stack on your machine with the e-commerce template. The core
images are `ghcr.io/enum-studio/metrics-book-api:0.1.0` and
`ghcr.io/enum-studio/metrics-book-jobs:0.1.0`, for amd64 and arm64, with SBOM
and provenance attestations. The release workflow signs them with cosign;
[verify a released core image](/docs/deploy/#verify-a-released-core-image)
shows the command.

### What 0.1.0 includes

- **The data path.** dlt pipelines load your sources, dbt transforms them, and
  the marts land in DuckDB, or in Postgres if you choose it.
- **Governed metrics.** anfra holds the metric definitions in your project's
  git repository. Every data request is decided by Cerbos before it reaches
  anfra and is written to an audit log, whether it comes from the web app, the
  CLI, MCP or a service account.
- **One API with an MCP connector.** Claude, or any MCP client, searches the
  catalog and queries governed metrics. The `mb` CLI reads the same catalog
  and data remotely with a person's device login or a service account.
- **People access and team curation.** Admins assign roles and curate teams in
  the People screen or with `mb access` and `mb curation`. Every change is
  audited.
- **Column policy tags and masking.** A project declares its own tags in
  `access/policy_tags.yml`. Tagged columns are masked at every exit unless
  Cerbos lets the reader unmask the tag.
- **Pages.** Project-defined pages, entity views, reusable blocks, records and
  actions, previews, presentation mode, and exports to PDF, PowerPoint and
  Markdown. Notifications reach people by email and Slack.
- **Syncs.** Send a published mart to another tool under the same access
  decisions and audit, with tagged columns masked unless the sync unmasks them.
- **Fast pages.** A report page reads its data in one planned request, top of
  the page first. A governed query compiles once, and a repeated query is
  answered from memory, still decided by Cerbos, audited and masked for its
  reader.
- **Guides for readers.** The docs explain the app to the people who use it:
  [finding your way](/docs/use/find-your-way/), dashboards, metrics, goals,
  budgets, alerts, hidden values and asking your agent.
- **Operating tools.** Monitoring and alerts, backups with a restore proof,
  `mb ops`, and read-only deployment checks with `mb verify-baseline` and
  `mb verify`.
- **The e-commerce template.** Sample data, models, metrics and pages,
  labelled as sample data everywhere they are copied and removable with
  `mb templates remove ecommerce`.
- **Built for agents.** Every command takes `--json`, a refusal carries a
  stable code and a suggestion that would pass, and a change across several
  files shows as a diff with `--dry-run`.

### Known limits

- BigQuery and Snowflake are [early access](/docs/deploy/warehouses/), not
  supported warehouses.
- The VM guide has end-to-end coverage on DuckDB and Postgres. The Dokploy,
  Coolify and Railway guides have not yet been run on live accounts.
- There is no Kubernetes chart.
- `mb build` does not verify image signatures. Run `cosign verify` yourself.
- anfra's compiler and query runner are closed binaries from Holistics. The
  stack reaches anfra through one module.

### From a project made before 0.1.0

Cerbos now starts again by itself after the Docker daemon restarts, on a host
reboot or a Docker update. Its image keeps the project's policies in
`/config/policies` in its own read-only root instead of a mount. A project made
from an unreleased core needs `mb upgrade` and `mb build`, then once `docker
compose up -d --force-recreate --renew-anon-volumes cerbos`, then `docker
compose up -d`. Without that one step, compose carries the old container's
`/policies` mount over and stops with `invalid reference format`. `mb dev up`
takes the step by itself and lists `containers/cerbos` under `changed`.
