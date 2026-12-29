# Pipelines (dlt)

Every source system is loaded by one dlt package, and the raw tables it
writes say what the source said, no more. Business names and business logic
start in dbt staging (`sql.md`). This holds for the template's
`sample_ecommerce` source and for every package in a project's
`pipelines/`.

## A pipeline is a package

```
pipelines/shopify/
  __init__.py   defines `source`, a @dlt.source function
  README.md     system, auth, resources and their grain, schedule, known quirks
  tests/        tests against recorded responses
```

- `pipelines/<name>/__init__.py` defines `source`. dlt resolves its
  arguments from config and secrets, so in a container they come from
  environment variables named `SOURCES__<NAME>__<ARG>`
  (`SOURCES__SHOPIFY__ACCESS_TOKEN`). `secrets.yml` declares each name, a
  setting's too: jobs drop a name it does not declare. A setting such as a mode
  lists its `plain_values` there, or its value counts as a secret.
- The runner runs it as pipeline `<name>` into dataset `raw_<name>`,
  through the warehouse's dlt destination. Nothing in the package names a
  destination, so the package loads into any warehouse the project picks.
- The template's package is `sample_ecommerce`, so its raw schema is
  `raw_sample_ecommerce`.
- `raw_records` is reserved for the core's published records. A project
  pipeline package named `records` fails `mb check` with
  `pipelines.reserved_name`. Use another name, such as `record_source`.

Published record types load after project pipelines, with replace semantics.
Their declared fields become typed columns in `raw_records.<type>`.
Published numbers use `decimal(38,9)`. A value that cannot fit exactly,
including a nonzero digit beyond nine decimal places, refuses the load with
`records.number_precision`. No published business amount is rounded.
Core metadata columns are `_record_id`, `_entity_key`, `_author`,
`_created_at` and `_updated_at`; the leading underscore keeps them separate
from declared field names. Empty types still have a table to join.
Numbers reflect the last chain load, while the record screen is live.

Disabling publication or deleting a previously published record type needs a
reviewed `warehouse_drops.yml` entry for `raw_records.<type>`. Without it,
`mb check` refuses with `records.drop_required`. List that table under
`relations` with schema `raw_records`; the core preserves active published
types and other tables. Prune applies the entry through the existing reviewed
drop path. The records and their history in the app database are retained.

A source may start from dltHub's [verified sources](https://dlthub.com/docs/dlt-ecosystem/verified-sources/)
([code, Apache-2.0](https://github.com/dlt-hub/verified-sources)).
Read the code first: it runs in `jobs` with that source's credentials.
Copy only the package, never `.dlt/secrets.toml`, and record its commit in the README.
A package imports only libraries the jobs image holds, including reviewed
packages from `pipelines/requirements.lock` (Checks below).
A client following a next-page URL checks its host against the source's allowed
host before sending credentials. Tokens go in headers, never query strings.

## Names

- **The package** is named after the system, in snake_case: `shopify`,
  `google_ads`, `sample_ecommerce`.
- **Resources** are named for the system's objects, in the plural:
  `orders`, `order_lines`, `refunds`.
- **The raw schema** is `raw_<source>`, and the pipeline's name is the
  source's name.

## Raw stays faithful to the source

dlt's snake_case normaliser names the columns. Nothing else renames them,
and no business logic runs in Python. Business names start in staging.
Because of this, a raw table can always be reloaded and compared with the
source, row for row.

- Right: the `orders` resource yields the API's records as they come;
  `stg_orders_base__shopify_orders` renames `total_price` to
  `order_total_incl_vat_eur` and sets `is_test_order`.
- Wrong: the resource renames `total_price`, converts cents to euros, or
  drops test orders before yielding them. The raw table then matches
  neither the source nor the model, and a reload cannot show which is
  wrong.

Filtering by what the API call asks for (records updated since the cursor)
is not business logic, and belongs in the resource.

Two things are not renaming or business logic and happen before the load:
leaving a column out, and pseudonymizing one (Before the load, below). The
package's `pipeline.yml` names each, so a reader of the raw table knows
where `notes` went and why `email` reads `p_3f9a...`.

## Every resource declares

| Declaration | Rule |
|---|---|
| `primary_key` | always; a list when the key spans columns (`["date", "platform", "campaign_id"]`) |
| `write_disposition` | `merge` for records that change (orders, customers, products); `append` for events that never change once written (page views, log lines) |
| an incremental cursor | wherever the source can return records changed since a value: `dlt.sources.incremental("updated_at")` |
| column hints | every money column as `decimal`, precision 18, scale 4; every timestamp as `timestamp` with its time zone; every date as `date` |

```python
from collections.abc import Iterator
from typing import Any

import dlt
from dlt.common.schema.typing import TColumnSchema
from dlt.sources import DltResource
from dlt.sources.helpers.rest_client.auth import APIKeyAuth
from dlt.sources.helpers.rest_client.client import RESTClient

MONEY: TColumnSchema = {"data_type": "decimal", "precision": 18, "scale": 4}
TIMESTAMP: TColumnSchema = {"data_type": "timestamp", "timezone": True}


@dlt.source(name="shopify", max_table_nesting=0)
def source(
    shop_api_url: str = dlt.config.value,
    access_token: str = dlt.secrets.value,
) -> Iterator[DltResource]:
    auth = APIKeyAuth(name="X-Shopify-Access-Token", api_key=access_token)
    yield orders(RESTClient(base_url=shop_api_url, auth=auth))


@dlt.resource(
    name="orders",
    primary_key="id",
    write_disposition="merge",
    columns={
        "total_price": MONEY,
        "created_at": TIMESTAMP,
        "updated_at": TIMESTAMP,
    },
)
def orders(
    client: RESTClient,
    updated_at: dlt.sources.incremental[str] = dlt.sources.incremental(
        "updated_at", initial_value="2024-01-01T00:00:00Z"
    ),
) -> Iterator[list[Any]]:
    yield from client.paginate(
        "orders.json",
        params={"status": "any", "updated_at_min": updated_at.last_value},
        data_selector="orders",
    )
```

- The resource takes its client as an argument, so a test can hand it one
  that replays recorded pages.
- The incremental cursor as a default argument is dlt's own idiom. Ruff's
  bugbear rule B008 would flag it, so `ruff.toml` lists
  `dlt.sources.incremental` under `extend-immutable-calls`.
- Paths and parameters are the system's own (`status=any` and
  `updated_at_min` are Shopify's). Read its API documentation; never guess
  them.

### Load strategies

- `merge` on DuckDB is dlt's `delete-insert`, its default. dlt has no
  `upsert` on DuckDB's build file; the raw lake (below) has both,
  and `delete-insert` is right there too.
- `replace` keeps dlt's default, `truncate-and-insert`. Raw tables are never
  served, and a failed load stops the chain before `publish`, so no reader
  sees the table empty.
- Write `write_disposition={"disposition": "replace"}` when a replaced
  resource also has an incremental cursor. The shorthand `"replace"` resets
  the cursor's state on every run.
- `append` without a `primary_key` can load a page twice when a load fails
  part way and runs again. Give an append resource its key, and dedupe in
  staging on it.
- dlt runs one load package at a time per pipeline, keeps its files on disk
  while it works, and deletes them once loaded. A load that would hold more
  than the operator's ceiling at once stops with `load.scratch_ceiling`:
  load less at once with a cursor or a smaller first window.
- `TMPDIR` is the package's own folder beside dlt's, on disk, counted
  against the same ceiling and removed after the package. A source that opens
  its own DuckDB connection sets `temp_directory` under it, so a spill never
  lands in the container's small in-memory `/tmp`:

  ```python
  from metrics_book import duckdb_open

  connection = duckdb_open.connect(config={"temp_directory": os.environ["TMPDIR"]})
  ```

- The load's own DuckDB opens its own load files and nothing else, so
  `dlt.current.pipeline().sql_client()` cannot read another file or attach a
  database: DuckDB answers "file system operations are disabled by configuration".
  A source that needs one opens its own connection, as above, and yields the rows
  or hands over a file. Close every `sql_client()` before the source ends: the load
  cannot set up its own connection while one is open on the build file.

- A very large file loads fastest as a file: the source writes Parquet with
  its own DuckDB and hands it over with `dlt.mark.with_file_import(path,
  "parquet", rows, hints=...)`, so no row passes through Python. Compact
  small row groups to about 122,880 rows as it writes; a footer with many
  thousands of them takes memory DuckDB's limit does not count.

## Before the load

dbt does every business transformation. Before the load, a source may do two
things, and only for one of two reasons:

| Before the load | Why | Never this |
|---|---|---|
| **Drop a column** | It is sensitive and never needed (national ids, free-text notes), or heavy and never needed (HTML bodies, base64 images, raw payloads) | Dropping a column "we probably won't need" |
| **Pseudonymize a column** | It is needed only to join, count or deduplicate on (an email, a phone number, a customer id) | A column analysed by its value |

How each kind of resource takes them:

| The resource yields | Drop | Pseudonymize |
|---|---|---|
| Records (dicts) | Yes | Yes |
| Arrow tables or record batches, pandas frames | Yes | Yes |
| A file it wrote itself (`dlt.mark.with_file_import`) | The source leaves the columns out where it writes the file; the load proves it from the Parquet schema | No: yield Arrow batches or records for that resource |

Both run in the extract step, before dlt writes a file. A dropped or
pseudonymized value never reaches dlt's working files on disk, the
warehouse, the backups or anything downstream.

- **Ask the system for less first.** A `fields=` or `select=` parameter,
  or a column list in the export query of a source read from a database or a
  warehouse, beats a drop, because the column never crosses the network
  either. Drop only what the system cannot leave out.
- **"Never needed" is a business decision.** Two free-form JSON columns of
  event properties can be most of an event table's bytes and feed no metric
  today. Leave them out of the mart, which speeds the build, and keep them in
  raw until the owner of the data decides no metric will ever want them: a
  dropped column cannot be loaded back without a full reload from a source
  that may no longer hold it.
- **Never encrypt a column before the load.** Ciphertext changes on every
  write, so nothing joins or deduplicates on it, and dbt cannot decrypt it
  unless the key is in the warehouse, which defeats the point. A value nobody
  may read in the warehouse is dropped. Encryption at rest is the host's
  disk encryption (deploy/vm.md).
- **Never rename or add a column before the load.** dlt's normaliser names
  columns; staging renames and derives.
- **A pseudonymized column is still personal data.** It keeps its `pii` tag
  (Personal data, below). Only a drop removes the data.
- **A drop or pseudonym starts at the next load.** dlt never drops a column
  from the warehouse, so rows already loaded keep the clear value. To clear
  them, reload the source in full and list its raw tables in
  `warehouse_drops.yml`. Its pull request states any change to a closed
  period's numbers in `expected_changes`.

### pipeline.yml

A package names its columns, and the few dlt settings that depend on its
source, in `pipelines/<name>/pipeline.yml`. The file is optional; `mb check`
validates it, and the load child applies it. Column names are the
record's top-level fields, after dlt's snake_case normaliser.

```yaml
timeout_minutes: 120        # default 360; the load stops the package after it
buffer_max_items: 1000      # rows dlt holds per table before writing; default 5000
file_max_bytes: 67108864    # rotate dlt's files at this size; default none
extract_workers: 5          # threads for parallelized=True resources; default 5
store: lake                 # raw tables in a DuckLake; default build (below)
frozen: One-time copy of the old shop system.  # why it brings no new rows (below)
copied_on: 2024-06-30       # the day of the copy; only with frozen
resources:
  customers:
    drop: [notes, avatar_base64]
    pseudonymize: [email, phone]
```

- Lower `buffer_max_items` for a source whose records are wide; dlt holds
  that many per table in memory.
- `drop` and `pseudonymize` name top-level columns. A source loads lists and
  objects as one JSON column (Nested data, below), so a drop takes the whole
  JSON column; a key inside it is staging's to leave out. A name with `__`,
  dlt's join of a nested field, is refused: the load sees only top-level
  fields, so it would match nothing.
- A source that opens its own DuckDB sets `memory_limit` well under the
  container's memory: the core limits only dlt's own connection, and a
  Parquet footer DuckDB reads sits outside any limit.
- A pseudonym is `p_` and 32 hex characters: a keyed HMAC-SHA256 of the
  value as text, under the core secret `PIPELINES_PSEUDONYMIZE_KEY`. The same
  value gives the same pseudonym in every source while the key is unchanged,
  so a customer joins across systems. It hashes the exact text: `A@x.com`
  and `a@x.com` differ, as they do in the source.
- Pseudonymize takes text and whole numbers. A missing value stays missing.
- A person sets the key with `mb secrets generate PIPELINES_PSEUDONYMIZE_KEY`
  or `mb secrets provision`. Rotate it only when it leaks: every pseudonym
  changes, so each source that uses it needs a full reload.
- The load refuses, before it reads a row, a resource the source does not
  have (`pipelines.resource_unknown`); a dropped primary key, merge key,
  cursor or hinted column; and a pseudonymized cursor or a pseudonymized
  column hinted as anything but text (`pipelines.column_conflict`). A
  pseudonymized primary key is fine: the pseudonym is as unique as the key.
- A source that writes its own file reads what to leave out with
  `columns_dropped_before_load`, so the list lives only in pipeline.yml. The
  load refuses the file (`pipelines.column_conflict`) when its Parquet schema
  or its hints still hold a dropped column:

  ```python
  from metrics_book_runner.pipeline_privacy import columns_dropped_before_load

  dropped = columns_dropped_before_load("events")
  exclude = f" exclude ({', '.join(dropped)})" if dropped else ""
  connection.execute(
      f"copy (select *{exclude} from read_parquet('{source}')) to '{target}' "
      "(format parquet, row_group_size 122880)"
  )
  ```
- Each `dlt_resource` step records `detail.before_load`: how many records
  each named column was dropped or pseudonymized in. A column at 0 in a run
  that loaded rows is a name that matched nothing; check its spelling.
- Everything else about how dlt runs is the core's, and pipeline.yml refuses
  it: docs/decisions/runner.md, dlt in production.

### A frozen source

A Page warns when an input has had no new rows for 36 hours, and its source has not
answered in that time that it has none ("A load that brings nothing", below). A one-time
copy of an old system never loads again, so say so with `frozen:` and the reason, in
at most 200 characters. Its inputs then read "Frozen, through 4 Dec" and never
count as behind, and the Page's age is that of its other inputs. **Data
sources** says "One-time copy, 30 Jun 2024", with the day from `copied_on:`: the
day the copy was made, which the load cannot know. Leave `copied_on` out when
nobody knows it.

- Only for a source that is meant to bring no new rows. A source that waits for
  a login or whose load is broken is behind, and must keep warning.
- The package still runs in every load. Its resource must pass without the old
  system, for example by yielding no rows once the copy is in.
- When a frozen source brings rows again, the load's log says
  `pipelines.frozen_source_loaded` and the resource's step carries
  `frozen_source_loaded`. A new copy is fine; for a source that loads, remove
  `frozen`.
- A frozen input with no load date still warns, whatever its source answers: nothing says how far
  its data goes. A failed load of the package takes its dates away, since it may
  have written a part, and a later load of 0 rows does not bring them back. Load
  the copy again to clear the warning; the log line above is then expected.

### A load that brings nothing

**Data sources**, and the **Data freshness** list of a Page, tell the cases apart by what
each resource hands dlt:

| The resource | Means | Data sources says | A Page's Data freshness says |
|---|---|---|---|
| yields rows | it asked its source | when it loaded | "Loaded 26 Dec, 06:35" |
| yields empty pages alone (`yield []`) | it asked, and there was nothing new | when it loaded | "No new rows since 16 Dec. Checked 26 Dec, 06:35", without the first date where no load date is on record |
| yields rows, and a filter or its incremental cursor leaves out every one | it got what it already had, as from a file nobody replaced | when it loaded | the last load or check, and "Behind" once it is 36 hours old |
| yields nothing at all | it asked nobody: no login yet, or a file that has not changed | "No new rows since 8 Dec 2026", once 36 hours have passed | the last load or check, and "Behind" once it is 36 hours old |
| yields nothing, and no row ever came | the source waits for its first load | "Not loaded yet" | "Behind. No load record" |

In that list a failed load takes back what the loads before it said, until the source
answers again.

Whether a resource asked also decides which day a Page's changes end on
(`docs/decisions/pages.md`, "A change ends on the last complete day"). A resource that asked its source moves that
day on, with rows or without. One that yields nothing leaves it where it was, so every
change over its table ends there too. Yield `[]` for a file that you looked at and
know to be still current, and mark a copy that never changes again as `frozen`. Yield
nothing when a new file should have come and did not.

So a resource that asks for changes and gets none yields the empty page it got.
`RESTClient.paginate` does that by itself. A filter the source adds to a resource
runs first: one that leaves out every row leaves nothing to see.

The Data freshness list counts an empty page only where it can mean one thing:

- **No row came with it,** before any filter. An API that sends the last row again on
  each load, because it compares with "at or after", never has nothing new: ask for
  what came after the cursor, or yield `[]` when you know every row.
- **The resource fills one table.** Its child tables (`<table>__<field>`) follow. Of
  several tables the page does not say which it is about, and one skipped would look
  checked. A new `table_name` counts too, since dlt keeps the old table in its
  schema. Give each table a resource of its own.
- **The resource is no transformer.** The empty page may come from rows that its
  parent left out.
- **No other resource of the source writes to that table,** whether this load runs it
  or not. dlt names one of them as the table's own, so its page would also speak for
  one that stopped. Where a resource has a function for its `table_name`, nobody can
  say which tables it writes, and no other resource of the source gets a check.
- **The resource does not `replace` its table.** There an empty page takes the rows
  away, so the last ones are not still there.
- `dlt.mark.materialize_table_schema()` makes the table and is no page. Where the
  source was asked, yield `[]` as well.

One case stays unseen: a resource that names the table only as its rows come, with
`dlt.mark.with_table_name` or `dlt.mark.with_hints`, on a night when it yields nothing.
The same goes for a night when all its rows are left out, before or after they get that
name, where an `add_map` or a transformer gives it. Then the empty page of the table's
other resource counts. Give a table that several resources write to as `table_name` on
each of them.

### Raw tables in a lake

On the `duckdb` warehouse `store: lake` loads a package into a DuckLake beside
the build file instead of into it. Choose it for a source that lands whole
documents as JSON, or whose tables are large and change a little each load: the
build file never gives back the room of replaced rows, and the lake does. Leave
`store` out for everything else.

- The dbt source names the lake, or `mb check` refuses it
  (`pipelines.source_database`):

  ```yaml
  sources:
    - name: shop
      database: raw_lake
      schema: raw_shop
  ```

- Partition a large table by a column that a load changes little of at a time,
  such as a month, with dlt's own hint: `columns={"month": {"partition": True}}`. dlt sets it when
  it makes the table, so write it before the first load.
- `lake_raw_copy` runs once a week, before that day's dbt build. It copies the
  lake into a new one, compares every table, and then puts the new one in the old
  one's place. The next load or build removes the old one. A row that was deleted or
  replaced is then off the disk: about a week after it, and at most two weeks when a
  build runs daily. Old versions of the data are gone with each copy: never plan to
  read an earlier state from the lake.
- A copy that fails changes nothing and does not stop the build. The first build
  a day later tries again, and `mb ops doctor` says `raw_lake_copy` until one
  works: the two weeks then no longer hold.
- A copy needs room for a second lake, and leaves as much free as the build after it
  may write: the build file and the marts' lake once more. Without that room it does
  not start (`build.disk_floor`), and one that is stopped gives its room back. A copy
  takes about a minute per GB. Past about 50 GB the lake is the wrong place.
- Never remove `raw_lake.ducklake` alone. It says where every row is and where each
  load goes on from. Without it every load and build is refused
  (`lake.catalog_missing`) and nothing is deleted; `docs/operations/serving-state.md`
  says what to do.
- Keep the build file's path as the jobs container sees it (`warehouse.settings.path`).
  The catalog holds the full path of its data, so a lake that was moved to another path
  is refused (`lake.option_refused`): move it back. The volume itself may move to
  another disk or server when it is mounted at the same path. A new path without the
  `raw_lake` folder is a new lake, and each source is read from its start.
- A core before the first one with `store` refuses the setting
  (`pipelines.settings_invalid`), so after going back to one no pipeline loads. What is
  published stays served, and the lake stays as it is. Go forward again, and each load
  goes on from its place. If the project must load on the older core meanwhile, give
  the package a new name without `store`, as for a move below: it reads its source from
  the start into the build file. Never do that under the old name: with the schema in
  both stores, the newer core refuses the package whatever `store` says.
- The two weeks cover this disk. The nightly backup holds the app database and not
  the lake, but an image of the whole server that a host or a person makes holds a
  deleted row for as long as that image is kept.
- Do not load whole documents that describe people into the lake yet. Every
  pipeline, every dbt model and every preview runs as the same user and can read
  all of it, as they can in the build file, and a whole document holds fields
  nobody listed or tagged. The rules of this page on leaving out, dropping and
  pseudonymizing columns hold before the load in both stores.
- Set `store` before the first load. A package whose tables are already in the
  other store is refused (`pipelines.store_moved`). To move one, give it a new
  name, load it from the start, point the dbt source at the new schema and drop
  the old one through `warehouse_drops.yml`. Check first what a load from the
  start costs the source.
- `warehouse_drops.yml` drops a schema of the lake like one of the build file. Name
  the whole schema: an entry that names single tables in the lake waits with
  `prune_raw_lake`. The rows leave the disk with the first load or build after the
  next copy.

## Nested data

dlt only loads; dbt does every transformation. Every source sets
`max_table_nesting=0`, so a list or an object inside a record loads as one
JSON column on that record, as the system sent it. dlt then makes no child
table (`<table>__<field>` linked by `_dlt_parent_id`) and flattens no object
into `<field>__<key>` columns. dbt staging unnests the JSON with the macros in
`transform/macros/json_values.sql` (`modeling.md`, Lists, JSON and structs).

```python
@dlt.source(name="sample_ecommerce", max_table_nesting=0)
def source(...) -> Iterable[DltResource]: ...
```

- A `Decimal` inside the JSON is written as a decimal string, such as
  `"12.5000"`, so money keeps its decimals until staging casts it.
- Column hints cover the record's own columns only. A key inside the JSON
  gets its type where staging casts it.
- JSON holds no NaN, infinity or UUID. The load writes NaN and the infinities
  as null and a UUID as text, in a column of its own and inside the JSON. A
  transformer reads its parent's rows after that step. A whole number outside
  64 bits stops the load: yield it as text or as a `Decimal`.
- `_dlt_id` stays on each row as dlt's load key. No model joins on it: a child
  row links to its parent by the parent's own key.

## Secrets

A credential is read with `dlt.secrets.value`, never `dlt.config.value`.

- Every secret a source needs is a name in `secrets.yml`: the container
  that uses it (`jobs`), a description, whether it is required, and how
  often it is rotated. A person sets the value with `mb secrets set`.
- The source reads it as an argument defaulting to `dlt.secrets.value`, so
  dlt takes it from the environment. Nothing reads a secret from a file in
  the repository; `secrets.toml` is gitignored and never exists here.
- Development uses the system's test account and the developer's own key,
  never production credentials.

The full rules are in `docs/security/agents.md`.

## Personal data

A resource that carries personal data (names, emails, addresses, phone
numbers) says which columns in its README. The dbt source tags each of them
`meta: {policy_tags: [pii]}`, a tag the project declares in
`access/policy_tags.yml`. Tag at the source: lineage carries the tag to every
model, mart and field downstream, and masking applies everywhere there, for
everyone who is not allowed to unmask it. The sample data holds one invented
personal column, `customers.email`, tagged this way.

Masking keeps the value in the warehouse and hides it on the way out. When
nobody needs the value itself, keep it out of the warehouse instead: drop it,
or pseudonymize it when it is a key (Before the load, above). A
pseudonymized column keeps its `pii` tag.

## README

Every source has a README in this shape, so an agent finds the same facts
in the same place for every system:

```markdown
# shopify

## System
Shopify's Admin API: the shop's orders, products and refunds.

## Auth
An Admin API access token with read_orders and read_products, as
SOURCES__SHOPIFY__ACCESS_TOKEN (listed in secrets.yml).

## Resources
| Resource | Grain | Primary key | Write disposition | Cursor |
|---|---|---|---|---|
| orders | one row per order | id | merge | updated_at |
| products | one row per product | id | merge | updated_at |

## Schedule
Hourly, in the chain job (stack.yml).

## Known quirks
Only the last 60 days of orders come back unless the token also has the
read_all_orders scope.

## Left out or hidden before load
customers.notes is dropped: free text, never needed. customers.email is
pseudonymized: needed only to join customers to Klaviyo's profiles.
```

A source with no `pipeline.yml` columns leaves the last section out.

The pipeline that loads a source is the package named for its raw schema
(`raw_shopify` is loaded by `pipelines/shopify/`), and its README's `## Schedule`
section is where the schedule is read. A source's owner is the owner of its
`meta: {domain: <domain>}` in `access/domains.yml`.

Known quirks are the facts a newcomer would otherwise learn by breaking
something: limits, late-arriving records, fields the system fills only
sometimes.

## Schedules

The chain loads every source and then builds. An entry of `schedules` in
`stack.yml` can also load some of them more often:

```yaml
schedules:
  - job: chain
    cron: "20 2 * * *"
    max_wait_seconds: 3600
  - job: load
    cron: "5 * * * *"
    max_wait_seconds: 600
    sources: [shopify]
```

- **`load` with `sources`** loads these packages and no other. The rest keep the
  rows and the load times they had. It does not load the published records, and it
  builds nothing: the next build reads the new rows.
- **A job of the project's own** (`jobs/<name>.py`) gets the list as
  `ctx.args["sources"]`, and decides what it means.
- **No other core job takes `sources`**, and each name must be a package in
  `pipelines/`. `mb check` refuses anything else.
- **By hand:** `mbr run load --args '{"sources": ["shopify"]}'`.

A chain with `skip_load` still needs a whole load that ended well. A later load of some
sources that failed holds such a chain back until each of them has loaded well again.

## Tests

Tests run against recorded responses, never the network:

- Record a response once from the system's test account, strip anything
  personal and every token, and keep it in `tests/recordings/`.
- Load the recorded pages with a real `dlt.pipeline(destination="duckdb")`
  in a temporary directory, then assert on what landed: the tables, the
  primary key, the write disposition, the cursor, and money columns as
  `DECIMAL(18,4)`.
- Load twice, the second time with a changed record, and assert that
  `merge` updated the row rather than adding a second one.

`sample_ecommerce` needs no recordings, because it generates its rows. Its
tests prove determinism, sizes, referential integrity and every pattern in
`docs/design/sample_data.md`.

## What the catalog says of a source

`pipelines/<name>/catalog.json` is optional. It holds what **Data sources**
shows of the package:

```json
{
  "name": "Web shop",
  "owner": "@acme/data",
  "description": "Orders and customers from the store.",
  "grains": {"orders": "One row per order."},
  "labels": ["shopify"]
}
```

`name` is what readers call the source, in at most 60 characters on one line, and
no two sources share one. Without it the page shows the folder's name, such as
"Shopify". A name that breaks a rule is refused and never shortened; a run then
shows the folder's name.

`owner` is at most 256 characters, `description` and each grain at most 4,000, and
`labels` holds at most 20 names, each once. No other key is read.

These are words, so a run never fails on them:

- A longer `owner`, `description` or grain is cut at its last whole word, ends
  with "…" and is published. The run reports it as "shown shortened, N of M
  characters", and `mb check` warns of it without failing.
- Anything else wrong (a type, a character the database cannot store, an unknown
  key, too many labels, a file that is not JSON) is left out: the whole key, so
  one grain that is not text drops every grain. `mb check` refuses it
  (`pipelines.catalog_invalid`).

Both are in the job's log and count as catalog warnings.

The catalog cuts other long texts the same way, and none of them fails a run:

- A label's `description` and `applies_when` in `labels.yml` show 500 characters.
  `mb check` warns of a longer one.
- A dbt test's description shows 2,000 characters, a model folder's summary 300
  and a quality score's title 300.
- Search holds the first 100,000 bytes of a description, and an embedding
  provider gets the first 8,000 bytes of a text. The description itself stays
  whole.

## Checks

Add optional Python dependencies to `pipelines/requirements.in`, then run:

```bash
mb python-packages-lock --dry-run --json
mb python-packages-lock --json
```

Run from the project root or any subfolder. The compiler uses
[uv](https://docs.astral.sh/uv/) `pip compile --generate-hashes --no-header
--no-annotate --only-binary :all:` for `x86_64-unknown-linux-gnu` and
`aarch64-unknown-linux-gnu`. Its Python minor version comes from the runner
image's pinned Python tag through the shipped `jobs_python_version.txt`;
`sync_assets.py --check` guards that copy. Both real image builds test it.
Core constraints come from the shipped `jobs_constraints.txt`. Conflicting pins
refuse as unsatisfiable and leave the lock unchanged. Missing requirements.in
refuses too; create it with the reviewed requirements before compiling. Install
uv on PATH first. `--json` returns one result; without it the command prints a
readable result. `mb python-packages-lock --help` describes recovery.

The compiler merges hashes only when both architectures resolve exactly the
same package versions. Different dependencies or versions produce
`python_packages.architecture_differs`, leave the lock unchanged and require
compatible requirements before a shared image lock can be built. No markers
or automatic union of different dependency sets is supported.
The output has only ASCII exact pins and lowercase SHA-256 hashes. The build
uses the same parser as `mb check` and passes only its canonical output to pip.
Local versions, options, inline comments, markers, tabs, encoding tricks and
symlinks refuse. Pip runs in an empty temporary directory and the build refuses
an existing package target or a directory in place of a copied project file.
Pip installs wheels only from PyPI, with hashes and no dependency resolution.
Review every lock change and its transitive dependencies in a pull request.
Added packages increase image size and can run in every pipeline's load child,
after core site-packages, as uid 1000. Without a lock, nothing is installed.

Pipeline code is Python, so `python.md` holds: ruff, mypy strict and pytest
run on it through `mb check`.
