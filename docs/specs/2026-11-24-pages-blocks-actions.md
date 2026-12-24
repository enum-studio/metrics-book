# Pages, blocks, actions and the look, 24 November 2026

Give every organisation a Metrics Book that feels like its own: its pages,
laid out from blocks, in its own look, with the actions its people take on
what they see. A project declares all of it in files. An agent builds it
from those files, checks it with `mb check` and looks at it as a PNG.

Martin found this design on 24 November 2026
by looking at a throwaway prototype, four rounds, each approved on sight. It
was driven by the first organisation project, which needs a partner
dashboard on Metrics Book in the first half of December and full parity
with its current dashboard by the end of January 2027. That dashboard's
code is not worth porting; its behaviour and its look are the test.

## North star

Each company's Metrics Book should feel like its own, shaped around how
that company works, not a BI tool people go and learn. Agent first does not
mean no curation for people. It means the screens fit each person's and
each agent's workflow so work gets done faster. The same metrics stay
reachable from other systems and from any agent through the API and MCP,
and the visual experience is the company's to shape.

Our job is the framework: how customisation is declared, how the pieces fit
together, and taking away the annoying parts, so a person sitting down with
an agent gets the screens they want without fighting it. Judge every block,
file and command by two questions: does it make the tailored experience
easier for an agent to build, and does it leave a way out for what we did
not foresee?

## Settled by inspection (do not re-derive)

These were decided by looking, not by reasoning. A later agent must not
reopen them.

- The shell: a left rail with a team switcher, grouped pages and count
  badges; a filter bar across the top declared once for the project; a page
  opts out of filters it cannot use (round 1).
- A page is sections of blocks, read top down, with numbered section titles
  available as a look setting (rounds 1 and 4).
- An entity page is one file with a parameter, `pages/partners/[partner].yml`,
  reached from a table row (round 2).
- Blocks have three levels, and data and drawing are separate and each
  swappable (round 2, Martin: "the flexibility to switch between").
- Operational write-back works like custom fields and custom objects in
  SaaS products: declared actions, declared record types, two targets
  (round 1 and the two rounds before it, Martin: "This part looks fine").
- A table row carries its actions; a write to Metrics Book's own records is
  instant, a write to the organisation's system shows pending, then done or
  failed (round 1).
- A reading page (a guide) is built from the same blocks: the one sum
  behind every number, area cards with each area's question and its north
  star metrics, an area's metrics with the first three shown and then "Show
  all", one metric up close with what moves with it (round 3).
- Present, Markdown, PDF and PowerPoint exports are standard on every page,
  on by default, and a project can turn any of them off. CSV download on
  every table is the same: standard, on by default, a switch (Martin, 24
  November).
- The look is customised through settings, not code: fonts, colours, corner
  radius, shadow, density and named component variants. The first
  organisation's current look was reached through settings alone, with no
  custom CSS (round 4).

## The project files

Everything is a file in the project. Commands are faster ways to edit them,
and `mb check` guards both routes.

```
shell.yml                     the rail, its groups and pages, the filter bar, defaults
pages/
  partners/overview.yml       a page: sections of blocks
  partners/[partner].yml      an entity page, one per partner
  guides/how-the-business-works.yml
blocks/
  capacity_steps.js           a custom block (level 2 or 3)
actions/
  log_follow_up.yml           a write a person or agent can make
records/
  partner_note.yml            a custom object: a record type on an entity
connections/
  crm.yml                     the organisation's own database or HTTP endpoint
semantic/areas/
  sales.yml                   an area: its question and its north star metrics
stack.yml  brand:             the look (extends the existing brand settings)
palettes/<project>.yml        the colours (the existing palette, checked)
brand/fonts/                  font files the organisation licenses
```

Pages, blocks, actions, record types, connections, areas and the look are
definitions: they change in git through a reviewed pull request (rule 6).
Records themselves, and what actions write, are data.

## The shell

`shell.yml` declares the rail and the filter bar.

```yaml
groups:
  - name: Management
    pages:
      - partners/overview
      - {page: partners/financials, badge: partners_at_risk}   # a count metric
  - name: Operational
    teams: [operations]
    pages: [partners/[partner], partners/map, partners/statement]
  - name: Metrics book
    pages: [guides/how-the-business-works]
filters:
  - {name: period, kind: period, default: month_to_date}
  - {name: compare, kind: compare, default: prior_period}
  - {name: country, dimension: partners.country}
  - {name: partner_type, dimension: partners.partner_type}
  - {name: currency, kind: currency, default: EUR}
exports: [present, markdown, pdf, pptx, png]   # the default; any subset, or none
csv: true                                  # the default for every table block
```

- Who sees a page is decided by Cerbos on a `page` resource whose policy is
  in git, like every other resource. A page a person cannot see is absent
  from the rail, not greyed out.
- The team switcher is the person's teams from team curation
  ([spec](2026-11-07-team-curation.md)): a team is an existing role, and its
  curated home may now lead with pages as well as metrics and reports.
  Curation stays database state edited by admins; it grants no access.
- A rail group can declare `teams: [operations, finance]` to appear under
  those navigation lenses. Use distinct lowercase role-style IDs. Groups
  without `teams` appear in every lens. Projects can use the same labels for
  public navigation. Every page in a group still needs its Cerbos view grant.
- A badge is a governed metric read through the query service, decided and
  audited like any other read.
- The filter bar lives in the URL, so a link carries the view.

## Pages

```yaml
page: Partners overview
subtitle: Find a partner and act.
filters: [period, compare, country, partner_type]   # the rest are hidden here
sections:
  - blocks:
      - kpi_tiles: {metrics: [current_partners, contracted_capacity,
                              capacity_utilisation, cost_per_visit], sparkline: true}
  - title: All partners
    blocks:
      - notice: {metric: partners_without_visits, text: "{value} partners on contract had no visits this month."}
      - table:
          rows: partners.partner
          columns: [health, contracted_capacity, {metric: capacity_utilisation, bar: true},
                    visits, unique_visitors, cost_per_visit, renewal_date,
                    {record: partner_note, show: latest}]
          segments: {health: [at_risk, watch, healthy], mine: account_manager}
          search: true
          link: partners/[partner]
          actions: [add_note, log_follow_up]
  - title: Alerts
    blocks:
      - alerts: {rules: partner_alerts}
```

- `kind: dashboard` is the default; `kind: guide` is a reading page with
  prose between blocks.
- An entity page takes its parameter from the file name. `[partner]`
  matches the `partners.partner` dimension; the page's filters gain it.
- A block takes `width: full | half | third`; sections stack.
- `exports:` and `csv:` on a page or a block override the shell's default.
- Every name is checked against the semantic layer: metrics, dimensions,
  record types, actions and pages. A wrong name refuses with the nearest
  right one as the suggestion.
- Every page renders to a PNG for agents (`mb page preview --png`), light and
  dark, with the project's look, through the existing report preview
  renderer.

## Blocks

Data and drawing are separate. Moving a block between levels changes one
line of the page file.

1. **Built-in.** Declared metrics, fetched through the query service, drawn
   by our components in the SPA.
2. **Custom drawing.** The same declared query; the project's own
   `blocks/<name>.js` draws it, with any library it pins.
3. **Fully custom.** The block asks for any query the semantic layer allows,
   through anfra's SDK, and draws anything.

Fixed at every level:

- Data only through the API's query service: Cerbos decides, `audit_event`
  records, anfra is reached only through the allowlist (rules 4 and 5).
- Levels 2 and 3 run in the report frame that runs reports today: an opaque
  `srcdoc` frame with exactly `sandbox="allow-scripts"`, no credential, and
  data across the host bridge. A custom block is a small report, with its
  boundary, its integrity pins and its `mb check` rules
  ([decision](../decisions/reports.md)).
- Every block receives the filters, the look as CSS custom properties, its
  size and the light or dark theme, and has a PNG preview.
- An action from any block goes to the same actions endpoint.

The built-in set for the first release, from the first organisation's
screens and the reading page:

| Block | What it draws |
|---|---|
| `kpi_tiles` | value, change against the comparison, optional sparkline |
| `trend` | a line per metric with tabs, the comparison period as a second line |
| `table` | sort, pages, search, segments, inline bars, status, linked rows, row actions, CSV |
| `notice` | one sentence with a metric in it, for data quality and counts |
| `alerts` | declared rules over metrics, grouped by severity |
| `records` | a record type's list for an entity, with history |
| `prose` | Markdown from the project, with metric and term links |
| `equation` | the one sum, drawn from `metric_tree.yml` |
| `areas` | one card per area: its question, its north star metrics, its count |
| `metrics` | an area's metrics, the first N shown, then "Show all" |
| `metric_card` | one metric up close |
| `naming`, `glossary`, `metric_list` | how to read a name, the terms by group, every metric searchable |
| `statement` | a printable page for one entity, for PDF; its page leaves out sections with nothing to show |

Ranked bars, heatmap and map follow. A block not in the list is a level 2 or
3 block until enough projects need it.

## Actions, records and connections

Every write is a declared action. Pages, custom blocks, `mb actions run`
and later MCP call the same `POST /api/v1/actions/<name>`.

```yaml
# actions/log_follow_up.yml
label: Log follow-up
entity: partners.partner
fields:
  - {name: due, type: date, required: true}
  - {name: note, type: text, max: 500}
target: {records: partner_follow_up}     # or {connection: crm, operation: create_task}
roles: [account_manager, partnerships_lead]
confirm: false
```

- The path is fixed: Cerbos decides, then `audit_event`, then the input is
  checked against the declared fields, then the target.
- **Records** are Metrics Book's own store, for custom objects.
  `records/<name>.yml` declares a type on an entity, its fields (type,
  limits, required), `edit: own | role | none` and `publish`. One generic
  table holds every type's records (type, entity key, fields, author,
  version); a new type needs no migration. Postgres refuses a record whose
  fields do not match its declared type (rule 3), through the declared type
  stored in the database at deploy, not through a second validator in the
  api.
- A write to records is instant, in the audit row's transaction. Records are
  versioned and never overwritten: every edit is a new version, a delete
  hides, and history keeps all versions.
- With `publish: true`, each chain run loads records into the warehouse, so
  dbt and anfra can join them. On `duckdb` a save also serves its type seconds
  after it (`docs/decisions/budgets.md`, A saved target is served in minutes). Records never become definitions.
- Records live in Metrics Book's own Postgres, the app database that holds
  access, curation and audit, and are backed up with it. The project brings
  no database for them.

### How a record meets the semantic layer

A record type attaches to one of two things:

```yaml
# records/partner_note.yml: a note on a thing
entity: partners.partner          # a dimension in the semantic layer
key: partners.partner_id          # its stable id, never its display name
fields:
  - {name: text, type: text, max: 2000}
  - {name: kind, type: choice, options: [call, visit, contract]}
edit: own
publish: true
```

```yaml
# records/annotation.yml: a note on a metric at a time
attach: {metrics: any, date: range, narrow_by: [orders.country]}
fields:
  - {name: text, type: text, max: 280}
edit: role
```

- `key` must be the entity model's unique key; `mb check` refuses another
  dimension (`records.key_not_unique`) and names the model's key as the
  suggestion. Names change; ids do not.
- An annotation stores the metric, the date or range and the dimension
  values it is narrowed to. A `trend` block draws the annotations that
  match its metric and filters as markers on the line.
- **Live:** a block's query returns the key with each row; the block asks
  the records endpoint for that type's records for the keys on screen and
  joins on the key. A new record shows at once and the warehouse is not
  touched.
- **Published:** with `publish: true`, each chain run loads the type into
  the warehouse in use as one table keyed the same way (record id, entity
  key, current fields, author, times), so dbt and anfra can join it and a
  record can feed a governed metric, such as partners with an overdue
  follow-up. Published numbers are one chain run behind the screen.
- **Who may read a record** follows the thing it is attached to: the read is
  decided by Cerbos on the record type, and then only records whose key the
  person may see through the semantic layer's row policies are returned, so
  a person assigned a rule on partner country sees notes only for partners
  whose stored country matches that rule. The same mechanism applies to other
  declared data fields such as business unit. The rule uses the person's
  assigned access and the values on the data rows. A record type cannot grant
  sight of an entity its reader cannot see.
- **Orphans:** a record whose key no longer exists in the semantic layer is
  never deleted. A check run by the chain lists orphaned records by type and
  key, and the record keeps its history.

- **Notes and annotations** are native write-back. Metrics Book stores them in
  operational PostgreSQL. An entity note carries the stable key used by the
  warehouse row. A metric annotation carries the metric, date or range and
  any dimension values that narrow it. Pages use those references to show
  the entry beside the relevant data.
- **External tools** are the recommended way to write larger datasets or
  change business data in another system. A Page can offer the tool as an
  action alongside native notes. The tool writes to the organisation's
  database or application. For an HTTP connection, the project declares
  secret names and an allowlist of exact operations. The isolated jobs lane
  queues and sends the request. The Page shows pending, done or failed.
- `mb check` validates actions, record types and connections like metrics,
  with stable refusal codes and suggestions.

## Owners, alerts and the loop

A metric has an owner who answers for it, alerts that tell the owner when it
moves, follow-ups that record what was done, and an agent check-in that
brings all of it together. Martin asked for this on 24 November 2026: tie
people to metrics and close the loop with notifications, follow-ups and a
"how are my metrics today" conversation.

### Who owns a metric

- **The owning team** is a definition, in git: the metric's `owner:` tag,
  such as `owner:finance`. It changes rarely and is reviewed like the metric.
- **The named owner** is a person, assigned in the database through the
  metric's page, People or `mb owners set <metric> <person>`, like team
  curation: admins, or the owning team's lead role, assign; every change is
  audited; a CLI write needs the `access:write` grant. People change jobs
  more often than definitions change, so a person is never written into git.
- A metric may have one owner and any number of followers. A person follows
  a metric from its page or with `mb follow <metric>`; that is their own
  setting, like their theme.
- People gain a `title` beside their existing roles and attributes, shown
  wherever an owner is named.
- The metric card shows the owning team, the owner with their title, and
  how many follow it. A metric with no named owner shows its team only.

### Alerts

An alert rule is a definition, in git, and the same file drives the
`alerts` block on a page and the notifications.

```yaml
# alerts/cost_per_visit_up.yml
metric: average_partner_cost_per_visit
when: {change: "+10%", against: prior_period}    # or {above: 60}, {below: ...}, {outside: expected}
by: [partners.country]                            # checked per country; omit for the total
grain: week
severity: warning                                 # info | warning | critical
notify: [owner, followers]                        # or roles, named in git
follow_up: {records: metric_follow_up, assign: owner}
```

- Rules are checked after each chain run that refreshes the metric's
  dataset, once that run has written its catalog, by the jobs lane, as a data request: Cerbos decides it and
  `audit_event` records it.
- A notification is built for each recipient as that person: a number they
  may not see is left out and the notification carries only the link. A
  rule cannot widen anyone's sight.
- Delivery: an inbox in the app first (Postgres, no egress). Then email and
  Slack direct messages through the isolated jobs lane's guarded sender,
  with secret names in `secrets.yml`, like reverse ETL; a person is matched
  to Slack by their address. Each person chooses their channels, quiet
  hours and a daily digest in their own settings.
- `mb alerts test <rule>` runs a rule against current data with `--dry-run`
  and prints who would be told what, without sending.

### Follow-ups

`follow_up:` opens a record on the metric at the alert's date, assigned to
the owner, with status open or done. The owner's explanation is an
annotation on the same metric and date, so it shows on every trend line of
that metric. Closing the follow-up is an action, audited like any other.

### The check-in

A person asks their agent "how are my metrics today?". MCP gains one read
tool, `my_metrics`, that returns for the signed-in person:

- the metrics they own or follow, each with its value, its change against
  the comparison and its direction (better or worse);
- open alerts and follow-ups on them, and recent annotations;
- for each metric, its documentation (definition, when it moves, moves
  with, caveats) so the agent can explain the movement;
- the pages each metric appears on, as links, for going deeper.

The agent then queries further with the tools that exist today. The tool
reads only what the person may see, through the same service layer, and
each call is audited. It writes nothing; closing a follow-up or adding a
note goes through actions.

## Metric documentation and reading pages

A reading page shows what the definitions say, so it cannot drift from them.
The documentation template follows the one the first organisation's
discovery site uses for 175 metrics, where nearly every field is filled for
every metric and each one earned its place on that site's metric pages.
Much of it exists in the project format already:

- the area is the first part of the `domain:` tag (`domain:sales.revenue` is
  in `sales`), the role in the tree is the `tier:` tag (north star: the
  headline; driver: what moves it; guardrail: what must not break;
  diagnostic: what explains it), with `direction:`, `unit:` and `rollup:`;
- the one sum and how a parent moves with its children come from
  `metric_tree.yml`;
- the description's `**Definition:**`, `**When to use:**` and `**Formula:**`
  sections, with `[[metric]]` links, are written for every template metric;
- terms have names, aliases, related metrics and an owner.

The project format gains, in place before the first release:

| Where | Added | What it says |
|---|---|---|
| tag | `importance:critical\|high\|medium\|low` | orders an area's list: the critical metrics are its headline, the rest follow behind "Show all" |
| tag | `owner:<team>` | the owning team, such as finance; the named owner is a person assigned in the database (see Owners, alerts and the loop) |
| tag | `role:building_block` | a metric that exists to build others: left out of area lists, kept on the full list with one line on what it is |
| section | `**Why it matters:**` | why it has its importance |
| section | `**Also called:**` | the names people use for it; search reads them. Moves out of the Definition's "Also called" sentence |
| section | `**Not the same as:**` | the look-alike metrics and the difference, each a `[[metric]]` |
| section | `**Caveats:**` | how not to misread it, and what to read beside it |
| section | `**Decisions:**` | which team decides what with it |
| section | `**When it moves:**` | what to check first when it rises or falls, and who acts |
| section | `**Moves with:**` | `[[metric]]`, same way, opposite way or either way, and why. A link counts both ways, so it is written once |
| section | `**Read it by:**` | the dimensions it is most often cut by, checked against its dataset |
| term front matter | `group:` | the glossary's groups, such as name patterns |
| `semantic/areas/<area>.yml` | label, a short line above it, its question, its order | an area card, and the area's own reading order when tags are not enough |

Two fields are generated, never written, so they cannot drift:

- **Who may see it** is read from the access policies for the metric's
  dataset, in words: everyone, a role, or rows limited by an attribute.
- **Where it sits** is the metric's place in `metric_tree.yml`.

`mb check` checks every section's form and every `[[metric]]`, dimension and
term link, and `mb fmt` moves "Also called" out of existing definitions.
The template's metrics get the new sections filled as part of this work, so
the sample project shows a full reading page.

The reading blocks use all of it:

- `equation`: the one sum, as cards joined by plus, minus and equals.
- `areas`: one card per area with its question, its headline metrics and a
  count.
- `metrics`: an area's metrics, the critical ones first, then "Show all".
- `metric_card`: one metric up close, every filled field in a fixed order:
  why it matters, use for, not for, decisions, when it moves, read it by,
  the formula, not the same as, caveats, also called, who may see it, owner;
  then what moves with it, the most important first, six shown and "Show
  all". A formula that is plain arithmetic of metrics is typeset with
  fraction bars; one that is a rule in words stays as written.
- `naming`: how to read a metric's name, its parts in order (kind, subject,
  qualifier, VAT basis, currency), from the naming standard, and the
  glossary's name patterns.
- `glossary`: the terms by group, with their related metrics.
- `metric_list`: every metric with its area, tier, importance and owner,
  searchable by name, key and aliases.

## Exports and downloads

Present, Markdown, PDF and PowerPoint are on every page; CSV is on every
table. Each is on by default and switched off by the project in `shell.yml`,
by a page, or by a block. They are not custom work per project.

- **Markdown** is built from the page file and its data: headings, prose,
  each block as text or a table, every metric with its key and definition.
  The same Markdown is what an agent reads through MCP.
- **PDF** is the page printed by the existing report preview renderer, with
  the project's look; a `statement` block sets the page size.
- **PowerPoint** is one slide per section: tables as native tables, charts as
  images from the renderer, the project's fonts and colours.
- **Present** opens the page full screen, one section per step.
- **CSV** is the stored-result download that exists today, with its cap.

Every export and download is a data request: Cerbos decides it and
`audit_event` records it before any row is read (rule 5).

## The look

The look extends the existing brand settings
([spec](../design/brand.md)), so `mb brand apply` sets it in one document,
all or nothing, and `mb brand preview --png` shows it. It moves one line of
the brand spec: corner radius, shadow, density, display and label type and
named component variants become settings a project can change. Layout,
components and their states, and the accessibility floors stay the same
everywhere.

```yaml
# stack.yml
brand:
  modes: [light, dark]                 # the default; [light] or [dark] offers one only
  default_mode: system                 # system | light | dark, when both are offered
  fonts:
    text: {family: Acme Sans, files: brand/fonts/acme-sans-*.woff2}
    display: {family: Acme Serif, files: brand/fonts/acme-serif-*.woff2}
    numbers: text
    labels: {font: text, case: upper, tracking: 0.06em}
  radius: {control: 10, card: 20, chip: pill, nav_item: 12}
  shadow: {card: soft}                 # none | soft | raised
  density: comfortable                 # compact | comfortable
  components:
    rail: {style: dark}
    page: {inset: none}
    kpi_tiles: {layout: cards}         # joined | cards
    segmented: {style: pills}          # joined | pills
    section_titles: {numbered: true}
palette: acme                          # colours, badges and chart series, checked as today
```

- **Light and dark.** Every look has both modes today: the palette sets
  every role in each and is checked in each, and the logo and mark have dark
  variants. A project may offer one mode only with `modes: [light]` or
  `modes: [dark]`. Then the person's light, dark or system choice is hidden,
  the palette needs and is checked in that mode only, and previews,
  exports and custom blocks get that mode. With both offered,
  `default_mode` sets what a person sees before they choose; their own
  choice wins after that.

- Colours stay in the palette, with its contrast and colour-blind checks.
  The palette gains a nav highlight, a badge pair and chart series, checked
  the same way.
- A font is a family from the pinned list or files the organisation
  licenses, under `brand/fonts/`; `mb check` refuses a file that is not a
  font or a family with no regular weight.
- Every component reads only the look's tokens. A block with a hard-coded
  colour, radius or font fails a check in the core's own tests.
- Custom script on the app's pages stays out, as the brand decision says. Custom
  CSS has one place since December 2026, `styles.css`
  ([Page layouts](2026-12-18-page-layouts.md), L3). The way out for a look the settings cannot express is a
  level 2 or 3 block, in its sandbox, or a new setting in this spec.

## Built for agents first

The person who sets this up is most likely an agent. So:

- The files above are the interface. `mb page add`, `mb page preview --png`,
  `mb blocks list`, `mb actions run --dry-run`, `mb records list`,
  `mb page export --markdown|--pdf|--pptx` and `mb brand apply` are faster
  ways to make and check them.
- `mb blocks list --json` gives each block's inputs, with an example, so an
  agent writes a page file without reading source.
- Every refusal carries a stable `code`, the `field`, the measured value, the
  rule and a `suggestion` that would pass, such as the nearest metric name or
  a colour with enough contrast.
- `--json` and `--dry-run` everywhere; a change that touches several files
  applies all or none.
- The project's `AGENTS.md` managed block says how to add a page, a block,
  an action and a record type, with one example each.

## Security

This spec moves boundaries, so each part gets a security review and
updates `docs/security/threat_model.md` when it lands:

- new routes: pages, actions, records, exports, each with its own credential
  check and authorization test;
- the generic record table, its constraint and its publish step;
- owner assignment, its grant and audit; alert evaluation as each
  recipient; email and Slack delivery through the guarded sender; the
  `my_metrics` MCP tool;
- action writes through the jobs lane's guarded sender, which widens that
  sender's reviewed scope from reverse ETL to declared actions;
- custom blocks in the report frame: no new privilege, the same boundary;
- export renderers: PDF and PowerPoint read data only through the API, as
  report previews do;
- project font files: checked as fonts, served from fixed brand paths.

Agents do not run actions against a production project unless a person
tells them to, as for access changes.

## What existing reports become

The e-commerce template becomes a full app, the way the first
organisation's dashboard is one: a shell with grouped pages, a filter bar,
overview and entity pages, a reading page on how the business works, row
actions and records, alerts, and the exports. Every page is built from
built-in blocks; a level 2 or 3 block only where no built-in block draws it
(Martin, 24 November 2026).

The anfra report apps in `templates/ecommerce/semantic/apps/` and the
report home that lists them are removed once the template's pages cover
what they show; they are not kept beside the pages. The report frame stays,
because custom blocks at levels 2 and 3 run in it. The project format
changes in place, as it may before the first release; the template still
passes `mb check --all` once removed (rule 9).

## Delivery order

The first organisation's partner dashboard is due in the first half of
December, so the order serves it first.

1. The project format: `shell.yml`, pages, blocks, actions, record types,
   connections, areas and the look settings, each with its `mb check` rules
   and refusals.
2. The api: pages resolved and decided by Cerbos; the record store and its
   constraint; the actions endpoint for records.
3. The SPA: the shell from `shell.yml`, the page renderer, and the first
   blocks: `kpi_tiles`, `trend`, `table` with CSV and row actions, `notice`,
   `alerts`, `records`, `prose`. Every component on look tokens.
4. Entity pages and `mb page preview --png`.
5. The look settings in `mb brand`, fonts from files, the new palette roles.
6. Custom blocks at levels 2 and 3 in the report frame.
7. Actions to connections through the jobs lane.
8. Owners, alerts and the loop: named owners and followers, people's
   titles, alert rules, the inbox, follow-ups and `my_metrics`; then email
   and Slack delivery.
9. Metric documentation and reading pages: the new tags and sections, the
   area files, the template's metrics filled, and the reading blocks.
10. Exports: Markdown (and its MCP read), PDF, PowerPoint, Present.
11. The e-commerce template as a full app of pages; the anfra report apps
    and the old report home removed.

Steps 1 to 5 make the partner dashboard. Steps 6 to 11 follow, in parallel
where their files do not meet.
