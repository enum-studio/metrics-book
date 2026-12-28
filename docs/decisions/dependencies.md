# A stable release is taken the day it comes out, 22 December 2026

A dependency moves to a stable release as soon as it is published: there is no
release-age wait. Direct dependencies stay pinned exactly, to a stable release,
and lockfiles stay in git. Martin decided this on 22 December 2026, replacing
the one-day wait: a stable version needs no time delay. The wait held back
upgrades the core needed, such as anfra's SDK on the day of the engine it goes
with, and each one then needed an exception by hand.

The wait was a safeguard: a taken-over release is often found and withdrawn
within its first day. The trust rule below came with this change to stand in for
part of it. It covers npm only; nothing does the same for Python packages.

What keeps a bad release out instead:

- **Trust that does not drop.** `pnpm-workspace.yaml` sets
  `trustPolicy: no-downgrade`: pnpm refuses a version published with weaker
  trust than an earlier release of the same package, such as a release without
  provenance after releases built by a trusted publisher. That is the usual
  sign of a taken-over account. pnpm checks it for every lockfile entry on every
  install, `--frozen-lockfile` included. On the day it was turned on it refused
  lefthook 2.2.2, published by hand between two releases built with provenance,
  and lefthook moved to 2.2.4.
- **Exact pins, reviewed.** A direct dependency changes only in a reviewed
  pull request. A transitive version changes with the lockfile, so a lockfile
  diff is read like code: a re-lock now takes a transitive release published
  minutes before.
- **Hashes.** `pnpm-lock.yaml` and `uv.lock` hold each artifact's hash.
- **Scans.** `mb check`'s image and OSV scans read the locked versions.
- **By hand, for what runs in the api or a report's frame:** npm's signatures
  and provenance attestation, checked before the pin moves.

The settings:

- `pnpm-workspace.yaml` sets `minimumReleaseAge: 0`. pnpm 11 waits a day by
  default, on `pnpm install --frozen-lockfile` too, so the setting must stay.
- The root `pyproject.toml` sets no `exclude-newer`, so `uv.lock` records no
  age span, and `mb python-packages-lock` passes no `--exclude-newer` either. It
  passes `--prerelease if-necessary-or-explicit`, uv's default, so
  `UV_PRERELEASE=allow` in an environment lets no pre-release into a lock.
- A stable release is one without a pre-release part (`2.0.0-beta.2` for npm;
  `2.0b1`, `2.0rc1`, `2.0.dev1` and their other spellings for Python). Every
  direct npm pin is an exact `x.y.z` or a `workspace:` package. uv takes a
  pre-release when a requirement names one, or when a package has no stable
  release at all; pnpm resolves exact pins. Pre-releases that a stable package
  asks for stay.
- `apps/cli/tests/dev/test_dependency_policy.py` checks these settings. It
  checks every requirement of every `package.json`, the workspace's
  `overrides`, every `pyproject.toml` (dependencies, extras, groups, build
  requirements, uv constraints and overrides) and the shipped
  `jobs_constraints.txt`. It also checks the uv version CI selects.

The workspace requires uv `>=0.12.8`, and the pinned `astral-sh/setup-uv`
action reads `required-version` to select a version meeting that floor.

Stops being right if a bad release reaches the core through a pin, or if a
registry stops publishing signatures or provenance for the packages we check.

## PowerPoint page exports

The jobs runner uses `python-pptx==1.0.2` under the MIT licence to write native
tables and text plus renderer PNGs into PowerPoint files.
[PyPI records its release on 7 August 2024](https://pypi.org/project/python-pptx/1.0.2/).
It receives already authorized rendered
content and performs no network requests. Fonts are named, not embedded; each
deck's title notes explain that the recipient must have the project fonts.
The runner manifest, workspace lock and shipped jobs constraints pin the package.
Its new transitive dependencies are
[lxml](https://github.com/lxml/lxml/blob/master/LICENSES.txt) (BSD-3-Clause,
with libxml2 and libxslt under MIT) and
[XlsxWriter](https://xlsxwriter.readthedocs.io/license.html) (BSD-2-Clause).
Pillow and typing-extensions already belong to the runner's dependency set.

Stops being right if native chart editing or font embedding becomes required,
or if the export reader changes its authorization or rendering boundary.

## pmtiles reads the map archive's header, 15 December 2026

The runner pins [pmtiles](https://github.com/protomaps/PMTiles) 3.8.2
(BSD-3-Clause, pure Python, no dependencies). The `map_tiles` job uses its
header decoder and its tile numbering, so neither is written again here.

The directory decoder is our own (`map_tiles/archive.py`). The package's opens
a gzip of any size in memory, and a directory comes from another site, so ours
stops at a fixed size. The package also installs a top-level `test` package,
which nothing here imports.

Stops being right if the package bounds its own decoder: use that one then.

## orjson stays out, and dlt uses simplejson, 16 December 2026

orjson 3.13.0, the latest release, carries
[PYSEC-2026-4403](https://osv.dev/vulnerability/PYSEC-2026-4403),
[PYSEC-2026-4404](https://osv.dev/vulnerability/PYSEC-2026-4404),
[PYSEC-2026-4405](https://osv.dev/vulnerability/PYSEC-2026-4405) and
[PYSEC-2026-4406](https://osv.dev/vulnerability/PYSEC-2026-4406):
key substitution and a use-after-free in `loads`, and two heap overflows in
`dumps`. No release fixes them. dlt is the only package that requires orjson,
and it has a second path on simplejson, which it requires too.

- `exclude-dependencies` in the root `pyproject.toml` keeps orjson out of
  `uv.lock`, the jobs image and `jobs_constraints.txt`.
  `uv pip check` reports it as missing for dlt, and `test_installed_wheel.py`
  accepts that gap and no other.
- An install from PyPI does not read that setting, and a project may lock a
  package that needs orjson. So every module of the `metrics_book` and
  `metrics_book_runner` packages that imports dlt first imports
  `metrics_book/dlt_json.py`, which sets `DLT_USE_JSON=simplejson` while dlt
  picks its library and then puts the variable back. dlt then never imports
  orjson, installed or not. Where something imported dlt earlier and it picked
  orjson, the guard raises an `ImportError`.
- Developer files outside those packages import dlt without the guard, among
  them `templates/ecommerce/transform/scripts/load_sample_data.py`,
  `stack/probe/run_probe.py` and `stack/testkit/src/testkit/budgets.py`. They
  run in this repository's environment, where the lock leaves orjson out.

On 12 December orjson stayed in, because the simplejson path fails on a
`uuid.UUID` value. `pipeline_values.py` in the runner now closes that gap and
the others that stop or change a load, with two steps in each resource: one
before dlt's incremental step and one behind it, both after the columns
`pipeline.yml` drops or pseudonymizes. Measured with dlt 1.31.0, orjson 3.13.0
and simplejson 4.2.0, by loading the same values through both paths into DuckDB
as `jsonl` and as `insert_values`, the format Postgres loads:

| Value | orjson | simplejson | Now |
|---|---|---|---|
| NaN, infinity in a record | null | the load fails | null |
| the same in an Arrow, pandas or Parquet table loaded as `jsonl`, or inside its struct and list columns as `insert_values` | null | the load fails | null |
| the same in a float column of such a table loaded as `insert_values` | the load fails | the load fails | null |
| the same in such a table loaded as Parquet | kept | kept | kept |
| the same in a dictionary-encoded column (a pandas `Categorical`) loaded as `jsonl` | null | the load fails | the load fails |
| `uuid.UUID` as a column | text | the load fails | text |
| a date, UUID or Enum as a key | text | the load fails | text |
| a dataclass's `_private` field | left out | loaded | left out |
| a whole number outside 64 bits | the load fails | the load fails, or inside JSON DuckDB rounds it | the load fails |
| a record nested deeper than 254 levels | the load fails | loaded | loaded |
| a time with an offset in seconds, inside JSON (zones before about 1900) | rounded to the minute | exact | exact |
| text in a `json` column with a number past the largest float (`1e999`), half of a surrogate pair, a byte order mark or more than 1,024 levels | null, and the text in a `__v_text` column | the load fails, or the text is read as JSON | as orjson with `max_table_nesting=0` |
| text in a `json` column with a whole number outside 64 bits | rounded | exact, and rounded by DuckDB | as simplejson |
| the same number in a file dlt's own JSONL reader reads | rounded | rounded by DuckDB | the load fails |

Every other value tested is stored the same: decimals, dates and times, bytes,
non-ASCII text, key order, repeated keys and floats, whose JSON text differs
(`1e-07` for `1e-7`) and whose number does not.

`pipeline_values.py` puts such text in `__v_text` itself, because dlt's reader
now accepts it. The column is a plain text column in dlt's schema, without the
`variant` mark, and only a `schema_contract` reads that mark. A contract on
`data_type` alone no longer stops or drops such text. `columns: freeze` now
stops a load with such text in it, and `columns: discard_value` drops the text,
where orjson's path kept it.

It finds a `json` column by the resource's own top-level keys, which is every
one where the source sets `max_table_nesting=0`, as `docs/standards/pipelines.md`
requires. Without that setting, such text inside a flattened object or a child
table still stops the load, and in a column that a nested row made text it moves
to `__v_text`. It also stops the load in a column that only `preferred_types`
makes `json`, and in the first load of a table two resources write.

dlt also hashes rows as JSON: an `scd2` merge takes the hash as the row's
version, and a cursor keeps the hashes of the rows at its last value, or of
their `primary_key`. orjson spelled a float below 0.0001 its own way (`1e-7`,
`0.00001`), so `pipeline_values.py` gives dlt that spelling where it hashes, and
the hashes stay the same. Compared on 800,000 floats, and on a warehouse that
orjson loaded first: no row is loaded or versioned a second time. Four cases are
out of its reach. Each appends the rows at the last cursor value a second time,
once, in the first load after the upgrade:

- a resource that yields Arrow or pandas tables, has a cursor and no
  `primary_key`, and whose row there holds a float below 0.0001;
- a cursor or a table's `primary_key` that is itself such a float;
- a cursor inside an object, such as `data.updated_at`, that also holds such a
  float;
- rows yielded as pydantic models that hold such a float. Dataclass rows take
  the same path and were not tested.

dlt's own state changes once too. Its simplejson path does not sort keys when it
hashes the pipeline's state, so the first load adds one row to
`_dlt_pipeline_state`. The schema's hash is the same. An `upsert` row whose
`primary_key` is a float below 0.0001 gets another `_dlt_id`; it stays one row.

It costs time. A million rows of 30 columns, one of them nested JSON, took 97
seconds from extract to load into DuckDB, against 76 with orjson: extract 38
against 28 and normalize 57 against 45. About 4 of those seconds are
`pipeline_values.py`. Its second step adds about 1 second for a million rows,
and 8 more where each holds 450 bytes of text in a `json` column, which it reads
to find what orjson refused. Peak memory was 1,472 MiB against 1,301; at 200,000
rows, three runs each, it was 764 against 509 and the time 20 seconds against 16.

Since 1.34.0 (28 December 2026) dlt asks for
[meteorjson](https://github.com/trailofbits/meteorjson) instead, a fork of orjson
3.13.0 that fixes the four advisories. dlt still calls it `orjson` in
`DLT_USE_JSON`. The lock leaves it out as well, and dlt stays on simplejson: its
makers keep the fork only until 31 May 2027, and going back changes how values are
stored and hashed, which the table above lists.

Stops being right when we choose meteorjson, or an orjson release fixes all four
advisories: remove `exclude-dependencies`, `dlt_json.py`, `pipeline_values.py` and the gap in
`test_installed_wheel.py`, and relock.
