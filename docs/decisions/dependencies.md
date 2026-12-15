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

## orjson stays in, with four advisories open, 12 December 2026

orjson 3.13.0, the latest release, carries
[PYSEC-2026-4403](https://osv.dev/vulnerability/PYSEC-2026-4403),
[PYSEC-2026-4404](https://osv.dev/vulnerability/PYSEC-2026-4404),
[PYSEC-2026-4405](https://osv.dev/vulnerability/PYSEC-2026-4405) and
[PYSEC-2026-4406](https://osv.dev/vulnerability/PYSEC-2026-4406):
key substitution and a use-after-free in `loads`, and two heap overflows in
`dumps`. No release fixes them. dlt is the only package that requires orjson.

Leaving it out is not an option. Without orjson, dlt uses its simplejson path,
and in dlt 1.31.0 through 1.33.0 that path fails normalize on every
`uuid.UUID` value (`TypeError: <class 'uuid.UUID'>`). orjson writes a UUID as
a plain string, but simplejson marks it as a typed value that the normalizer
cannot map. A `sql_database` source on Postgres `uuid` columns yields exactly
such values. The shipped osv-scanner config allows no ignores, so
`osv_scanner` reports these four advisories until orjson ships a fix. No code
of ours imports orjson.

Stops being right when an orjson release fixes all four advisories: upgrade to
it and relock. Also stops being right if dlt's simplejson path learns to load
UUIDs, which would make dropping orjson safe again.
