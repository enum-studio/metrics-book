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

How the worker makes them, at publish or after it (below):

1. It seals the generation's Parquet as before, in private staging, then opens
   that folder to group 1000 for reading. That lets the child in step 3 read it,
   and anfra too, before the run is published (`docs/security/threat_model.md`).
2. It refuses with `build.disk_floor` unless twice the run's Parquet is free
   above the floor, on the lake's disk and on the marts' disk, and both
   amounts when one disk holds them.
3. A uid 1000 child writes one DuckDB file on the lake's disk, `create table
   marts.<name> as <the view's SQL>`, on every CPU the jobs container has, up to
   four marts at a time (below). `lake.view_sql` stays the one reader of
   the files, so a renamed, widened or added column reads as it always did, and
   rows keep the files' order.
4. The worker checks the marts' disk again for the size the file came to, then
   copies it into the generation as `.serve/serve.duckdb`, 0640, hashing the
   bytes it writes.
5. A second uid 1000 child opens the copy read-only and lists what it holds.
   The worker refuses with `publish.served_tables` unless that is exactly the
   recorded marts: the same `create table` statements and row counts, and no
   view, macro, index, sequence, type, constraint, comment or other schema.
6. The size and SHA-256 go in `.publication.json`, with the file's device, inode,
   size, mtime and ctime from right after the copy, and the generation installs by
   one rename. The manifest then names the new file.

None of this holds the serving lock, and nothing switches until all of it is
done, so readers stay on the old run meanwhile. A failure at any step refuses
the publish and leaves the old run served.

When a kept run is served again, by a rollback, a restore or a start, the worker
checks the file against the record first. A file whose device, inode, size, mtime
and ctime are the recorded ones is served without reading it. Every write, chmod,
link, copy and restore moves the ctime, and no container can set it back. Any
other file is hashed whole. Until 15 December 2026 every start hashed it, and no
chart loaded meanwhile: half a minute for 8 GB, on deploys that changed no data.
What this gives up: a disk that returns other bytes without a write is no longer
noticed at a start or a rollback. A file restored or written by an older core has no matching
state, so every start hashes it until the next publish. This stops being right if marts move to storage that does not
keep a ctime, or if another identity than the worker's gets to write them.

A file that is missing, changed,
linked, writable by others or not alone in its folder is never named in the
manifest: DuckDB replays a `.wal` beside a file it opens. The run's views
answer instead, from the sealed Parquet: the right numbers, slower. The worker
logs `served_tables_refused`, and the next publish serves tables again. A run
published before this change has no tables and is served from its views.

## A large run is published first

Until 16 December 2026 publish always wrote the tables before it switched, also
when the run had changed one small mart. That took two to three minutes on the marts
below, and people waited for it.

A run with 256 MB of Parquet or more (`LATER_FROM_BYTES` in `serve_tables.py`) is
now served from its views as soon as its Parquet is sealed. The tables come after:

1. The chain writes the file right after the publish, before the catalog, by the
   steps above and from the generation's sealed Parquet. The size, SHA-256 and inode
   state go in `.tables.json` in the generation, and then the file's folder moves in
   by one rename. Killed between the two, the next attempt finds no tables and
   writes them again. `.publication.json` stays as it was sealed, because a sync
   reads that file under a grant of its own.
2. It points the manifest at the file. The run, its history and its numbers stay
   the same. Later steps wait about as long as when publish wrote the tables itself.
3. A failure is recorded as a failed step and the chain goes on, since its marts are
   served. The worker then asks for the job `serving_tables` once it has nothing
   else to do, as it does for a run without tables that is served again.

Both look every two seconds for another run that waits, a queued one or one started
by hand, and stop for it. The run is then served as it was and the worker asks
again later. A run whose job failed three times stays on its views until the next
publish, and each failure is a failed run that monitoring sees. A file without its
digest, which a worker killed at the wrong moment leaves, is never served and is
written again.

A smaller run gets its tables at publish, in a few seconds, so it is never served
twice.

Measured on 16 December 2026 on a shared server, with 81 made-up marts of 5.8 GB of
Parquet, 12 CPUs and 14 GB for the job, and anfra 0.26.0 with 12 CPUs and 1,796 MiB.
The times to publish with the tables are from the day before:

| | Tables at publish | Switch first |
|---|---|---|
| New numbers are served after, every mart rebuilt | 170 s | 32 to 37 s |
| The same, one small mart rebuilt | 151 s | 4 to 5 s |
| Writing the tables after the switch | none | 109 to 145 s |
| Nine queries at once, two of them large joins, median | 305 to 407 ms | 626 to 688 ms |
| A light query among them, median | 15 to 35 ms | 39 to 161 ms |

The right column's queries ran while the tables were being written. In the first three
publishes none of 3,276 answers was wrong or failed. What more publishes do to anfra's
memory is under "Memory and scratch disk".

These are queries to anfra, not whole pages.

What was tried to have fast pages without the wait:

- **Leaving only the unchanged large marts as views**, in the same file as the
  tables. Pages that read those marts stayed slow until a run built them again.
- **Reading the last full table file** through `read_duckdb`. Eight queries at
  once took 137 ms each instead of 3 ms, since each one opens the file again, and
  some failed with "already exists" when the older run was open in the same
  process, as it is for over an hour after each publish.
- **A file for each mart**, read the same way: no faster than Parquet.
- **Attaching a second file in anfra.** Its data source takes one path.
- **Lighter Parquet.** Six light queries at once took 238 ms in DuckDB alone as zstd,
  191 as lz4, 211 as snappy and 164 without compression, against 36 from tables.
- **Copying the last file and replacing the changed marts in it.** The copy of
  7.8 GB alone took over a minute on a busy disk.

## Why the writer uses every CPU

Until 15 December 2026 publish wrote one mart after another, mostly on one CPU. On
marts of several GB that took over six minutes of every run.

DuckDB reads a list of files with a schema map on all threads, and a single file
with one on a single thread: 17 million rows took 44.0 seconds so, and 12.7 with
a second file in the list, on 4 threads. Nearly every mart is one file. So each
generation holds `.empty.parquet`, of no rows, and `lake.view_sql` names it beside a
mart's only file. The views that serve a run until its tables are there gain too.

Publishing 81 marts, 5.8 GB of Parquet, on a shared server with 12 CPUs, the first
two rows in a 14 GB container:

| Publish of | Before | Now | Peak memory now |
|---|---|---|---|
| every mart rebuilt | 367 s | 170 s | 8.9 GB |
| one small mart rebuilt | 384 s | 151 s | 8.9 GB |
| the same marts, 2 CPUs and 2.5 GB | not measured | 350 s | 1.9 GB |

Memory and disk did not change: 8.8 GB at the peak before, and a table file of 7.7
to 7.8 GB for each kept run.

A thread holds a row group of every column of the table it writes, so more threads
and more tables at once need more memory. `serve_tables_child.shares` allows 256 MB
of DuckDB's limit for each: at 1.5 GB, which an 8 GB server gives, that is three
tables at once on two CPUs, and from four CPUs on one table at a time, on at most
six threads. That was enough for
marts of 90 and 200 columns, half of them short text. Marts of 90 columns of 32
characters still ran out, within a second, so a writer that does, or that the kernel
kills, is started again with one table on one thread, and that built them. 200 such
columns need more than 1.5 GB even so. The writer gets the jobs image's allocator
setting (`runner.md`), since no limit counts the memory DuckDB has freed and kept.

Two smaller gains: the file is in DuckDB's 1.5 format (`STORAGE_VERSION`), which
took a fifth less CPU to write and answers the same or faster, and the copy
hashes a chunk while it writes it. anfra must run DuckDB 1.5 or later;
`test_anfras_duckdb_reads_the_format_the_tables_are_written_in` holds that
against the version its probe recorded.

The bytes are still written twice, by the isolated writer and by the worker that
copies and hashes them. That split is a security boundary (threat model, B5).

## Three choices

- **A step writes the file, not the worker.** No uid 1001 process parses Parquet
  a step wrote (threat model, B5). The price is one copy, and for its length the
  lake's disk holds the file too.
- **It lives in the generation, not on the config volume.** It is run data, so
  rule 10 keeps it off that volume. The generation already installs by one
  rename and is pruned whole, after the reader grace and past any sync lease.
- **A file that stops matching falls back to views, and is not rebuilt.** A
  start must not take minutes on a large project, and the views need no build.

There is no setting to turn tables off. Without the disk for them, a small run's
publish is refused and the last run stays. A large run is served from its views,
and its `serving_tables` run fails. Both say how much is missing.

## Memory and scratch disk

anfra keeps a run's file open for over an hour after its last query. Since 0.30.0
that is a setting, which the core does not use yet
([upgrade_0_30.md](anfra/upgrade_0_30.md#idle-data-sources-can-close-sooner)). On 0.26.0 it closed two unused files 72 to 78 minutes after theirs. DuckDB gives every open file 80% of the container. Tables fill
that where views did not: in a 1,536 MiB process, the second run of 845 MB
tables got anfra's query worker killed, and anfra never starts it again
(`anfra.md`, "A sidecar that died").

So each data source, tables or views, carries its own limits in the manifest's
path (`stack/runner/src/metrics_book_runner/warehouses/anfra_limits.py`), after the
options every DuckDB here opens with (`apps/cli/src/metrics_book/duckdb_open.py`):

- **`memory_limit`** is the process's memory less 512 MiB, split over three open
  runs, never under 128 MiB. The 512 MiB is for anfra and the answers its
  worker builds, which DuckDB's limit does not count.
- **`temp_directory`** is a disk folder of the process's own. DuckDB writes
  there only what does not fit in the limit, and removes it when the query ends.
  A run's views and its tables each have their own folder in it. anfra can have
  both open, and DuckDB names its files alike in every database of a process. Two
  databases that spilled into one folder crashed the process in every one of four
  tries, and in none of two with a folder each (DuckDB 1.5.6).
- **`max_temp_directory_size`** is `ANFRA_SCRATCH_MAX_BYTES`, 20 GiB by default,
  split over the processes. A query past it, or one that cannot spill, is
  refused with DuckDB's own out-of-memory error, and anfra keeps answering.

The folder is on the `anfra_scratch` volume, which only anfra mounts. DuckDB's
file names would meet if two processes shared a folder, so each process makes
its own at start, holds a lock on it, and clears the ones nobody locks
(`stack/secrets/anfra_render.sh`).

DuckDB refuses to open a file again with other settings while it is still open,
so one run must never get two sets of limits:

- They depend on the sizing alone, never on what is free at that moment.
- `serve_init` works them out, because it runs before every anfra and Compose
  gives both the same size on every way to start them. The jobs worker copies
  them from the manifest it replaces.
- A start after `mb sizing apply` writes the manifest again. Labels on the anfra
  service make Compose replace anfra then, also when its memory did not change.

Checked with three runs of 1.6 GB of tables open in one 1,280 MiB, 2 CPU process,
256 MiB each: it peaked at 956 MiB and was never killed. Five queries too large for
that memory answered in 11 to 39 seconds and spilled up to 1.9 GB. An answer of
1,000,000 rows took 29 seconds and spilled 3.2 GB. Seven at once gave six
answers and one out-of-memory error.

The share bounds one open run, not how many are open. anfra closes a file only over
an hour after its last query, so each publish in that time adds what the last one
holds. Measured on 16 December 2026 with anfra 0.26.0 at 1,796 MiB, on the marts of
the table above, with nine queries at once on every run in turn:

| | Publishes that went well | Nine queries at once, on tables |
|---|---|---|
| Tables at publish, 428 MiB for each file | 4, killed at the fifth | 324 to 377 ms |
| Switch first, 428 MiB for each file | 4, killed at the fifth | 321 to 367 ms |
| Switch first, 214 MiB and 4 threads | 7, killed at the eighth | 467 to 579 ms |

- A run's tables keep about 290 MiB, as much as these queries read. Its views keep
  far less, so switching first costs no publish.
- A smaller share only moves the limit, and makes every page slower. At 160 or
  214 MiB with all 12 threads, DuckDB also refused some of the queries. So the share
  stays.
- Parquet's file cache is not what views hold: 8.5 MiB of it, and turning it off
  changed nothing.

After the kill, anfra's health check restarts that one process after about 20 seconds
of failed checks.
anfra closing unused files sooner would remove the limit.

Compared with views, as they were served before, in one 1,536 MiB, 2 CPU process
on 820 MB of Parquet (770 MB of tables, 341 MiB for each of three open runs):

| | Views, no limit | Tables, with limits |
|---|---|---|
| Five page queries, one at a time | 181 to 1,782 ms | 83 to 724 ms |
| The same five with two distinct counts, all at once | 1.2 to 5.6 s, then anfra's query worker was killed and it answered nothing more | 0.4 to 4.9 s; the two counts got an out-of-memory error, and anfra went on |
| Memory after the pages | 1,052 MiB | 638 MiB |

Large answers need nothing new. The api already streams one from anfra into
Postgres, and pages and CSV files are read from there.

## What it costs

Measured on the template (28 marts, 99 MB of Parquet): 10.6 seconds more per
publish, and 135 MB for the tables of each kept run. Across marts the tables
took 0.93 to 1.8 times their Parquet. Generations share unchanged Parquet files
by hardlink, and share no table files.

A pruned run's tables keep their disk until anfra closes the file, up to 80 minutes
after its last query. A query that still asks for that run gets its own numbers.

## When this stops being right

- **Publish takes longer than a project's run budget allows.** Then serve plain
  views, without the schema map, for the marts whose files' footers equal the
  recorded columns. That costs no publish time and no disk, and gives back part
  of the gain.
- **Disk becomes the limit.** Three kept runs hold three copies of the marts as
  tables.
- **anfra can close a run's file sooner.** Then each run can have more memory.
- **anfra keeps Parquet metadata between queries, or reads DuckLake's per-file
  statistics** (the frozen catalog in `ducklake.md`). Measure again first.
- **Warehouse time is already a small part of a page** on a real project's own
  queries. The tables change nothing about anfra's compile time.
