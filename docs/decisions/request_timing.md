# Request timing

Every API request records where its time goes, so a page read's overhead is
a measured number rather than total minus a guess. Overhead is the request's
wall time minus the wall time with at least one query running in the
warehouse. Everything else counts as overhead: Cerbos, the audit, masking,
plan proofs, anfra compiles, catalog reads, result storage, serialization and
streaming.

## How it records

`apps/api/src/http/timing.ts` gives each request one recorder, carried by
AsyncLocalStorage, so no service gains an argument. The dependencies
`main.ts` and the ops runtime build record a span per call: the authorizer
(`cerbos`), the audit log (`audit`), the rate limiter (`rate_limit`), the
catalog service and its per-principal views (`catalog`), the result store and
its writers (`store`), the app database pools' own statements and
connection waits (`db`), and anfra (`anfra`, with `compile` and `warehouse`
placed from anfra's own `compiling_query` and `executing_query` steps). The
masking context of a query records `mask`; the page route records
`page_plan`, `serialize` and `stream`; credential resolution records `auth`.
The recorder is the app's first middleware, so a request's total starts
before any other runs, and every middleware `app.use` adds after it records
`middleware`: its own work until it hands the request on and after the rest
returns, never the rest itself. That is the generic path every route takes:
security headers, the log, CORS, the origin check, limits and the gate.
A replayed answer carries anfra steps from an earlier run, so warehouse time
comes from the engine call, never from the answer.

A span is three entries in typed arrays, so recording allocates nothing per
call; a request keeps at most 8,192 spans and counts what it drops. The
summary is computed once, when it is shown: a sweep over the sorted span
edges gives each stage's wall time (overlaps counted once) and the critical
path. The critical path gives each instant of the request to what runs
then, so it adds up to the total and `other` is time no stage covers. An
instant with a query running in the warehouse is all warehouse, so the
critical path's non-warehouse entries add up to `overhead_ms`. Any other
instant is shared equally by the kinds of work running, each kind charged to
its most specific stage in the order of `STAGES`. A kind is work that nests:
anfra's compile step inside its call, and an app database statement (`db`)
inside the store, masking, catalog or rate-limit call that runs it. Every
other stage is a kind of its own, and planning (`page_plan`) yields to the
calls it makes.

Until 13 December 2026 every instant went to the most specific stage
running, whatever ran beside it. A page read runs its queries in parallel
lanes, so one query's audit wait beside another's masking or database reads
was all audit. On the template's warm Profit read that charged audit 54 ms,
while an api writing no audit rows at all was 16 ms faster. Shared, audit
reads about 26 ms. No split of wall time is the time a stage costs: on a busy
event loop, work removed lets the rest run sooner. Measure a fix by its read,
not by this figure.

Work shared between requests, such as a catalog snapshot one request starts
and another waits on, is recorded in the request that started it; the other
sees that wait as its enclosing stage or as `other`.

Work a request starts and waits on only later is counted from the wait, not
from the start (`untimed` in `timing.ts`). A query's decision row is written
while its masking reads run, and the query waits for it to commit only
before anfra is called. So `audit` is the time the request was blocked on an
audit commit, not the time a write was running beside other work; before
12 December 2026 it was the latter, which counted masking, catalog and
database time as audit. No other stage starts work in a request that it
waits on later: Cerbos, masking, rate-limit, store and catalog calls are
awaited where they start.

One gap: when a query is refused after its decision row was begun (a row
rule or masking refusal, say), the refusal's own audit row waits for the
begun row first, and that wait shows as `other`, not `audit`. Allowed reads,
the ones the numbers steer by, are counted exactly.

## In the browser

The web app marks where a page load's time goes as performance entries
(`apps/web/src/pages/page-timing.ts`). `mb:navigation` marks where a load
started: the document's start for the first page, the router's navigation
after that, a filter change included. Three measures run from it:
`mb:first-figure` (the read's first answer has arrived and two frames have
drawn), `mb:read-done` (the read's last line has arrived; its detail carries
the read's query count and the server's timing from that line) and
`mb:settled` (every block's data has arrived and drawn, as the export
renderer decides it in `settled.ts`). A read kept from an earlier load made
no request, so its detail says `kept` and carries no server timing. Any tool
that drives a browser reads them with
`performance.getEntriesByType("measure")`;
`stack/dev/page_timing.py --browser` does that in headless Chromium.

The marks live in the reader's own browser and hold only what that reader's
own read already returned, so they show nothing the reader could not see.

## Who sees it

A signed-in caller sees the timing of its own request: a `Server-Timing`
header on a page read or a `/query` answer that is not a refusal, the
`timing` object on a page read's last line, and `timing` on an MCP `query`
call made with `measure: true`. An anonymous
caller and the holder of a download link see none of it: a link is handed
to people who are not signed in as its owner.

What the numbers could reveal, and why that is acceptable for a signed-in
caller:

- Only the routes named in `TIMED_ROUTES` (`apps/api/src/http/timing.ts`)
  carry the header: the page read and `/query`. Each answers about one thing
  the caller names and may see, and refuses one it may not. A search or a
  list answers 200 with what the caller may not see left out, and its stage
  counts would show that something was left out, so a hidden search hit
  would no longer answer exactly like a missing one. No search or list is
  ever named there.
- A refusal (status 400 and above) carries no timing. A dataset, page or
  metric the caller may not see answers exactly like a missing one, and the
  calls a hidden one makes (a Cerbos decision, a catalog read) would tell
  them apart in the counts even where the time does not.
- The stage names are a fixed vocabulary; no dataset, metric, field, SQL or
  value goes in a header or summary. A summary carries counts and
  milliseconds only.
- Warehouse time grows with the rows a query scans, rows a row rule hides
  included. The total response time already shows that to anyone who can
  time a request; the breakdown makes it a little more precise, for data the
  caller's own query reached. The caller learns no value.
- Whether anfra compiled, or a catalog read or `db` statement count fell
  because a cache hit, shows whether someone ran a similar query recently. Readers of one project are one
  organisation's colleagues, and the total time already shows a warm cache.
  An anonymous visitor of a public demo is a stranger, so the demo shows
  nothing.
- Cerbos and audit counts show how many decisions a read took. They follow
  from the blocks the caller may see, since hidden blocks are dropped before
  any work for them, and from project-wide numbers (datasets, actions, record
  types, sub-pages) asked in batches of 50, which a hidden block does not
  change.

The timing is never stored or logged; it lives as long as its request.

## When this stops being right

- If projects start serving several organisations from one stack, warm-cache
  signals cross a tenant boundary: show timing to admins only.
- If a stage's span count reaches the 8,192 cap on real pages, raise it or
  aggregate per stage in place.
- If the instrumentation's own cost shows on a profile, record only when the
  caller asks (`measure`), as MCP already does.
- If the browser marks are sent anywhere (real-user monitoring), that is a
  new data flow with its own decision: they would leave the reader's browser.
