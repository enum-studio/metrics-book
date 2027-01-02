# Pages, blocks, actions and records

The spec is `docs/specs/2026-11-24-pages-blocks-actions.md`. Martin chose
unattended execution on 24 November 2026, so the phase session made the calls
below where the spec leaves a choice. None reopens the spec's "Settled by
inspection" list. Each says when it stops being right.

## The block catalog is one JSON Schema

**Every built-in block's inputs are a `$defs` entry in
`apps/cli/src/metrics_book/schemas/page.schema.json`, with a description and
one example.** `mb check`, `mb blocks list --json`, the api and the SPA read
that one file, as the api already reads `stack.schema.json`. Two lists of
inputs would drift, and an agent writing a page reads the same list the check
uses.

Stops being right when a block needs an input JSON Schema cannot say; then
the check grows a rule, never a second list.

## A definition is named by its file stem

**`actions/log_follow_up.yml` is the action `log_follow_up`; the same holds for
record types, connections, alert rules and areas.** There is no `name:` key to
disagree with the file. Pages are named by their path under `pages/` without
`.yml`, and `[name]` in a file stem marks an entity page.

Stops being right if two kinds ever need to share one folder.

## Definitions reach the api in the built image

**`mb build` writes the shell, pages, actions, record types, connections and
alert rules into the api image as a catalog, and the api reads it once at
start.** This is how datasets and reports reach the api today
(`catalog/datasets.json`, `catalog/reports.json`), so a definition still changes
only through a reviewed commit and a new image (rule 6). Record types are also
written into Postgres at deploy, by the migrate step, so the constraint on the
record table checks a record against the type that was deployed (rule 3).

Stops being right when definitions are hot-reloaded without a new image.

## Row permissions for the first public release

A person's assigned row-level security (RLS) rules determine which rows they may access. A rule applies to a declared field in the data. For example, a rule on partner country can allow rows where that field is Denmark, and a rule on business unit can allow rows for the wholesale unit. The same permissions apply to the person's semantic queries and attached records, including requests made by their agent. The country example uses the value stored on the row. The reader's physical location has no bearing on access.

### Current dataset checks

**A record is read when Cerbos allows `read` on its record type and the person
may `query` every dataset that contains the entity's model, read from the
catalog.** An entity missing from the catalog reads as not found.
A dimension local to a dataset may use its prefix as the dataset only when
its semantic dimension node exists with an empty `datasets` array, the
prefix's dataset node exists, and no `contains` edge links the dimension to
a model. This fallback stops being right when the catalog records datasets
for every dimension.

An entity page's parameter uses the shared key of its record types.
`mb check` refuses record types on one entity with different keys, reporting
both keys and a key that would pass. Their declaration order cannot choose
the page's key.

For a row-protected dataset the record service checks entity keys through the caller's governed semantic query. Attached annotations need stored narrowing that satisfies every applicable rule. A history read checks the current scope of its saved target before returning versions. Counts and page limits apply to the records the caller can see. An unresolved key or restriction yields no protected content.

## Native write-back and external tools

Metrics Book writes notes, annotations and their follow-up history to operational PostgreSQL. Entity notes carry the warehouse entity's stable key. Trend annotations carry the metric, date or range, and applicable dimension values. The same arrangement works with either supported warehouse.

For larger datasets and general business edits, recommend a tool owned by the organisation. The Page may present its action alongside a note or follow-up. For example, a person can add a partner note in Metrics Book and create a task in the CRM from the same Page. The CRM tool owns the task and writes it to the CRM.

External HTTP actions declare an HTTPS origin, secret names and allowed method/path pairs. The isolated sender executes the queued operation and the Page displays its status.

## Page previews come from the renderer that shoots reports

**`mb page preview --png` downloads a PNG the jobs lane rendered, light and
dark, with the project's look, through the report preview renderer
(Playwright and Chromium, `jobs/report_previews.py`).** The brand preview's
resvg scene draws a fixed picture, not a page of live blocks, so it cannot show
a page. A preview is a data request made as the `report_preview` service
account, decided by Cerbos on the `page` resource like any reader's.

The renderer opens `/page-preview?path=<path>&theme=light|dark`, a separate
Vite entry mounting shared page content and blocks without the SPA shell,
rail, router or session bootstrap. Its document and hashed assets use the
report host's live, one-role bearer check. Filter defaults come from the page.

Only page renders add the host, hashed JS/CSS/WOFF2 assets, public brand JSON,
look CSS, project brand fonts (WOFF2, WOFF, TTF and OTF), page answers, metric metadata, record-type reads and the exact
`/api/v1/catalog/tree` read for the live page's prose link resolution.
The exact `GET /api/v1/alerts` read evaluates the page's alert rules as its viewer.
Page mode also admits the constant `/report-preview-frame` document for custom blocks.
It refuses report hosts, assets and report reads.
Reports retain their allowlist. Shell, preferences, administration, traversal
and undeclared dataset queries stay refused. Account, network and limits stay.

Stops being right when another read is needed; extend contract and security tests first.

## The alerts block evaluates as its viewer

**The `alerts` block asks the api to evaluate the declared rules now, as the
signed-in person, through the query service.** The rule file is the one
definition; the block and the notifications evaluate it through one service,
so a block cannot show an alert its viewer may not see, and a notification
cannot carry a number its recipient may not see.

An alert using `outside: expected` reads both bounds from its metric's entry
in `semantic/metric_values.yml`. Bounds are quoted decimals in the metric's raw
units. Both endpoints count as inside the range. A missing value does not
trigger. A dataset or default entry cannot supply a metric's range.

```yaml
metrics:
  ecommerce_sales.total_net_sales_excl_vat:
    expected: {min: "500.00", max: "1200.00"}
```

The compiler embeds these bounds in the alert catalog. `mb check` refuses an
outside alert without a valid range with `alerts.expected_range_undeclared`.
The API keeps a 409 backstop before any data query.

A group present in the base period and missing from the current period does
not trigger. Its value and change are null. The block shows
"Alert rules with no value this period", rather than inventing zero or a
fall of 100 percent. Groups are
ordered by their dimension names and values, including these missing groups.
Only triggered groups have severity headings. Missing values appear in a
separate neutral list below them. Values use the metric's number format.
Threshold bounds show their exact declared number. Each row states its
condition in words.
Threshold decisions use exact decimal arithmetic. A prior-year week moves
back 364 days so its weekdays match.

Hidden and unknown rules are omitted from a 200 answer. Both take the same
dataset lookup, Cerbos checks and audited refusal path. Other visible rules
in the request still evaluate through the viewer's query service.

Stops being right if live evaluation of a page's rules costs more than the
page's other blocks together; then the block reads the last evaluation stored
by the jobs lane, decided per viewer.

## Notifications use the same check's authorized recipients

**The API evaluates each rule as every recipient who may query all of its
metric's datasets.** Cerbos decides each read. Its audit row names the
recipient, `via: alert_check`, and the check id in `client_id`.
The jobs lane only enqueues the published datasets. It never reaches anfra.

For datasets without row permissions, a denied recipient gets one withheld
notification per rule and period only
when an authorized recipient of that check saw a trigger. It carries the
rule, severity, metric, period and link. Its group is empty, its value and
change are null, and it carries no follow-up id. If nobody may query, nothing
is evaluated or sent. Inbox reads recheck current dataset access before
returning a stored number or group.

For a row-protected metric, each recipient must trigger the rule on their
own visible rows. The API verifies that its row rules match the published AML
and binds the calculation to that source in anfra. A protected secondary
dataset makes a rule unavailable until its row filters can be proved in the
primary dataset's query. The receipt carries the
link and omits the group, numbers, follow-up and explanation action.

This can change when a stored receipt proves the recipient's exact row scope
at calculation and at read or delivery.

## Personal check-ins show current alerts

`my_metrics` considers the recipient's authorized receipts for the current
completed period of each selected metric's declared rules. It evaluates each
rule once under the reader's permissions and returns a receipt only when its
group still triggers. Reading the inbox changes the receipt's read state.
An alert drops out when its group recovers, the rule's period advances or the
receipt can no longer be shown. Open follow-ups retain their own status.
The check-in rechecks at most five rules and reads at most 50 receipts per
page. When either bound is exceeded, it sets `alerts_truncated`.

## Alerts creates follow-ups as one core principal

**`alerts` is an internal service principal with role `alerts`. Its only
credential-free write is creating an open follow-up for a pending check.**
It cannot edit or hide a record. The record type's Cerbos policy must allow
it to write. `mb check` asks Cerbos itself about every declared follow-up type.
The API binds each write to its rule's declared type. The database grants the
core principal any attachable type while its check is pending, so the
rule-to-type binding belongs to the API. Projects cannot declare an `alerts`
service account or role. The record store calls `record_apply` through an atomic,
idempotent definer, keyed by rule, period and group. The record and its audit
row commit together. Closing is an ordinary declared action using the
record id and `status: done`, under the person's own credential.

Stops being right when more unattended writers need this path. Each new
principal needs its own narrow operation and review, rather than inheriting
this exception.

## Shared registry files are merged by the phase session

**Issues that add a project file kind each add a few lines to the same
registries (`load_project`, `is_semantic_input`, `project_of`,
`output/codes.py`, the refusal codes page, the managed `AGENTS.md` block).**
They run in parallel, and the phase session resolves those append-only
conflicts at merge. The rest of each issue's files are its own.

Stops being right if one of those registries stops being a list.

## A page without an audience is for everyone signed in

**A page file's `audience` is optional and defaults to `everyone`; a list of
roles narrows it.** The page is a layout, not data: every block on it still
reads through the query service, which Cerbos decides per dataset, and the
pages api drops a block, a badge or a section naming a dataset the person may
not query. So a page open to everyone shows each reader only the numbers they
could already ask for. The `page` policy's own fallback (no audience
attribute: admin only) still guards a resource built without one.

Stops being right when a page carries content of its own that is not read
through a dataset, such as prose a team wants private; then that page lists
its audience, or the default turns to admin only.

## A sub page is visible only with its parent

**Cerbos decides a sub page on its own resource and on its parent's, with
the same action, and both must allow it.** A sub page shows under its
parent's title and tabs, so a person who may not see the parent would see
its title through the sub page. A sub page has no shell group of its own and
takes its parent's. A refused sub page answers like a missing page, and the
shell and the family tabs leave it out. The rule lives in `pageResourcesOf`
and `authorizeEach`, which every page decision uses. A sub page of an entity
page, such as `partners/[partner]/usage`, is read for the parent's entity:
it takes the parent's parameter, has none of its own, and its blocks carry
the same entity filter, so a tab never widens what the parent shows.

Stops being right when a sub page is meant to stand on its own, such as a
page linked from outside its family to people who may not see the parent;
then it belongs at the top level, not in a family.

## A dimension filter's default narrows only where the reader sees it

`default:` on a dimension filter in `shell.yml` was accepted and ignored until
14 December 2026. `pageFilters` (`packages/charts/src/page-filters.ts`) now
applies it, so the web app, the page read, exports and `get_page` agree.

- **A page that does not list the filter is not narrowed.** A period or
  currency default holds on every page, because a number needs one. A narrowed
  dimension without a chip would be a wrong total no one could explain.
- **Cleared is not the same as missing.** A missing key reads the default, so a
  cleared filter needs a value of its own: no value, `country=` in an address
  and `[]` in a call. A reserved word such as `all` could be a real value.
- **One value.** The schema takes a single scalar, as for the other kinds.

Revisit when a page needs a default of its own, or several values.

## A page says which filters it shows and which it needs

A page's `filters` entry is a name, or `{name, show: always}`, or `{name,
needed: one | several}` (15 December 2026). The option sits on the page, not on
the shell's filter, because the same filter is a detail on one page and the
whole subject of another.

- **A needed filter is not an entity page.** An entity page has an address per
  key and its own place in the sidebar. A needed filter stays in the filter
  bar, is shared with other pages and can take several values.
- **One rule decides when it is open.** `openFilters`
  (`packages/charts/src/page-filters.ts`) answers the screen, the page read,
  exports and the inlined first read. The api refuses with
  `pages.filter_needed` rather than answer an empty page, which would look like
  a result.
- **It is never removed.** Clear filters, a saved view without it and a link
  that names only other filters all keep the value the reader chose last.
- **Its list reads a dataset of the page first,** so it offers values the page
  has data for. The screen, agents and the preview follow the same rule.
- **An always shown filter can be put away.** Its cross means what every
  chip's does: off the bar, value and all, to wait under "+ Filter". The
  address holds that as the filter's name with no value (`country=`), so Back,
  a copied link and a saved view keep it, and the Default tab, whose address
  names nothing, brings the page's own bar back. Other pages are not told,
  except where the filter has a default: an empty value already means that
  default is cleared, which they share.
- **A filter's default fills a needed filter too.** A page opens on it.

Revisit when a page needs two filters that depend on each other, such as a
customer within a chosen market.

## An entity's key is one segment of its page's path

A path is split on slashes, so a slash in a key is written `%2F` in the path
(`keySegment`) and read back where the page is resolved (`segmentKey`). A
percent sign is written `%25`, so a key that holds the text `%2F` is not read
as a slash. Whoever builds a URL encodes the whole path once more, as any path.
Letting the parameter span segments instead was rejected: a mistyped address under an
entity page would open an empty entity instead of answering not found.

## Keep named owners and titles with people

Named metric owners and people's titles are database state, like team curation.
Changing jobs does not require changing a governed metric definition in git.
The owning team remains the metric's `owner:` tag, reviewed with its definition.
An owner or title uses the access design's folded email so an invited person can
receive both before signing in. Followers use person IDs and disappear on user deletion.
Owner assignment follows the metric policy; titles require admin permission.
Both writes use transactional audit and the explicit CLI `access:write` grant.

Cerbos is the only authority for changing an owner. The metric policy can grant
an owning team's lead `assign_owner`, so the database definer checks a live
original person session rather than curation's admin role. The service asks
Cerbos inside the access transaction before calling that definer. Titles remain
admin-only. An owner must have current dataset query permission, or a direct
pending invitation whose dataset roles allow it on first sign-in. This is not
a grant of data access. Recipients are checked again against current grants
and Cerbos when the notification list is resolved.

A follow is a person's setting. Its writes lock only that person's follow
namespace, retain transactional audit and share the existing per-person rate
limiter. Removing a follow needs no current dataset permission. The paged owner
list asks one dataset decision batch and writes one audit event per page.
Deleting a person also clears their folded-email owners and title.

Stops being right when ownership needs several accountable people or provider-specific
identities for the same address. That needs an explicit identity and assignment design.

## Actions use the caller's data permissions

**`mb actions run` uses the caller's existing sign-in, without an
`access:write` grant.** Access and curation writes change who may see data;
actions write business records under the roles the action declares. Cerbos
checks `action:run` and the same dataset permissions as a record read in one
batch, then the record store checks `record_type:write`. Both paths use
`recordDatasets`: an entity type requires `query` on every dataset that
contains the entity's model, read from the catalog. An entity missing from
the catalog reads as not found. The dataset fallback requires an existing
semantic dimension with empty `datasets`, an existing prefix dataset, and no
`contains` edge from that dimension to a model. It stops being right when
the catalog records datasets for every dimension. An attached type requires
every dataset of its metric.
Admin has no exception to an action's roles. Service accounts obey the same role rule,
and `roles: everyone`, which is every signed-in person, never lets one in.
Agents run actions against a production project only when a person tells
them to. No MCP tool runs an action.

Stops being right when a business requires a separate approval for data
writes; then actions gain their own grant, never `access:write`.

## Connection actions are queued with one grant

At enqueue, the API checks the caller's action and dataset grants. On a dataset
with row rules it looks up the submitted stable key through the caller's governed
warehouse query. PostgreSQL commits the pending send, original entity and key
dimension, dataset names, audit row and ten-minute grant together. The isolated
jobs lane checks expiry when taking the single-use grant and sends through the
guarded sender. The API holds no provider secret. Reading status requires the
requester or an admin to pass the current action, dataset and row checks for the
original binding.

Stops being right when a connection needs a different transport or delivery
contract, which requires its own boundary review.


## Block export switches

A block inherits its page's resolved export formats. Its own `exports` list
leaves it out of every format the list omits; an empty list exports nothing.
A block cannot enable a format its page disables. Markdown skips excluded
blocks before reading their data or definitions, and print and Present hosts
do not mount them. Present uses one section per step, or one block per step
on phones, with the step preserved in the URL.

## A large number in a table or pivot is short

A table is read to compare rows, and seven digits in every cell hide which row
is large. When a column's largest row reaches 10,000, the limit KPI tiles use,
its numbers show three significant digits, such as 9.03M. The column decides,
not each number: 9,870 above 12.3K reads as the larger one. A number under 1,000
is no shorter in short form and stands in full. The Total and the change follow
their own column's rows, so a large Total never shortens small rows.

Only what counts or adds up is short, by its `unit:` and `rollup:` tags
(`countsUp`). A rate, a duration, an average and a price per visit are read for
their own digits, and a metric without the tags is not guessed at. A language
may have no word for a number's size: German would write 678.190 as 678.000,
which is only rounded and reads as exact. Such a number stands in full.

Two rows can read the same, 9.03M and 9.03M. Sorting, bars and shares use the
stored value. The full number is the cell's title and what a screen reader
says. Without a mouse it is in View large, one button by keyboard or tap: a stop
at every cell would put hundreds between a reader and the next block. Present
has no View large and is used on a tablet, so it shows full numbers, as every
file does. A row that opens a page has its link over its cells, so there the
short number is that link once more, for a pointer alone. A `profit_and_loss` block keeps whole
units, as a statement is checked line by line, and the tables behind a trend and
a waterfall stay whole, as they are there to give the exact numbers. A script
that draws a table writes its numbers whole, so the Total row and the changes
beside its drawing do too: one block has one way of writing.

This stops being right when a table is read to match exact amounts, such as
invoices, more often than to compare. Then a table needs a setting for it.

## A PowerPoint table fits its place on the slide

PowerPoint makes a row taller when its text wraps, and moves nothing below it.
So the export works out the wrapped lines itself and picks the largest text, up
to 16 points, with which a table ends where its place ends. A table also takes
the width that a tall section leaves free on the slide, and its columns share
it by what they hold. Titles and KPI tiles shrink to their boxes the same way.
The text's width is estimated as about the widest of the common fonts and its
line height is set, since the reader's machine may draw another font.

One section stays one slide, so a table of many rows gets very small text. This
stops being right when a section may run over several slides.

## A PDF and a PowerPoint hide controls as a block's picture does

The renderer takes a slide's picture from the block as the screen draws it, so
print rules never reach it, and a chart in a PDF measures its box before the
page prints. So the export's page carries the mark a block's own picture carries
(`data-picture`), and one rule in `print.css` hides every control under it, on
the screen and on paper. A choice a hidden picker showed stands as text. This stops
being right when a block's picture and its place in a file should differ.

## Page exports render as the person who asked

A PDF or PowerPoint export uses the requester's live session or OAuth connection, with current
roles resolved on every read. It never borrows the report_preview account.
The API decides and audits export before inserting its private export row and
job together. The five-minute grant deadline starts at enqueue. Jobs claims the
row once through a definer that generates a random grant and stores only its
digest; the raw grant travels in memory to the API, never in job arguments.
Exchange atomically consumes it and returns a digest-backed bearer, valid for
at most three minutes and never past the grant deadline.

That bearer is accepted only on the page preview browser's read allowlist,
limited to its concrete page, declared queryable datasets and dimension filters.
The preview URL must carry exactly the queued filters, theme and format.
The API appends date conditions for the pinned current and comparison periods;
the renderer cannot widen them by changing its AQL. Record reads are limited to
the page's record types and, on an entity page, its entity key.
A browser-session renderer may read metric ownership only for metric cards
included in the queued format. The ordinary owner-read policy still applies.
A renderer whose request has no saved owner scope cannot read owners.
Every query still goes through Cerbos and audit as the requester. It cannot
open a person's screens, write records or mint a transferable CSV credential.
The renderer keeps the preview uid, child cleanup, network restrictions, pins
and API revision check. PDFs have a database-enforced 20 MiB cap and PowerPoint files a 50 MiB cap.
Both expire at 24 hours; every download rechecks page export, dataset query and
record-type read permission. Record history is admitted only for declared history
blocks and records of their exact entity. Paged results carry their originating
export id in Postgres, so the bearer cannot read the person's unrelated results.
An alert in a PDF, PowerPoint or shared Page PNG binds its full dataset
membership and semantic source at rendering. A change in that membership or a
lost query permission prevents download. Render a fresh artifact to capture
the new scope.

Backups omit exports, including their ephemeral credentials.

This stops being right when rendering requires another route or a different
principal. Review the authentication contract and containment tests first.


## Notifications use one delivery attempt

Email uses Resend and Slack uses email lookup followed by a direct message.
Core descriptors fix their hosts and paths. Project settings enable each
channel and each person chooses delivery, quiet hours and a daily digest.
Queued messages use only recipient-specific notification rows. Quiet hours
and the digest hour follow the person's IANA time zone, including daylight
saving changes. Inbox rows remain available immediately.

A committed take precedes outbound delivery. Failed or abandoned attempts are
not retried, because a timeout cannot prove the provider did not accept them.
One daily digest contains a bounded summary and directs remaining items to the
inbox. Disabling a channel cancels pending delivery. This choice stops being
right when delivery guarantees require provider-backed idempotency or receipts.
## A metric's short name is written once, in its description

16 December 2026. A governed label says exactly what a number is, and on a tile
that is often too long. A page could already rename a figure with `label:`, but
then each page picks its own word and two pages call one number two things.

So a metric has at most one short name: the `**Short name:**` line of its AML
description, beside the definition and the other names. Where a page gives a
figure no label, `mb build` records its metric reference. The API resolves
that reference when serving the page. Blocks, Markdown and exports receive the
short name as the figure's label only when the reader can see the metric and
every reference in the name. Otherwise the figure uses its usual metric name.
A label written on the page takes precedence. The home's key numbers, bridges
and drivers read the same governed short name from the catalog.

- It is display text. Queries, sorts, addresses and CSV headings keep the key.
- `mb check` refuses one over 30 characters, or one that is any other name of
  another metric. It compares them without case, spaces or a last s, because
  "Visit" and "Visits" on two tiles read as one number. Metric keys must be
  unique across the project. Hidden metrics also reserve their short names
  because a page can show them.
- The catalog lists it first among the metric's other names, so search and MCP
  find the metric by the word people see. A withheld alias contributes to neither
  exact lookup nor search ranking for that reader.
- The lists, pickers and pages of the catalog, alerts and goals keep the full
  name: there a reader chooses between metrics or reads what one means.

This stops being right when people without access to git need to choose the
name. It would then need a stored choice and an audit, as team curation has.

## Custom drawing keeps the declared data

Add `draw: step_chart` to any built-in block for level 2. Custom drawing
calls the same query functions and receives the same data as the built-in.
Tables retain stored query columns and rows plus live record columns joined
by stable key. Records carry current values and declared history. Reading
blocks receive the existing catalog tree, and metric cards and equations also
receive their existing metric details; metric cards include visible ownership.
Prose receives its text and link catalog. Statements receive their resolved
header, range and page size and preserve the print-size marker.
No custom adapter invents a query. The script is `blocks/step_chart.js`;
removing that line restores the built-in drawing.
Level 3 is `custom: {script: step_chart, datasets: [sales], width: half}`.
Its SDK queries use only those datasets through the host and query service.
The host appends page dimensions and the entity key to queries, suggestions and
CSV exports. It reads the configured date from authorized dataset and metric
metadata, and appends the union of the current and comparison periods.
Truncated metadata or conflicting date settings refuse the drawing; a dataset
without a configured date remains nontemporal.
With `period: false` the script sets its own days and the host adds none: a list
of the next 30 days came back empty under a period that ends today, and said
there was nothing. An export then pins no dates for the block's datasets, for
the whole page, since pins are per dataset; the datasets, the page's other
filters, row rules and masks still bound it.
An optional `actions` list declares actions alongside table actions on the page.
Its `height` is the project's number in pixels, 320 without one. A drawing
without one may ask for its own height with `mb.fit()`, from 160 to 2000
pixels: a drawn table's height depends on how many rows it reads, the case this
rule named as its end. The host takes it only for 1.5 seconds after the
drawing has drawn or got a new answer, or while the reader's latest press is a
recent one in the drawing: a drawing that could resize itself at any time could
move another block's button under the reader's pointer, or change after an
export took its picture. An export holds the page unsettled until that window
has closed. A block with `height` keeps it.

`mb.choose` makes one choice per press in the drawing. The page's activation and
its focused element cannot say where a press landed: a click anywhere activates
the page for about five seconds, and a script can take the focus. So the host
notes each press on the page itself, and the plugin's own code in the frame,
which runs before the script, counts the browser's trusted presses there and
tells them on a message port only it holds. That port is sent nothing, not even
an answer: the first version answered on it, and a script that replaced
`Array.prototype.shift` read the port from the answer's event and told presses of
its own. The answers come on a second port, and what a script says on that one is
not heard. Each press is told with the time it happened, as a script can hold its
frame up until the reader is elsewhere: one older than the latest press or move
of the focus on the page counts for nothing. One such focus is no move: when the
reader comes back from another window or the browser's own bars, the browser tells
again of the focus on the element that had it, later than the click that brought
them back, and that click in a drawing was ignored. That time is the wall clock less the event's age,
not `performance.timeOrigin`, which differs between two frames by as long as the
computer slept between their starts. The latest press on the page decides:
one on the page or in another drawing ends this drawing's turn. A finger that
scrolls and a Tab that passes through count for nothing.
A key counts only in a drawing the reader entered, by a pointer press in it or by
moving into it with Tab or Shift+Tab. Decided 21 December 2026: before, a drawing
that kept taking the focus heard a key typed in the page's search and got a
choice from it. A press on the page, the focus landing on the page or a pointer
press in another drawing ends it. No browser event tells the page that Tab moved
into a frame rather than that a script took the focus. So a drawing that listens
and offers choices has a stop of the page's own on each side, on the screen and
never in an export: a reader who Tabs reaches the stop, sees its ring around the drawing, and the next Tab goes in. The host hears
that Tab on the stop itself. A drawing cannot focus a stop itself. It may focus
the document around it, where a browser may keep the last stop active, so the host
lets go of a stop once the reader presses or focuses anything else. A Tab from that
document reaches a stop too, so a stop reached from there lets nobody in until the
reader comes from the page again. A Tab from the drawing's own frame, or from a
neighbouring drawing's, reaches a stop as well, and a script may have put the focus
in that frame. So two Tabs meant for the page, such as Tab and then Shift+Tab, can
still let the reader in, and the next key counts. Accepted as a known limit on 21
December 2026: the script gains one sort, split or open row in its own block, or a
height, and no data, no write and no access. This is
tested in Chromium alone. It costs a keyboard reader two more stops for each such drawing. A drawing that offers no
choice has no stops, so a key in it lets it fit only after a pointer press. A drawing that reloads
its own document loses its port, and with it its choices. A click made by
assistive technology without a pointer or key makes no choice in the drawing; the table's own
controls around it do. This stops being right when browsers tell a page which
frame a gesture was in, or how the focus came into one.

The first window opens when the frame says it
has drawn, which a script can say itself: within a minute of the start it can
move the page once that way, while the page is still loading, and never after.
Its `link` names the one entity page it may open. `mb.open(key)` gives
the host a key, and the host builds the page's path and navigates, as a table's
row does, so the address is the page's own. A frame cannot change the address
itself, and the host takes no path from it: an untrusted drawing could otherwise
send a person to any screen. A key that spells the name of a page in the same
folder opens that page, as it does from a table's row. It needs a recent click,
and a block opens one page at a time. It does not use up the click as `mb.action` does: a browser counts a
click as recent for some seconds and each new click extends that, so a person
going quickly from one row to the next would be refused, and opening a declared
page writes nothing.
`links` declares more entity pages, and `mb.open(key, page)` names one
of them, written exactly as declared: the frame sends the key and that text, and
the host opens only a page the file declares, so a drawing of venues and the
people who visit them opens each kind's own page. A page is compared whole,
never built, trimmed or matched in part, and without one the key opens `link`.
This stops being right when a drawing must open a page the file cannot name
ahead of time.

`settings` gives a script up to 16 plain values, so one script draws many
blocks: scripts cannot import each other, and a copy per page is a bug to fix
once per page. The script reads them as a map under a key of their own, so that none can stand
in for `link`, `height` or `datasets`. The catalog carries them as `name` and
`value` pairs instead: the build, the api and the runner find metrics and
datasets in a block by key, at any depth, and a setting called `metric` or
`dataset` would be taken for one. They grant nothing: a dataset named only
there is still refused. Nesting is refused, because a
tree of options is a language of its own. This stops being right when a block
needs a setting the host must act on; that is an input with a name in the schema.

The catalog embeds each used script's text and SHA-256 in its block. Page and
dataset decisions run before that block can enter an answer. The build stages
only checked JavaScript files, never the raw blocks directory or links.
`Anfra.block.data` holds the built-in data reader's results. Metric results
retain raw rows and column metadata under `data` alongside their display values;
`Anfra.block` also carries filters, the parameter, width and the action bridge.
The two things Metrics Book adds to the SDK, saving through a declared action
and opening a declared page, have our own names, `mb.action` and `mb.open`.
They are the same functions as `Anfra.block.action` and `Anfra.block.open`,
which keep working. We do not wrap the SDK: `Anfra.createApp`, `Anfra.theme`
and queries stay as anfra wrote them, so anfra's documentation and skill apply
unchanged, and only what our host answers is named `mb`. There is no
`mb.filters`: page filters are a block's data, and an HTML app has the SDK's
own filter controls. `mb` is a plain global, so a script that declares its own
`mb` keeps it. This stops being right when anfra takes an `mb` global.
Theme tokens are CSS properties named `--anfra-*` and follow `Anfra.theme`.
External module imports are refused because browsers cannot enforce their SRI;
external script elements use the report check's integrity tokens.

A built-in table reads one query per dataset. Its main dataset, the declared one
or the first in column order that holds its rows, label, dimension columns and
segments and answers a metric column, decides the rows. Each other dataset is
read by the same row key under the same filters and left joined on it, so no
dataset reads another's metric and each query is decided, masked and audited as
its own. A left join keeps one governed answer to "which rows"; a full join
would show rows the main dataset's filters or row rules leave out. The compiler
refuses a dataset that does not hold the rows, a shown filter's field or the
entity parameter (`pages.table_dataset`), because its numbers would ignore that
filter. It writes the main dataset into the catalog, and the API refuses a
catalog of several datasets that names none.
Each dataset's query is dated by its first metric there, so a table without a
dated metric of its main dataset lists rows of every date whatever the Period
filter says. `mb build` works this out once, marks the table (`dates: all`, or
`rows` when another dataset's column still follows the period) and takes the
period and comparison out of a page where no block follows them, so the screen
and every export print one answer. `mb check` warns (`pages.table_period`) and
never dates the rows itself: a list of customers would silently shrink to the
ones of the period.
With `period: false` no query of the table has a period, whatever dates its
metrics have (18 December 2026). Until then only a `custom` block honoured it,
and a list of how things stand now came back empty under the shell's default
period. `tableParts` in `packages/charts` names the metric that dates each
dataset, and none for such a table, so the screen, the page read, `get_page`, the
exports, totals and opened rows agree; `mb build` marks the table `dates: all`.
It covers the other datasets' columns too, since one table with two rules for its
days could not say which dates it covers. An export pins no dates for the table's
datasets, for the whole page, as for a drawing that sets its own days.
A table without a metric has no dataset to lift the pins from when several hold
its rows and it names none, so `mb check` asks for one.
This stops being right when a table needs a period on one column alone.
A renderer refuses to join rather than show a number twice: when a key repeats,
when a mask gives rows one key, or when a cut answer lacks a row's key.
This stops being right when the semantic layer answers metrics of several
datasets in one query.

`totals: true` asks each dataset for its metrics without the row dimension. A
total is never added up from rows: a rate and a distinct count do not add up.
Segments are applied in the browser, so a total could not follow them without a
query per segment; `pages.table_totals` refuses the pair.
The server stores one result per query and none for the join, so the browser
writes a joined table's CSV, and Markdown links each dataset's.

A table catalog entry includes its dataset when its row dimension identifies
one unambiguously, even without a metric column. The page answer drops that
built-in table when the person cannot describe its dataset, and the columns of
any other dataset they cannot (see below). This tightens
visibility for existing tables as well as custom drawings.

Stops being right when the SDK provides a built-in block or action protocol.
## Check orphaned record keys inside the warehouse

The chain checks published record keys with one warehouse anti-join after publish.
It uses the build credential and the generation just published,
under the build lock. This is internal maintenance, not a person's request or sync.
It sends nothing out of the stack, needs no new grant or Cerbos decision,
and never uses the sync-only `read_published` reader.
Only keys already held by the records table return, with the distinct count
and the first 100 keys per type. Failure is recorded without failing the chain.
No record is deleted or hidden. Ops reads retain their authorization and audit.
Ops readers see each type's count. Keys require Cerbos `read` on the active
record type and `query` on every dataset returned by `recordDatasets` for
the entity recorded with that step, even when the current declaration changes.
The records service shares this decision with ops in one Cerbos batch.
The ops audit hook records the type and dataset decisions before returning keys.
An audit failure refuses the answer. The answer copies only counts, authorized
keys, not-checked reasons and refusal codes. A last-passed read audits the resolved run id.
The no-Cerbos maintenance decision stops being right when the step returns
more than keys, or its output reaches readers beyond ops.

Unpublished types are recorded as `not_checked: publish is off`.
This stops being right when unpublished types need orphan checks; then the
chain loads their keys alone.

Number fields declare a scale from 0 to 9. The database refuses values that
exceed that scale or decimal(38, scale), before a record is saved. The load
checks that invariant with a named error, including under optimized Python,
and declares the same column scale without rounding.
This stops being right when a supported warehouse can preserve a wider scale;
then the declaration, database constraint and destination change together.

The published customer-note type and its dependent models live in the shared
`stack/testkit/fixtures/customer_notes` fixture. Only the main and sample
end-to-end groups install it into their disposable example before building.
Template installation and sample loading create no published record type or
raw_records load step. The template's order notes, product notes and follow-ups
remain unpublished. Every module in those two groups shares two seeded records
before its one cached chain runs. Other groups install no publishing fixture
and seed no records. This keeps the shipped example removable without deleting
project-owned declarations that depend on template dimensions.

Deploy checks the proposed fields against each published type's current shown
records through the same database validator before updating the declaration.
It refuses with `records.declaration_narrowed`, the type, field, count and one
record id. The transaction preserves every old declaration on refusal.
Deploy locks the type rows for update; record validation holds a key-share
lock through the write transaction, so writes cannot invalidate that check.

## Owner assignment and titles on metric screens

The owners response includes `can_assign`, decided through the same Cerbos
`metric/assign_owner` call as the owner write. It reveals only the caller's
own right. The picker appears when that right is allowed; the write checks
it again. Access remains admin-only, and its response includes each title.
Admins can select a person from the people list. A lead who may assign
the metric can enter the owner's email directly. Both use the existing owner
endpoint and confirmation.

Stops being right when team leads need their own directory; give that
read its own scoped service and authorization before widening Access.

## Name the questions a metric cannot answer

The fixed metric card shows what a number cannot answer under Watch out, with
how it is misread, and the metrics that can answer it under "Looking for another
number?". Both are description sections, with the same checked links and Markdown
rules as the others. This stops being right if exclusions become structured query
rules rather than guidance for a reader.


## Statement labels preserve entity keys

A statement can name a display dimension with `label`, for example
`fct_orders_base__orders.order_number`. The entity URL and its parameter keep
the declared stable key. The compiler requires the label to belong to that
entity's model and records its dataset. If that model belongs to several
datasets, the statement declares `dataset` explicitly. The block queries the label through
the ordinary API with the page's filters and entity key; a missing result
falls back to that key, and multiple labels refuse the statement. Custom
statement drawing uses the same data reader. Without a label the statement
prints the key, so existing pages keep their meaning.

The picker of an entity page names its entities from the same `label`: the
statement's, else a table's (`entity_label` in
`apps/cli/src/metrics_book/project/pages.py`). A page-level key would say it a
second time and could disagree. The picker's query is the reader's own, and it
runs when the list opens. The page itself keeps showing the key until this tab
has read the name, so no page waits for one. The last entity is kept in the
browser beside the shared filters, for the same person and forgotten with
them, and is checked with one query before it opens.

This stops being right when an entity's display name spans multiple fields;
declare a semantic display dimension rather than concatenate client-side.

## Reconcile delivery after removing the final feature

The API reconciles at startup and every ten seconds, including deployments
with no connection actions or external notification channels. Each pass
terminalizes at most 100 actions and 100 notification deliveries. Removed or
changed action bindings fail as `connection_changed`; disabled channels fail
as `channel_disabled`. Expired pending grants and abandoned sends older than
one minute fail without retries. Fresh sends finish with their existing grant.

The migrator atomically deploys record declarations and one narrowly scoped
`delivery_configuration` row. Its project name and digest pin the allowed
action bindings and channels. Only the migrator writes it. An old API digest
or another project name makes reconciliation a no-op. This does not replace
the catalog or authorize sending. A project rename is refused; a person must
stop the old API and jobs, verify the database belongs to that project, and
explicitly migrate the stored project name before deploying the renamed
project. Restores retain this identity and separately invalidate uncertain
outbound work through the restore procedure.

This stops being right if several projects share one application database or
sending is allowed to outlive the current bounded child lifetime.

## Profit and loss

`profit_and_loss` is a core block: governed metrics as lines, top to bottom,
each added or taken off (`sign`), with subtotals (`total`), one `base` line
every share is a share of, and labelled groups nested at most three deep. It
draws a month or week column for each step of the page's period, the period's
total, its share of the base and its change on the page's comparison. A line
taken off shows as a negative amount, so every column adds down to the bottom
line, and a change is judged by what it does to the bottom line: costs rising
are worse.

The statement adds nothing of its own to the numbers. Every line is a metric
the semantic layer already governs, read through the API query service with
the page's filters and row rules, like any other block. A group with no
metric of its own is the sum of its lines, added in the browser and the
Markdown from values the reader may already see. `mb check` proves the
footing before deploy: a group or a subtotal that names a metric must equal
its lines under `metric_tree.yml`'s sum edges, expanded to signed leaf
metrics on both sides, or the page is refused with
`pages.statement_does_not_add_up`. A statement that does not add up never
reaches a reader.

One module, `packages/charts/src/profit-and-loss.ts`, reads a block's lines
and names its parts, so the browser, the API's page read and the page's
Markdown (what MCP `get_page` and exports read) ask the same questions. Each
line's total is a scalar the planner merges with the other scalars of its
dataset; the columns are one query per dataset and date field. A 40-line
statement over two datasets is therefore a handful of queries, and
`page_plan.py` counts them against the page's query limit like the rest.

A rate on a statement (`ratio: true`) is a governed rate metric, such as
`gross_margin_rate`, never a division the page works out: the semantic layer
already says how the rate rolls up, so each month's rate is the warehouse's,
not an average of shown cells. A rate and a section band add to nothing, so
the footing proof skips them and they stand only at the top level.

This stops being right when a statement needs lines that are not metrics,
such as a manual adjustment or a budget line; those belong in the semantic
layer as metrics first, not in the page file.

## A Total of the shown rows

A table's `totals` takes `rows` beside `true`. `totals: true` is each metric
over everything the page's filters select, which is right when the rows are
everything the filters select and wrong when the table's main dataset keeps
fewer of them: a table of the partners that signed this month would total the
visits of every partner. `totals: rows` is each metric over the rows the table
shows. It is a new value, not a new default, so no existing page changes its
numbers and no project needs a migration.

The total is worked out again, never added up in the browser: each dataset
that answers a metric column is asked for its metrics over the period with one
page filter more, the row key `is` one of the shown rows' keys. A rate or a
distinct count over the rows is therefore the warehouse's. A share of the
grand total (`percent_of_total`) is not useful there: its whole is narrowed to
the same rows, so its total reads 100%, whatever the rows' own shares add up
to. The
filter is the page's structured `input`, the same kind as a filter bar value
or an entity page's parameter, so the query goes through the query service as
every other: Cerbos decides it, row rules and masking apply, and the audit
records it. The keys are data, never AQL text.

The keys are known only once the rows are read, so the page read plans no part
of it. The browser sends the total's queries after its rows, through
`/api/v1/query`, and the Markdown export (MCP `get_page`, PDF and PowerPoint)
reads the table's rows whole and does the same. The page plan and `mb check`'s
query count leave it out, since the read's limit of 40 is about the read.

A filter holds at most 1,000 values, so a Total of the shown rows covers at
most 1,000 rows, whose keys hold at most 64 KiB together: they become literals
of the compiled SQL, and its row and masking proofs read at most 120,000
bytes. Past that, the table shows no Total row and says to narrow
the period or a filter; a public demo table, cut at 2,000 rows, has none. A
row without a key cannot be named by the filter, and a key masked for the
reader, a date or a time is not the value a filter compares with, so each also
leaves the total out with a reason rather than show a number over other rows.
A total the query service refuses leaves the rows standing and gives the
refusal's words; a limit, an outage or a failed audit fails the table, so the
reader tries again and no passing failure is kept as its answer. Search narrows
rows in the browser and does not change the total, which is headed with the
rows it covers (`Total of 16 rows`) on the screen, in the CSV and in
Markdown. Segments are refused with it, as with `totals: true`.

The compiled SQL holds the shown keys, and `query_execution` keeps it for 30
days. When a key carries a policy tag the caller sees in the clear, an
operations reader who sees that tag masked must not read it there. So the
query report and a query's plan withhold the SQL of every query whose caller
saw in the clear a tag that reader sees masked
(`apps/api/src/services/clear-evidence.ts`), from the tags in the query's own
audit rows.

This stops being right if tables routinely show more than 1,000 rows that
need a total, or if anfra lets a query name the rows another query returned;
then the read should plan the total as a dependent part on the server.

## A page explains itself in hints

A reader comes to a dashboard for its numbers, so the text that explains them
waits behind a (?) beside the title (`hint:` on the page, a section or a block)
instead of standing between the blocks. The same words serve an agent, which
cannot open anything: the page read carries each hint, and Markdown and MCP
print it as a quote under what it explains.

PDF, PowerPoint, previews and Present draw neither the (?) nor the text. A (?)
nobody can open is noise, and a list of footnotes would bring back the
paragraphs the page was freed of.

A `prose` text may also link a page, as `[words](/pages/<path>)`; a hint may not.
The API takes the link out for a reader who may not open the page and leaves the
words, since a question is worth reading without its answer. It finds the link by
that one spelling, which `mb check` enforces, so it needs no Markdown parser and
the page catalog no list. Stops being right when a second spelling is wanted.

A hint takes links to metrics as `prose` does, and a link names a metric. The
page catalog resolves those links at build (`hint_metrics`), and the API leaves
out a hint whose linked metric belongs to a dataset the reader may not describe.
It leaves out the hint alone: a `prose` block is dropped whole because it is the
text, while a hint's block shows numbers the reader may see. The list itself is
never sent. A link in a hint counts in every spelling and wherever it stands, in
code too. A metric written as plain words is not a link, and
review of the page file is what keeps such words fit for everyone who reads it.

The limit is 400 characters, about three sentences. The address of a link to a metric
does not count, since no reader sees it. Longer text is a guide or a
metric's definition. `pages.prose_blocks: guides_only` is off by default because
existing pages use `prose` freely and a project chooses its own house style.

This stops being right if readers print pages as their main way of reading them,
or if an export can carry notes of its own, such as a slide's speaker notes.

## A name on a page says what it means

A reader who points at a metric's or a dimension's name sees its governed name
and one sentence (`apps/web/src/shell/explained.tsx`). The sentence is the
catalog's, so a page never writes it again.

- The page answer carries the sentences in `descriptions`, at most 64 metrics
  and 64 dimensions, so pointing reads nothing. They follow the catalog's own
  visibility and redaction for this reader and name that reader in `viewer`; a
  name the reader may not see is left out as one that does not exist is.
- A metric's own page gets the same for the fields it may be split by
  (`split_by_descriptions`). The goals page and the guide blocks use the
  catalog list the app already holds.
- A link to a term or a field in any text, such as a metric's description or a
  guide, says the first sentence of its definition the same way
  (`apps/web/src/catalog/terms/term-name.tsx`), from the catalog list this
  reader has. Not inside an open (?): one box is open at a time, so the second
  would close the text it stands in.
- In a heading that sorts or a link, the click stays the control's. A name with
  nothing else to do is a button of its own.
- Nothing marks a name until the pointer is on it, then its colour changes: a
  line under every heading of a page is noise. A brand may still ask for a line
  under its tiles' names (`components.kpi_tiles.label`).
- Opened by pointing, the text closes the moment the pointer leaves the name
  and lets the pointer through, since it covers a table's first rows. A click,
  a key or a held finger keeps it open.
- A chart's legend is a drawing, so its names explain nothing.

Stops being right when a page needs more than one sentence about a name: then
it links to the metric's page instead.

## A number withheld from the reader

A policy tag with `aggregates: deny` refuses every aggregate over its column
for a reader who sees it masked, and the plan proof refuses the whole compiled
query that asks for one. A page read merges numbers into shared queries, and a
table is one query, so one such metric used to take a row of tiles or a whole
table with it.

The page read therefore decides first which metrics are withheld
(`withheldMetric` in `apps/api/src/services/query-masking.ts`), from the
catalog's tags and the same Cerbos decision its queries use, and asks for none
of them. Only `aggregates: deny` and `mask: deny` withhold: under `count_only`
some aggregates still pass, so those queries run as before. Each block shows
what is left:

- A tile, a trend's tab, a notice, a guide figure or a statement line is refused
  alone, with `withheld: true` on its line. A statement's group that would sum a
  withheld line shows no value, because the rest is not its sum.
- A table leaves the column out of every query, its Total included, and
  `table_layout.withheld` names it. The screen keeps the column with empty,
  marked cells, and the CSV keeps it empty. Its rows still come from the same
  dataset, and each dataset keeps the period of its first metric, withheld or
  not, so every reader's rows and columns cover the same days.
- A pivot opens on its first metric that is not withheld and leaves the others
  out of its picker.

The withheld metrics of a dataset write one audit row per tag on the read's
request, as a query refused for its masking does. A dataset the reader may not
query withholds nothing: its queries are refused and audited as before.

The proof did not change and stays the only guard. When the catalog or Cerbos
cannot answer, nothing is withheld and the query is decided as it always was, so
a mistake here hides a number or brings back the refusal of the whole block. It
never shows one.

Queries outside the read are as before: a metric picked in the browser, a map, a
tile's breakdown and a table the read leaves to the browser refuse as one
query. A map over streets then drops that metric from its picker and filters and
shows the next one the reader may see. A block a script draws still fails when one of its metrics is withheld:
its script knows nothing of a missing number and would draw the rest as the
whole. A table drawn by a script that listens is the exception: it keeps its frame (below), which
names each withheld column beside the drawing, so a reader never takes the
rest for the whole, and its script reads the column's name in `withheld`. The
Markdown export (`get_page`) sends each block's own queries and leaves a refused
block out, as before.

This stops being right if the proof learns to drop one output of a query
instead of refusing it; then the read needs no decision of its own.

## A report says what it is for, in its own file

A page file may hold `about:`: one row per question, each with the decision the
answer helps with and the action that follows. The sections come from the `page`
template in `conventions.yml`, the same mechanism the other types use, so a
project adds the questions its own meetings need or turns a core one off.

- **In the page file, beside its blocks.** Whoever changes the page sees what it
  is for, and the reason goes through the same review. The alternative, a screen
  in the app, would let the two drift apart.
- **Rows, not three fixed keys.** A page often answers two or three questions,
  each with a decision of its own. Past four the page does too much, and
  `mb check` refuses a fifth.
- **A missing answer warns, and lowers the score.** A refusal would fail every
  existing project on upgrade. A project that wants it stricter sets
  `required: true`. `mb page add` does refuse, since a new page has no such past.
- **Access follows the page.** The answers are readable by whoever may open the
  page, and a sub page needs its parent too. A page's score, its gaps and its
  rank are read through the same decision (`pageResourcesOf`).
- **Guides are exempt, and a sub page takes its parent's** unless it has its own.
- **On screen the answers sit behind the (?) at the title.** A reader who knows
  the report never scrolls past them, and a new one finds them where a hint
  already is. There is one control: with answers it opens a side sheet that holds
  the page's hint too, without them it is the hint.
- **Search reads the page catalog, not the catalog graph.** A page's access is
  its own Cerbos decision, which a catalog node cannot carry. The search asks
  Cerbos for the caller's pages first and ranks only those, in Postgres for its
  English word stems. The answers are matched by words, never by meaning, so no
  report text goes to an embedding provider.

This stops being right if reports are built by people who never touch a page
file; then the answers need an editor in the app.

## Search finds the chart, not only the page

The design is `docs/specs/2026-12-23-questions-on-blocks.md`. Search returns
the kind `block`, one chart or table that a page shows.

- **A block counts with one asked word.** A page needs half of them, but in a
  trial of 30 questions the right block often shared only one. So blocks are
  ranked without that rule and cut by `limit`.
- **A rare word counts for more.** "Sales" stands on half the sample shop's
  blocks and says little. A word weighs by how few of the reader's blocks hold
  it, and by where: the block's title and its section's, then its questions,
  then the names of its metrics, fields and values, then the page's title.
- **Ranked over the reader's own blocks.** The api takes the pages Cerbos lets
  them open, their view of each, and hands Postgres those blocks alone, so a
  hidden one changes no rank and no count. Nothing is stored or indexed.
- **The declaration and the definitions only.** No drawing, script or template
  setting is read, so how a block is drawn never changes what finds it.
- **A trimmed block loses its title and questions** everywhere: the page, search
  and `get_page`. The author wrote them for the whole block, and nothing can
  tell which line is about the part that is gone.
- **Words only.** Block text goes to no embedding provider, as page text does
  not. Ask AI, when a project turns it on, sends page titles, block titles and
  block questions to that project's model provider, and only when a person
  presses its button. A page's own `about` rows are not sent.

This stops being right when a project has so many blocks that reading their
words on each search is too slow; then they need an index of their own.

## A block says what it answers, in the page file

A data block takes the page's `about:` rows and the `title` that only tiles had
(`docs/specs/2026-12-23-questions-on-blocks.md`, D1 to D3 and D10). What is
asked of a block is the sixth documentation type, `documentation.block`.

- **Only the question is asked.** `decision` and `action` are part of the
  format, allowed and not asked. A block's rows are ways to ask one thing, so a
  section is answered by any one of them, not by each row as on a page.
- **Missing words warn.** Every project that exists has none, so a refusal would
  fail each of them on upgrade, and the format keeps its version.
- **A kind, never a drawing.** `applies_to: block:table` holds for every drawing
  of a table.
- **One check per page in `mb quality --local`,** the share of its blocks with
  every asked section, weighed like one of the page's sections. A sub page is
  scored there on its blocks also without rows of its own.
- **The served score counts no blocks.** The api shows a page's score to everyone
  who may open the page, and a viewer may get fewer of its blocks than the file
  holds. A count, a gap or a smaller score would tell them of a block they may not
  see, and so would withholding the score from them alone. `mb check` and
  `mb quality --local` read the files, so their reader has them already.
- **A guide is asked nothing:** no missing, title or repeated-question warning.

This stops being right when projects need a different weight for blocks than
for a page's own sections.

A question may carry `opens: {split}`, the one press a table needs (T4). Only a
split is named: a period is the reader's to pick, and no other choice of a
block has been asked for. It lives inside `about:`, so every rule for a block's
words covers it and a saved block keeps its key.

`mb check` warns where a block's questions stayed and what it shows did not
(T6). A block has no name, so its questions find it again in the files that
differ from the change base. What it shows is what a saved block's key is made
of, with a table's rows and a map's points, computed from the page file. It is a
warning: a question can still be true after the change.

`mb quality --questions` asks each question of the project's own search (T7).
It asks only `mb dev` on this machine. A deployed stack's `search_miss` is where
we learn what people look for in vain, which the project's own lines must not
enter, its search limit is its readers', and the useful moment is before the pull
request. It refuses where the sign-in is not served every question, since a block
the reader does not get would read as one search cannot find. It is a flag, not
part of every `mb quality`, since it makes one search per question. Its result is
printed, never stored or served. This stops being right if a project has to test
lines only a deployed stack can answer, such as ones that need its embeddings.

## A reader chooses a chart's step

A trend opens on the step its author set, and a menu beside Chart and Table
draws it by day, week, month, quarter or year. The spec's "Settled by
inspection" list is unchanged: `grain` in the page file still names day, week
or month, the steps an author opens a page on.

- **One menu per chart, not one on the filter bar.** A page holds trends over
  30 days and over 13 months, and no one step suits both.
- **A step is offered where it gives 3 to 120 points.** Fewer is no line, and
  more is a line nobody reads a point on. The author's own step always stays,
  so a chart never loses the picture it was made for.
- **A chart never opens on one or two points if it can help it.** Seven days by
  month is a single point on an empty chart. Where the page's period gives the
  author's step fewer than three, the chart opens on the finest step it offers
  that gives three or more, and compares as a chart of that step does. The
  author's step stays in the menu. A `window`, `grain_switch: false` and a
  `draw` script keep the author's step, since each was made for it, and so does
  a period no step gives three points, such as yesterday.
- **A chart with a `window` keeps its stretch of time.** Thirteen months by
  week is the same thirteen months, from the start of the week that holds the
  first day. Reading thirteen weeks instead would answer another question.
- **The comparison stays the one the chart had.** One drawn by month compares
  with last year at every step, and month, quarter and year always do. One
  thing moves: a chart of days without a `window`, drawn by week, compares with
  whole weeks earlier. The page's own comparison may start on another weekday,
  and then a week of three days would stand against one of seven.
- **`grain` in `metric_values.yml` is the finest step a metric offers.** Until
  now it only said by what step a metric opens on its own page. One setting
  serves both, since a metric that means nothing by day means nothing by day on
  a page either. An existing project sees it at once: a metric it set to `month`
  offers no day or week on its pages, whether the metric, its dataset or the
  file's `defaults` says so. `mb build` writes
  the coarsest of a trend's metrics into the page catalog as `finest_grain`, so
  the browser, the api and the PDF renderer offer the same steps without
  reading the metric, also where a reader may not see its description.
- **The choice is an address key that names the chart by its first metric,**
  `trend.net_sales.grain=week`. A place on the page would not do: once an author
  adds or moves a section, a saved view would switch another chart. Charts that
  share a first metric are numbered in page order, the second
  `trend.net_sales.2.grain`, so only those can still trade names when one is
  added or moved above the other. Filters already travel from the address into saved
  views, reads and exports, so the step does too, with no field of its own in
  any contract. A link to another page leaves it behind, since it names a chart
  of this one.
- **A PDF's renderer gets the key by the name it gives the chart.** It sees only
  the export's own datasets. Where two charts share a first metric and the
  first is left out of the file, the second loses its number
  (`renderedTrendGrains`).
- **An export and a plan refuse a step the chart does not offer, and a name no
  chart has; a page falls back to the author's step.** An agent asked for that very step and would take the
  other for it. A reader's old link should still open after the period or the
  page changed.
- **A choice reads its own chart alone.** The page's read holds the steps that
  stood when it started, so a shared link costs one read, and a later choice
  reads that block through the same route as a block in a person's space.

This stops being right if pages get trends of hours, or of a fiscal calendar:
then a step needs more than a name.

## A stored value is named where it is drawn, never before

**A code such as `gift_card` reads "Gift Card", and true reads "Yes", in the last step of every screen,
export and message, through one helper, `valueName` in `packages/charts`;
everything before it holds the stored value.** A pivot's columns, a breakdown's
parts and a map's categories are also what their cells are looked up, sorted and
coloured by, and an address or a filter must find the rows. `value_names` in
`semantic/metric_values.yml` names a value the rule gets wrong. The names travel
with the shell and the page, per reader: only for a field some dataset without
row rules holds and the reader may query, as `value_order` does, and never for a
field with a policy tag (`mb check`). A primary key's value that holds a digit,
also in a dimension with the key's own definition, and any value of a field named
as an id, stay as stored, because people copy them.

**The other words people use for a value stand beside its name**, as
`{name: Meta Ads, also_called: [Facebook]}`, once, and travel with the names
under the same rule. Search reads them, so "facebook" finds Meta. No screen,
export or message draws them. They are not a metric's "Also called", which
names the number, not a value of a field.

A figure limited by `where` says its filter behind the tile's (?), since a line
on the tile made every limited tile taller than the ones beside it. Paper and
exports have no (?), so there the tile keeps the line.

Alert messages are written by the runner, so the rule is also in
`metrics_book.project.value_names`; one file of cases,
`packages/charts/src/value-name-cases.json`, tests both.

Stops being right when a project needs names in more than one language, or more
of them than a page should carry.

## One block can fill the window

`layout: fill` at the top of a page file lets one data app, a `custom` block, or
one street map fill the window. The menu stays. One slim bar holds the title, the tabs, the
filters and the page's buttons, and the block takes everything under it, from
edge to edge. An app with a list, a search and profiles of its own is cramped as
a box on a page, where the page scrolls around the app's own scroll. The option
names the page's shape, not the block, so another kind of block that needs the
window can take the same one.

A street map that shows changes on a running period says under it which day they run to.
On such a page that takes one slim line at the foot of the window and the map takes the
rest, so the page still does not scroll.

- **Such a page holds one section with one block, and nothing else.**
  `pages.fill_layout` refuses a second section or block, a kind of block that is
  not drawn from edge to edge, `kind: guide`, a section title, a hint on the
  section or the block, and a `width` other than full. Each of those needs a
  place the window no longer has. A hint goes on the page. Only `custom` and
  `map` are allowed so far: a kind joins the list with the work that draws it at
  this size, and allowing one later breaks nothing.
- **A map needs `places`,** or a script of its own in `draw`. Places give it streets and a list over them with a
  search, filters and a CSV, so the page needs no table. The plain world map
  has its choices and its list beside it, and would leave the window empty.
- **`height` is the block's height where there is no window to fill:** a PDF, a
  PowerPoint, a preview, Present and a block added to a person's space. On the
  screen it counts for nothing. The exports are those of any page.
- **A family mixes freely.** Each page says its own layout, so a tab may open an
  app beside ordinary reports, and the tabs stand in the bar. An entity page's
  own switch stands beside its title, as on any page.
- **An HTML app takes this shape without saying so.** It is one file that lays
  out its whole screen, so there is nothing to choose between. Its bar holds the
  title and the alert button; the description, audience, owner, source file and
  metrics that stood above the frame open from the (?). The report's catalog
  entry keeps its own header and tabs: it is about the file, not the app.
- **The page does not scroll; the block does.** It is as tall as the space left,
  so a panel inside it gets that whole height, and it scrolls what is longer.
  Until a needed filter is chosen, its choices stand in the same space. Under
  20rem a block is of no use, so in a window too short for that and the bar, as
  at a high zoom, the page scrolls.
- **The subtitle opens from the (?) beside the title,** at every size. A
  sentence on the bar would cost the block a line.
- **The questions open in a sheet,** since nothing stands under the block. The
  address's `#questions` opens it, so a link to the questions works on both. On
  a phone the bar leaves out how many people read the page, and its buttons say
  what they do with icons.
- **There is no close button, and Escape closes only what is open in the page.**
  The page is an address people stay on, and it is always this size. The map's
  own Full screen button is another thing: it covers the menu and the browser,
  starts with a click and ends with Escape, so this does not reuse its code.
- **A `custom` block's frame, its sandbox and its messages are the same.** Only
  the size of the element around it changes, so nothing new crosses the bridge,
  and a script that should look different here says so in its own `settings`.

This stops being right when a page needs two apps side by side, or an app must
share the window with the stack's own blocks.

## The top of a page is short

A reader opens a page for its numbers. The title, the subtitle, the saved views,
the tabs and the filters once took a line each, and an entity page then spent a
table on one row. The first number of one product stood 557 px down the page at
1280 px wide; it now stands at 73.

- **A line shows only when it has something on it.** The saved views stand at the
  end of the filter bar, and only for a reader who has one. Save view shows once
  a filter is changed. A table offers its segments only when there are two.
- **The subtitle opens from the (?) beside the title.** The same box says what the
  page is for, and the subtitle is its first sentence. A PDF, a slide, Present
  and a preview have nothing to open, so there it keeps its line.
- **Dashboard filters stand above the title.** The period and comparison come
  first. A wide screen shows the comparison dates in the chip where the bar has
  room. Its menu gives the same dates on a phone. Family tabs follow the title. A block that fills
  the window keeps its compact toolbar.
- **From 1280 px the bar is one line, and it measures itself to stay one.** The
  chips have a box of their own and the buttons stand at the right. When they do
  not all fit, the bar gives up the least it can, in this order: the buttons'
  words, for icons; the buttons, for one "More actions" that opens them as a menu;
  the comparison's dates; the words "Period" and "Compare"; the period's dates.
  On the first day of a month, when "Month to date" shows the month before, the
  chip gives up its name there and keeps the dates.
  Who read the page, Save, the alert, Save view, Clear filters and the page's own
  actions are in the menu. Export and the freshness mark stay beside it. Every
  date and name left out is in the chip's hover text, its description or its
  list. Fixed widths were tried first and failed: with the sidebar open a 1280 px
  window has 948 px for the bar, and the room chips need depends on their words.
  So the bar reads its own height at a step (`bar-fit.ts`) and takes the first
  step with the fewest lines, before the page is painted. The same room gives the
  same bar, so nothing flickers between two. Three short values beside "+ Filter"
  fit at 1280 px; more, or long ones, wrap, and then it gives up only what saves a
  line. The page's name in a bar that sticks shows only in room that is left, so
  scrolling moves nothing. It measures again when the window, the sidebar, a chip
  or a button changes, never for a size a project's stylesheet gives the page.
  What it leaves out is not drawn, rather than hidden, so a chip that is there
  keeps its words (`filter-chips.css`). A layout that asks for words (`labels:
  words`) keeps its buttons. One that puts the bar in a row of boxes, has a middle
  group or lets it scroll keeps its own width.
- **An entity page is titled with the entity's name.** The page's name stands above
  it and leads to the page whose block links to this one, if the reader may open
  that page.
- **`header:` names the facts, and the stack draws them.** One status and up to six
  facts, so it stays a line and not a second page. It is a setting of the page and
  not a block: a block could stand anywhere, and the tabs would each repeat it. A
  tab shows the header of its page and has none of its own.
- **The dimensions are one query on one dataset,** with the entity's name in it where
  the dataset holds it. `mb check` finds the dataset, and refuses a field it does
  not hold. The query states neither a period nor the page's filters: an order's
  status is true on a day nothing was sold. A metric is read for the page's period
  and filters, as its tile is.
- **`image:` puts one small picture beside the name.** It is read on its own and last,
  so it slows no number, and its place is held from the start, so no line moves. It
  is drawn on a canvas: the app's rules still refuse a `data:` image. No picture,
  a masked one and a failed read all show the name's initials, on screen and in a
  file, and none of them is an error. On a phone it stands beside the page's name,
  so the entity's own name keeps its whole line.
- **A file says of the entity what the screen says.** Its page read answers the name,
  the status and the facts by the entity's key alone, as the export recorded that
  query (`docs/security/threat_model.md`, page exports), so an entity with no row in
  the period keeps them. Every other query carries the export's filters and periods.
  The file is titled with the key when none of its own datasets hold the name.
- **Access is the block's.** A reader who may not query the header's dataset gets
  no header, a metric of another dataset is left out alone, a metric withheld
  from them says so in its place, and a masked field shows masked. Markdown,
  `get_page` and exports read the same queries.
- **A `statement` is left out on the screen where the top already says it.** It
  stays where a project draws it with a script, and in a PDF, where it names the
  entity and its dates.

This stops being right when an entity needs more than one status, or a picture
of its own.

## A page with a statement leaves out its empty sections

Such a page is one report for many entities, and a section about something an
entity does not have read "Nothing to show" at full height. The page now shows
what the entity has, numbered without a gap, and names the rest in one line.

- **The rule needs no setting.** The `statement` block already says that the page
  is one entity's report. An ordinary dashboard keeps every section: its reader
  learns where things stand, and an empty list there can be the answer.
- **The screen and the PDF hear the same words from the blocks**
  (`apps/web/src/pages/empty-sections.ts`). A block says that it still reads or
  that it read nothing. A block that says neither is drawn, so a failure, a
  refusal, a withheld value and a new kind of block are all shown without a line
  of code.
- **A filter other than the dates keeps every section.** The section may hold
  something without the filter, and the reader needs the message that offers to
  clear it. The dates do not count: the line says "in this period". A filter the
  page needs does not count either, since it names what the page is about. A
  table that reads all dates stays, and so does a figure without a date, since
  the line would be untrue of them.
- **An empty block is one line on every page, never a box.** A box as large as a
  chart reads as something broken, and it pushed the figures under it off the
  screen. The line says "Nothing in this period" only where the page's period
  moves the block, and "Nothing to show" elsewhere. "Not available right now" is
  kept for a block that could not be read.
- **The PDF leaves out whatever has nothing to print**, under a filter and for a
  table of all dates too. Its reader has no filter to clear. A column of zeros
  that is left out on paper leaves a table with rows and nothing to print, and
  "No rows" would be false of it.
- **The page never shrinks under the reader.** On the first load a section shows
  once all above it have answered. The cost is that one slow section holds back
  those below it. After a change of dates the page changes once, when every
  block has answered.
- **A missing count beside another count is 0 there.** The row was counted, and
  none of that kind was found, so "No value" reads as a fault. Only `unit:count`
  with `rollup:sum` or `rollup:distinct` qualifies. A row with no count at all
  keeps its gaps, and so do amounts, rates and snapshots. A count that shows its
  change proves that its row was counted, but keeps its own rule for its own
  cell. A value withheld from the reader stays marked. A read that failed or was
  cut short refuses the table, so neither can read as 0.
- **The line tells nobody that something is hidden from them.** The API leaves a
  block, a column and a section of a closed dataset out of the page, so the
  browser cannot name them. A table with a withheld column shows that column
  marked, so its section stays.
- **Present, PowerPoint, Markdown and `get_page` keep every section for now.**
  Present and PowerPoint have a step or a slide for each, and an agent that reads
  a page needs to know that a section was read and held nothing. Markdown,
  `get_page` and the CSV also keep the missing count as the query returned it.
- **A drawn table that listens follows the same rules.** Its script gets the 0,
  and its section is left out when it has no rows. A script that does not listen
  has its own words for both, so its rows and totals are unchanged and its
  section stays.

This stops being right when a statement needs a section that says it is empty,
or when a count is null because its source is unknown: a count tag cannot tell
that null from none.

## A table's rows may be a choice, and its columns may show their change

One table lists the dimensions it can be read by, and buttons switch between
them, so "by channel", "by country" and "by customer type" are one block and not
three pages of the same columns.

- **`rows` takes a name or a list; there is no new block.** The columns, the
  total, the sort, the search and the CSV are the table's own. The buttons are
  the kit's segmented control, where the segments of a plain table stand.
- **The choice is an address key that names the table by its first split,**
  `table.orders.country.by=orders.campaign`, for the reasons a trend's step is
  one (`trend.net_sales.grain`). It travels with the filters into reads, saved
  views, exports and `get_page`, with no field of its own in any contract. A
  link to another page leaves it behind. The API keeps the key when an earlier
  block disappears. If the first split is private, the visible key uses the
  table's position.
- **Only the chosen split is read.** The other buttons cost nothing until they
  are pressed, and the plan of `mb pages plan` counts one split. An export
  grants its renderer query access to the datasets its visible blocks read.
- **On the screen an unknown split opens the first; a plan, an export and
  `get_page` refuse it** with `pages.split_not_offered`. An old link still shows
  a table, and an agent is told what it may ask for.
- **The compiled table holds the first split as a plain table** and the list
  beside it, so what reads a table's rows without knowing of splits reads the
  one it opens on.
- **A change is the same query over the comparison period,** one per dataset
  that has one, never a number worked out in the warehouse. So row rules, masks
  and the audit apply to it as to any read. A rate is compared in points, since
  a percent of a percent misleads.
- **A group that fell to nothing keeps its row.** The comparison's rows that the
  period lacks join the table: 0 for a metric that counts or adds up, empty for
  a rate. A reported null stays unknown. The public demo counts groups from
  both periods together towards its 2,000-row limit. If the comparison reaches
  its limit, it still contributes the groups it returned when the current
  period is complete. A key missing from a clipped period remains unknown.
- The checker follows a grouped metric's AQL operands and active many-to-one
  and one-to-one joins to its grouping model. It refuses a split where a fact
  cannot reach that model or the definition changes grouping in a way the
  checker cannot establish. For calendar snapshots it checks the date and the
  fact supplying the value. Each row filter must use dimensions reachable from
  the operand it filters. A maximum inside a filter must have a proven date source.
  A daily total over date intervals must list days
  through the measured fact after its declared date-join switches are applied.
  Matching rows across answers requires the same
  unmasked or consistently hashed key in each answer.
- **The proof is that each group's number is the metric narrowed to that
  group.** It holds when every fact row belongs to one value of the row field at
  most, so no group shares or repeats a row. Three forms are read on that
  argument, and a refusal's `value` names the function, token or join that
  stopped it:
  - A value under `| with_relationships(...)`, also inside a wrapper such as
    `coalesce(..., 0)`, is read on the joins its pins leave. anfra works out
    that value alone with the pins and applies the wrapper to each group
    afterwards. A pin that is not one declared join, that switches on anything
    but one column equal to one column, or that sits inside another pin is
    refused. So is a pin that switches off the join towards the row field:
    every group would then repeat the total. A latest date under a pin is read
    only in the two forms below. Two limits come from how anfra reads a pipe,
    both measured against the pinned anfra. A pipe applies to everything before
    it up to the bracket or comma: `a + b | with_relationships(...)` pins `a`
    too, so a pinned value must stand alone between brackets or commas. And
    anfra works out values of one fact on different joins apart only when the
    table is grouped by another model's field. Grouped by a field of the fact's
    own model it reads the values of one expression in one query on the first
    value's joins, so a metric whose expression reads one fact on two sets of
    joins is refused for those rows. A balance on the fact's latest date
    (`<measure> | where(<date> == max(<date>)) | with_relationships(...)`) and
    a daily total (`unique(<day>) | ... | sum(...) | with_relationships(...)`)
    are not such values: anfra works each out in a query of its own. Beside a
    value read on the dataset's joins, and beside each other, every group
    equals its narrowed answer, also grouped by the fact's own field, so those
    stay accepted as before. Beside a value under a pin of its own they are not
    measured and are refused for those rows.
  - A balance on a calendar's first or last day passing the calendar's own row
    filter, `<date> == (max(<calendar> | filter(...), <date>) |
    keep_grains(<calendar>))`. `keep_grains` drops every grouping and filter on
    another model from the day, so every group reads one day and reads the same
    day when asked for alone. A period on the calendar's date stays and moves
    the day. Without `keep_grains` a filter that reaches the calendar gives each
    group its own last day, so that form stays refused. A split by a field of
    the calendar keeps that grain on the day and is refused too, although its
    groups agree with their own narrowed answers: a table whose rows read
    different days is not one balance.
  - A `change` on such a balance is the balance on the comparison period's last
    such day. The comparison query is the same grouped query over the
    comparison range, so the proof carries over when the period narrows the
    calendar: the metric's date must be a date of that calendar
    (`pages.table_change`).
  - A row field written as `@sql` may hold its own `#SOURCE` columns, text and
    number literals, comparisons, arithmetic, `and`, `or`, `not`, `is`, `in`,
    `between`, `coalesce` and `case when then else end`, and no other token. No
    expression built from those can name another table, a subquery, a window,
    an aggregate or a function whose answer changes between calls, so the field
    is a function of its row, like a stored column. A quoted identifier, `::`,
    a backslash in a literal and any other function are refused.
  The api and the web have no second copy of this proof. The page read refuses
  a split or change table only when an answer carries `breakdown_not_applied`,
  and those warnings are not worked out for `with_relationships` or
  `keep_grains`, so `mb check` is the guard for these forms.
- **`change_min` is a floor on the comparison's number, not on the change.** A
  floor of 100 leaves the percentage empty for a comparison value of −200.
  Number differences and changes in percentage points keep their values.

This stops being right when the semantic layer answers a metric and its change
in one query.

## A table's row opens into one finer level

`breakdown: model.field` on a table, or on one of its splits, lets a reader open
"Footwear" and see its sub categories with the same columns.

- **The kind is proved, never declared.** `mb check` works out whether each row
  has one value of the finer dimension (`one`) or may have several (`several`),
  and `mb build` writes it beside the key. A page file that could say "these add
  up" would one day say it wrongly.
- **Over a one-to-many join, what anfra answers wrongly is refused.** Each shape
  was measured on the pinned anfra. A join written `'one_way'` repeats the row's
  number in every part, for one, and a date the finer dimension shares with the
  metric hides the parts dated outside the page's period. The full list is in
  `test_table_breakdown_kinds_against_anfra.py`.
- **One read on the first opened row, for every row at once.** A closed table
  costs nothing, a reader cannot cause a query per click, and no row's value is
  sent to the server. It is an ordinary query, so masks, row rules, the page's
  filters and the audit apply to it as to any read.
- **The row keeps the metric's own number.** Parts of a `rollup:sum` metric are
  added up and compared with it, and a difference is said with both numbers. The
  rows are read again first: a publish between the page's read and the opened
  row would look the same. After one, nothing is said and the page asks whether
  its answers still hold. The anonymous demo is told no version, so its rows
  follow at their next read. Parts that overlap are said to overlap and never
  added, and a metric without a `rollup:` tag is said to be unchecked.
- **An open row shows 50 parts and says how many more,** and all of them are in
  the sum.
- **A read that reaches its row limit shows no parts.** Which rows it holds whole
  cannot be told.
- **Open rows stand in the address by their key,** as a filter's values do, so a
  link shows what its sender saw. Past 1,800 characters the row opened first
  closes, since the api refuses an address over 2,048. A key masked for the
  reader is in the address as masked.
- **Two rows with one key show no parts.** A `label` with several values per key
  makes such rows, and every part would land under both.
- **The metric's own rows join one way where a row has several values.** Over a
  two-way join anfra let the page's filter on a tag drop its period: 4 sales
  shown where 3 were in it.
- **One level.** A third is a page of its own behind `link`.
- **A file shows what its reader had open and says what it leaves out.** Nobody
  can open a row in a PDF, so a closed row without a word would read as a row
  without parts. A key that names no table that opens is refused rather than
  ignored, as for a split: the caller would take the closed rows for open ones.
- **A refused part read stands under its row in a file too.** The rest of the
  page is right, so the export goes on. Only a refusal of access to the parts
  counts: a mask, a locked column or a row rule. A limit, an outage or an ended
  sign-in still fails the export, since the file would then be unfinished.
- **A PDF or PowerPoint with more open rows than its address holds is refused
  when it is asked for** (`pages.filters_too_long`). The renderer opens the page
  at an address of at most 2,048 characters, so the export would otherwise be
  queued, fail and give no reason. Markdown has no such limit.
- **The CSV with parts is written by the browser,** from the rows and parts it
  already holds. `level` says what each line is, since a CSV has no place for a
  sentence. Only a metric that adds up may be summed over `part` lines: a
  distinct count or a rate may not, even where each row has one value. With
  every row closed the server's file is unchanged.

This stops being right when a query's answer names the publish it read. The
table can then compare the two without reading its rows again.

## A reader without one of a table's datasets keeps the rest of it

A table of several datasets used to go as a whole when the reader might not open
one of them. Now its columns from that dataset go, and the table stays, so one
table serves the people who may see the cost and the people who may not. The
alternative is a second page without the column, which the two then drift apart
on. The api cuts the columns out of the page before anything else reads it
(`tableInView`), so the answer, the plan, the CSV, an export and `get_page` hold
no name, no empty column and no sort by it. The dataset that decides the rows is
the table itself: without it the block goes, as before. A split whose own
dataset is closed has no button.

A metric a policy tag withholds is another case and stays as it was: its column
shows, empty and marked, because the reader may open the dataset.

This stops being right if a column's absence itself must be explained to the
reader.

## A trend writes a note through the declared action, as the screen's own button

A reader used to need the CLI or a script to explain a dip. A `trend` block now shows Add note to a reader whose page answer offers an action that targets the `annotation` record type, and Edit and Hide beside the notes that reader wrote. The button sends the request `mb actions run` sends, to the same route. Cerbos decides it, the transactional audit records it and Postgres refuses what the record type forbids, so the screen adds no write path and holds no second rule. The page answer already limits `actions` to those the reader may run, so the screen's only question is whether one exists. A note's `narrow` comes from the page's filters: one chosen value of a dimension the type narrows by, which the reader may untick. The alternative, a project script with `mb.action`, stays for a page that wants its own form.

This stops being right if a record type's `edit` rule must show on the screen before a write: the page answer does not carry it, so Edit and Hide show on the reader's own notes and the database refuses the rest.

Edit and Hide key on the note's latest version author, the only author the records answer carries. Postgres checks the creator (`created_by`) for `edit: own`, so a note another person last changed can lose its controls for its creator, and a person who last changed another's note sees them: the database refuses the write. This stops being right when the records answer carries the creator.

## A change ends on the last complete day

Decided 23 December 2026. A running period ends today, and so did the range it
compares with. Four hours of today stood against a whole day a year ago, and every
running number looked worse than it was. Home and Goals had rules of their own, so
one metric could show three changes on one morning.

The number keeps today: a reader who asks for this month expects today's orders in it.
The change compares complete days only, and says to which day ("to 22 Dec"). So a page
reads three values where it read two: the period (`range`), its complete days (`whole`)
and the same days before (`comparison`). `periodRanges` in
`packages/charts/src/page-filters.ts` is the one rule, and
`apps/api/src/services/data-days.ts` the one place that works out the day. The browser
never reads its own clock for it: the page's answer carries `days`, and the screen, the
page read, exports, previews, Markdown, `get_page`, Home, Goals and the queries compiled
ahead all use them.

We first built the other way, with the number itself ending yesterday. It needs no third
value, but the newest day then shows nowhere, and a tile disagrees with a list of
today's orders beside it.

- **The third value costs a query only where periods never shared one.** Tiles and
  statement lines of one dataset and date field share a query over all their periods. A
  table and a map read each period in a query of its own, and so does any number under a
  row rule: each sends one more. We tried one query for a table's comparison and complete
  days. A measure limited to its own days no longer says which metric it is, so a reader
  with a masked column in the table lost the changes, the compiled query could not be
  kept, and a row that only one period has counted as a row of both.
  `whole` is absent where the change is of the shown number itself.
- **A tile and its chart agree.** A trend draws today as its last point, marked as
  unfinished, so its points add up to the tile. The comparison line stops at the last
  complete day, and an unfinished step shows no change.
- **Guides, a metric's page, Home and Goals show complete days only.** They read fixed
  windows such as the last 90 days, where today adds nothing.
- **Which day.** A day is complete for a metric once every raw table behind it was
  read after that day ended in `brand.time_zone`. `read_at`, which the catalog job
  records per table, is the start of the newest load that passed and in which the
  table's source answered, with new rows or without. The start counts, since a source
  read across midnight was asked before the day ended. A load at noon therefore
  completes yesterday and never today.
- **What does not count.** A frozen table, and a table without a read on record. A
  metric with neither goes by when the served dbt build started.
- **One late source holds back its own changes only.** `days.through` is the day most
  metrics share and `days.late` names those behind it. A tile and a listed figure have
  their own day. A table, a trend, a waterfall, a map, an equation, a bridge and a
  drivers block have one day for all their changes, the slowest one's, so their parts
  add up. Only the change stops there: the numbers of every block cover the same period,
  except beside a plan (the next decision).
- **The reader's rights play no part.** The day follows every source, also one the
  reader may not see, so two readers never get different numbers. Only the date
  leaves, and only for metrics of datasets they may see (`threat_model.md`).
- **No complete day yet.** `today` shows the day so far and compares nothing. The filter
  bar says so beside its dates. Below 1280 px it has no room for them, so one line under
  the page's title says it.
- **A period to date with no complete day is the one before it** (1 January 2027). On the
  1st, Month to date covered today alone: balances read 0, rates had no value, and a page
  that opens on it looked broken to every reader until the next load. Week, month, quarter
  and year to date now cover the whole week, month, quarter or year before, compared as
  `last_month` is, until the page's last complete day lies in the period. The chip keeps
  the name the reader chose and shows the dates covered. Its tooltip, the filters a PDF,
  slide or picture names, and the `Period:` line of Markdown and `get_page` say why:
  "January has no complete day yet, so this is December." Below 1280 px the chip has no
  room for its dates, so the line under the page's title says it, whatever the page
  compares with. A page with no period chip says it there at every width. The line is
  sealed from a project's stylesheet. A block kept in Your space and an answer of Ask AI
  have no chip either, and say it beside their numbers. `steppedBack` on the page's filters holds those words, in English on
  every project, as the rest of the app is.
  - Under `prior_year` a whole week meets the week 52 weeks earlier, so the tile, its
    sparkline and its chart set the same days against it.
  - An app's declared read goes by the same days, those its datasets are loaded to, and
    its answer's `period.stepped_back` holds the sentence.
  - The page's own day (`days.through`) decides, once, so every block covers the same
    period. A source that is later than the page's ends its own changes early inside that
    period, as on any other day, and never moves one tile to another month.
  - It steps back once. Where the loads are so late that the period before is not complete
    either, that period is cut as `last_month` is.
  - We did not end the number yesterday all month long: a reader who asks for this month
    expects today in it as soon as there is a day to compare it with.
  - A rule by the calendar alone ("on the 1st") would leave the page empty on the 2nd when
    a load fails, so the rule asks what is loaded.
  - This stops being right if sources load through the day and readers open a page on the
    1st to watch the month begin. `today` is for that now.
- **A resource that yields nothing at all counts as not read.** It may have asked
  nobody. A pipeline that looked and knows its file is still current yields an empty
  page (`docs/standards/pipelines.md`). Guessing here would call a day complete
  that is not.

The freshness warning goes by a check of its own, `checked_at`, which a failed load
takes back (`docs/decisions/catalog.md`).

Alerts keep their own period, whole days, weeks and months in UTC, until they wait for
a late source too. `read_at` says when we read, not how far the source itself had come:
a copy that lags behind its own source still looks complete.

This stops being right if a source reports how far its own data reaches. That date
would then take the place of the time of the read.

## A plan ends on the last complete day too

Decided 27 December 2026. A plan is there from the first minute of a day, and the day's
sales come with the next load. So a running month set 26 days of sales against 27 days of
plan: the sample shop read 4.5% behind its plan where it was 0.8% behind, and every
running month looked worse than it was.

A block that sets a metric against its plan now holds complete days only: the actual, the
plan and the gap all end on the last complete day. The number does not keep today there,
as it does in every other block. The gap is a metric of its own that anfra works out, so it
can only be right where all three are asked for the same days. Reading the actual with
today beside a gap without it would show three numbers that do not add up.

- **How a block says it.** By the names the standard gives a plan
  (`docs/standards/naming.md`): a block with `plan_variance_of_<metric>`, or with a metric
  and its `plan_<metric>`. A plan that stands alone is compared with nothing and keeps the
  period. No page setting says it, so none can be forgotten.
- **One place.** `filtersOfBlock` in `packages/charts/src/drawn-refs.ts` cuts the block's
  `range`, and every reader takes a block's days from it: the screen, the page read,
  exports, previews, Markdown and `get_page`. `asked` then holds the period's own days.
- **Tiles are cut one by one.** Only those of the comparison end early; another tile of
  the block keeps today. A tile says "to 26 Dec" under its name, a block says it below
  itself, and the app's own trend names the days it draws.
- **The actual's sources decide the day.** A plan is written ahead, so when it was last
  loaded says nothing about the days it is for. A late plan holds nothing back, also
  where the block shows the gap without its actual.
- **No complete day yet.** In `today`, and where the actual's own source has brought no day
  of the page's period, the plan and the gap are empty and the block says there is no
  complete day to compare. A tile of the metric itself shows the day so far. A table keeps
  its rows and their actuals so far, leaves the plan and the gap out of its queries and
  draws their cells empty: a table with no rows reads as broken. A map, pivot or statement
  with a plan in it is empty then. A trend with a `window` ends on the last complete day.
  A period to date on its first day is no such case since 1 January 2027: it covers the
  period before (the decision above), so its actual and its plan are both whole. This stops
  being right when that decision does.
- **A period that is over does not change** once all its days are loaded. It asks the same
  queries as before.
- **What keeps its own days.** A block with `period: false`, a waterfall and an explained
  figure (`bridge`, `drivers`). A `custom` block that names its metrics gets the shorter
  `filters.range`, except before the first complete day, when it gets the day so far.
- **A direct query is not cut.** It names its own dates, over REST, MCP and the CLI alike.

This stops being right if a plan can be given by the hour, or if a project names its plans
another way. The block would then have to say which metric is the plan.

## A period that is over draws whole steps only

A month read by week used to draw its first and last weeks with the one day each
holds (1 November 2026 is a Sunday, 30 November a Monday): a rate over one day of
seven is noise, and a count over one reads as a collapse, and only the last was
marked. A trend or a tile's sparkline over a period that is over (yesterday, last
month, quarter or year) now leaves out a step its start or end cuts, at both ends
and for every metric. `wholeSteps`, `trendRanges` and `sparkRanges` in
`packages/charts/src/page-filters.ts` are the one place that decides it, so the
browser, the page read's plan, `get_page`, the Markdown and PDF exports and the
PNG preview ask the same queries and no reader sees a number another does not.
The weeks drawn compare with as many whole weeks before them, or the same weeks
a year earlier, so no week is compared with a part of one; under the previous
period those weeks can reach a few days outside the period the tile's number
compares with. A trend's `window` keeps its steps and ends on the last whole one.
Where days of the period are left out, the app's own chart, `get_page` and the
Markdown export say which days are held, and the chart's notes still cover the
whole period: a note on a day left out is listed and marks no point. A `draw`
script is given the points and notes, not the days. A running period keeps every
step: its first may hold fewer days, and its last is "to date" while it holds a day
that is not complete, with the hollow dot and those words in its tooltip. The line to it is solid: dashes and dots are kept for
comparisons and plans.

A tile's number is still the whole period, so a sparkline's points add up to less
than it. No block states that they add up to it. A period that holds no whole
step keeps its days, and its last step says how many it holds, "(1 of 7 days)".

This stops being right if a reader must see the days the whole steps leave out.

## A drawn block keeps its block

Decided 20 December 2026, for tables first
(`docs/specs/2026-12-20-drawn-blocks-keep-their-block.md`).

A block with `draw:` used to be swapped for the custom block's frame, so a
drawing lost its block's switches, change columns, notices, CSV, (?) and large
view, and `mb check` refused the ones it could not carry. Now a table keeps its
own component and hands its script only the space where it lists rows: what the
table does around them reaches every drawing without being copied into a
drawn path, and a feature added to the table later reaches drawings the same
day. The script reads the rows the table would list and the reader's choices,
and asks for a choice with `mb.choose`, which needs a press in the drawing and is decided
by the table as its own button is; the choice lives in the address as before.
The Total row and a sort control stand around the drawing, so a script that
ignores them loses the reader nothing.

All this stands only around a script that listens with `mb.onData`. Decided 21
December 2026: the first version put it around every drawn table, and a check of
34 tables drawn in real projects showed 13 with two totals, 33 whose own order
made the sort control do nothing, and one that drew 4 lines over "8 rows". A script written
before `mb.onData` draws for a frame with nothing around it, so it gets what it had:
its answer as it was read, in the same order, refused whole when a number is
withheld, started again for each answer, and nothing beside it on the screen,
in print, in a slide or in a preview. Only the download menu, the page's own hint
and the large view are added. No page setting says which a script is, as it would be one more thing to
get wrong: the frame says it when the script calls `mb.onData`. The script's text is read only
to guess what to start it with and to keep the room its controls will take. A script
that names `mb.onData` and has not called it three seconds after it drew, as where
only a comment names it, is started again as one that does not listen. The
message is believed from the drawing's own frame alone and only turns its own
block's controls on, once; a script may send it itself, and gains no press, so
`mb.choose` still needs one. `mb.choose` before that is refused, naming
`mb.onData`. This stops being right when no project has a script that does not listen.

While another filter or split is read the
drawing keeps the last answer, whole and with the inputs it was read under; the
table dims it and says it is loading, as a script may ignore `pending`. It is
kept only for the same reader, page and entity.
What a drawing reads only grows (`contract` names its version), so a script
written today keeps drawing as the core changes. The other blocks follow in
stages; until then they are drawn as before.

## A figure its filters miss is refused, and marked

Decided 22 December 2026.

A filter with no path to a metric compiles without an error and changes nothing.
A page then showed the total of everything under a filter chip, and only a
caller of `POST /api/v1/query` was told (`filter_not_applied`).

`mb check` refuses such a page (`page_reach`). It asks the pinned anfra the
question the api's own rule is proved against: the metric compiles to the same
SQL with `field == null` and `field != null`. A Python copy of `filterReaches`
would be a second rule to keep in step, and it would leave out what that rule
cannot decide. Each question is one metric and one field, asked once however many
blocks need it: the ecommerce template has 94.

Every filter the page lists counts, not only a `needed` one. An optional filter
can rightly miss a figure, so a block says so with `ignores`, by metric and by
name. There is no way to say it for a whole page or a whole block: that would
also cover the next metric someone adds. `ignores` is left out of the page
catalog, as it names metrics a reader may not see.

The page marks the figure too, also one under `ignores`: the reader has to know
either way, and a project can deploy without the check. The page read decides it
with `filterReaches` over definitions it already holds, and sends it on its last
line (`unapplied`), so it holds up no figure. It cannot use its queries' own
warnings: a page's scalars put each metric under `where`, which those leave
unchecked. A check that fails or passes two seconds leaves the figures unmarked.
It names a metric only to a reader who may see its figure. A field they see
masked, and the filter on it, stay unnamed: the mark then says that one of the
page's filters is not applied.

A drawn block lists the metrics its script may ask about, and the script chooses
the query. So `ignores` may also name a filter anfra refuses for one of them. In
any other block that query fails, and `ignores` does not cover it.

Different SQL is not enough where a filter reaches a metric only through the
calendar. Two tables with a two-way join to one calendar are joined by the day,
so a filter on the one keeps the days on which it has a matching row, and a
metric of the other adds up everything on them. `picked_days.py` reads that from
anfra's SQL: the filter sits in a CTE that hands on nothing but dates of a third
table. It counts as not reaching. A part next to one that follows the filter
passes, since that is a share's total or a latest day. "Some CTE hands on only
dates" alone was tried on a real project and refused 36 right figures of 43.
A list of days, such as campaign days, reads the same: there `ignores` says that
picking days is meant.

The page marks it too where the api can decide (`picksDays`). A calendar joined
by an interval is no catalog relationship, so there `mb check` alone answers.

Neither asks whether the page's period reaches a metric. One that leaves the
date out with `of_all` shows the same number in every period.

A sub page shows its parent's header under its own filters, so the header can
miss a filter that only the sub page lists. `mb check` refuses that at the
parent's header, which is also where `ignores` says it is meant to.

Stops being right when anfra answers which filters a metric ignores itself: both
then read that answer.

## A block that crashes leaves the rest of the page

2026-12-22. A fault in one block's own code, such as a chart that throws, used to
reach the router, whose one error screen replaced every block, the filters and
the tabs. `BlockBoundary` (`apps/web/src/pages/blocks/block-boundary.tsx`) now
stands around each block. The block says "Not available right now" with Try
again, and the page says once above its sections that a part could not be drawn,
as it does for a block whose data failed.

It draws the block again when the page's filters, its entity or the block's own
definition change. A change that breaks the block leaves it broken until the next
one, so it cannot loop.

Code that did not load, as after an upgrade when an open tab asks for a file that
is gone, gets "Reload the page" instead. React keeps a failed load for good, so
only a reload helps. It does not reload by itself: the reader may be in the
middle of the page. A route's own code still does, once, through the router.

In the export renderer the boundary also reports the error to the window. The
export then fails at once with `preview_script_failed`. A file has no button to
press, and one with a part missing would look finished. Before, the renderer's own
router caught the error and said nothing, so the export waited out its time.

The app sends browser errors nowhere. React writes the caught error to the
reader's own console, as it did when the router caught it.

Not covered: the page's title, header facts, filters and tabs, which stand outside
any block. Stops being right when browser errors are collected: the boundary is
then the place to send one from, without its message, which can hold a figure.

## A tile that cannot apply says so once

A tile with "No value" does not say whether nothing happened or whether the
number can never exist for this entity. The page file now says the second
(`applies_when`), and the page leaves such a tile out and names it in one line.

- **One field with a list of values, and nothing more.** Two conditions are one
  field in the data, where it has a name, a description and a test. A small
  language in the page file would hide a business rule there.
- **The field alone never leaves a tile out.** The tile must also have no number
  in the period and in the one it is compared with. A wrong field then costs a
  line of text, never a figure. A metric without a date is not read for a period,
  so its tile has no missing number and stays, unless its block has
  `period: false`.
- **What does not say "no" keeps the tile.** An empty field, several values, a
  mask, a refusal and a failed read all leave it with "No value".
- **It is read with the header**, which every entity page already asks for, so a
  page close to its 40 queries can use it. A page without a header gets one that
  shows only the name.
- **The api decides what a reader is told of the rule.** It sends no rule whose
  field is masked for the reader, and no text or number from git over a dataset
  with a row rule. A tile whose metric is withheld has a refusal and no missing
  number, so no line names it.
- **A file reads the field as it reads the entity's name**, whatever the period,
  through the export's own recorded query (`docs/security/threat_model.md`).

This stops being right when a block other than tiles needs the same rule.

## The page draws a block's title

A data block's `title` is drawn by the page, round whatever draws the block
(`apps/web/src/pages/content.tsx`), with the block's (?) beside it. A drawing
that drew it itself would differ between our drawing and a project's script, and
tiles a project drew lost it. A saved card does not repeat the name it already
shows. The script host still names its frame and its CSV file by the title: that
is a name for a screen reader and a file, not a drawn heading. A drawing that
gives nothing, such as an empty table on paper, gets no heading and no (?), and
a title never makes its section count as filled.
This stops being right if a kind needs its title inside its own drawing, such as
a heading that is part of a printed sheet.

## A filter a page cannot read is refused

`get_page` answered `{"period": "last month"}` and `{"nonsense": "x"}` with the
page's own default period and no error, so an agent quoted the wrong month (29
December 2026). `pageFilters` reads what it knows and takes the default for the
rest, which is right for a screen and wrong for a caller who sees only the
answer. What each way in does:

| Way in | A filter the page lacks, or a period or comparison without that name | A dimension's value no row has |
|---|---|---|
| `get_page`, the Markdown export | refused | refused |
| PDF, PowerPoint, picture | refused | drawn: the file names the filter over its empty blocks |
| the page read and its plan, REST and `mb pages plan` | refused | answered without rows |
| the web app's own address | left out, so the page opens on its default | drawn, with the empty blocks' own words |

- **An old address still opens.** A saved link, a view or a block in Your space
  can hold a period or filter the project has since dropped. The web app leaves
  it out before it reads (`readFilters`, `pageOwnFilters`), and its bar shows
  the period the numbers are for. A person sees that; an agent cannot.
- **The api refuses what the web app leaves out,** also on the page read, since
  a screen of the project's own calls it too.
- **A period is a name and takes no dates.** A range that is one of the periods
  gets that name back, such as `2026-11-01 to 2026-11-30` in December. The page
  has no other days to draw, and `query` reads any.
- **A value is looked up as the reader, only where text is the whole answer.**
  It costs one query for each filter with a value. The page read skips it: every
  screen would pay, and a person sees which filter emptied the page. A value a
  row rule hides is refused in the words of one that does not exist. A masked
  field is not looked up.
- **Text is refused in another currency.** The filter converts nothing, so
  `currency: USD` put the wrong name on every amount.
- **A trend's step and a table's split stay as they were:** refused by exports,
  the plan and `get_page`, and drawn as the author's by the page read, because
  a chosen step stops fitting when the period changes under it.
- **`search` over MCP refuses a label the project does not have.** The REST
  search answers an empty list, so a saved catalog address opens. The other
  tools already refused what they could not read.

Stops being right when a page can read any range of dates.

## A filter may take one value, and several are refused

`pick: one` on a dimension filter in `shell.yml` (23 December 2026). It sits on
the filter, unlike `needed`, because what it says is about the dimension: the
numbers of two teams side by side under one heading may answer no question.

- **None still means all.** A page that waits for a choice says `needed: one`.
- **Several are refused, never trimmed.** The first of two values from an old
  link or a call would give a number that looks right and answers another
  question. `openFilters` holds the page back, the api answers
  `pages.filter_takes_one`, and the web app offers the named values to choose
  from. A saved view stays as saved until its reader saves it again.
- **A value remembered from another page is not carried** when it holds
  several, as for `needed: one`.

Stops being right when one page needs to compare values of a filter that other
pages take one at a time. The option then belongs on the page's entry.

## A block that waits shows the outline of what is coming

Decided 1 January 2027.

A reader clicked through places on a map whose pages are drawn by a script. The
panel showed a title over an empty white box for about 40 seconds: the script's
frame is blank until it draws, and its questions had met the query limit and
waited without a word. Nobody could tell that from a broken page.

- **One outline for each kind of block** (`apps/web/src/pages/blocks/skeleton.tsx`):
  tiles, a table, a line, bars, a bridge, a map, a pivot, a statement, a card, a list,
  text, and a plain one for a project's own drawing. They are made of the kit's
  `mb-loading`, take their number of tiles, columns and rows from the block's
  inputs, and have the height the block will have, so the page does not move
  when the numbers arrive. To an export, a preview and a screen reader an
  outline is the loading line it replaces. Screens outside pages keep that line.
- **A drawing's frame is covered until it shows something.** The frame says so
  once its document holds words, a picture, a mark or a loading shape of its
  own. A box with nothing in it does not count. A script may send this message
  itself: it only takes the outline off its own frame. The outline comes back
  only when the frame starts again empty, never over a drawing that stands.
- **A wait for a limit is said, with the seconds left.** "Busy, trying again in
  8 seconds." stands on the outline, or on the drawing when it shows something.
  When the last try is refused the failure box takes the outline's place, with
  Try again. A drawing that stands stays, with a line that some numbers did not
  arrive and the same button. Both lines go to a screen reader through a region
  that is there before its words.
- **A drawing's own words come first.** When its questions fail and it shows
  nothing within half a second, the page says that it could not read its numbers.
  Those words stand over the frame, which stays drawn and unseen: a hidden frame runs
  no animation frames and counts nothing in it as visible. So a script that says why
  later, or asks again and draws, takes the page's words away.
- **A drawing that closes asks nothing more.** Its questions are cancelled, and
  so are those that wait for their next try.

The limit itself: [reports.md](reports.md), a 429 on a query.

Stops being right when pages arrive with their numbers and nothing waits.

## A table's row has a menu, made by the page

A right click on a row, the menu key, a held finger or, on a phone, a button at the end of
the row's name opens a menu of what that row can do: open it, split it, show it over time,
list the rows behind a number, filter the page to it.

- **Nothing is declared.** The menu is worked out from the table's `link`, `breakdown` and
  metrics and the page's own filters, so every table has it after an upgrade and no page
  file can offer something that does not work. `menu: false` is the one setting.
- **An item that cannot work is left out**, never greyed. A row with no item keeps the
  browser's own menu, as do a link that is not the row's, a field and selected text.
- **A number it leads to is the row's own, looked at further.** A row becomes a filter of
  the page, and a share of a total filtered to its row is 100%. The api reads each metric's
  definition as it does for the rows behind a number (`metric-rows-plan.ts`, `rowFacts`) and
  says in the page's `metric_descriptors` whether one row's number is the metric filtered to
  it, and whether it has rows to list. It reads through a guard, such as a rate kept back under
  20 orders or rounded, where every number inside is itself the row's own. What it cannot tell
  has no trend and no split, and so has a metric whose own date is not the table's. A table of
  every date has splits, of every date too, and no trend: its number is not the period's. A
  definition withheld from the reader says nothing. One anfra does not give within half a second
  says only that (`row_unread`), and a reload then reads the page again.
- **A menu and its sheet name the whole row.** Where two rows share their first value, the heading
  has the other values that tell them apart ("DK, Web"). The page's filter is on the first alone.
- **At most four splits beside the table's own**, from the page's other filters that the
  main dataset holds. A page's filters are what its readers already ask by, and a list of
  every field would be a search, not a menu. The api is asked as for any table, so a split
  widens no endpoint and no reader's access.
- **A trend and a split open in one sheet at the side**, so the table stays in sight.
  The sheet adds the row to the page's filters, and shows nothing that filtering would not.
- **A drawn table says which row, and nothing more.** Its script marks a row with the row's
  key (`data-mb-key`). The frame sends the key and the place, the page finds the row among
  those it gave the drawing and writes every item. A key two rows share opens none. No page
  can tell whether a script draws a row's parts, so its `breakdown` splits in the sheet. A script that could send its own items
  would put a project's words, and its links, outside its frame.
  `docs/security/threat_model.md`, `block.menu`, has the checks.
- **Pivots and maps have none yet.** A pivot's cell has two groups and a map's point
  overlaps others, so each needs its own answer to what "the row" is.

Stops being right when a page lets a project declare items of its own.
