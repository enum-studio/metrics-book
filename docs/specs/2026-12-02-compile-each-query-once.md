# Compile each governed query once

Status: design note for #4, 2 December 2026. Proposed, not built. It needs a
probe on the test VM before code: the probe is written and not yet run (below).

## The cost

Every governed query on a dataset with row rules or policy tags is compiled
by anfra twice. On the public demo (warm), that is about
135 ms of a 370 ms query, and about 0.7 s on a page of 11 charts.

1. `query.ts` calls `/core.query.compile` and proves the SQL with `verifyAll`
   (the row-plan verifier and the masking proof) before anything runs.
2. It then calls `/core.query`, which compiles the same AQL again inside
   anfra, streams a `compiled` event with that SQL, and runs it. The API proves
   the streamed SQL again in `verifyPlan` before it keeps any batch.

## What must hold

- **Rule 4.** Raw SQL never reaches anfra, so the API cannot send the SQL it
  proved back to be run.
- **Rule 5, and the threat model's row policies line.** "The API verifies
  protected queries against the declared field and assigned values before
  execution" (`docs/security/threat_model.md`, row policies).
- **The masking spec.** The masking proof holds on the SQL anfra runs. It is
  never skipped, and it is proved on compiled SQL.

## What the pinned anfra does

anfra 0.24.0, from its source at the tag:

- **It has no compile cache per query.** anfra-node caches the compiled AML
  program, on disk and in memory (`docs/designs/sidecars.md`, "anfra-node's
  compile cache"). Each query's AQL is still compiled to SQL on every call.
  The result cache in `docs/designs/query-cache.md` is a proposal, not built.
- **It runs the SQL as soon as it announces it.** `execute` in
  `internal/command/query/run.go` sends the `compiled` event, then hands the
  SQL to its data source at once. It does not wait for the caller, so an API
  that verifies only the streamed SQL verifies it after the warehouse has
  started.

So the second direction in #4, one call that both proves and runs, would
give up "verified before execution". A refused plan would still return no row,
since the API drops every batch it has not proved. But the warehouse would
already have run the query. That costs a billed scan on BigQuery, opens a
timing channel, and contradicts the threat model. It is not an option without
an anfra change, such as a `compiled` event that waits for the caller's go
ahead. That change would be the upstream request worth filing.

## Proposal: a compile cache in the API

Keep both proofs. Skip only the first anfra call when the API has compiled the
same request before.

- **Key.** The SHA-256 of the dataset, the AQL and the full input, with the
  row rules' filters already joined (the input `query.ts` sends). Add the
  served semantic source digest, so a deploy changes every key.
  - The key does not hold the principal. Two readers with the same rule values
    send the same input and get the same SQL.
  - Verification is per request, as now, so a cache hit never skips a proof.
- **Value.** The compiled SQL only. Never a decision, a mask or a row.
- **On a hit.** `verifyAll(cachedSql)` runs before `/core.query`, exactly as
  today, so this request proves its SQL before execution.
- **On the stream.** `verifyPlan` proves the streamed SQL as now. It also
  requires the streamed SQL to equal the SQL proved before execution. A
  mismatch drops every batch, evicts the key and answers 503.
  - Today nothing checks that the two compiles agree. This check makes "the
    SQL proved before execution is the SQL that ran" a fact, cache or no
    cache.
- **Bounds.** Per process, in memory, at most 1,000 entries, least recently
  used out first. Each entry lives at most 10 minutes. The api is stateless,
  so a restart costs one compile per query and nothing else.
- **Anonymous demo queries share the cache.** Their key holds no principal
  either, so the demo's repeated pages gain the most. A demo visitor can fill
  the cache with distinct queries, but only up to its bound, and no more than
  their admission lanes already allow them to run.

Saving: about 135 ms on every repeat of a query in the cache's lifetime, such
as a dashboard opened twice, or two readers with the same rules. The first
open of a page is unchanged.

## What the probe on the VM must answer first

1. **Do both compile paths give the same SQL?** For the same dataset, AQL and
   input, compare `/core.query.compile` with the `compiled` event of
   `/core.query`, byte for byte, for every example query and the values
   service's views.
   - `/core.query` also takes `page_size`, which the compile call does not.
   - If they differ, the equality check above would refuse every query, and
     the cache must key and compare on the streamed form.
2. **Does compiled SQL depend on the time?** Compare an AQL query with a
   relative date filter, compiled on two days or with the clock moved. If it
   embeds today's date, the key must hold the date in the project's time zone,
   or such queries must not be cached.
3. **How often does a page repeat a query?** Count the cache's hit rate over
   one demo session of the public pages, from the API's own query log. This
   shows whether 1,000 entries and 10 minutes are the right bounds.

### The probe for questions 1 and 2

`apps/api/src/semantic/compile-once-probe.test.ts` runs against the warm
anfra fixture, so it needs Docker:

```bash
pnpm --dir apps/api exec vitest run src/semantic/compile-once-probe.test.ts
```

- **(a)** For six query shapes, it compares `/core.query.compile` with the SQL
  of four runs: the stream `query.ts` uses, read at 1 and at 1,000 rows, and
  the JSON page, sent with `page_size` 1 and 1,000.
  - The shapes: a bare measure, a measure by month, a fixed date range under
    one row rule, the values view with a comparison, the values view with a
    picked member, and the ruled values view under two row rule values.
  - Row rules join the input as `query.ts` joins them.
  - The stream sends no `page_size`: `queryRows` stops reading at its limit.
- **(b)** It compiles each shape twice, more than a second apart, and requires
  the same SQL and no date from the last 400 days.
  - Three relative date filters do the same: `@(last 7 days)`, `@today` and
    `@(this month)`. Each also compares its streamed SQL.

What to expect. anfra's query input design (`docs/designs/query-input.md` at
v0.24.0) says relative dates count from `input.seeds.referenceTime`, which
anfra generates for each request when the caller sends none. So the relative
date cases may well fail (b), and their two calls today may compile different
SQL across midnight. The fixed shapes should pass.

What each outcome means:

- **Both hold for every case.** Build the cache as proposed, with the
  streamed-equals-proved check, and a security review.
- **(a) fails.** The two paths compile differently, so the equality check
  would refuse those queries. Stop, and record which shapes differ and how.
- **(b) fails for relative dates only.** One option, not decided: the API
  sends its own `seeds.referenceTime` to both calls, and keys the cache on the
  day it resolves to. That puts a new input on the anfra allowlist, so it is a
  design change of its own. Otherwise relative date queries are never cached.
- **(b) fails for fixed shapes.** Stop, and record the per-call value.

## The smaller cost in #4

`getMetric` in `catalog.ts` makes about 19 `catalog_node` lookups one after
another for one definition read, about 47 ms. Batching them into one or two
statements is independent of the compile cache, needs no security design, and
can be its own PR.

## When this stops being right

When anfra compiles AQL once per query itself, or its `compiled` event waits for
the caller before it runs. Then the API can prove the streamed SQL alone, before
execution.
