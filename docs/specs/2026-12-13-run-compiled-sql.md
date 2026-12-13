# Run the SQL anfra compiled, without compiling it again

Status: proposed, 13 December 2026. Design only: nothing is built. It
changes load-bearing rule 4, so it waits for Martin's go-ahead and a
security review of this design before any code.

## The point

A governed read compiles its AQL twice. The api compiles it once, or finds it
already compiled, and proves the SQL. Then anfra compiles it again inside
`/core.query` to run it. That second compile is now the largest part of a raw
read that isn't warehouse time. This design lets the api send the SQL it
already holds and proved, as `lang: "sql"`, so anfra runs it without
compiling. It limits that to SQL anfra itself compiled for the same request
key, held in this process or under a MAC only the api can make.

## The cost today

Measured on the test VM (16 cores, 64 GB) on 13 December. The template's
management Profit page (9 queries) was read with a last-month filter after
each of 6 publishes on 0.5.6 (e5f4090). That filter state is never warmed, so
each read ran on the warehouse. The api compiled nothing: the compile ahead
after a publish held every query's SQL.

| Per read, critical path | Median | Range |
|---|---|---|
| total | 1,555 ms | 1,220 to 1,995 |
| warehouse | 754 ms | 600 to 790 |
| anfra's compile to run | 645 ms | 515 to 797 |
| total without that compile | 899 ms | 695 to 1,199 |

0.5.5 (caf45bf) and 0.5.6 without #485 (36e82b7) measured the same within
noise: a compile median of 646 and 638 ms.

A read the api has not compiled before is worse. The api compiles and proves
the SQL, then anfra compiles it again: the same page's first fresh read spent
1,333 ms of a 2,110 ms total compiling on its critical path.

On a larger real project the second compile is 145 to 310 ms of the
first read after a publish.

## Why anfra compiles again

From anfra 0.25.1's source at the tag:

- Every `/core.query` with `lang: "aql"` calls anfra-node's
  `aql.compile_to_sql` (`internal/command/query/run.go`, `execute` and
  `compile`). anfra keeps no compiled SQL per query. anfra-node's compile
  cache holds the AML program, keyed by the repo, not each query's SQL. The
  query cache keys results by the compile's key, so it is read after the
  compile.
- `/core.query` also takes `lang: "sql"` with a `data_source`. It runs the
  statement as written through canal-query, with no anfra-node call
  (`internal/command/query/query.go`, `Needs`). It refuses a Query Input,
  a page, a time zone, a week start and seeds with it
  (`internal/command/query/input.go`, `check`).
- anfra runs a SQL statement only for an ungoverned caller
  (`internal/query/connect.go`, `CheckUngoverned`). The core's anfra serves
  the api in an ungoverned context already (`docs/decisions/row_permissions.md`).
  So today nothing in anfra stops the api from sending SQL. Only the api's
  own allowlist does: `admit` in `apps/api/src/semantic/engine.ts` refuses
  any `lang` but `aql`.
- A repo's data sources give the same connection in either mode
  (`internal/datasource/datasource.go`, `Set.Connection` ignores the mode). A
  SQL run uses anfra's reader credential, as a governed run does.

So the gain needs no anfra change. It needs rule 4 to say exactly which SQL
may reach anfra.

## Rule 4, reworded

Today:

> 4. anfra is reachable only from the api, through the allowlist in
>    `apps/api/src/semantic/`. Raw SQL and `ingest` never reach it.

Proposed:

> 4. anfra is reachable only from the api, through the allowlist in
>    `apps/api/src/semantic/`. `ingest` never reaches it, and no caller's SQL
>    does. The only SQL the api sends is SQL anfra compiled for the same
>    dataset, AQL, input, compiler and day, held in the api's memory or under
>    its MAC, and proved for this request before it runs.

`docs/security/agents.md`, the threat model's anfra boundary and the
compile-once spec's "What must hold" change with it.

## Which SQL may run this way

A governed read sends `lang: "sql"` only when all of these hold. Otherwise it
runs as today: `lang: "aql"`, with anfra compiling and the stream's SQL
proved.

1. **anfra compiled it.** The SQL is the `sql` of a `/core.query.compile`
   answer for this request's compile key (`compiledSqlKey`: dataset, AQL, the
   full input with row rules joined, the dataset's compile digest, and the UTC
   day for day-keyed SQL), under this compiler (anfra's version and week
   start). Nothing a caller sends becomes SQL: a route, MCP tool or input has
   no way to name `lang` or SQL.
2. **Its origin is one the api can trust** ("The integrity choice", below):
   compiled by this process, or read from `compiled_sql` with a MAC that
   checks.
3. **This request proved it.** `verifyAll` (the row-plan proof, the masking
   proof and the function wall) passed on exactly this SQL for this request,
   as it does today on a hit.
4. **The columns travel with it** ("Columns for masking", below), and the
   answer's header matches them.
5. **The request takes the streamed governed path** (`queryRows`). The
   non-streamed `query` path with `page_size` keeps `lang: "aql"`.

The engine gets one new operation for this, `runCompiled`. It takes a
`CompiledSql` value that only the compiled SQL store and `engine.compile`
can make, never a string. `admit` allows `lang: "sql"` and `data_source` on
`/core.query` only from `runCompiled`, and refuses both on every other call.

## Columns for masking

A SQL run's header carries the warehouse's column names only. anfra
describes the columns of an AQL run from the compile (`describeColumns` in
`run.go`): field name, model, type and whether each is a measure. Masking
maps those to policy tags (`masking.header` in `query-masking.ts`), and the
answer's columns carry each one's type.

So the compile's columns travel with its SQL. `/core.query.compile` already
returns them (`CompiledQuery.Columns`). The store keeps them beside the SQL,
in memory and in `compiled_sql` (a new `columns` jsonb, capped like `input`).
On a SQL run the api:

- refuses the answer unless the header's fields are exactly the stored
  columns' names, in order, before any batch is kept. A mismatch deletes the
  stored row and the request reruns as `lang: "aql"`, as a plan change does
  today;
- gives masking and the result writer the stored columns, not anfra's
  header.

The masking proof on the SQL itself (`masking.verify`) is unchanged. It reads
the SQL, not the header.

## The data source

`data_source` is the dataset's own `data_source_name` from the served AML,
which the api already reads (`definitions`). Every template dataset names
`serve`. It is stored and MAC'd with the SQL, and anfra refuses a name the
repo lacks.

## Paging

Nothing changes. The governed read streams without `page_size`: `admit`
drops it for a stream (`engine.ts`), so the SQL anfra runs today already
equals the SQL it compiles (that is why `stream.matched` holds on a hit). The
api truncates at its row cap and pages the stored result as it does now.
anfra refuses a page with `lang: "sql"`, and the api sends none.

## Row rules

Unchanged in what they prove. Row values are joined into the input before
the compile, so they are in the compile key and in the SQL. The row-plan
proof runs on the SQL before it is sent. The stream's `compiled` event
carries the statement anfra runs, and the api still proves it before it
keeps a batch. It also checks it is byte-identical to the SQL sent.

A request a row rule shaped never reads or writes `compiled_sql` today. It
keeps that rule. Under row rules a SQL run is only ever the SQL compiled by
this request or held in this process's memory, so a scoped request still
drops its second compile.

## The integrity choice

Today a stored row is never trusted with what runs. The api proves it, anfra
compiles its own SQL, and a mismatch deletes the row and proves anfra's SQL
(`query.ts`, `compiled_plan_changed`). With a SQL run there is no second
compile to compare against. So the store itself has to be trusted, and
`compiled_sql` is writable by `api_rw`.

### In process only

Only SQL whose compile answer this process received is sent as SQL. Memory
entries carry their origin. An entry loaded from `compiled_sql` (the boot
preload, `takePreloaded`) or read from it on a miss runs as today, with
anfra compiling.

- No migration, no new key.
- It loses the gain after every restart and deploy. At boot the compile
  ahead preloads what `compiled_sql` holds and compiles only what it lacks,
  so preloaded queries keep the second compile until the next publish,
  catalog sync or UTC midnight compiles them here. To keep the gain, the boot
  pass would have to compile every planned query again: the whole cost
  `compiled_sql` exists to save.

### MAC under AUTH_SECRET

Each `compiled_sql` row carries an HMAC-SHA256 over the key, compiler,
dataset, AQL, input, compile digest, UTC day, data source, columns and SQL. It
uses a key HKDF expands from the masking key (so from `AUTH_SECRET`), with its
own info string, as `kept_answer` does (`kept-answer-store.ts`). A row whose
MAC does not check is a miss: it is deleted, and the api compiles the request
afresh. Without a masking key no row is read back at all.

- One migration: `mac`, `data_source` and `columns` on `compiled_sql`. Old rows
  have no MAC, so they are misses and are compiled again once.
- The gain survives a restart and a deploy for the rest of the UTC day.
- It is the trust model `kept_answer` already has, and that table holds
  answers, which skip anfra entirely. A row's SQL is no more sensitive than a
  kept answer's rows.

### What an attacker with write access to Postgres gains

"Write access" means `api_rw` or anything that can write `compiled_sql`,
without `AUTH_SECRET`.

| | Today | In process only | MAC |
|---|---|---|---|
| Plant SQL that runs | No: anfra compiles its own | No: rows never run as SQL | No: the MAC fails |
| Change a stored row | No: refused or replaced by anfra's | No | No: the MAC covers every field |
| Move a row to another key | No | No | No: the key is in the MAC |
| Put back a row the api wrote | Same SQL, nothing gained | Same | Same: the key holds the digest, compiler and day, so the SQL is the same |
| Delete rows | Costs a compile | Costs a compile | Costs a compile, and the read runs as today |
| Make a query refuse | Yes, with SQL that fails the proof | Yes | No: a row whose MAC fails is a miss, never proved |

Sending stored rows without a MAC is not an option. A planted row whose SQL
passes the proofs would run as written under anfra's reader credential. It
could read another mart table than the dataset Cerbos allowed, or return
made-up numbers on a page.

An attacker with `AUTH_SECRET` can already forge sessions and kept answers,
so neither option changes that case. Nor does either change what a caller
can do: no request input reaches `lang` or SQL.

### Recommendation: the MAC

The deployment that matters runs one api process and restarts at every
deploy. In process only would give the gain back at each deploy until the
next publish or midnight. The MAC keeps it, at the cost of one migration
and a key derivation `kept_answer` already proves. The memory entries this
process compiled skip the MAC check: the MAC guards only what comes back
from Postgres.

## What stops being checked

Today anfra's second compile also catches a compile key that misses an
input: the stored SQL differs from anfra's, and the row is replaced
(`compiled_plan_changed`). A SQL run would serve such SQL until the key
changes. Kept answers already rely on the same key alone, for rows rather
than SQL, so this is not a new kind of risk. The check stays, off the
critical path. The first time a process sends a key as SQL, it also asks
anfra to compile that key, after the answer is sent. A difference deletes the
row and its kept answers and logs `compiled_plan_changed`, as today. That
costs one anfra compile per key per process, not one per read. The compile
ahead cannot do this check: it skips a key it already holds.

## Expected gain

From the measurements above, assuming the run after a SQL send costs what
anfra's run costs after its compile today:

- A raw read of held SQL (after a publish, a catalog sync, midnight, or an
  earlier read in the UTC day): about 640 ms less on the template's Profit
  page, from a median of 1.55 s to about 0.9 s.
- A read the api compiles fresh: one compile instead of two. About 650 ms
  less on the same page, from 2.1 s to about 1.45 s.
- The larger real project: 145 to 310 ms less on its first read after a
  publish.
- anfra does one compile less per raw read, so its processes are free
  sooner under load.
- A kept answer is unchanged: it already skips anfra.

These are estimates until the build is measured on the test VM with the same
publish run.

## Tests, when built

Each in `*_security_test.ts` beside the code:

- No route, MCP tool or input can make the engine send `lang` other than
  `aql`, or any `data_source`, except through `runCompiled`.
- A `compiled_sql` row with a wrong, missing or moved MAC never runs as SQL
  and is never proved: it is a miss, it is deleted, and the api compiles
  afresh.
- A header whose fields differ from the stored columns refuses before any
  batch is kept.
- Masking on a SQL run masks the same columns as on an AQL run, for a viewer
  and a clear reader.
- A row-scoped request never reads `compiled_sql`, and sends as SQL only what
  it or this process compiled.
- `grants_security_test.ts` pins the new columns' grants.

## Not in scope

- anfra#199 stays open. An upstream compile-then-execute handle would give
  the same gain without the rule change, and the api would switch to it.
- The non-streamed `query` path, exports and syncs keep `lang: "aql"`.
