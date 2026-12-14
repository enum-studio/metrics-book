# How a run's marts are served to anfra

**anfra reads each run's marts as native DuckDB tables. The sealed Parquet stays
the source of truth, and the views over it stay as the way to answer when a
run's tables cannot be served.** Decided on 14 December 2026. It covers the
`duckdb` warehouse only; how the marts are stored is in `ducklake.md`.

## Why

A page asks about nine questions of the marts. Through views, each one opened
every Parquet footer again, mapped the columns by field id and decoded Parquet,
whatever window it asked for.

On the template, a nine-query page spent 40 to 56% less warehouse time on
tables, with identical answers. A synthetic mart of 2.9 GB of Parquet (three
facts of 15 to 50 million rows) was asked 13 hand-written queries shaped like
anfra's, on a shared 16-core machine, at 4 threads:

| Served as | Warm wall time | CPU time | Memory | Disk per run |
|---|---|---|---|---|
| Views over Parquet | 4,931 ms | 12,112 ms | 319 MB | none |
| DuckDB tables | 1,187 ms | 4,137 ms | 646 MB | 0.93 times the Parquet |
| A copy in memory | 2,894 ms | 9,622 ms | 13,930 MB | none |

What was tried and left out:

- **Cheaper views.** A Parquet metadata cache, other row group sizes, snappy
  and no schema map each moved CPU time by about 10% or less.
- **A copy in memory.** It needs the marts' size in memory for every anfra
  process and 30 to 37 seconds to start one, and is slower than tables.
- **Sorting the tables by date and partner.** It added nothing over the date
  order the lake already writes.

## How

How publish makes them:

1. It seals the generation's Parquet as before, in private staging.
2. It refuses with `build.disk_floor` unless twice the run's Parquet is free
   above the floor, on the lake's disk and on the marts' disk, and both
   amounts when one disk holds them.
3. A uid 1000 child writes one DuckDB file on the lake's disk, `create table
   marts.<name> as <the view's SQL>`. `lake.view_sql` stays the one reader of
   the files, so a renamed, widened or added column reads as it always did, and
   rows keep the files' order.
4. The worker checks the marts' disk again for the size the file came to, then
   copies it into the generation as `.serve/serve.duckdb`, 0640, hashing the
   bytes it writes.
5. A second uid 1000 child opens the copy read-only and lists what it holds.
   The worker refuses with `publish.served_tables` unless that is exactly the
   recorded marts: the same `create table` statements and row counts, and no
   view, macro, index, sequence, type, constraint, comment or other schema.
6. The size and SHA-256 go in `.publication.json`, and the generation installs
   by one rename. The manifest then names the new file.

None of this holds the serving lock, and nothing switches until all of it is
done, so readers stay on the old run meanwhile. A failure at any step refuses
the publish and leaves the old run served.

When a kept run is served again, by a rollback, a restore or a start, the worker
hashes the whole file against the record first. A file that is missing, changed,
linked, writable by others or not alone in its folder is never named in the
manifest: DuckDB replays a `.wal` beside a file it opens. The run's views
answer instead, from the sealed Parquet: the right numbers, slower. The worker
logs `served_tables_refused`, and the next publish serves tables again. A run
published before this change has no tables and is served from its views.

## Three choices

- **A step writes the file, not the worker.** No uid 1001 process parses Parquet
  a step wrote (threat model, B5). The price is one copy, and for its length the
  lake's disk holds the file too.
- **It lives in the generation, not on the config volume.** It is run data, so
  rule 10 keeps it off that volume. The generation already installs by one
  rename and is pruned whole, after the reader grace and past any sync lease.
- **A file that stops matching falls back to views, and is not rebuilt.** A
  start must not take minutes on a large project, and the views need no build.

There is no setting to turn tables off. A host without the disk gets a refused
publish that says how much is missing, and keeps the last run.

## What it costs

Measured on the template (28 marts, 99 MB of Parquet): 10.6 seconds more per
publish, and 135 MB for the tables of each kept run. Across marts the tables
took 0.93 to 1.4 times their Parquet. Generations share unchanged Parquet files
by hardlink, and share no table files.

## When this stops being right

- **Publish takes longer than a project's run budget allows.** Then serve plain
  views, without the schema map, for the marts whose files' footers equal the
  recorded columns. That costs no publish time and no disk, and gives back part
  of the gain.
- **Disk becomes the limit.** Three kept runs hold three copies of the marts as
  tables.
- **anfra keeps Parquet metadata between queries, or reads DuckLake's per-file
  statistics** (the frozen catalog in `ducklake.md`). Measure again first.
- **Warehouse time is already a small part of a page** on a real project's own
  queries. The tables change nothing about anfra's compile time.
