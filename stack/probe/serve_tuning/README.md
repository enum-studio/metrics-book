# Where a served read's warehouse time goes

Evidence for tuning how DuckDB serves the published marts on the `duckdb`
warehouse. `run.sh` brings up the example project's dev stack with the sample
data at a chosen scale, then `probe.py`:

- reads each heavy page once through the api with an empty compiled-SQL store,
  and keeps the SQL anfra ran for it;
- reports each served mart's files, row groups and bytes (`duck.py layout`);
- runs every page's SQL in a plain DuckDB on the serve file, with and without
  the Parquet metadata cache, with a profile (`duck.py profile`);
- starts a fresh anfra per variant and round, hardened and sized as the stack
  runs it, with the setting under test in the data source's path, and times
  the first query, the first pass over every page, warm passes and passes with
  three queries in flight, with the generation's files in the page cache or
  evicted from it.

Run it on a test VM through its slot, never beside other work:

```bash
stack/dev/test-vm.sh proof <sha> -- env OUT=<folder outside the clone> SCALE=10 \
  bash stack/probe/serve_tuning/run.sh
```
