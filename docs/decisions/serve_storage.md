# Serve native tables, not Parquet views, to anfra

Proposed 11 December 2026. Nothing in publish changes with this record; it
asks the publish owners whether it should, and says what a first change would
have to prove. The bench is `stack/probe/serve_parquet_vs_native/bench.py`.

## The question

Publish writes `serve-<run>.duckdb`, a file of views over the snapshot's
Parquet files (`docs/decisions/ducklake.md`, the views route). Every warehouse
query therefore opens many Parquet footers, decodes columns and scans them,
and anfra's DuckDB keeps no table of its own. Would native DuckDB tables in
that file, or a copy held in memory, cut the DuckDB time of a page enough to
change publish?

## What was measured

One page of 13 queries shaped like anfra's compiled SQL: KPI totals over a
month, a join to the date dimension, top-N by country, partner and product,
distinct customers, year on year, latest stock, trends, a one-partner week, an
all-time monthly scan and a join of two facts. Every answer is hashed. 13
queries, 0 differing answers over 79 runs, across every option.

The mart is synthetic and sized like a small real one: 2.9 GB of Parquet. An
orders fact of 50 million rows in 18 files, a stock fact of 30 million, an ads
fact of 15 million and a 1.5 million row product dimension. Written as the lake
writes it: zstd, Parquet V1, 122,880-row groups, date order. DuckDB 1.5.6, the
build's pin and anfra's.

The runs were on the shared test VM, inside its test container, while other
sessions ran, at load 9 to 37 on 16 cores. Options ran interleaved in random
order, 3 rounds, one fresh process each, median of the 3 passes after the
first. Wall time moves with load; CPU time summed over all threads does not
move much, and the paired ratio of views to native CPU was 2.7 to 3.6 in every
round. Cold means the options' own files were evicted from the page cache with
`posix_fadvise`; the host's cache was not dropped, since other work shares it.
Storage was fast, so cold cost little, and a true cold start is not measured.

| option | threads | warm wall ms | CPU ms | first pass ms | RSS MB | extra disk | publish |
|---|---|---|---|---|---|---|---|
| views over Parquet, today | 4 | 4,931 | 12,112 | 5,491 | 319 | 0 | 0.2 s |
| views over Parquet, today | 8 | 4,000 | 14,297 | 8,303 | 355 | 0 | 0.2 s |
| views, Parquet metadata cache | 4 | 4,282 | 13,148 | 5,892 | 327 | 0 | same |
| views, external file cache off | 4 | 4,577 | 13,055 | 8,253 | 295 | 0 | same |
| views, no field-id schema map | 4 | 3,730 | 12,657 | 5,320 | 316 | 0 | same |
| views, snappy not zstd | 4 | 3,831 | 12,630 | 4,757 | 321 | Parquet 49 percent larger | same |
| views, 1,000,000-row groups | 4 | 3,779 | 12,392 | 5,025 | 348 | 0 | same |
| views, sorted by date, partner | 4 and 8 | 4,021 and 3,200 | 12,940 and 12,840 | 6,271 and 4,909 | 326 and 354 | 0 | a sort |
| native tables, date order | 4 | 1,187 | 4,137 | 2,391 | 646 | 2.7 GB per generation | 50 to 67 s |
| native tables, date order | 8 | 850 | 4,103 | 2,280 | 633 | same | same |
| native tables, sorted by date, partner | 4 and 8 | 1,170 and 660 | 3,659 and 3,944 | 2,319 and 2,709 | 657 and 649 | same | 55 to 99 s |
| in-memory copy at process start | 4 | 2,894 | 9,622 | 3,128 | 13,930 | 0 | 30 to 37 s per start |
| in-memory copy at process start | 8 | 1,769 | 10,001 | 2,179 | 14,060 | 0 | same |

Two options ran only in a first pass of 2 rounds at load 24 to 37 and were not
repeated: a partner-first sort (15.2 s warm wall) and 30,720-row groups
(7.8 s), both worse than the 6.7 s that views took in the same pass.

## What it shows

- Native tables take about a third of the CPU and 3.4 times less wall time for
  the same page. The largest gain is the all-time monthly scan (7.3 s of CPU
  to 1.3 s). The small windows gain as much: the latest-stock query went from
  175 ms of CPU to 15 ms, a one-partner week from 92 ms to 13 ms. A view
  query reads every file's footer and decodes Parquet on each call, whatever
  window it asks for.
- No cheap knob on the views route moves CPU by more than about 10 percent.
  Date order is what lets row groups skip, and the lake already writes it.
  `enable_object_cache` does nothing in DuckDB 1.5.6, the external file cache is
  already on, and anfra cannot set `parquet_metadata_cache`.
- Sorting native tables by date and partner adds nothing at this size.
- The in-memory copy loses to native tables on every count: 14 GB of memory per
  anfra process, 30 to 37 s to start one, and 2 to 2.4 times native's wall time.
  Uncompressed memory tables scan more bytes than compressed native ones.
- Eight threads gave 20 to 45 percent less wall time than four for the native
  tables and views alike. The host was loaded, so this says little about where
  scaling stops.

## What native tables cost

- **Disk.** The file is 0.93 times the Parquet's size. Parquet generations
  share files by hardlink; native files share nothing. Three kept generations
  add 8 GB for this 2.9 GB mart, or about 13 GB at 4.6 GB.
- **Publish time.** A build copies every served mart, about one minute per
  3 GB under load, where the views file takes 0.2 s. This is the cost
  DuckLake's incremental refresh removed, put back for the serving copy. A
  later change could copy the previous generation's file and apply only the
  changed days; that is not measured here.
- **Memory.** About 300 MB more resident memory per anfra process, 640 MB
  against 320 MB, which is the buffer pool holding the pages the page read.
  It stays under the process's memory limit and is smaller than the memory
  copy's 14 GB.
- **Where the file lives.** The serving config volume holds a secret-free file
  of views (`docs/decisions/infra_boundaries.md`). A multi-gigabyte data file
  does not belong there. It would sit in the marts store, which anfra already
  mounts read-only, beside the generation it was built from.
- **Rollback.** Unchanged in shape: the manifest points at a saved file. Each
  generation that rollback can reach keeps its own native file.
- **Pruning.** One more file per generation to remove, after the same grace
  period, and a generation a sync has leased must keep it.
- **Trust.** The Parquet files carry a sealed record with a hash each. A native
  file is built from them by the worker, and its contents need the same
  protection: built from the sealed files only, hashed into the record and
  checked before it is served. This changes serving, so it needs a security
  review.

## What is proposed

Do not change publish yet. The gain is large enough to pursue, and the evidence
is not yet enough to build on:

1. Repeat the page with anfra's real compiled SQL on the larger real project
   (4.6 GB), on the test VM in a quiet window, through anfra itself, not a
   DuckDB client. This record's SQL is written by hand and runs sequentially on
   one connection.
2. Measure publish time on a quiet host, and the copy-then-update build.
3. If the gain holds, publish writes the native file into the marts store next
   to the sealed generation, behind the views file as a fallback, and every end
   to end test whose subject passes through warehouse code runs on `duckdb`
   and `postgres` (rule 11).

## When this stops being right

- anfra compiles one query at a time today, so compile time, not DuckDB time,
  is the larger part of a page. Native tables help only the DuckDB part. If
  the compile cost falls, this gains weight; if the DuckDB part is already
  small on a real project's real queries, it loses it.
- DuckLake's frozen-catalog route (`docs/decisions/ducklake.md`) keeps the
  per-file statistics in the catalog. If it reads as fast as native tables, it
  is a cheaper way to the same end and this record is not needed.
- Disk becomes the limit: three generations of native files cost as much as
  three copies of the marts.
