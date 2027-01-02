# Phase 8: the screens

Phase 8 builds the web app people use beside their agents: the catalog, a
metric's values, the reports host, settings, admin, and the sign-in, consent
and device pages. It ports Power BI Metrics Book's React app and changes it
where Martin judged a built prototype better. Every screen reads through
`/api/v1`, the same service layer agents use, and none of them writes a
definition.

This spec refines the Screens section of
`docs/specs/2026-10-25-open-data-stack.md`. Where the two disagree, this one
wins. It was reached by spec together: a throwaway prototype, Martin's
reactions to screenshots, and the decisions below. Decisions marked
"Settled by inspection" were taken by looking and are not re-derived.

## Goal

A person signs in with their company's account, finds a metric by search or
by browsing, reads what it means, sees its values over time, traces where it
comes from, opens the reports they may see, and connects Claude or the CLI.
An admin sees who gets in, every connection, the audit log and how the VM is
doing. A company puts its own name, logo and colours on all of it with
`mb brand`, in a commit.

## Not in Phase 8

- Any screen that writes a metric, term, report, policy or pipeline.
  Those definitions change in git (rule 6). Access manages role assignments,
  invitations and suspension through the shared access service with
  transactional audit. Admins also curate team homes. See the approved
  [People access design](2026-11-07-people-access.md) and
  [team curation design](2026-11-07-team-curation.md).
- URL state or saved views inside a report. anfra has none; a host feature
  for it is later work.
- Column-level lineage edges and compare mode are built (see Lineage), but
  their look was not prototyped.
- An assistant or chat inside the app. Agents reach Metrics Book through MCP
  and the CLI.

## The app

- **Stack.** The React SPA in `apps/web`, ported from Power BI Metrics
  Book's `apps/web` (its shell, catalog, dataset diagram, access pages,
  connections and admin), served by the api. Charts use ECharts 6.1.0, the
  version the template's reports pin, importing only the chart types a
  screen uses. Lineage uses React Flow (`@xyflow/react`) with dagre.
- **Look.** `@enum-studio/tokens` (the look Power BI Metrics Book shares)
  for grounds, ink, type, radius and space; the project's palette for every
  colour with a meaning. The SPA reads only `var(--mb-...)` roles and the
  brand files the api serves, so no screen holds a colour of its own.
- **Light and dark.** Every role has both values. The app follows the system
  setting, a toggle overrides it, and the choice is kept per person.
  `check:ui` screenshots every route in both.
- **Brand.** The name at the top is the project's `brand.name` ("Acme
  Metrics Book"), the logo and mark are the project's, and the accent comes
  from its palette. All of it comes from `docs/design/brand.md` and
  `docs/design/palettes.md`, which already specify the files and
  `mb brand`. Phase 8 adds no brand setting; it makes every screen honour
  the ones that exist.
- **Shell.** A left navigation beside the page, which is one sheet. At the
  top the brand and Search (`/` opens it; `⌘K` opens the command menu, whose
  last row opens it), Catalog, Reports and Admin
  (for admins). Below them the navigation of the section the reader is in and
  of no other: the catalog tree in the catalog, the folders in Reports, the
  admin pages in Admin. At the bottom the person's address (which opens their
  settings) and the theme toggle. The column can be dragged wider or
  narrower and collapsed to a rail of icons, and remembers both. On a phone it
  is a drawer. One report has no sheet: a breadcrumb above it and the report
  at full width, with the column collapsed until the reader opens it.

## Screens

| Route                                                                                          | Screen                                                                                              |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `/`                                                                                            | The person's home, the landing page (`docs/specs/2026-11-30-catalog-filters-and-home.md`, H1 to H4) |
| `/catalog`                                                                                     | The catalog: areas and their metrics, then the reference lists                                      |
| `/catalog/metrics`                                                                             | Every metric the person can read, by folder, with what it means and its tier                        |
| `/catalog/metrics/{dataset}/{metric}`                                                          | A metric: About                                                                                     |
| `/catalog/metrics/{dataset}/{metric}/values`                                                   | A metric: Values                                                                                    |
| `/catalog/datasets/{name}`                                                                     | A dataset's diagram (ERD)                                                                           |
| `/catalog/datasets`                                                                            | Every dataset the person can read, with how many models and metrics it holds                        |
| `/catalog/reports`, `/catalog/reports/{path}`                                                  | Report definitions: what each report reads, its file and its source                                 |
| `/catalog/models`                                                                              | Searchable dbt model directory by transformation layer                                              |
| `/catalog/data-sources`                                                                        | Published dlt pipelines                                                                             |
| `/catalog/data-sources/{source}`                                                               | A pipeline’s resources, raw tables, and load history                                                |
| `/catalog/reverse-etl`                                                                         | Published syncs                                                                                     |
| `/catalog/reverse-etl/{sync}`                                                                  | A sync’s published model, trigger, field mapping, and run history                                   |
| `/catalog/lineage/{node}`                                                                      | Full lineage                                                                                        |
| `/catalog/terms`, `/catalog/terms/{name}`                                                      | Terms                                                                                               |
| `/catalog/policy-tags`, `/catalog/policy-tags/{name}`                                          | Policy tags: what each hides, what carries it and who sees the real values                          |
| `/search?q=`                                                                                   | Search                                                                                              |
| `/reports`, `/reports/{path}`                                                                  | Reports overview, one report                                                                        |
| `/settings`                                                                                    | Settings links and browser-local appearance for demo visitors                                       |
| `/settings/connections`                                                                        | A person's connections                                                                              |
| `/settings/notifications`                                                                      | Personal alert delivery channels and schedule                                                       |
| `/settings/alerts`                                                                             | Visible alert rules and a draft for the project repository                                          |
| `/admin/access`, `/admin/service-accounts`, `/admin/connections`, `/admin/audit`, `/admin/ops` | Admin                                                                                               |
| `/admin/warehouse-resources`                                                                   | Warehouse budgets and profiling resources                                                           |
| `/admin/ai-spending`                                                                           | Limits of AI spend and each person's use, where Ask AI is on                                        |
| `/sign-in`, `/consent`, `/device`                                                              | Access                                                                                              |

Every URL holds the screen's state (filters, ranges, depths, the query), so
a link opens what the sender saw.

### Catalog home

The domains, each with its groups and metrics and every metric's tier. The
catalog is a catalog: how a metric is calculated is on the metric's own page.
A metric's `domain:` tag nests with dots (`domain:sales.orders`), and the
tree and this page show each part as a level. Terms and datasets are in the
tree.

### Metrics

Under Resources, `/catalog/metrics` lists every metric by folder (the
`domain:` tag's parts). Each folder is a box with its own title bar, under the
heading of the group it is in, so two folders never read as one list. A row is
the metric's name and its one-line definition, and marks a north star or a
guardrail. A switch opens an area, a second one a folder in it, and a field
narrows the rows by name, other name, definition or folder. The address holds
all three (`area`, `q`).

### A metric: About

The header names the metric, its dataset and its tier, with tabs Overview
and Values. Overview shows:

- **The description's sections** (`docs/standards/naming.md`), rendered as
  markdown (paragraphs, lists, bold, code, links). `[[key]]` links to other
  metrics. The page's order is in
  `docs/specs/2026-12-27-metric-page-and-template.md`.
- **The formula typeset from the AQL**: a stacked fraction bar for a
  division, a true minus and ×, every operand a link to its metric, mart
  columns in plain words. The AQL itself is folded under it.
- **Related metrics**: built from (read from the AQL), used in, and mentioned
  in (`[[key]]` links in other descriptions), each name a link.
- **Lineage**: a small lineage graph (the dataset, its marts,
  the models just upstream and an "N more upstream" node) that expands in
  place back to the dlt sources, and "Open full lineage", which opens upstream 3.
- **Reports** that use it.
- **A right rail**: facts (format, direction, rollup, owner, freshness),
  the `mb query` line for it, and "Change it", naming the `.aml` file a pull
  request edits.

### A metric: Values

Day ranges include exactly the chosen number of days ending at `through`.
The loaded data end comes from the configured date field. A metric may set
`matures_after_days` in its `semantic/metric_values.yml` block: an integer
from 0 to 730, default 0. Its `through` is the loaded data end minus that delay,
so both comparison windows use the same days. A muted "Through 24 Oct 2026"
line beside the headline states that end. The API, CLI and shown AQL use it.
The metric's Watch out explains any delay. No recent-period band or shading.

What the metric's numbers are, over a range, against last year.

- **Controls**, in one row above the chart: the range, the grain, "Break
  down by", "One line per <dimension>" (off by default) and "Compare to last
  year" (on by default). What each offers and its default comes from
  `semantic/metric_values.yml` (below). The grain follows the range unless
  the person picks one. "12 months" is exactly 12 calendar months.
- **Headline**: the value for the range, then the change against the same
  days last year as an arrow, a percentage and the word better, worse or
  flat. The metric's `direction` decides which change is better. Worse is
  the one red (`worse`); better is ink. Under 0.5% is flat, with no arrow.
  The value follows the `rollup:` tag: `sum` totals the range, `ratio`
  recalculates it, `last` shows the latest value.
  When loaded history does not cover the whole comparison window, show
  "No comparison value" with no arrow or verdict.
- **Chart**: this year in `current`, solid; last year in `previous`, dashed;
  each labelled at its right end and in a legend. A crosshair tooltip shows
  the period, both values and the change; an unfinished week or month says
  "(so far)". Weeks are compared with the same week 52 weeks earlier, so
  weekdays line up. Against a previous period in days, months are compared
  with the month a whole number of months earlier. The headline keeps the
  exact days. Y-axis ticks fall on round steps. One axis only.
- **Breakdown table**: the members in a fixed order with fixed colours
  (colour follows the member, never its rank), with value, share (left out
  for a ratio), last year and change, and an All row. Clicking a row filters
  the headline and chart to it; a pill above the chart clears the filter.
  The table always shows every member. On a phone, share and last year are
  hidden.
- **Ask for it**: the `mb query` AQL for the current view, a copy button and
  a CSV download.
- No band or shading marks recent periods as still changing. A caveat about
  recent numbers belongs in the metric's Watch out.

### A dataset's diagram

After Supabase's Schema Visualizer. A card per AML model shows its label and
name, then the primary key and the join keys with their types; "N more
fields" opens the rest in place. A line joins the two joined fields, marked
n to 1, dashed when the relationship is inactive, with a hover title. Tables
with many rows sit left and the tables they look up sit right, a dimension
table beside its sources. Term fields carry a "term" marker. Under the
diagram: the joins in sentences, the selected model's fields with "Where it
comes from", and the dataset's metrics. A model opens its lineage; a mart in
lineage lists the datasets whose diagram it is in.

### Full lineage

- React Flow with dagre, left to right, on a dotted background.
- Node cards: the full name as a link, a layer pill, "dbt · table" or the
  metric's dataset, and a two-line description. The root node gets the
  accent.
- A floating controls panel: Upstream and Downstream depth 0 to 5 (default
  1 each), View Models or Columns, and Include Metrics (off by default), in
  the URL (`?up=&down=&metrics=&level=`).
- Fit to view with zoom controls; fitting stops at 60% and the canvas
  scrolls instead. Past 80 nodes the graph is cut and says so.
- A model's name re-roots the graph, a metric's opens its page, and a click
  on a card lights its path both ways.
- A metric names its governed metric inputs as direct parents, with their
  owning datasets. Models view also links each metric to the marts its own
  field inputs read. Columns view shows those fields and their lineage.
- Columns view styles edges as pass-through, rename or transformation (the
  catalog's sqlglot types). Compare mode draws the path between two nodes.
- Detail pages embed the graph with compact, collapsed controls.

### Terms

- **The list**: one box with a row for every term field and term file by name,
  its one-line definition with its other names under it, and a field that
  narrows it.
- **A field term**: Definition, Values and Not the same as, from the field's
  description. The rail gives the field, type, model, the diagrams it is in
  and "Where it comes from". Below: the metrics whose AQL uses the field,
  and "Easy to confuse with", from the Not the same as text only.
- **A term file**: the file as markdown, metric keys and term fields as
  links, and a line saying no field is behind it. Term files take `[[key]]`
  links as metric descriptions do.
- A yes/no field is named by what it flags (`is_dead_stock` is "Dead
  stock"); any other by its label.

### Search

Search in the left navigation or `/` opens `/search`, its field has the
caret, and results update as you type. `⌘K` (Ctrl+K) opens the command menu
instead (`docs/specs/2026-11-30-web-polish-port.md`, D2); its last row,
"Search everything", opens `/search` with what was typed. A top result when the top score is 0.5
or more, otherwise a line saying there is no strong match. Then groups
(Metrics, Terms, Datasets, Fields, Tables, Reports), each with its count, its
top 5 and "Show all N", and tabs for the type. Ranking is the main spec's
hybrid search, unchanged.

### Reports overview

A listing page after Shopify's theme store, at full width:

- Folder chips with counts (All, then each folder by `order`), in the URL
  (`?folder=`).
- A grid of large preview images in rounded frames, the top of each report
  as it renders, with "Open report" on hover.
- Under each: the name, the one-line description, and "folder · N metrics ·
  for <roles>".
- People see only the reports their roles may open; the list comes from
  `GET /api/v1/reports`, already filtered.

### One report

The report in anfra's frame: `sandbox="allow-scripts"`, the report HTML as
`srcdoc`, and never `allow-same-origin`. Its queries cross anfra's
postMessage bridge to `/api/v1`, which checks each with Cerbos and writes it
to `audit_event`, so a report can never show data its viewer could not
query. The host follows `createHost` from `holistics/anfra-host-example`
and installs anfra's `export` plugin, so every query offers a CSV. Above the
frame: the name, audience, owner, the file path, and the metrics it uses.

### Settings: connections

A person's MCP and CLI grants: client, scopes, granted and expiry, last used,
and Revoke. "Connect another" gives the MCP URL to paste into Claude,
ChatGPT or Cursor, and the `mb login` line, each with Copy. "Sign out
everywhere" revokes every grant and every browser session, this one
included. Service accounts owned by the person stay live; their credentials
belong to the accounts.

### Admin

- **Access**: two tabs, and a third, Actions, where the project has actions. People is one list of everyone who has access, with
  their role, the single rights on top of it, their team and last sign-in; it
  can show instead the invited, the suspended and those no rule lets in,
  refusals included. A person opens in a panel that shows what they can do and
  which role or rule gives it; every change opens a modal. Sign-in rules lists
  the rules for a domain or a group, where "Test an address" takes an address
  and shows the rules and roles it would get. Actions lists each action with a
  line for each role that may run it, and a person's panel says under "Actions"
  what they may do with each
  ([what an action can do](2026-12-23-what-an-action-can-do.md)). Roles come from
  Postgres and change through Access or `mb access`, with the person's own
  sign-in, Cerbos and transactional audit. Admins invite with manual delivery,
  create/edit/revoke provider-bound assignments and suspend/unsuspend people.
  CLI changes need an explicit one-hour `access:write` grant with no refresh.
  Each person's row ends in Impersonate. It is browser only and permits reads
  as a non-admin target for at most 15 minutes, with a fixed bar and Exit on
  every screen. Someone who cannot be impersonated has the button greyed out
  with the reason, which the api decides by the rules the start asks.
  The [threat model](../security/threat_model.md#approved-access-boundary-7-november-2026) records the access boundary these screens use.
- **Service accounts**: each account from `access/service_accounts.yml`
  with its owner and roles, its keys (fingerprint, age against the maximum,
  "rotate within N days" when close, last used), Revoke, and the
  `mb sa keygen` line to copy.
- **All connections**: every MCP and CLI grant for everyone, revocable.
- **Audit log**: newest first, filtered by who, decision, via and date: the
  time, principal, channel, action, what it touched, the decision, rows and
  milliseconds. `mb ops audit` reads the same rows.
- **Operations**: tiles for the last run, data up to, query p95 and disk
  (days until full); then Usage (below); then Doctor, pass or fail per check
  with the command to run next; then the slowest steps and queries this
  week. The same numbers `mb ops` prints, read-only.

### Operations: usage

What the VM is using, from VictoriaMetrics (node_exporter for the VM and the host unit
for each container):

- Range chips 24 hours, 7 days and 31 days (the retention), in the URL
  (`?range=`).
- **CPU** as a percentage of the VM's cores and **memory** against the VM's
  total, each stacked by container (postgres, anfra, api, jobs, monitoring,
  cerbos) in the categorical order. Grey bands mark the nightly chain runs;
  the tooltip says "chain run" on those hours.
- **Disk**: always the last 31 days and a dashed projection to full at the
  last 7 days' growth, ending at "full <date>, in N days". N is the same
  number as the Disk tile and the doctor check.
- **Queries**: queries an hour as bars over p95 as a line, two plots on one
  time axis, never two scales on one plot, with the p95 budget from
  `perf/budgets.yml` as a dashed line.
- Each graph links its series as CSV.

### Sign-in, consent and the device code

One centred column outside the shell, as Power BI Metrics Book's
GitHub-style card, with the project's name and logo at the top.

- **Sign-in**: the mark large above "Sign in to <name>", then Google,
  Microsoft and the company's OIDC provider by its name, each offered only
  when configured. A note says to ask the
  admin. When an MCP client sent the person, the page says
  so, with the two marks joined. A refused address gets one sentence: which
  access check refused it, and to sign in with the work account or ask the admin. The
  dev sign-in shows only while `NODE_ENV` is `development` or `test` and
  `ALLOW_DEV_SIGN_IN=1`.
- **Consent**: the client's name in `<bdi>`, capped at 64 characters, and
  its checked host ("Claude by claude.ai"), or "(name not checked)" when
  nothing vouches for it; "wants to use <name> as <email>"; what it will be
  able to do and what it will not (change or delete a definition, run SQL of
  its own, see data the person's roles do not allow); the facts about the
  registration; Allow and Deny; the redirect address in mono, apart from the
  rest; and where to end the connection later. The page refuses to be
  framed.
- **Device**: enter the code, shown beside what `mb login` printed; then
  confirm, with the code large and the warning that anyone who sent you the
  code gets your access; then done, naming where the connection now shows.

## Files a project gains or changes

### `semantic/metric_values.yml`

What a metric's Values page offers and opens with. Most metrics need no
entry; only the exceptions do.

```yaml
defaults:
  periods: [7d, 28d, 90d, 12m]
  period: 90d
  compare: last_year # last_year | previous_period | none
  grain: auto # auto | day | week | month
datasets:
  ecommerce_sales:
    date: dim_ecommerce_high_level__dates.calendar_date
    breakdowns: # name -> field, named once per dataset
      channel: dim_ecommerce_high_level__sessions.channel
      country: dim_ecommerce_high_level__orders.country
    breakdown: none
metrics:
  ecommerce_marketing.customer_acquisition_cost:
    breakdowns: [] # date only
  ecommerce_sales.net_sales:
    breakdown: channel
```

- A metric takes `defaults`, then its dataset's entry, then its own.
- `breakdowns` on a metric picks names from its dataset's list; `[]` means
  date only.
- `mb check` refuses, each with a code, field, value, rule and suggestion:
  an unknown metric key (`metric_values.unknown_metric`), a breakdown field
  the metric's dataset cannot reach, found by compiling the explore in
  anfra (`metric_values.unreachable_field`), a breakdown name its dataset
  does not define (`metric_values.unknown_breakdown`), and a default that is
  not in its list (`metric_values.default_not_offered`).
- The template ships the file for its 115 metrics.
- Rejected: anfra tags on the metric (flat strings, no defaults, no
  inheritance, no way to say none).

### `semantic/apps/<folder>/_meta.yaml` and the report head

- `_meta.yaml` takes the reference host's keys beside ours: `icon` (a
  lucide name), `tags`, `endorsed` (reports), and `description` (folders).
  Ours stay: `audience`, `owner`, `template`, `order`.
- A report's one-line description is its own `<meta name="description">`,
  anfra's convention. `mb check` refuses a report without one
  (`report.no_description`), so the template's eight reports gain one.
- A report may set `og:image`; when it does, the overview shows that image
  instead of the rendered preview.

### The palette

**Bottle** becomes the core default palette, replacing Harbor in
`docs/design/palettes.md`. A project's `palettes/<name>.yml` extends it.
Harbor, Fjord and Graphite stay as choices. Bottle's values are under
Settled by inspection. `mb fmt` writes the resolved palette into every
report, as it does today.

## API

New routes, each a thin adapter over `apps/api/src/services/`, each
checking its own credential and deciding with Cerbos, each listed in the
OpenAPI file and the authorization matrix test.

| Route | Returns | Permission |
|---|---|---|
| `GET /api/v1/metrics/{name}/values?period=&grain=&breakdown=&member=&compare=` | the headline, the series (this period and the comparison), the breakdown rows, and the AQL that produced them; `format=csv` the rows; `format=svg` or `png` the chart | the metric's `query`, through the query service, audited |
| `GET /api/v1/reports/{path}/preview?theme=light\|dark` | the report's preview PNG, or 404 when none is rendered yet | the report's `view` |
| `GET /api/v1/ops/usage?range=24h\|7d\|31d` | the CPU and memory series per container, disk with its projection, queries and p95, per hour | `ops` `read` |
| `PUT /api/v1/me/preferences` | stores `{ "theme": "system" \| "light" \| "dark" }` for the signed-in person | the person's own session |
| `GET /api/v1/me/connections` | own MCP and CLI grants, including expiry and last use | own person session, audited |
| `DELETE /api/v1/me/connections/{id}` | revoke an own grant; another person's id answers 404 | own person session, audited |
| `POST /api/v1/me/sign-out-everywhere` | end every own grant and browser session, including this session | own person session, audited |
| `GET /api/v1/admin/people?limit=&cursor=` | people and refused sign-ins, matched rule indexes, roles, nullable `verified` evidence and last sign-in; default 50, maximum 200 | admin person, `read_audit` |
| `POST /api/v1/admin/access-test` | address-only rule evidence for `{ "email": "..." }`, conditional requirements, `first_sign_in_requires`, definite roles and a verified-case summary; 20 tests per person per rolling minute | admin person, `read_audit` |
| `GET /api/v1/admin/access/roles` | the roles the project names or somebody holds, and what each opens by itself: datasets, restricted domains with how many datasets of each, pages, reports, actions, record types, policy tags, operations and admin rights; which of them are teams; at most 100 | admin person, `read_access` |
| `GET /api/v1/admin/people/{id}/access` | what one person can do now, what each of their roles opens alone, the policy tags hidden from them and the rules that give the roles | admin person, `read_access` |
| `GET /api/v1/admin/access/actions` | each action with the services it calls, and for each role that may run it: how many people hold it, on which rows, how much each time and in total | admin person, `read_access` |
| `GET /api/v1/admin/people/{id}/actions` | what one person may do with each action now, what is left of their totals and through which role, or why they may not | admin person, `read_access` |
| `GET /api/v1/admin/service-accounts` | declarations, owners, roles, key ages, fingerprints and rotation deadlines | admin person, `read_audit` |
| `GET /api/v1/admin/connections` | all grants, including nullable refresh-grant expiry | admin person, `revoke_connection` |
| `GET /api/v1/admin/audit?via=` | audit events filtered by channel, in addition to the existing filters | admin person, `read_audit` |

- `values` reads the latest configured date and stable breakdown members
  in one bounded governed query, then runs the view's governed query. It
  answers the effective data end as `through`, a page and the CSV link.
  Its parameters must be in the metric's
  resolved `metric_values.yml` block; anything else is refused with
  `metric_values.not_offered` and the allowed values.
- The SVG and PNG come from ECharts' server-side rendering of the same
  option the screen draws, so the picture an agent reads is the one a
  person sees.
- `usage` queries `VICTORIAMETRICS_URL` with fixed PromQL, never a query
  from the caller. Monitoring keeps no public port.
- `get_metric` (MCP) and `GET /api/v1/metrics/{name}` add the metric's
  resolved Values block: date field, breakdowns, periods and defaults.

## CLI

| Command                                                                              | Does                                             |
| ------------------------------------------------------------------------------------ | ------------------------------------------------ |
| `mb metric values <name> [--period] [--grain] [--breakdown] [--png <file>] [--json]` | the Values page's numbers, or its chart as a PNG |
| `mb reports preview <path> [--theme light\|dark] [--out <file>]`                     | the report's preview PNG                         |
| `mb ops usage [--since 24h\|7d\|31d] [--json]`                                       | the usage series                                 |

Each exits 0, 1 or 2, takes `--json`, and is documented in the project's
`AGENTS.md` managed block.

## Report previews

A runner job, `report_previews`, runs after each successful chain run:

- For each report and each role in its `audience`, it opens the page in
  headless Chromium as the service account `report_preview` holding that one
  role, and saves a 1280 × 800 PNG in light and in dark. A person is served
  the preview of a role they hold, so a preview never shows more than that
  person could query. The account reads only; the template declares it in
  `access/service_accounts.yml`.
- Reports turn chart animation off, as anfra's render guidance asks, and
  the job waits for every query to settle before the screenshot.
- PNGs go to the marts store under `previews/<run id>/`, never into git, so
  no real number lands in the repository. The api serves the latest run's.
- A report whose render fails keeps the previous preview; the job reports
  the failure to Gatus and `mb ops doctor`.

## Charts

Reports, the Values page and Operations follow the same rules:

- One axis per plot. Two measures of different scale are two plots.
- Colour follows the entity, never its rank, and the categorical list is
  never cycled.
- Green and red are for better and worse only, always with an arrow and a
  sign, never a series colour.
- A 2px gap between stacked segments and adjacent bars; money axis labels
  without decimals.
- A dot on a line takes the line's colour (a note's dot is ringed in the
  surface to stay apart from it), and the last point of a full chart's line
  carries its value in the chart's own number format: a solid dot and the value
  in `ink` for the current line, a ring and the value in `chart-text` for a
  comparison, a plan or an unfinished last step; sparklines have neither. The
  charts that draw their own lines (the Usage and data quality screens) have no
  end labels yet.
- A trend or a tile's sparkline over a period that is over draws whole steps
  only (docs/decisions/pages.md, "A period that is over draws whole steps
  only"), so a week holding one day never ends a line.
- An end label is written in the format the metric's KPI tile shows (`€29.7K`,
  not `€29,739.50`; a percentage stays as it is), and the tooltip keeps the full
  value. Two ends that would read alike take one more digit each. A small marker
  in the line's colour, the shape of its end dot (filled when finished, a ring
  when not), stands before the words, so a label moved away from its dot or from
  an overlapping one still names its line; the words keep the text colour.
- A line's unfinished last step is drawn solid like the rest of the line, with
  no legend key of its own: dashes and dots are kept for what a line is compared
  with. Its ring, tooltip and table row still say it is not whole.
- A line over a window of days, such as the last 90 on a home tile, can also begin
  inside its first week or month. That step gets the same ring, and its words say
  how many of its days it holds: `(4 of 7 days)`.
- A previous period is dashed and a plan dotted, each in its own legend entry
  with a swatch in its pattern, so they differ by pattern as well as colour: a
  colour-blind reader and a grey print still tell them apart.
- End labels get room on the right for the widest. Labels whose boxes overlap
  sideways move a line of text at most to stay apart and are dropped rather than
  overlapped, from the group furthest out: comparisons and plans first, then
  later lines, never the first. A label that would cover another line's stroke
  is left out and its dot stays. A zoom that cuts a line off before its end
  drops that line's dot and label.
- Every chart has its numbers as a table or a CSV.
- A palette that fails the colour checks (CVD separation, contrast,
  lightness band) is refused by `mb check`, as `palettes.md` specifies.

## Security

- The report frame never gets `allow-same-origin`; a test fails if the
  attribute appears.
- Preview PNGs carry real numbers. Each is rendered with one audience role
  and served only to people who hold that role and may `view` the report.
  They stay out of git.
- `/api/v1/ops/usage` reads monitoring with fixed queries; the caller
  chooses only the range.
- The consent page keeps what the main spec and `docs/decisions/auth.md`
  require: the client name capped and isolated, the checked host, the
  redirect shown, framing refused.
- A security test for each new route (`*_security_test.ts`): no credential
  gets 401, the wrong role gets 403, and a query beyond the person's roles
  returns nothing.
- `docs/security/threat_model.md` gains the preview store and the usage
  route.

## Testing

- **Tier 1**: component tests for each screen's states (empty, loading,
  error, refusal), the `metric_values.yml` checks, and the formula
  typesetter on the template's 115 metrics.
- **Tier 2**: the new routes against real Postgres and anfra on sample data;
  the security tests; `check:ui` screenshots every route in light and dark
  and fails on a contrast error or a horizontal scroll at 375 px.
- **Tier 3**: the end-to-end test signs in with the dev sign-in, opens a
  metric's Values page, a report and its preview, connects the CLI through
  the device page, and reads `/admin/ops`, on `duckdb` and `postgres`.

## Open probes

1. **The chart palette in a report.** `Anfra.theme` carries grounds, ink,
   accent, radius and fonts but no chart palette. Probe on anfra 0.14.2:
   extra tokens through `Anfra.theme`, or one pinned theme script under
   `apps.allow_origins` with its `integrity`. The first that works without
   loosening the frame wins; until then, the palette block `mb fmt` writes
   stays.
2. **The core mark in dark mode.** The placeholder mark is drawn in black
   and disappears on the dark bar. The core ships a dark variant, as a
   project's `logo-dark.svg` already works.

## Decided by Martin in words

- Start from Power BI Metrics Book's React app and improve anything short of
  world class (2026-10-29).
- Metric descriptions have Definition, Question and Formula, in markdown,
  and metrics link to each other: built from, used to build, mentioned by.
- `semantic/metric_values.yml` configures each metric's Values page, with
  defaults, datasets and metrics levels (2026-10-30).
- The Values page is a React screen drawn with ECharts, rendered on the
  server for agents; hand-written SVG was rejected (2026-10-30).
- Every screen takes the company's brand, and changing it must be easy: the
  name reads "<Company> Metrics Book", their logo replaces ours, and the
  colours follow their brand (2026-10-30).
- Reports follow what anfra gives a Data App: its frame and bridge,
  `Anfra.theme`, its metadata conventions, its export plugin; previews are
  ours (2026-10-30).

## Settled by inspection (do not re-derive)

Each was taken from screenshots of the prototype; the date is Martin's
answer.

- Catalog home and the metric page's direction (2026-10-29): "looks good".
- The formula typeset from the AQL (2026-10-29): "correct. this is the
  style of the formula part of the documentation".
- Connected metric names as links (2026-10-29).
- "Where it comes from" as a small graph that expands in place (2026-10-29).
- About and Values as tabs with their own URLs (2026-10-30): "Yes that".
- The Values page as described above (2026-10-30). No "still changing" band
  and no `settles_after` setting: Martin rejected both.
- The dataset diagram, after Supabase's Schema Visualizer (2026-10-30).
- Full lineage as described above (2026-10-30): "Yes, the lineage holds".
- Terms and search (2026-10-30): "Yes, terms and search hold".
- The Bottle palette, picked from three side-by-side renders of the flash
  and profit reports (2026-10-30):
  - Grounds and ink from `@enum-studio/tokens`: page `#f6f6f4`, surface
    `#ffffff`, sunken `#ececea`, ink `#161716`, `#464946`, `#5c5f5b`; accent
    `#1f4a3a` on `#d5e0d8`.
  - Roles: current `#2f6e55`; previous `#94958f` (dark `#6b737a`);
    plan `#464946`, dotted (the previous period stays dashed);
    better is the accent on its wash; worse `#9a2f22` on `#f4e4e1`.
    Previous was raised from `#c4c5bf` to pass 3:1 on the light surface
    ([palette contrast decisions](../design/palettes.md#bottle-the-default)).
  - Categorical, in order: `#1d865a`, `#d2983f`, `#3d73b6`, `#cc7044`,
    `#7955a0`, `#83963a`, `#c66b89`, `#4f509c`. Dark, on `#171a1f`:
    `#339c6d`, `#bd8630`, `#4c88d3`, `#cc7044`, `#926abe`, `#83963a`,
    `#ca6e8c`, `#6769bf`. Both pass the dataviz validator; ochre is under
    3:1 on white, so it always has a label or a table beside it.
  - Sequential: `#cfeddc`, `#a3d9bb`, `#6fbe95`, `#3f9a6f`, `#277a55`,
    `#1b5a3e`, `#133f2b`.
- The reports overview as a listing page with preview images (2026-10-30):
  "Yes, the reports overview holds".
- Sign-in, consent and the device code (2026-10-30): "they hold".
- Settings and admin (2026-10-30): "they hold".
- Rebranding across every screen, from the "Acme Metrics Book" examples
  (2026-10-30): "the ability to rebrand in your acme examples are good".
- The usage graphs under Operations (2026-10-30): "Yes, the usage graphs
  hold".

Team curation follows [the approved design](2026-11-07-team-curation.md).
The screen and CLI show the same refusal message, code and suggestion.
