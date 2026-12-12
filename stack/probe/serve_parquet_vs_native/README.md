# Serving Parquet views against native tables

Evidence for `docs/decisions/serve_storage.md`. `bench.py` builds a synthetic
mart (`gen`), rewrites it in other layouts (`layouts`), writes the serving files
(`serve`), and times a 13-query page per option in fresh processes (`run`),
hashing every answer. Run it on a test VM, never beside other work:

```bash
python bench.py all --root <folder> --orders 50000000 --rounds 3 --passes 4 --out results.json
python bench.py clean --root <folder>
```

The 50 million order run writes about 23 GB under `<folder>`. Each result
carries the host load average before and after.

## Through anfra: views, a frozen catalog and native tables

`anfra_bench.py` serves one generation to anfra three ways and sends each page
block's AQL to `core.query` as the api sends it, streamed. A block's warehouse
time is anfra's `executing_query` step, the number the api's server timing
reports as `warehouse`. CPU and memory are the anfra container's cgroup. Each
variant gets a fresh anfra per round, hardened as the api's test fixture runs
it (2 CPUs, 2 GB), with DuckDB's `ducklake` extension mounted read-only for the
frozen catalog. Rounds shuffle the variants; answers are hashed and compared.

- `pages.json`: the template's Overview, a Breakdowns page of 12 tables over
  orders, and the template's 119 golden queries as a cross-page set.
- `make_generation.py`: a synthetic generation from the template's publish,
  every table with id columns copied `--factor` times with its ids offset per
  copy, written through DuckLake with the build's lake options, and a views
  file written by the runner's own `lake.view_sql`.
- `vm_run.sh`: the whole run on a VM checkout, factor 620 (about 4.6 GB of
  Parquet over the template's build: 7.4 MB a copy), cleaning up after itself. `summarize.py` prints the medians.

On a laptop, over the template's own publish:

```bash
uv run python anfra_bench.py --views <state>/anfra_config/serve-<run>.duckdb \
  --catalog <state>/build/marts/<run>/.lake.ducklake --mount <state> \
  --out <folder> --pages pages.json --semantic templates/ecommerce/semantic \
  --ducklake-ext <folder holding ducklake.duckdb_extension for the container>
```
