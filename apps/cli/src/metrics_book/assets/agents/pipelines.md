# Sources, pipelines and where secrets go

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add or change a dlt source, its dropped columns, its catalog entry or its Python packages.

A new source fills staging contracts: see `mb templates guide ecommerce`, "Source adapters".
Intermediate models read contract models only.
Run `mb templates remove ecommerce --sample-only` once your own data fills them.

For extra pipeline dependencies, edit `pipelines/requirements.in`, then run
`mb python-packages-lock --dry-run --json` and
`mb python-packages-lock --json` from the project root or any subfolder.
The compiler targets the jobs image's Python minor on Linux arm64 and amd64,
refuses conflicting pins, missing input and differing dependency sets, and writes
hashes without a local-path header. See `mb python-packages-lock --help`.
`.metrics_book/standards/pipelines.md` gives the rules and recovery command.
Review the whole lock: each package can run in every pipeline's uid 1000 child,
read that pipeline's credentials and write the build and marts stores.

A source that carries a column nobody needs in the warehouse (sensitive or
heavy) leaves it out before the load in `pipelines/<name>/pipeline.yml`:
`resources: {customers: {drop: [notes], pseudonymize: [email]}}`. Pseudonymize
only a column used to join, count or deduplicate; it needs the core secret
`PIPELINES_PSEUDONYMIZE_KEY`, which a person makes with `mb secrets generate`.
Never encrypt, rename or derive a column before the load: that is dbt's. The
same file sets `timeout_minutes`, `buffer_max_items`, `file_max_bytes` and
`extract_workers`; `mb check` validates it. On `duckdb`, `store: lake` there loads
the package into a DuckLake, for JSON documents and large tables that change a
little each load; its dbt source then says `database: raw_lake`. `frozen: <reason>`
says a source is a one-time copy, so its age is no freshness warning, and
`copied_on: <YYYY-MM-DD>` the day of the copy; never set it on
a source whose load is broken or waits for a login. Rules and refusals:
`.metrics_book/standards/pipelines.md`, Before the load.

`pipelines/<name>/catalog.json` says what the catalog shows of a source (`name`
is what readers call it, one per source, at most 60 characters):
`owner` (256 characters), `description` and `grains` (4,000 each) and `labels`
(20). A longer text is published cut, ending with "…", and `mb check` only warns.
Anything else wrong is refused by `mb check` and left out by a run. Long label
texts (500) are cut the same way. Rules: `.metrics_book/standards/pipelines.md`,
What the catalog says of a source.
