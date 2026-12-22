# Dependencies wait one day before resolution

Python and JavaScript dependencies must be at least one day old when resolved.
Direct dependencies stay pinned exactly, and lockfiles stay in git.
The delay gives maintainers time to discover and remove a bad release.

The root `pyproject.toml` sets `[tool.uv] exclude-newer = "24 hours"` for
the whole Python workspace, including transitive dependencies.
This matches pnpm 11's default `minimumReleaseAge` of 1440 minutes.
Neither `pnpm-workspace.yaml` nor `.npmrc` overrides that default.
pnpm checks the age of every locked package on `pnpm install --frozen-lockfile`
too, so CI and the image builds refuse a young one even when the lock holds it.
A local `pnpm install` that meets one adds it to `minimumReleaseAgeExclude` by
itself: look for that line before you commit. The versions let in early are
recorded in [anfra/upgrade_0_26.md](anfra/upgrade_0_26.md) and
[anfra/upgrade_0_28.md](anfra/upgrade_0_28.md).

The workspace requires uv `>=0.12.8`, the version verified to accept relative
durations here.
The floor allows newer uv versions already installed by Homebrew.
The pinned `astral-sh/setup-uv` action reads `required-version` to select
a version meeting that floor.
See [uv 0.12.8's dependency cooldown documentation](https://github.com/astral-sh/uv/blob/0.12.8/docs/concepts/resolution.md#dependency-cooldowns).

An older uv that cannot parse the span can ignore the whole `[tool.uv]` table,
including `required-version`.
The guard against a lock produced that way is `uv lock --check` on a current uv:
it refuses a lock missing `exclude-newer-span`.

uv compares each distribution artifact's upload time against the cutoff.
It records `exclude-newer-span = "PT24H"` in `uv.lock`.
The generated year-one `exclude-newer` timestamp is a compatibility marker.
A new resolution, such as `uv lock --upgrade` or `uv lock --refresh`, recalculates
the cutoff from the current time.
The age rule applies when a package is resolved, not to packages already in
the lock.
Ordinary `uv lock --check` leaves the lock unchanged as time passes.
A fixed timestamp in `pyproject.toml` would freeze the allowed releases and
would need someone to move it by hand.

`apps/cli/tests/dev/test_dependency_policy.py` guards the age setting and
the uv version selection.
The initial policy lock changes only resolver options, with no package changes.

`mb python-packages-lock` passes the same `--exclude-newer '24 hours'` span to
both architecture resolutions. It requires uv 0.12.8 or newer; `--no-config`
skips the workspace's `required-version` setting.
Existing locks still pass the same checks. `mb upgrade` leaves project-owned
Python locks untouched. Recompilation preserves eligible previous pins;
review any changed lock through `--dry-run` before writing it.

Stops being right when the agreed delay changes, the supported uv floor changes,
or a uv upgrade changes duration or lockfile semantics.
Review those semantics and the policy test when upgrading uv.

## PowerPoint page exports

The jobs runner uses `python-pptx==1.0.2` under the MIT licence to write native
tables and text plus renderer PNGs into PowerPoint files.
[PyPI records its release on 7 August 2024](https://pypi.org/project/python-pptx/1.0.2/),
which satisfies the one-day minimum. It receives already authorized rendered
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

Stops being right when an orjson release fixes all four advisories: remove
`exclude-dependencies`, `dlt_json.py`, `pipeline_values.py` and the gap in
`test_installed_wheel.py`, and relock.
