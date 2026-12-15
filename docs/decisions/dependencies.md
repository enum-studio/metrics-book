# Dependencies wait one day before resolution

Python and JavaScript dependencies must be at least one day old when resolved.
Direct dependencies stay pinned exactly, and lockfiles stay in git.
The delay gives maintainers time to discover and remove a bad release.

The root `pyproject.toml` sets `[tool.uv] exclude-newer = "24 hours"` for
the whole Python workspace, including transitive dependencies.
This matches pnpm 11's default `minimumReleaseAge` of 1440 minutes.
Neither `pnpm-workspace.yaml` nor `.npmrc` overrides that default.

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
- An install from PyPI does not read that setting, and a project may lock a
  package that needs orjson. So every module of ours that imports dlt first
  imports `metrics_book/dlt_json.py`, which sets `DLT_USE_JSON=simplejson`
  while dlt picks its library and then puts the variable back. dlt never
  imports orjson, installed or not.

On 12 December orjson stayed in, because the simplejson path fails on a
`uuid.UUID` value. `pipeline_values.py` in the runner now closes that gap and
the others that stop or change a load. Measured with dlt 1.31.0 and simplejson
4.2.0, by loading the same values through both paths into DuckDB:

| Value | orjson | simplejson | Now |
|---|---|---|---|
| NaN, infinity, in a record, or in Arrow, pandas or Parquet loaded as JSON rows | null | the load fails | null |
| `uuid.UUID` as a column | text | the load fails | text |
| a date, UUID or Enum as a key | text | the load fails | text |
| a dataclass's `_private` field | left out | loaded | left out |
| a whole number outside 64 bits | the load fails | the load fails, or inside JSON DuckDB rounds it | the load fails |
| a record nested deeper than 254 levels | the load fails | loaded | loaded |
| a time with an offset in seconds, inside JSON (zones before about 1900) | rounded to the minute | exact | exact |
| text hinted as `json` that holds half of a surrogate pair | null, and the text in a `__v_text` column | the load fails | the load fails |
| text hinted as `json` with a whole number outside 64 bits | rounded | exact, and rounded by DuckDB | as simplejson |
| the same number in a file dlt's own JSONL reader reads | rounded | rounded by DuckDB | the load fails |

Every other value tested is stored the same: decimals, dates and times, bytes,
non-ASCII text, key order, repeated keys and floats, whose JSON text differs
(`1e-07` for `1e-7`) and whose number does not.

dlt's own state changes once. Its simplejson path does not sort keys when it
hashes the pipeline's state, so the first load adds one row to
`_dlt_pipeline_state`. The schema's hash is the same. A resource with a cursor
and no `primary_key` is known again by a hash of its whole row: a row at the
last cursor value that holds a float below 0.0001 is appended a second time in
that first load.

It costs time. A million rows of 30 columns, one of them nested JSON, took 97
seconds from extract to load into DuckDB, against 76 with orjson: extract 38
against 28 and normalize 57 against 45. About 4 of those seconds are
`pipeline_values.py`. Peak memory was 1,472 MiB against 1,301; at 200,000 rows,
three runs each, it was 764 against 509 and the time 20 seconds against 16.

Stops being right when an orjson release fixes all four advisories: remove
`exclude-dependencies`, `dlt_json.py` and `pipeline_values.py`, and relock.
