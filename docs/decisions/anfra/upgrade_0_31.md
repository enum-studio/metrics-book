# Upgrade anfra and its SDK to 0.31.0

**Not finished.** The image and the SDK move from 0.30.0 to 0.31.0-rc.2 on
`feature/duckdb-2`, decided on 28 December 2026. The release candidate stays on that
branch. A final anfra built on DuckDB 2.0.2 takes its place, and the checks below run on
it, before the branch goes to `main`: pages were slower on 2.0.1
([what we measured](../../specs/2026-10-25-open-data-stack.md#what-201-costs-and-gains)).

0.31.0 is the first anfra on DuckDB 2, so the stack's own DuckDB can move with it
([the decision](../../specs/2026-10-25-open-data-stack.md#duckdb-2)).

| Part | 0.30.0 | 0.31.0-rc.2 | What it means here |
| --- | --- | --- | --- |
| anfra-canal, which runs the SQL | 1.3.0, DuckDB 1.5.6 | 1.4.0, DuckDB 2.0.1 | The wrong join of DuckDB 2 reaches a query unless the file is opened with one optimizer step off. The core writes that option in the file's path |
| anfra-node, which compiles AQL to SQL | 0.24.0 | 0.26.0 | The SQL can differ, so every recorded answer is made again |
| Data Apps | An app is called by its place in the page | By its name, and its queries are held to its declaration | Nothing: the core starts anfra with `--no-apps` and sends no app with a call |

This record stops being right when a pin changes anfra-node or anfra-canal.

## Upstream and image evidence

[0.31.0-rc.2](https://github.com/holistics/anfra/releases/tag/v0.31.0-rc.2) was
published on 28 December 2026. `ghcr.io/holistics/anfra:0.31.0-rc.2` is:

| Image | Digest |
| --- | --- |
| Multi-platform index | `sha256:476381aad647ac08193caeb08aa2b799226ac4517a8f2726b95b5c08b94a9aa8` |
| linux/amd64 | `sha256:2cd78c933748acfe880337d4f9b3befcbbe67f31032f3460520279c107e62654` |
| linux/arm64 | `sha256:e84ae8f42f413c95d02833565e975a780eb678b7cb05986818ca77aa2f9e8dd7` |

`manifest.yml` at the tag names both programs. anfra's Dockerfile did not change.

What `api/openapi.yaml` changes:

| Change | What the core does |
| --- | --- |
| No operation is added or removed | The allowlist stays as it is, and the api and the web type-check |
| A call that says it is for a Data App can be refused with 403, or with `seeds_expired` | Never sent: the allowlist lets no such key through |

## DuckDB 2 inside anfra

`stack/probe/join_statistics_probe.py` asked the release candidate on 28 December 2026,
on made-up tables written by DuckDB 1.5.6 and by 2.0.1:

- `select version()` answers v2.0.1.
- With `disabled_optimizers=statistics_propagation` in the file's path all eight
  questions are right. Without it a left join returned no rows for 300, and a `limit 5`
  returned 50,000 rows.
- The five questions anfra compiled itself from AQL were right either way.

DuckDB 2 lets SQL add other extension repositories unless told not to
(`allow_extension_repositories`, by default `hosts`). The core's own connections forbid
it. Not checked for anfra.

## Checks

None of these has run on 0.31.0 yet, so nothing here says that no number moves.

| Check | Result |
| --- | --- |
| `tsc` of the api and the web against SDK 0.31.0-rc.2 | passed |
| `stack/probe/run_probe.py`, which writes `probe.json` and `answers/` | open |
| `MB_RECORD_ANFRA=1`: the recorded answers of metric values, template semantics and the anfra check | open |
| `MB_RECORD_WARNING_DECISIONS=1`: the warning decisions compiled again | open |
| e2e `anfra_upgrade_duckdb` and `anfra_upgrade_grouped_duckdb`: 0.30.0 beside 0.31.0 on one warehouse | open |
| Masking proofs on DuckDB 2, `U&"..."` among them: 1.5.6 refuses it, and 2.0.1 reads it as `U & "..."` | open |
| Image scan | open |
