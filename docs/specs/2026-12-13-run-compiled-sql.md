# Run the SQL anfra compiled, without compiling it again

Status: built, 14 December 2026. It changes load-bearing rule 4; Martin gave
the go-ahead on 14 December. A security review of the design (Opus, 13
December) approved it after its findings were folded in below, and the code
had its own. What was built narrower than written here is under "As built".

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
>    `apps/api/src/semantic/`. `ingest` never reaches it, and no SQL from a
>    caller, a file or the database does. The one exception is `runCompiled`
>    on the streamed governed read. It sends, on the dataset's own data
>    source, only SQL that anfra's `/core.query.compile` returned for the
>    request's full compile key: dataset, AQL, input with row rules joined,
>    the dataset's compile digest, compiler, and the UTC day where the SQL
>    depends on it. That SQL is either compiled by this api process or read
>    back under a MAC only the api can make, and runs only after this
>    request's row-plan, masking and function proofs passed on exactly that
>    SQL.

`docs/security/agents.md`, the threat model's anfra boundary and the
compile-once spec's "What must hold" change with it. The decision gets a
"when this stops being right" ("Assumptions", below).

## Which SQL may run this way

A governed read sends `lang: "sql"` only when all of these hold. Otherwise it
runs as today: `lang: "aql"`, with anfra compiling and the stream's SQL
proved.

1. **anfra compiled it.** The SQL is the `sql` of a `/core.query.compile`
   answer for this request's full compile key (`compiledSqlKey`: dataset,
   AQL, input with row rules joined, the dataset's compile digest, and the
   UTC day for day-keyed SQL), under this compiler (anfra's version and week
   start). Nothing a caller sends becomes SQL: no route, MCP tool or input
   can name `lang`, `data_source` or SQL.
2. **Its origin is trusted** ("Integrity", below): compiled by this process,
   or read from `compiled_sql` with a MAC that checked before it entered
   memory.
3. **This request proved it.** The row-plan proof, the masking proof and the
   function wall passed on exactly this SQL for this request. A dataset with
   none of the three configured (no tags, no row rules, no passthrough) has
   no proof before the run today, only the function wall on the streamed
   SQL. Such a read runs the function wall before it sends SQL, or keeps
   `lang: "aql"`; the build picks the first if it costs under a millisecond.
   Since 25 December 2026 a query with a breakdown and two or more measures is
   compiled and proved before the run there too, so that one whose total would
   be missing in some rows never runs (`docs/decisions/semantic.md`, "A total
   the breakdown does not split").
4. **Its columns travel with it and match the SQL** ("Columns for masking",
   below).
5. **The AQL has no `limit:` directive** ("Paging", below).
6. **No key mismatch is known for it in this process** ("What stops being
   checked", below).
7. **The request takes the streamed governed path** (`queryRows`). The
   non-streamed `query` path with `page_size`, exports and syncs keep
   `lang: "aql"`.

A kept answer's SQL (`keptAnswer.sql`) is never sent as SQL. It has its own
MAC, but no compile columns, and a kept answer skips anfra anyway.

## The capability

The engine gets one new operation, `runCompiled`. It is the only code that
may send `lang: "sql"` and `data_source`, and it takes a `RunnableSql`
value, never a string. (`CompiledSql` already names the store's interface in
`compiled-sql.ts`.)

- A `RunnableSql` is made at runtime in two places only: where `engine.ts`
  parses anfra's compile answer, and inside the store after a MAC check. It
  is a class with a private field, registered in a module-private `WeakSet`,
  so a structural copy or a value rebuilt from a string is refused. It
  carries the SQL, the compile key, the compiler stamp, the columns, the
  data source and its origin.
- It is carried through the store and `query.ts` as that value, never
  rebuilt.
- `createAnfraSender` and `createAnfraStreamSender` keep refusing `sql` and
  `data_source` exactly as now. `runCompiled` is a separate path with its
  own admission: `/core.query` with `dataset`, `query` (the SQL),
  `lang: "sql"` and `data_source`, and nothing else. `admittedJson` keeps adding
  `weekStartDay` and `timezone` to every AQL call; `runCompiled` sends no
  `input`, since anfra refuses one with `lang: "sql"`.
- `anfra-allowlist_security_test.ts`, which asserts both senders refuse
  `lang: "sql"`, stays as it is (rule 13). New tests cover `runCompiled`.

## Columns for masking

A SQL run's header carries the warehouse's names and types only. anfra
describes an AQL run's columns from its compile (`describeColumns` in
`run.go`): field name, model, semantic type and whether each is a measure.
Masking maps those to policy tags by position (`policiesByField[index]` in
`query-masking.ts`).

So the compile's columns travel with its SQL. `/core.query.compile` already
returns them (`CompiledQuery.Columns`). The store keeps them beside the SQL,
in memory and in `compiled_sql` (a new `columns` text column, capped like
`input`, MAC'd). They are checked three times:

1. **Before sending.** The compile columns' names must equal the SQL's output
   names, exactly and in order, from the plan parse the proofs already do. A
   mismatch keeps `lang: "aql"` for this key for the rest of the process, and
   so does a plan parse that cannot name every output (a `*`, or an
   expression without a name). This keeps a shape that always mismatches
   from costing a second warehouse run on every read.
2. **Merged as anfra merges them.** The answer's columns take the compile's
   metadata by name and the types (`arrow_type`, `db_type`) from the run's
   header, as `describeColumns` does.
3. **On the header.** Before any batch is kept, the header's fields must be
   exactly the compile columns' names, in order and byte for byte, with no
   case folding. The existing duplicate and row-width checks in `parse.ts`
   (`validateQueryRows`) still run. A mismatch refuses the answer, deletes
   the row, adds the key to the same process-wide list as check 1, and the
   request reruns as `lang: "aql"`.

Every consumer takes the merged columns: masking, the result writer, the
audit's `metrics` list, date grains and the kept-answer header.

Not yet confirmed from anfra-node's compiler: that `CompiledQuery.Columns`
lists every output in the SQL's order. Check 1 makes the design safe either
way; the build measures how often it falls back.

## The data source

`data_source` is the dataset's `data_source_name` from the served AML. The
project conventions allow only `serve`, so `runCompiled` pins `serve` and
refuses anything else. It is stored and MAC'd with the SQL.

## Paging

The governed read streams without `page_size`: `admit` drops it for a
stream (`engine.ts`). So the SQL anfra runs today already equals the SQL it
compiles, which is why `stream.matched` holds on a hit. The api truncates at
its row cap and pages the stored result as it does now. anfra refuses a page
with `lang: "sql"`, and the api sends none.

One AQL feature is applied outside the SQL: the `limit:` directive. anfra
strips `} limit: N` before compiling (`ExtractLimit`) and truncates the rows
itself, so the compiled SQL has no LIMIT. A SQL run would drop it. So AQL
that matches anfra's directive pattern (`\}\s+limit:\s*([^\n]*)`) never
runs as SQL. A test pins that a `limit: 10` read returns 10 rows either way.

## Row rules

What they prove is unchanged. Row values are joined into the input before
the compile, so they are in the compile key and the SQL. The row-plan proof
runs on the SQL before it is sent. The stream's `compiled` event carries the
statement anfra runs; the api still proves it before keeping a batch, and
checks it is byte-identical to the SQL sent.

A request a row rule shaped never reads or writes `compiled_sql` today, but
it does read the process's memory, which today can hold rows loaded from
Postgres. Under this design a row-scoped read sends as SQL only an entry
this process compiled. A memory entry that came from Postgres, even with a
valid MAC, runs as `lang: "aql"` for a scoped reader, as today.

## Integrity

Today a stored row is never trusted with what runs. The api proves it, anfra
compiles its own SQL, and a mismatch deletes the row and proves anfra's SQL
(`query.ts`, `compiled_plan_changed`). With a SQL run there is no second
compile to compare against. So the store has to be trusted, and
`compiled_sql` is writable by `api_rw`.

Memory today holds bare strings and does not say where they came from. Two
paths fill it from Postgres: the boot preload (`compiled-sql-store.ts`,
`memory.set` after the preload query) and a read that misses memory. Both
change under either option: every memory entry carries its origin and its
compiler stamp, and only entries marked trusted make a `RunnableSql`.

### Option 1: in process only

Only SQL whose compile answer this process received is trusted. Entries from
Postgres stay untrusted and run as `lang: "aql"`.

- No migration, no new key.
- It loses the gain after every restart and deploy. At boot the compile
  ahead preloads what `compiled_sql` holds and compiles only what it lacks,
  so preloaded queries keep the second compile until the next publish,
  catalog sync or UTC midnight compiles them here. Keeping the gain means
  compiling every planned query again at boot: the cost `compiled_sql`
  exists to save.

### Option 2: a MAC under AUTH_SECRET

Each `compiled_sql` row carries an HMAC-SHA256, as `kept_answer` does
(`kept-answer-store.ts`):

- **Key.** HKDF expands it from the masking key (so from `AUTH_SECRET`), with
  its own info string, never the masking HMAC itself.
- **Message.** A domain tag, then a canonical serialisation of the key,
  compiler, dataset, AQL, input, compile digest, UTC day, data source,
  columns and SQL. `input` is jsonb, which Postgres rewrites, so the MAC is
  over a canonical form, not the stored text: sorted keys, no whitespace and
  one fixed way of writing numbers. At read time the api rebuilds the same
  bytes from the parsed value; a form that drifted would make every row a
  miss, a cost but no exposure.
- **Check.** `timingSafeEqual`, under the current key only, never a list of
  past keys. The MAC is checked before any `memory.set` from Postgres: the
  boot preload, a read on a miss, and anything `keptUnread` feeds. A row
  whose MAC fails is a miss: it is deleted, never proved, and the api
  compiles afresh. The delete names the row version it read (`xmin`), so one
  that lands late cannot take the row written since. Without a masking key no row is read back at all.
- **Writes.** The `on conflict` upsert also sets `mac`, `columns` and
  `data_source`, and `api_rw`'s column `UPDATE` grant widens to match.
- **Migration.** `mac`, `data_source` and `columns` on `compiled_sql`. Old
  rows have no MAC, so they are misses and compile once more.

The gain survives a restart and a deploy for the rest of the UTC day.

### What a writer of Postgres gains

"A writer" means `api_rw`, or anything that can write `compiled_sql`,
without `AUTH_SECRET`. The table's keys are SHA-256 over parts anyone can
compute, and the writer can also read every row.

| | Today | Option 1 | Option 2 |
|---|---|---|---|
| Plant SQL that runs | No: anfra compiles its own | No: Postgres rows never run as SQL | No: the MAC fails before memory |
| Plant SQL through the boot preload | No | No: preloaded entries are untrusted | No: the MAC is checked on preload |
| Change a stored row | No: refused or replaced | No | No: the MAC covers every field |
| Move a row to another key | No | No | No: the key is in the MAC |
| Put back a row the api wrote, same key | Same SQL, nothing gained | Nothing: not run as SQL | Same SQL, unless the key missed an input: below |
| Put back a row the api deleted for a mismatch | anfra replaces it again | Nothing | Refused in this process; served at most once per new process until its background compile catches it |
| Delete rows | Costs a compile | Costs a compile | Costs a compile |
| Make a query refuse | Yes, with SQL that fails the proof | Yes | No: a failed MAC is a miss, never proved |

Sending stored rows without a MAC is not an option. A planted row whose SQL
passes the proofs would run as written under anfra's reader credential. It
could read another mart table than the one Cerbos allowed, or put made-up
numbers on a page. Today anfra's second compile is what stops it.

An attacker with `AUTH_SECRET` can already forge sessions and kept answers,
so neither option changes that case. Neither changes what a caller can do.
A masking key rotation turns every row into a miss.

### Recommendation: option 2, the MAC

The deployment that matters runs one api process and restarts at every
deploy. Option 1 would lose the gain at each deploy until the next publish or
midnight. Option 2 keeps it, at the cost of one migration and a key
derivation `kept_answer` already proves.

## What stops being checked

Today anfra's second compile also catches a compile key that misses an
input: the stored SQL differs from anfra's, and the row is replaced
(`compiled_plan_changed`). A SQL run would serve such SQL until the key
changes. That is a question of correct numbers (rule 15), not of access: the
per-request proofs still run.

It is more likely here than for kept answers. A kept answer's key holds the
runs and the digest of the whole served source. Compiled SQL is keyed by the
narrower per-dataset compile digest. So the check stays, off the critical
path:

- **A background compile.** The first time a process sends SQL it did not
  compile for this same request (SQL read from Postgres, or held in memory
  from an earlier request), it also asks anfra to compile that key after the
  answer is sent. A key this request just compiled is not checked: anfra
  would return the same SQL. The compile runs behind readers through the
  admission lanes and is audited like the compile ahead (`compile_ahead`,
  resource `compiled_sql`): one audit row per batch of keys checked, naming
  their count and the mismatches, never an input. A key a row rule shaped is
  never written to `compiled_sql` by it. The compile ahead cannot do this
  check: it skips a key it already holds.
- **On a mismatch** the api deletes the row and its kept answers, upserts
  anfra's fresh SQL with its MAC, logs `compiled_plan_changed`, and adds
  `(key, sha256(old sql))` to an in-process denylist for the life of the
  process. A writer who puts the old row back with its valid MAC finds it
  refused: denylisted SQL is a miss.
- **Compiler and day.** Memory entries carry the compiler stamp, and every
  entry is dropped when the stamp changes or any anfra process restarts, so
  an anfra upgrade under a running api sends an old compiler's SQL only until
  the next health check sees the restart, at most about 5 seconds. Day-keyed SQL compiled
  just before UTC midnight is not sent after it: the `DAY_TURN_MS` guard
  that `compiledSqlDay` applies to stored SQL applies to SQL runs too.

## Errors

A SQL run's error is withheld as an AQL run's is: redacted against the
caller's own AQL and input (`callerSent`, through `withhold`), never the
SQL. Otherwise every word in the compiled SQL would count as something the
caller sent, and an error could echo it back.

## Assumptions

Recorded in the decision, each with when it stops being right:

- anfra's query cache stays off (`ANFRA_QUERY_CACHE_ENABLED=0`). SQL runs are
  cached by their text with no dataset tag, so a clean by dataset would miss
  them if the cache were turned on.
- anfra serves the api ungoverned. If the core adopts anfra's own data
  permissions, SQL runs either fail or skip them.
- The api's compile digest is the authority on which definitions the SQL
  reflects. During a rolling deploy, SQL compiled before it keeps running
  against the new anfra until its key changes or the background compile
  catches it.
- anfra's query log records no dataset for a SQL run. The api's own
  `audit_event` and `query_execution` rows are unchanged.

## Expected gain

From the measurements above, assuming a SQL run costs what anfra's run costs
after its compile today:

- A raw read of held SQL (after a publish, a catalog sync, midnight, or an
  earlier read that UTC day): about 640 ms less on the template's Profit
  page, from a median of 1.55 s to about 0.9 s.
- A read the api compiles fresh: one compile instead of two, about 650 ms
  less on the same page, from 2.1 s to about 1.45 s.
- The larger real project: 145 to 310 ms less on its first read after a
  publish.
- anfra compiles once less per raw read, so its processes are free sooner
  under load. The background compile adds one compile per key per process,
  off the critical path.
- A kept answer is unchanged: it already skips anfra.

These are estimates until the build is measured on the test VM with the same
publish run.

## Tests, when built

Each in a `*_security_test.ts` beside the code:

- No route, MCP tool or input makes the engine send a `lang` other than
  `aql`, or any `data_source`, except through `runCompiled`; a `RunnableSql`
  rebuilt from a string or copied is refused.
- A `compiled_sql` row with a wrong, missing or moved MAC never reaches
  memory, by the boot preload or a read on a miss, and never runs as SQL.
- A planted row for a row-scoped reader's key never runs as SQL, with or
  without a valid MAC.
- A row put back after a mismatch is refused for the life of the process.
- Compile columns that differ from the SQL's outputs keep `lang: "aql"`; a
  header that differs refuses before any batch is kept.
- Masking on a SQL run masks the same columns as on an AQL run, for a viewer
  and a clear reader; the audit's `metrics` list is the same.
- AQL with a `limit:` directive returns the same rows either way.
- A SQL run's error never echoes the SQL.
- `grants_security_test.ts` pins the new columns' grants.

## As built

- SQL whose window moves with the clock (a timestamp literal, as "last 2
  minutes" gives) stays AQL: it would move while the query waits its turn.
- SQL with dates that no horizon reads is sent only by the request that
  compiled it, on the UTC day it compiled it.
- A `RunnableSql` carries a digest of its dataset, AQL and input, which the
  engine compares with the request. The compile digest and the day are in the
  key it is looked up by, and an entry's age, not a stamp of its own, tells
  whether anfra restarted since.
- An answer of held SQL is kept in memory at once, and in Postgres only when
  its check found the same SQL. A check that fails, or finds no room in the
  queue, drops the answer, so the next read runs and asks again.
- A dataset with nothing to prove runs SQL only when it is already held. A
  fresh compile for it would be a compile more, not less. The exception, since
  25 December 2026, is a query with a breakdown and two or more measures: it is
  compiled first, and that SQL is run.

## Not in scope

anfra#199 stays open. An upstream compile-then-execute handle would give the
same gain without the rule change, and the api would switch to it.
