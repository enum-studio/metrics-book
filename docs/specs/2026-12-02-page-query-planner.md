# Page query planner, 2 December 2026

Status: approved by Nora on 2 December 2026, with the conditions folded in
below; built in the four steps under Delivery. Martin asked on 2 December 2026 for every page to load as
fast as the stack allows, with no work for the person or agent who writes
it: the fewest queries, all in parallel, the top of the page compiled first,
and answers kept. Kept answers shipped separately
(`docs/specs/2026-12-02-compile-each-query-once.md`, "Kept answers"). This
note designs the rest.

## The cost today

anfra's compile is most of a query's time: 180 to 690 ms each on the public
demo, against 10 to 150 ms to run it. anfra holds two queries in flight
(`ANFRA_QUERIES_IN_FLIGHT`) on two CPUs, and compiles contend: three at once
compiled 2 to 4 times slower each. So the number of queries and their order
decide how soon a page shows, more than parallelism does.

Each block of a report page fetches its own data from the browser
(`apps/web/src/pages/data.ts`, `runQuery`):

- **Every comparison is a second query.** A tile, a trend, a notice and a guide
  figure each run one query for the period and one for the comparison
  period. That is about half of all page queries.
- **Nothing merges across blocks.** `query_together` merges the tiles of one
  block on one dataset and date field. Exports and previews ignore it.
- **No order for people.** A signed-in person's blocks all fire once they
  mount. Anonymous visitors wait for the viewport on tiles and trends only;
  tables, notices and equations below the fold compete with the top tiles.
- **Extra round trips.** Guide pages get no metric descriptors, so each guide
  figure reads its metric definition before its query, sometimes twice.

The example project's overview page runs 11 queries on first load; its
acquisition and profit pages run 12; the money guide about 12.

## What anfra 0.24 offers

Nothing that batches or merges explores. Its query operations are
`core.query` and `core.query.compile`, one explore each
(`docs/designs/commands-and-api.md` at v0.24.0). Its Data Apps send each
query separately (`docs/designs/data-apps.md`), and pre-aggregates are an
extension point its query cache design proposes, not built
(`docs/designs/query-cache.md`). `query_together` is Metrics Book's own web
merge. So the planner merges in the api, in one explore per query, the way
the goals read already does.

## Decisions

### D1. One read per page, planned on the server

The browser asks for a page's data once: `POST /api/v1/pages/{path}/read`
with the page's filters (period, comparison, dimension filters, entity
parameter). The api plans the page's queries, runs them, and streams each
block's answer as it lands. Blocks render from that stream instead of
calling `/api/v1/query`, with three exceptions the read leaves to the
block's own query: a trend's tabs past the first, since the chosen tab
lives only in the browser; a guide block a script draws (`draw:`), whose
script gets no figure values; and a table whose rows carry a record key
that changes the table's query. The planner and the browser decide all
three with the same rules in `packages/charts/src/page-queries.ts`.

The api reads the page definition from the page catalog it already serves.
A block's data is described by what it shows (metrics, grain, dimensions,
sorts, limits), never by AQL a client sends, so the read adds no new way to
query: every planned query goes through `queryDataset`, decided by Cerbos,
written to `audit_event`, proved, masked and kept as any query is (rule 5).

**Audit.** Each planned query writes the rows `queryDataset` writes today, one
`decided` and one outcome row per planned query, linked to the read's own
request id with a `link_query` row (the parent link aggregate reads already
use). The read itself writes one row for the page decision. So the audit
shows each query a page ran and the read that ran it.

**Row rules and masking.** A row-ruled dataset never gets filtered measures;
a security test proves on the compiled SQL that its planned queries are
plain filtered selects the row-plan proof accepts. A merged query is masked
per reader as any query is; a security test proves a masked reader gets
every masked column of a merged query masked.

**The old routes stay.** `/api/v1/query`, the metric routes and the
per-block reads stay for MCP, the API, the CLI and any browser mid-deploy.
They are the public query API, so they do not go; the web stops using them
for page blocks.

**A new route.** `POST /api/v1/pages/{path}/read` gets a security review, a
threat model entry, and an authorization test for an anonymous visitor, a
person and a service account.

### D2. Fewest queries: merge by what anfra can answer in one explore

The planner turns blocks into asks and merges asks that one explore answers:

- **Periods merge into filtered measures.** The period and comparison of a
  scalar or series ask become measures filtered inside the explore,
  `m | where(date >= @a, date <= @b)`, as the goals read does. One query
  answers both.
- **Scalars merge across blocks.** Tiles, notices, guide figures and equation
  terms on one dataset, one date field and the same dimension filters share
  one query, whatever block they sit in. A scalar answers one row whatever
  its filters, so the merge cannot add or drop a row. A scalar alone in its
  group runs as the exact query its block runs today.
- **Series do not merge yet.** A trend's period and comparison bucketed over
  their span would list a bucket that only the other window has rows in, and
  a filtered count gives 0 where a filtered sum gives null, so neither the
  rows nor the values can be told apart exactly. Each series window stays its
  own query, run in page order. Series merge once a test proves bucket
  membership exact for every metric of the example pages.
- A signed-in interactive reader sends `defer_kpi_comparison_series: true`.
  A built-in KPI needs its prior weekly series for its change tooltip and for
  a matching hovered week. The API sends the complete deferred query before
  the first values. Inspection submits that query through the governed query API,
  with the dates, dataset field, limits and filters of the original page read.
  The initial page read still includes the current line and both headline
  totals. The 40-query limit holds the page read whole, where a comparison
  series merges into its current line, so a page is refused for this reader
  only where it is for every other. Anonymous readers,
  exports, custom drawings and clients that omit the option read every series
  eagerly.
- **Tables, statements and custom blocks do not merge.** A table runs its own
  query and pages its result as today. A custom block's script keeps its
  frame and declared datasets.
- **Row rules keep one query per window.** On a dataset with row rules, the
  row-plan proof accepts only a plain filtered select, so filtered measures
  are not used there; each window is its own query, as goals does.

- **Measures that count the same thing by different joins do not merge.** anfra
  would answer the second one wrong (`docs/decisions/semantic.md`, "Measures that
  count the same thing by different joins"). The extra queries do not count
  toward the limit of 40, and the split plan holds at most 120.
- **A query that turns out to need splitting is split while the page reads.**
  Only anfra's compiled SQL says that a total the breakdown does not split would
  be left out of some rows ("A total the breakdown does not split", same file).
  The query service then refuses the query, and the read asks the queries the
  refusal names and joins their rows (`apart-answer.ts`), inside the same 120. The
  refused query is compiled and does not run, so it does not count.

A merge never crosses datasets, date fields or dimension filters, and never
joins asks of different priority bands (D3) when that would make a top
query larger.

**Same numbers.** A merged query gives every block exactly the number its own
query gives today. The outer date filter widens to the span of the merged
periods, and each measure filters to its own period inside it, so no row
outside a period reaches a measure. A test reads every block of every example
page through the planner and through today's per-block read and requires the
same answer, comparison values included. A merge that changes a number is a
bug, never an `expected_changes`.

### D3. The top of the page first

Every block has a priority: its position on the page, sections in order.
A planned query takes the best priority of its asks. The read runs queries
in priority order: a person's on a pool sized to anfra's in-flight limit
plus one, an anonymous visitor's on admission lanes (`anonymousLanes`), as
goals does. The first screen's queries are therefore compiled first, and
blocks further down start as lanes free.

### D4. Streamed in page order

The answer is NDJSON. Each line is one block's part: the block's id, what it
asked for, and its rows or its refusal, in the same shape the block reads
today. A final line reports the read's totals: queries run and each
query's compile and run time from anfra's own timings. A block renders as
soon as its parts arrive; the page never waits for the slowest block.

Every caller's read streams, an anonymous visitor's too. A visitor's
admission slot and query lanes stay held until the stream ends: after the
final line, on a client abort or on a failure. Their stream carries at most
the anonymous answer bytes (1 MiB); once the next line would pass that, the
read stops with one error line, `demo_result_too_large`, and no final line.

### D5. One path for the screen, exports and previews

PDF and PPTX exports and previews read through the same planner. They gain
merging, and the export renderer waits for the stream's final line instead
of for every block's own reads.

### D6. Nothing for authors to declare

The planner needs no hint in page YAML. `query_together` stays valid and
does nothing: an existing project's `mb check` passes unchanged (rule 16),
and the schema describes it as kept for compatibility.

An agent writing a page sees the plan with `mb pages plan <path> --json`
against a running stack: each query, its dataset, the blocks it serves, its
priority, and with `--measure`, its compile and run time from anfra's
timings. It asks the read route for the plan without running it
(`"plan": true`), so the plan is decided and audited as the read is, and it
refuses with the usual codes (`page.not_found`, `page.too_many_queries`,
`forbidden`), field, measured value, rule and suggestion. It is documented in
`mb pages plan --help` and the project's `AGENTS.md` managed block.

### D7. Bounds

A read runs at most 40 queries; a page that needs more is refused with
`page.too_many_queries` naming the blocks to split. Queries over the complete
days of a running period (`readsCompleteDays`) do not count, since a reader's
period adds them and no author can take them away. `mb check` counts the plan
from the page file (`metrics_book.page_plan`), row rules included, and refuses
the same page. It warns with `page.many_queries` from 32 queries up, since a
few are not in the file. Both sides count the pages of `page-plan-cases.json`
in their tests. A read charges rate-limit
tokens per batch, as a goals read does (`openPrepaidRead`). The anonymous
rule of one query per request holds through lanes.

## The goals page

Goals already plans its own queries in page order (one per dataset batch,
periods as filtered measures). It gains the stream: `GET /api/v1/goals`
with `format=stream` sends the plan's shape first, then each goal's numbers
as its batch lands, so the top goal shows first. Recording each dataset's
last date at publish, which removes its second round, belongs to the
storage-layout change.

## Delivery

1. The planner, a pure module in `apps/api/src/services/`, with unit tests of
   the merge, period and priority rules. This spec ships with it.
2. The read route and its stream, `"plan": true` and `mb pages plan`; the
   same-numbers test over every example page; the security tests for row
   rules, masking and authorization; the security review and threat model.
   Step 2a is built: the read route, its stream and `"plan": true`
   (`apps/api/src/services/page-read.ts`), the blocks as asks
   (`page-asks.ts`), the block query builders shared with the browser
   (`packages/charts/src/page-queries.ts`), the same-numbers test
   (`page-read-numbers.test.ts`) and the route's security test
   (`apps/api/src/rest/page-read_security_test.ts`). Step 2b is built: an
   anonymous read streams with its admission held for the stream's life and
   the byte cap on the stream, `mb pages plan`
   (`apps/cli/src/metrics_book/commands/pages.py`) and the threat model
   entry. The security review remains.
3. The web blocks read from the stream. Built: the page holds one read
   (`apps/web/src/pages/page-read.ts`), keyed by its path, filters, entity
   and viewer, and each block waits for its own parts. Part names come from
   `partNames` in `packages/charts/src/page-queries.ts`, shared with the
   planner. The read plans only what the first render reads (D1's three
   exceptions).
4. Exports and previews read through it; goals streams.
   Step 4a is built: Present and the page preview root hold the page's one
   read, each block by its place in the page's file
   (`apps/web/src/pages/preview-page.tsx`), and the preview counts the page
   settled only once the read's last line or stop line has arrived. The
   export renderer's credential reaches its own page's read
   (`exportReadPath`), which keeps the export's datasets, filters and pinned
   periods (`apps/api/src/services/page-read-export.ts`), and the jobs
   renderer admits the same read after checking its plan's datasets. The
   Markdown export and MCP `get_page` still run each block's own queries;
   moving them onto the read is a later step. Step 4b, goals, remains.

## When this stops being right

When anfra compiles in parallel without contention, or exposes one call that
answers several explores, the order and merge rules change: merging matters
less and parallelism more.
