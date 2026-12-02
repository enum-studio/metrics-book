# Page query planner, 2 December 2026

Status: proposal. Martin asked on 2 December 2026 for every page to load as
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

## Decisions

### D1. One read per page, planned on the server

The browser asks for a page's data once: `POST /api/v1/pages/{path}/read`
with the page's filters (period, comparison, dimension filters, entity
parameter). The api plans the page's queries, runs them, and streams each
block's answer as it lands. Blocks render from that stream instead of
calling `/api/v1/query`.

The api reads the page definition from the page catalog it already serves.
A block's data is described by what it shows (metrics, grain, dimensions,
sorts, limits), never by AQL a client sends, so the read adds no new way to
query: every planned query goes through `queryDataset`, decided by Cerbos,
written to `audit_event`, proved, masked and kept as any query is (rule 5).

### D2. Fewest queries: merge by what anfra can answer in one explore

The planner turns blocks into asks and merges asks that one explore answers:

- **Periods merge into filtered measures.** The period and comparison of a
  scalar or series ask become measures filtered inside the explore,
  `m | where(date >= @a, date <= @b)`, as the goals read does. One query
  answers both.
- **Scalars merge across blocks.** Tiles, notices, guide figures and equation
  terms on one dataset, one date field and the same dimension filters share
  one query, whatever block they sit in.
- **Series merge by grain.** Trends on one dataset, date field and grain share
  one query, bucketed over the span of their windows, each window's measure
  filtered to its own dates.
- **Tables, statements and custom blocks do not merge.** A table runs its own
  query and pages its result as today. A custom block's script keeps its
  frame and declared datasets.
- **Row rules keep one query per window.** On a dataset with row rules, the
  row-plan proof accepts only a plain filtered select, so filtered measures
  are not used there; each window is its own query, as goals does.

A merge never crosses datasets, date fields or dimension filters, and never
joins asks of different priority bands (D3) when that would make a top
query larger.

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
today. A final line reports the read's totals: queries run, kept answers
used, and each query's compile and run time from anfra's own timings.
A block renders as soon as its parts arrive; the page never waits for the
slowest block.

### D5. One path for the screen, exports and previews

PDF and PPTX exports and previews read through the same planner. They gain
merging, and the export renderer waits for the stream's final line instead
of for every block's own reads.

### D6. Nothing for authors to declare

The planner needs no hint in page YAML. `query_together` stays valid, so
every existing project passes (rule 16), and does nothing. An agent writing
a page sees the plan with `mb pages plan <path> --json`: each query, its
dataset, the blocks it serves, its priority, and with `--measure` against a
running stack, its compile and run time.

### D7. Bounds

A read runs at most 40 queries; a page that needs more is refused with
`page.too_many_queries` naming the blocks to split. It charges rate-limit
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

1. The planner and `mb pages plan`, with unit tests of the merge and
   priority rules, and a security test that every planned query is decided,
   audited and masked per reader.
2. The read endpoint and its stream, with an authorization test.
3. The web blocks read from the stream; exports and previews follow.
4. Goals streams.

## When this stops being right

When anfra compiles in parallel without contention, or exposes one call that
answers several explores, the order and merge rules change: merging matters
less and parallelism more.
