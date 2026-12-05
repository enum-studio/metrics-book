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
  (`SOURCES__SHOPIFY__ACCESS_TOKEN`).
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
```

The pipeline that loads a source is the package named for its raw schema
(`raw_shopify` is loaded by `pipelines/shopify/`), and its README's `## Schedule`
section is where the schedule is read. A source's owner is the owner of its
`meta: {domain: <domain>}` in `access/domains.yml`.

Known quirks are the facts a newcomer would otherwise learn by breaking
something: limits, late-arriving records, fields the system fills only
sometimes.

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
