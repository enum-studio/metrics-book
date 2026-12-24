# Test cuts

## The anfra upgrade compares with the previous pin (16 December 2026)

The baseline was anfra 0.14.2, which cannot open today's marts. It is now the pin
before the current one ([why](../decisions/anfra.md#comparing-the-numbers-across-a-pin-change-16-december-2026)).

| Removed | No longer measured | Still measured |
|---|---|---|
| `stack/e2e/test_anfra_grouped_upgrade_contract.py` and the approvals it read | That 0.14.2 to 0.18.0 moved exactly the 265 daily and 11 grouped metrics approved in November | Any answer that differs between the two pins fails unless its key is listed; `test_anfra_upgrade_contract.py` plants a changed value, row, member, scope and refusal |

## Tests that guarded nothing a kept test does not (8 December 2026)

Read one by one against the lean-tests criteria. Each cut is a copy of a
kept test, a pin on a number or a list that changes with ordinary work, or a
check that something removed long ago stays removed. Collection drops from
586 to 563 cases in the 14 files touched. No `*_security_test` is cut; one
is made stronger.

| Test or assert | Action | Kind | Still guarded by |
|---|---|---|---|
| `test_model_domains_catalog.py`: the restricted-dataset, old-readers policy and retired-tag tests (4 cases) | Deleted | Copy | `model_domains_build_security_test.py`, which holds the same cases; its retired-tag test now also asserts the suggestion the copy checked |
| `test_model_domains_manifest.py`: the Jinja relation and AML fragment tests (7 cases) | Deleted | Copy | `domain_exposure_security_test.py`, same leaks and parametrization, more asserts |
| `test_release_workflow.py::test_dry_run_keeps_shared_resource_names` (2 cases) | Deleted | Tied to the implementation | Nothing needed: a rename costs one cold build cache, and the script's cleanup docstring names the kept volume |
| `brand/test_look.py::test_the_new_palette_roles_are_in_every_core_palette_in_both_modes` | Deleted | Copy | `palettes/test_palette_rules.py::test_the_core_palettes_pass_every_rule` and `palettes/test_palette_resolve.py::test_every_role_is_set_in_both_modes_in_lower_case` |
| `semantic_rules/test_semantic_check.py::test_rule_sets_share_one_keyword_signature` | Deleted | Tied to the implementation | Every rule-set call in the semantic check tests, which fails on a mismatched keyword |
| `test_cli.py::test_the_real_app_has_check_and_fmt_and_every_command_takes_json` | Deleted | Copy | `remote/test_phase_6_surface.py::test_all_phase_6_leaves_publish_the_agent_contract` and `agent_first/test_refusal_codes.py` |
| `remote/test_phase_6_surface.py`: `--lite` is not a flag | Assert dropped | The past | Nothing needed: the flag was removed |
| `check/test_python_tool_pins.py`: the exact list of config file names | Assert dropped | Tied to the implementation | The same test's check that the sync script ships every config file |
| `stack/e2e/test_e2e_selection.py`: removed groups and files stay removed, and `monitoring_duckdb == 389` | Asserts dropped | The past; a pinned measurement | `test_each_group_declares_the_stack_it_keeps_up` and the group inventory tests |
| `stack/e2e/test_e2e_selection.py::test_reverse_etl_has_one_planned_group_per_stack` | Deleted | Copy of `GROUP_SECONDS` | `test_each_group_declares_the_stack_it_keeps_up` and the scheduling test |
| `stack/e2e/test_warning_sweep_mode.py`: `len(candidates) == 10_968` | Assert dropped | Tied to the template's size | The same test's check that every candidate is selected |
| `stack/e2e/demo_flood_test.py::test_any_5xx_on_any_control_probe_fails` (5 cases) | Deleted | Copy | `test_no_unexpected_5xx_also_reads_controls`, which trips on one 503 for every control probe |
| `stack/runner/tests/catalog/test_terms.py`: five terms in the example | Assert dropped | Tied to the example's size | The same test's term, alias and link asserts |
| `stack/runner/tests/warehouses/test_duckdb.py::test_retired_publication_history_lasts_until_physical_prune` | Deleted | Tied to the implementation (private calls) | `test_serving_recovery.py::test_history_keeps_stamps_until_grace_passes_and_the_folder_is_gone` |

## A full run keeps the security tests; a release runs the rest (8 December 2026)

`mb check --all` without `MB_TEST_ROTATION=all` no longer runs everything.
The 0.1.2 gate took 220 minutes, and the recorded work (76,500 CPU-seconds) is
106 minutes on 12 CPUs even when perfectly packed, so no schedule reaches 30
minutes. Martin chose to keep every security test in the full run and move
the rest to release runs (`apps/cli/src/metrics_book/checks/full_run.py`).
Nothing is deleted: each test below still runs in the light set when its file
changes, under `--only`, and on every release run.

| Left to release runs | No longer measured by a full run | Still measured in a full run |
|---|---|---|
| Non-security files of the `pytest apps/cli` shards (7,766 of 14,934 tests) | CLI commands, checks, templates and dev tooling outside their security files | Every `*_security_test.py` in those shards: 7,168 tests, the same count a whole shard collects |
| Non-security files of the `pytest stack/runner` shards (1,941 of 4,851 tests) | Runner jobs, catalog, warehouses and lanes outside their security files; `pytest stack/runner: lanes` keeps 61 of 363 | Every runner `*_security_test.py`: 2,910 tests |
| `vitest apps/web: stack_admin`, `stack_shell` and the non-security files of `stack_catalog` | The web screens against a seeded stack | `src/reports/host_security_test.stack.test.ts`; the web unit project runs whole |
| e2e `main_semantic_duckdb` and the six `main_semantic_oracles_*` groups | Semantic filters on the main project and the full warning sweep | `sample_postgres` runs the semantic filters on Postgres at the sample scale |
| e2e `main_conventions_duckdb` | The house style proof on a running stack | `mb check` convention rules on files, every light and full run |
| e2e `reverse_etl_sync_*`, `reverse_etl_replay_*`, `reverse_etl_legacy_duckdb` | Reverse ETL sends, replay after a crash, and the legacy lane, end to end | The sync sender, worker and destination security tests in `pytest stack/runner: syncs` (715 tests) |
| e2e `anfra_upgrade_duckdb`, `anfra_upgrade_grouped_duckdb` | An anfra pin change against approved numbers | Release runs, and the light set when the pin changes |
| e2e `ops_*`, `monitoring_duckdb`, `bootstrap_failure`, `railway`, `test_demo_project`, `test_upgrade_from_wheel`, `test_own_source` | Operations, monitoring, bootstrap, cloud images, the demo, wheel upgrades and own sources end to end | Their security files in `stack/tests`, `stack/monitoring` and the CLI shards |

The full run keeps the e2e groups that hold a `*_security_test` case
(`FULL_RUN_GROUPS` in `stack/e2e/e2e_selection.py`; `test_e2e_selection.py`
fails if one is left out), `template_removal` (rule 9) and `no_stack`.
`main_duckdb` and `sample_postgres` are the core path on each warehouse.

Predicted, with the scheduler simulator on the recorded durations and each
narrowed shard scaled by its share of tests: 59 minutes on 8 slots, 56 once
`stack_tests: other` stops hanging at its deadline. The security tests
themselves set the floor (about 42 minutes of CPU on 12 CPUs), so the next
steps make them cheaper without loosening them: docs/build/full-run-plan.md.

## Share the host crash dump observation with ops diagnostics

`stack/e2e/test_phase_7.py::test_ops_leaves_preserve_causes_and_refuse_viewers`
plants the unsafe crash dump settings immediately before its CLI loop and
checks `crash_dumps` in the first call, the doctor, while the inventory is fresh.
Its later host collection restores the safe defaults in a finally block,
including after a failed assertion. The separate crash handler case and its two
collection rounds are removed. Those rounds took about 277 seconds in the
reported Mac run. The case alone on the VM took 876 s before the folded
collect rounds (24ed19546) and 947 s after (c76388e42), 25 November, so
`GROUP_SECONDS["ops_duckdb"]` scales from 670 to 724. The call phase grew
only 11 s; the rest is setup variance between the two runs.

The passing direction is no longer proved through the end-to-end collector
chain. `apps/api/src/services/ops-health_security_test.ts` still proves that
file patterns pass for suid_dumpable 0 and 2. The unsafe observation still
travels through the collector, node_exporter, VictoriaMetrics and doctor on
both warehouses. No new collection or doctor call is added.

## Shared wheel setup (phase 5)

| Caller | Before | After | No longer measured |
|---|---|---|---|
| `stack/e2e/conftest.py::installed_wheel` | Build and install once per run under a temporary lock | `testkit.wheel().mb`, built once per source key across runs | Nothing; installed CLI callers are unchanged |
| `stack/e2e/test_upgrade_from_wheel.py::wheels` | Build and install the prepared scratch checkout per run | `testkit.wheel(scratch).mb` | Nothing; all High upgrade assertions are unchanged |
| `apps/cli/tests/dev/test_warehouse_extras.py`, `from_sdist=False` | Build a wheel per run | Read `testkit.wheel().wheel` | Nothing; bundled manifest and installed behavior assertions are unchanged |

| Kept exception | Reason to keep direct builds |
|---|---|
| `apps/cli/tests/dev/test_warehouse_extras.py`, `from_sdist=True` | The sdist round trip is the subject |
| `apps/cli/tests/conftest.py::shipped` | The seeded checkout copy and its wheel and sdist are the packaging proof |
| `apps/cli/tests/checks/monitoring_assets_security_test.py` | Asserts that the build fails |
| `apps/cli/scripts/release_dry_run.py` | Release tooling, not a test |

## Shared image setup (phase 5, partial)

Durations for Docker callers are not measured here. The phase session runs them.

| File | No longer measured | Proof retained |
|---|---|---|
| `stack/runner/tests/runner_image_support.py` | Own docker build per session | Moved into `testkit.image`; nothing dropped |
| `stack/runner/tests/jobs/backup_security_test.py` | Own docker build per session | Assertions unchanged; nothing dropped |
| `stack/runner/tests/jobs/worker_files_security_test.py` | Own docker build per session | Assertions unchanged; nothing dropped |
| `stack/runner/tests/uid_boundary_support.py` | Own docker build per session | Content-keyed fault images; nothing dropped |
| `stack/runner/tests/uid_boundary_security_test.py` | Own docker build per session | Same mutation inputs and assertions; nothing dropped |
| `stack/runner/tests/test_secret_reach_security_test.py` | Own docker build per session for patient and parked images | Same faults and assertions; nothing dropped |
| `stack/tests/jobs_packages_security_test.py` | Own core and traced-base builds | Core uses `testkit.core_image`; traced recipe uses `testkit.image`; existing assertions unchanged |
| `stack/tests/jobs_packages_security_test.py::test_documented_lock_installs_on_both_jobs_architectures` | Its own core build for the host's architecture. In the emulated core for the other one, the report browser and compiling the venv's bytecode under emulation (the build arguments `REPORT_BROWSER` set to `without` and `COMPILE_BYTECODE` set to `0`); the host's Python compiles that bytecode instead, natively, as production images carry it, because the load child importing dlt from source under emulation was 230 of its 400 seconds | The host's architecture uses `testkit.core_image`. The other still builds `stack/runner/Dockerfile` and `stack/project/jobs.Dockerfile` for its platform, except the dbt packages stage, which fetches source files on the host's platform (`DBT_PACKAGES_IMAGE`) and, with the fixture's `dbt_project.yml` removed, fetches none; the hashed install and the closure walk in the load child are unchanged on both |
| `stack/tests/api_image_files_security_test.py` | Own jobs and api core builds, the api one with `--no-cache-filter=build` and both with `--memory=512m` | Both use `testkit.core_image`, which builds with the layer cache, the `GIT_SHA` build arg and `--platform`; assertions unchanged. No longer measured: that the api `build` stage compiles with no cached layers (added in ffc26331a) |
| `stack/tests/worker_startup_security_test.py` | Own jobs core build for privileged startup | Uses `testkit.core_image`; assertions unchanged |
| `apps/cli/tests/conftest.py::native_restore_image` | Direct `ensure_image` call | Uses `testkit.core_image`; fixture name and session scope retained |
| `apps/cli/tests/checks/anonymous_image_security_test.py::built_core` | Direct `ensure_image` calls | Uses `testkit.core_image`; assertions unchanged |
| `apps/cli/tests/dev/project_images_security_test.py::core` | Direct `ensure_image` calls | Uses `testkit.core_image`; assertions unchanged |
| `stack/monitoring/tests/monitoring_compose_security_test.py` | Direct `ensure_image` call | Uses `testkit.core_image`; assertions unchanged |

Kept exceptions decided from the dispatch rules:

| Helper or test | Reason to keep direct builds |
|---|---|
| `stack/tests/anfra_render_support.py::build_anfra_image` | Its own tests prove per-call unique images, deletion and failure cleanup |
| `stack/runner/tests/jobs/chromium_archive_security_test.py::test_chromium_archive_checksum_is_enforced` | Asserts the failed build's checksum output |
| `stack/tests/jobs_packages_security_test.py::test_bad_lock_stops_before_pip` | Asserts the failing build's plain progress output |
| `stack/tests/jobs_packages_security_test.py::build` | Callers assert failed build status and output, successful image sizes and package contents; all builds remain direct |
| `stack/tests/jobs_packages_security_test.py::test_optional_image_and_load_boundary` | Clash image is part of the package-shadowing output proof and its existing per-test cleanup |
| `stack/tests/api_image_files_security_test.py::test_api_copy_files` | Asserts build failure or the resulting copied file types; only the two core fixtures were in scope |
| `apps/cli/tests/conftest.py::build_core_checkout` | Provides an isolated checkout for tests of CLI core builds and their cleanup; sharing would change that subject |
| `apps/cli/tests/checks/anonymous_image_security_test.py::images` and its consumers | Expose, modify and run product build commands; context exclusion also depends on Dockerfile-specific ignore files, which the stdin testkit interface does not select |
| `apps/cli/tests/dev/project_images_security_test.py::build`, `project_images`, `sops_images`, `infisical_images` | Exercise `project_build_commands` and resulting packaging, including Dockerfile-specific context exclusions; sharing through stdin would change the inputs |
| `apps/cli/tests/dev/checkout_docker_cleanup_security_test.py::proof_image` | Uses a per-call proof label and unowned image to prove cleanup ownership; testkit adds a checkout ownership label |
| `stack/e2e/reverse_etl_support.py::fixture_image` | Its context holds a certificate and key made fresh each run on that run's `mb build --core` image, so its key never repeats; a shared entry would only outlive the run |
| `stack/e2e/anfra_upgrade_support.py::engine_versions` | Project anfra build uses Dockerfile-specific semantic exclusions; testkit's stdin recipe would select different ignore rules and change the compared image |
| `stack/e2e/test_e2e_selection.py::test_image_tag_kept_while_a_container_uses_it_then_swept` | Proves a unique tag's deletion after container removal; testkit's shared lease would prevent that deletion |

The remaining callers in this dispatch are kept exceptions listed above.

Martin, 23 November 2026: every Medium and Low importance test area gets 3x faster by measuring less. High importance stays exactly as it is.
High: every `*_security_test` file, the warning decision sweep (D8), the e2e groups main_duckdb, main_semantic_duckdb, main_semantic_oracles_duckdb and its five dataset parts (main_semantic_oracles_profit, _marketing, _customers, _inventory and _copies, cut on 6 December 2026), main_conventions_duckdb (main, split in four on 3 December 2026, its semantic part in two on 4 December, and its policy part folded back into main_duckdb on 8 December), anfra_upgrade_duckdb and anfra_upgrade_grouped_duckdb (anfra_upgrade_duckdb, split in two on 4 December), reverse_etl_sync and reverse_etl_replay on both warehouses (reverse_etl_sync_duckdb split in two on 3 December, reverse_etl_sync_postgres on 4 December 2026), test_upgrade_from_wheel and template_removal, and the scanners.
The baseline is the Mac night run of 710186e9.

Each row names the file, its seconds before and after, what it no longer measures, and which test still covers that.
Seconds are the runner's own duration for the file run alone on the Mac. Where the Mac was under other agents' load, the row says so: compare the before and after of one row, not rows with each other.

The rule and what it loses: [D11](../specs/2026-11-17-test-architecture.md#d11-medium-and-low-tests-measure-a-third-as-much-martin-23-november-2026). A cut that drops a proof names who decided it.

Image builds run in the Docker daemon, so a check's `cpu_ms` and `container_cpu_ms` leave them out. `machine_cpu_ms` counts them, and the CPU ledger (`docs/build/check-cpu.json`) takes that figure from a check that ran alone.

## Shared Python Postgres and Cerbos

Ordinary Python callers use `testkit_postgres` and `testkit_cerbos`, each
session scoped, so each worker starts one of each when requested. The runner's
`server` fixture adds its publisher environment over the shared Postgres.
The CLI compiler borrows the shared Cerbos for repository policies. The agent
eval grader keeps a networkless compiler for untrusted policies. No security
assertion is removed. TypeScript keeps `apps/api/test/database.ts`.

Measured 23 November through the same Docker slot runner on a shared Mac.
The after run includes one new product argv assertion. Other stacks on the
machine contribute to wall time, so this single-file ratio does not isolate
the effect of sharing setup across suites.

| File | Before s (cases) | After s (cases) | Setup no longer repeated | Coverage |
|---|---|---|---|---|
| `apps/cli/tests/check/test_cerbos_check.py` | 136.10 (86) | 57.38 (87) | Its own compiler container and seed project; it borrows the worker's Cerbos. | Every prior case, plus the product's network-isolated compiler argv. |

These own-container setups retain a separate lifecycle because their subject
requires it. The duplicate map also names worker and store containers that
are neither Postgres nor Cerbos; those are identified here explicitly.

| File | Fixture or helper | Why it keeps its own container |
|---|---|---|
| `stack/runner/tests/test_published_port.py` | `test_published_port_reports_state_or_mapping`, `test_published_port_waits_for_network` | Stops the server or changes its network to prove startup failure and delayed port discovery. |
| `stack/runner/tests/test_runner_fixture_isolation.py` | `test_workers_cannot_see_each_others_rows` | Starts a peer worker's Postgres to prove the workers cannot see each other's rows. |
| `apps/cli/tests/templates/warehouse_drops_security_test.py` | `sample_drop_server` | Asserts its own pids, init and memory settings before proving drops. Uses `testkit.postgres.start_database`. |
| `stack/runner/tests/jobs/local_dev_bootstrap_security_test.py` | `bootstrap_server` | Clones untouched bootstrap state on a recovery server, independent of the shared server's sticky access claims. |
| `stack/runner/tests/jobs/backup_security_test.py` | `fresh_recovery_server`, `recovery_target`, `reference_target` | Runs the documented create-target procedure against a fresh, initially unmigrated server and verifies socket-only operator access. Restore tests also call this helper. |
| `stack/runner/tests/jobs/backup_security_test.py` | `test_existing_phase_8_volume_migrates_and_serves` | Starts an old initialized volume, then restarts it with current startup scripts to prove the upgrade path. |
| `stack/runner/tests/restore_server_support.py` | `capped_sandbox` | Proves the product restore sandbox's network isolation, resource limits, roles and clean-state checks on a separate server. |
| `stack/runner/tests/jobs/backup_security_test.py` | `backup_worker` | A backup worker process container, not Postgres or Cerbos. Its identity, mounts and backup procedure are the subject. |
| `stack/runner/tests/warehouses/anfra_serving_security_test.py` | `start_store`, `serving_store` | A worker store container, not Postgres or Cerbos. Proves filesystem identity, mount and serving boundaries. |
| `stack/runner/tests/warehouses/published_export_security_test.py` | `foreign_owner_container` | A worker process container, not Postgres or Cerbos. Proves export refuses foreign-owned filesystem inputs. |
| `stack/runner/tests/jobs/preview_database_support.py` | `preview_database` | Uses the TypeScript API harness server through `database.ts`, which remains the TypeScript setup authority. |
| `stack/runner/tests/sync_destination_security_test.py` | `harness` | Uses the TypeScript `startCerbosPolicy` helper with a custom sync allow policy. The shared API compose service serves the example's deny policy. Moving this needs a policy isolation design; assertions and policy setup remain unchanged. |
| `apps/cli/tests/check/test_cerbos_check.py` | `test_a_new_projects_check_of_every_file_runs_cerbos_compile_and_it_passes` | Runs the product check in a child process, including its own network-isolated compiler invocation. The in-process check tests borrow the shared compiler. |
| `apps/cli/tests/conftest.py` | `tool_container` Cerbos mode | Compiles untrusted agent-written policies for the grader, so it keeps a networkless container. The grader runs only in release agent evals. |
| `apps/cli/tests/check/cerbos_compile_security_test.py` | `test_untrusted_policy_tool_has_no_network` | Proves the grader's tool container has no network; it retains the grader's separate lifecycle. |
| `apps/cli/tests/test_docker_cleanup.py` | `test_session_audit_refuses_owned_images_containers_and_volumes`, `test_a_session_without_a_manifest_fails_when_it_leaks_a_run_tag` | Uses the Cerbos image only as a pinned image to prove Docker ownership auditing and cleanup. |
| `stack/e2e/test_e2e_selection.py` | `test_project_image_cleanup_preserves_another_runs_tags`, `test_dead_e2e_run_sweep_removes_only_exact_recorded_objects` | Uses the Cerbos image only as a pinned image to prove exact image and container cleanup ownership. |
| `apps/cli/tests/dev/postgres_image_security_test.py` | `test_postgres_starts_without_root` | Proves the product Postgres image starts and restarts with the correct volume owner and runtime user. |
| `apps/cli/tests/dev/compose_runtime_security_test.py` | `runtime_stack` | Uses the Postgres image to exercise real Compose startup and diagnostic refusals with the test's exact environment. |
| `apps/cli/tests/secrets/test_provision.py` | `test_each_login_reaches_a_server_made_from_the_host_file` | Proves the generated host bootstrap settings initialize logins that can authenticate to that server. |
| `stack/e2e/e2e_support.py` | `dev_up`, `running_stack`, `GroupStacks.start` | Full-stack lifecycle proofs exercise the product's build, startup, health and reset paths. Their Postgres and Cerbos belong to that stack. |

The product `cerbos_compile` command still requests `--network none`.
`cerbos_compile_security_test.py::test_product_compiler_requests_no_network`
asserts exactly one network flag, set to `none`, before borrowing the shared compiler.

## apps/api (phase 3)

Measured 23 Nov with load 55 to 71 on 18 cores, so both columns are inflated; the ratio is the reading.

| File | Before s (cases) | After s (cases) | No longer measures | Still covered by |
|---|---|---|---|---|
| src/services/query-results-store.test.ts | 246 (32) | 93 (32) | The typed-order walk covers 1,000 rows in pages of 100 instead of 10,000 in pages of 1,000; every tie group, null and page cut is still crossed. The CSV read bound streams 1,000 rows of 33 KB instead of 2,000 of 99 KB, still past one 4 MiB chunk. The stalled-response deadline is 2 s instead of 6 s. | The same cases |
| src/db/test-database.test.ts | 140 (7) | 65 (7) | Four separate own-server start and teardown cycles; the four cases share one own server, removed after the file. | The same cases |
| src/http/health.test.ts | 26 (2) | 15 (2) | A second anfra start; the case that stops anfra runs last. | The same cases |
| src/services/query.test.ts | 361 (169) | 237 (169) | Two anfra starts: the three cases that pause anfra share one container of their own. | The same cases |

## apps/api non-security files, round 2 (phase 3)

Seconds are vitest's wall duration for the file run alone with `--project parallel --maxWorkers 2`, before at d136dc476 and after at 2dc4cfa3b.
Most rows are from the test VM at load 1 to 6. Two files fail there at d136dc476 for reasons outside the cut, so their rows are back-to-back Mac pairs at load 23 to 34: connection-recovery's api container cannot reach the published ports through `host-gateway` (ECONNREFUSED), and ops-usage finds no `/data` filesystem in its disk report.
A single-file run still starts the worker's warm anfra, so a move to it saves its start (3 to 4 s on the VM) only in a run where another file has started it.

| File | Before s (cases) | After s (cases) | No longer measures | Still covered by |
|---|---|---|---|---|
| src/services/connection-recovery.test.ts | Mac 169 and 110 (7), two pairs | Mac 65 and 84 (6) | Its own anfra; the faults never touch anfra, so the api reads the worker's warm one, started with the image check while the database starts. A separate brief api pause: the one api pause lasts 7 s, sampled about seven times a second, which still queues more requests than the rate limiter pool admits. A 16 s Postgres pause: it lasts 7 s, or 11.5 s in the other rotation. Since the api keeps idle connections five minutes (`IDLE_CONNECTION_MS` in `deadlined-pool.ts`), neither pause crosses an idle timeout, so the case no longer measures an idle connection closing while Postgres is paused. A fixed 3 s wait after recovery: the case waits for three samples after the first 200. A 2.1 s blocked-query timeout: 0.5 s. | The same cases; each fault still pauses or restarts the real Postgres, Cerbos or api |
| src/services/metric-values.test.ts | 36.3 (103) | not re-measured on the VM after 28d came back; 61 on the Mac, 107 cases | Its own anfra start: the real-anfra block reads the worker's warm anfra. Every range of the rotated last-value case is kept: an unexplained 500 under seed 7635 at load 60 could not be tied to one range. | The same cases |
| src/semantic/engine.test.ts | 10.3 (12) | 8.4 (12) | Its own anfra start; every case only reads. | The same cases on the warm anfra; the hardening case inspects the warm container, which the same launch starts |
| src/rest/cli-harness.test.ts | 20.0 (12) | 18.7 (11) | A stack and CLI child of its own for the environment allowlist. | "uses one credential store and lock for concurrent CLI processes, each with only allowlisted environment names" checks both of its children |
| src/services/ops-usage.test.ts | Mac 19.9 (9) | Mac 22.1 (9), within the Mac's noise | CLI runs with `--since 24h` and `--since 7d`. | The default call reads 24h; "normalizes host CPU, uses audit query rows and run bands, and fixes every range" reads all three windows through the route |
| src/ops/contracts.test.ts | 37.6 (7) | 7.7 (7) | One Python process per report and one Ajv compile per report. | The same cases send every report through one process |
| src/services/ops-runtime.test.ts | 16.5 (6) | 12.9 (6) | A 5 s hold by the silent health server; it holds 300 ms. | The same case: the probe still asks for 5 s and the 50 ms ticks still find it running |
| src/semantic/anfra-fixture.test.ts | 15.7 (2) | 14.0 (2) | A healthy anfra start before the empty catalog case. | src/semantic/warm-anfra.test.ts starts a healthy anfra from the same state |
| src/log-sink.test.ts | 17.7 (2) | 13.9 (1) | A second nested Vitest run: one run holds the failing and the passing probe. | "prints a helper's error log beside its failure and nothing extra for a passing test" |
| src/db/check-ops-migrations.test.ts | 34.6 (4) | 33.2 (4) | A pnpm start per script run; node loads tsx itself. The real migration check against its own server is the file's time and stays. | The same cases |

## apps/cli templates, conventions, ops, perf and e2e reverse ETL legacy (phase 2)

### testkit.semantic

The API and web semantic setup, runner catalog fixture and
`test_template_semantics` read one build through `testkit.semantic()`.
`test_template_semantics` no longer runs its own dbt build. Cache reuse and
SQL input invalidation are proved with a fake build in testkit; the runner's
`test_semantic_command_reuses_the_seeded_template_build` no longer copies the
core checkout or runs `uv sync`. Ignored dbt output does not change the key.

### Stack callers moved onto testkit

`stack/e2e/e2e_support.py::make_project` and `apps/web/scripts/check_ui_project.py::stage`
copy the example through `testkit.example`. `stage` still drops
`access/assignments.yml`. `check-ui-stack.ts` adds `stack/testkit/src` to the
script's `PYTHONPATH`.

These files get their projects from `testkit.project` instead of `init_project`
or `make_project`:

- `stack/e2e/test_own_source.py`: every caller. Its own init and commit helper and
  the e2e `project_snapshots` fixture are gone. Callers that installed the
  template only as setup get `template="ecommerce"`. Each passes
  `own_repository=True`: e2e temporary folders sit inside the core checkout, and
  without its own repository `mb check` in the project read the core's diff.
- `stack/e2e/test_e2e_selection.py`: five callers.
- `stack/e2e/test_phase_7_prepare.py`: four callers.
- `stack/monitoring/tests/monitoring_compose_security_test.py`: one caller.
- `stack/runner/tests/jobs/sync_packaging_security_test.py`: three callers.
- `stack/runner/tests/jobs/template_access_security_test.py`: one caller. The
  template install stays, because install and removal are the subject.
- `stack/runner/tests/test_write_data_source.py`: one caller.
- `stack/runner/tests/warehouses/image_data_source_cloud_security_test.py`: one caller.
- `stack/tests/api_image_files_security_test.py`: one caller.
- `stack/tests/compose_security_test.py`: one caller.
- `stack/tests/jobs_packages_security_test.py`: two callers.
- `stack/tests/test_railway_cloud_images.py`: `cloud_image_plan`.

Kept on the product code, with the reason:

- `stack/monitoring/tests/test_memory_measurement.py`: the project name holds
  a new uuid each run, so a cache entry would never be used twice.
- `e2e_support.make_project`: it copies through `testkit.example`, then sets the
  warehouse, the run identity and the service account, and commits. Those edits
  belong to the e2e stack.
- The runner snapshots (`snapshot_support.py`, runner `conftest.py`,
  `prune_security_test.py`, `test_template_lineage.py`): built projects stay
  in the runner. A shared `testkit.built` was closed on 23 November: mb's dbt
  harness installs packages and parses into a fresh target on purpose, so a
  layer cache would pay only outside that boundary, which the runner's own
  snapshot already covers.
- `catalog_library_security_test.py`: copies only `examples/ecommerce/semantic`.

Measured 23 November on a shared Mac at load 40 to 70. Wall seconds swing by
2x at that load, so CPU seconds (user plus system, child processes included)
are the comparison; wall seconds are given for reference.

| File | CPU s before, after | Wall s before, after | No longer measured | Still covered by |
|---|---|---|---|---|
| `apps/cli/tests/templates/test_templates_remove_signals.py` | 141, 54 | 272, 85 | The catchable-signal case at each landing and moment runs one signal, not four; `int` and `sigint` were the same SIGINT. `test_interruption_keeps_an_existing_reviewed_list` runs SIGTERM only. The `golden` fixture no longer runs a nested `mb check` on its clean removal | `apps/cli/tests/agent_first/test_atomic_applied.py` runs every signal against `atomic_applied`; the three signals still take turns over the 14 landings and moments. `test_templates_remove_sample.py::test_real_removal_passes_fmt_and_check_and_names_the_unfilled_contract` checks a real sample-only removal with `mb check` |
| `apps/cli/tests/templates/test_installed_project.py` | 114, 72 | 432, 151 | Two tests no longer parse the project each: one module `dbt parse` serves both. The layer schema build and the raw column check share one sample load | The same assertions, unchanged |
| `apps/cli/tests/templates/test_templates_real_data.py` | 144, 135 | 408, 266 | The two invalid project values no longer get a project and a build each: one build carries both, and each named test must fail on its own (`ERROR=2`, one `Got 1 result` per test) | The same two tests |
| `apps/cli/tests/conventions/test_conventions_tool_contract.py` | 60, 33 | 167, 76 | `test_apply_uses_real_rule_tool` runs `semantic_rules` only. `test_entry_loads_locked_defaults_outside_cwd` runs `dbt_rules` from the symlinked root only, not also from the plain path | `test_conventions_command.py`: `test_baseline_three_real_models_then_check` runs `dbt_rules` and `test_baseline_dry_run_counts_locked_template_findings` runs `dbt_rules.lint` through `apply`. `test_dbt_entry_reports_only_exact_model_and_column_matches` runs `dbt_rules` from a plain path |
| `apps/cli/tests/conventions/test_conventions_command.py` | 125, 72 | 282, 185 | `test_baseline_three_real_models_then_check` has no dry-run case, and its baseline runs only `dbt_rules`, not also `dbt_catalog` and `sqlfluff_lint`, which cannot report `models.prefixes` | `test_baseline_dry_run_counts_locked_template_findings` now also proves a dry baseline with a real tool writes nothing |
| `apps/cli/tests/ops/test_ops_jobs.py` | 15, 12 | 99, 47 | In-process polls wait on a fake clock, not a real second per poll. The device grant test runs each reply kind with one requested scope (4 cases, not 12) | Deadline arithmetic is unchanged and `test_retry_after_stops_at_deadline` still checks it; every scope is still sent at least once. Tests that start `mb` as a child process keep the real clock |
| `apps/cli/tests/perf/test_perf_budgets.py` | 36, 4.5 | 111, 16 | `test_only_a_budget_change_runs_and_fails_project_validation` runs `project_files` alone in its nested `mb check`, not also the dbt checks that the copied `dbt_project.yml` selects | The test still finds `project_files` through `checks_for` from the changed `perf/budgets.yml`, and its refusal is asserted as before |
| e2e group `reverse_etl_legacy_duckdb` (`stack/e2e/e2e_selection.py`) | about 40 CPU s less per run, from the scale table below: two chains, each about 20 s less (load 21.7 to 9.4, build 29.9 to 21.6) | not comparable: the proof run at load 60 took 399 s and 243 s per chain | Its two chains load sample scale 0.01, not 0.1, like `bootstrap_failure`. The group proves that a project without syncs publishes and refuses sync commands, not what the marts hold | Both tests pass at 0.01 (`uv run pytest stack/e2e/test_reverse_etl.py -k test_no_sync`, 2 passed). `test_e2e_selection.py::test_only_volume_groups_use_scale_one` pins the scale per group; `reverse_etl_sync` stays at 0.1 |

### Callers moved onto testkit.project

The remaining CLI setup calls moved in `check/test_deleted_check_inputs.py`,
`metric_values/test_metric_values.py`, `reports/test_preview_template.py`,
`skills/test_area_skills.py`, `skills/test_bundled_skills.py` (both calls) and
`skills/test_root_skills.py`, relative to `apps/cli/tests/`. Names, placeholder
code owners and initial template state are preserved; template installation
stays on the product interface where installation is the subject. These
changes measure the same behavior with shared project setup. The `mb init`
call in `dev/test_preview_start.py` stays because the absence of the retired
assignments file after init and template installation is the subject. The
call in `project_check/test_fresh_project.py` stays because the checks prove
the validity of init's generated files. All calls under `apps/cli/tests/init/`
stay because init is their subject. Both calls in
`stack/runner/tests/jobs/bench_security_test.py` and the call in
`stack/runner/tests/jobs/prune_security_test.py` stay: security test whose
setup guard asserts init's exit code; rule 13 keeps every assertion, and two
init calls are not worth a security-file change. The call in
`secrets/test_secrets_workflow.py` is `git init`, not `mb init`.

The first pass (`4ad4e1e5c`) moved 273 direct call sites in 90 Python files
under `apps/cli/tests` onto `testkit.project`. After moving the retired
snapshot helper's seven testkit calls and all its assertions into
`stack/testkit/tests/test_projects.py`, 266 migrated call sites remain in 89
CLI test files and setup modules. Counts are syntactic call sites, not
parametrized cases. The retired `copy_project` helper and
`MB_CLI_PROJECT_SNAPSHOTS` have no references under `apps/cli/tests`.

The snapshot coverage now lives beside testkit: file bytes and modes, loaded
project names and roots, Git roots, local config, tree and commit identity,
clean status, independent edits and commits, nested repositories and existing
destination modes. All former snapshot assertions were retained.

The following product calls stay. Paths are relative to `apps/cli/tests/`;
line numbers identify the calls at this change. Tests under `init/` remain on
the product interface as specified by the migration brief.

| File and call | Reason kept |
|---|---|
| `dev/test_agent_configs.py:397`, `init_project` | The test's subject is init writing every tool config and devcontainer, with exact generated bytes and no unresolved placeholders. |
| `perf/test_perf_format.py:213`, `init_project` | The test's subject is init writing the same budget rules as fmt and producing a project that passes fmt check. |
| `init/test_init_project.py:46`, `init_project` in `acme` | Shared setup for tests of generated init files. |
| `init/test_init_project.py:58`, `init_project` | Proves the generated project loads with the current pinned core and stack configuration. |
| `init/test_init_project.py:226`, `make_project` | Proves init's first commit, branch, message and clean status. |
| `init/test_init_project.py:237`, `make_project` | Proves init's generated ignore rules exclude collector output. |
| `init/test_init_project.py:251`, `make_project` | Proves init leaves the project uncommitted without a Git identity. |
| `init/test_init_project.py:265`, `make_project` | Proves nested init makes neither a repository nor a commit. |
| `init/test_init_project.py:276`, `init_project` | Proves nonempty destinations are refused without changes. |
| `init/test_init_project.py:284`, `init_project` | Proves a file destination is refused. |
| `init/test_init_project.py:292`, `init_project` | Proves invalid names are refused without writes. |
| `init/test_init_project.py:306`, `init_project` | Proves names YAML interprets as values are refused without writes. |
| `init/test_init_project.py:309`, `init_project` | Proves init can use the same folder after a refused name. |
| `init/test_init_project.py:468`, `init_project` | Proves init uses database access without a retired assignments file. |
| `init/test_gitignore_anchor.py:31`, `init_project` | Proves init's ignore rules preserve selection of model folders named like dbt outputs. |
| `init/test_managed_lock.py:18`, `init_project` | Proves init locks every generated agent config's bytes. |
| `init/test_monitoring_assets.py:33`, `init_project` | Init monitoring preview coverage. |
| `init/test_monitoring_assets.py:81`, subprocess `init_project` | Proves monitoring assets copied by the installed wheel's init, outside the source checkout. |
| `init/test_monitoring_assets.py:134`, `init_project` | Init-area coverage of asset refresh preserving a project budget. |
| `init/test_monitoring_assets.py:170`, `init_project` | Init-area coverage of the runtime rules bind with empty budgets. |
| `init/test_monitoring_assets.py:201`, `init_project` | Init-area coverage of generated monitoring drift and its repair suggestion. |
| `init/project_ownership_security_test.py:22`, `init_project` in `owned_project` | Exercises generated ownership rules and required review gates. |
| `init/project_ownership_security_test.py:191`, `init_project` | Proves init's placeholder ownership cannot authorize encrypted-file changes. |

Other calls named `make_project` are local fixture builders, not the retired
helper or product init. Every retained call is listed below.

| Local helper | Call sites relative to `apps/cli/tests/` | Reason kept |
|---|---|---|
| `project_check/test_sql_dialect.py::make_project` | Same file: 46, 69, 80 | Already calls `testkit.project`, then sets the warehouse and writes the model whose dialect is tested. |
| `agent_first/test_atomic_rollback.py::make_project` | Same file: 117, 138, 167, 184, 192, 201, 213, 225, 273, 300 | Creates three arbitrary files and specific modes to test atomic rollback, not a Metrics Book project. |
| `brand/brand_support.py::make_project` | `brand/brand_race_security_test.py`: 34, 51, 68, 81; `brand/test_brand_colours.py`: 32; `brand/test_brand_command.py`: 21, 164; `brand/test_brand_theme.py`: 20; `brand/brand_files_security_test.py`: 28; `brand/brand_input_security_test.py`: 74, 127, 143; `brand/brand_clean_security_test.py`: 43, 50, 62, 75, 84, 98, 130; `brand/test_look.py`: 44, 254, 301, 319, 333, 346, 482; `brand/test_tokens.py`: 202, 245, 268; `brand/test_icons.py`: 123; `brand/test_kit_components.py`: 60; `brand/kit_components_security_test.py`: 26, 51; `brand/test_sign_in_media.py`: 120 | Creates a minimal stack file and caller-supplied brand bytes for brand validation, races and cleanup. It does not call init. |

The fresh `make_project` comparison moved to
`stack/testkit/tests/test_projects.py` remains product code by design: it is
the independent expected output against which testkit copies are compared.

### The sample data stays at scale 0.1

Martin asked for the smallest sample where every metric, dimension and
closed-period comparison still has rows. Measured with one load plus one dbt
build of the template on DuckDB, in CPU seconds:

| Scale | Load | Build | Values missing from Sep 2026, Aug 2026 and Sep 2025 that 0.1 has |
|---|---|---|---|
| 0.1 | 21.7 | 29.9 | 0 of 2,662 |
| 0.05 | 16.9 | 28.2 | 180 |
| 0.02 | 11.5 | 25.1 | 344 |
| 0.01 | 9.4 | 21.6 | 583 |

dbt's cost barely depends on rows: ten times less data saves 40% of a load
and build. Already at 0.05, rare acquisition channels, campaigns and some
complaint months have no rows in the compared months. So no smaller scale
meets the bar, and the shared scale, the golden queries and every e2e pin
stay as they are.

### dbt census before the shared layer (23 Nov)

Every dbt process started by the 89 test files that can reach dbt, run one
file at a time on the Mac without Docker tests (light set), logged by a
`sitecustomize` census, kept outside the repository. It leaves out
Docker-marked tests, the checks `mb check --all` runs itself, and the e2e
chains, which run dbt inside containers.

| dbt command | Runs | Distinct projects | Runs repeating an input | CPU s | CPU s of the repeats |
|---|---|---|---|---|---|
| parse | 140 | 109 | 31 | 353 | 83 |
| compile | 70 | 50 | 20 | 208 | 73 |
| deps | 70 | 35 | 35 | 101 | 52 |
| build | 20 | 20 | 0 | 108 | 0 |
| run | 12 | 11 | 1 | 80 | 12 |
| docs, test | 11 | | | 21 | |
| All | 323 | | | 869 | 220 |

Builds are few and each has its own input, so caching built marts saves
little here. The cost is setup that every test repeats on a fresh copy of
nearly the same project: `dbt deps` and a full parse. The shared layer
therefore caches the pristine project with its dbt packages installed and its
parse cache (`partial_parse.msgpack`, as the runner's `use_parse_cache`
already does), so each copy parses only what its test changed.

### No built-project cache in the shared layer (decided 23 Nov)

Measured after the census, the plan above does not hold, and the shared layer has no built-project piece (no `testkit.built`).

- No parse cache. mb's dbt harness (`dev_harness` in apps/cli/src/metrics_book/dbt_rules/harness.py) gives every run a fresh `DBT_TARGET_PATH` in a temporary state folder, on purpose, so a cached `partial_parse.msgpack` is never read by anything that runs dbt through mb: dbt_rules, `mb check`, the template and checks tests. Feeding it one would make the harness trust a file from a writable folder, a product change on a trust path made only for tests. Only tests that call dbt directly can use a parse cache, and the runner's already do (`use_parse_cache` in stack/runner/tests/jobs/snapshot_support.py).
- No installed-packages cache. For a project mb manages, the harness always runs `dbt deps` into a private folder and replaces `dbt_packages` (about 75 of the 101 deps CPU s in the census), by design: no pre-existing package code is trusted. The rest are bare dbt projects in dbt_rules' evaluator tests (about 20 CPU s), which share one installed project inside their own file.
- What the census does show is that the cost is dbt process launches: about 2 CPU s each, nearly all on a project of their own. Each area cuts it by running fewer dbt processes per case (one project holding several independent findings, one harness run serving several assertions), in its own files.

Revisit only if the harness itself gains an explicit, reviewed input for a cached parse or package set that a project cannot plant; that is a product decision with a security review, not a test change.

## stack/e2e and stack/tests (phase 5)

| File | Before s | After s | No longer measures | Still covered by | Decided by |
|---|---|---|---|---|---|
| stack/e2e/test_own_source.py::test_removing_only_the_sample_passes_every_check | TBD | 0 (deleted) | That a project with only the sample removed passes every check (rule 9, sample variant) | Rule 9: e2e template_removal on the full stack. The 18 unfilled contracts: apps/cli/tests/templates/test_templates_real_data.py | Martin, 23 November 2026 |
| stack/e2e/test_own_source.py::test_removing_the_template_after_the_sample_restores_its_files (was ..._passes_every_check) | TBD | TBD | mb check --all after removing the template after the sample (rule 9, template variant) | Rule 9: e2e template_removal. The restored secrets.yml and packages.yml bytes stay asserted here | Martin, 23 November 2026 |
| stack/e2e/test_own_source.py::test_a_project_keeps_its_own_source_when_the_template_goes | TBD | TBD | mb check --all after removing the template with an own source (rule 9) | Rule 9: e2e template_removal. Kept fills, adapter id file and source files stay asserted here | Martin, 23 November 2026 |
| stack/e2e/test_own_source.py::test_demo_moves_to_its_own_data | TBD | TBD | mb check --all after a sample-only removal with an own source (rule 9) | Rule 9: e2e template_removal. The drops entries and reinstall idempotence stay asserted here | Martin, 23 November 2026 |
| stack/e2e/test_own_source.py::test_an_older_project_still_passes | 499 (VM, 25 November, two plain project checks) | 36 and 41 (VM, two warm runs) | Every project check except semantic_rules, the one that reads the template lock: dbt_catalog, project_files, access, pipeline lint, SQL naming and lint, container validation and the rest | `--only semantic_rules`, the one check that reads the lock here (the access and style checks read it only with anonymous.yml or conventions.yml, which this project has neither of), runs before and after reinstall. Both fill-record assertions and the fills file bytes stay. Full checks and rule 9: High main_duckdb and template_removal | D11 |
| stack/e2e/test_own_source.py::test_a_narrow_decimal_is_refused_by_mb_check (was ..._by_check_all) | 1,800 (hung on its own fixture's dbt packages lock until the check deadline) | 55 | That --all, scanners included, also runs; the gitleaks guard only showed --all ran | `mb check --only dbt_catalog`, on a copy of the project, runs the check that refuses DECIMAL(18,2) | D11 |
| stack/e2e/test_demo_project.py::test_wheel_refuses_a_one_byte_semantic_change | 140 (file 436, load 3) | 4 (file 335, load 9; the fixture's 262 s setup took 309 s under that load) | A second full `mb build --core` after the byte is restored, which built every image again | The demo fixture builds the same bytes with the wheel; the refused build still runs; `mb check --only anonymous_access` runs `require_sample_project`, the check `mb build` runs first, and passes on the restored bytes | D11 |
| stack/e2e/test_demo_project.py::demo, project check | 121 (VM, 25 November) | 9 (VM, warm) | A plain project check of the unchanged installed template, including preview_attributes | `--only project_files --only anonymous_access` checks the demo's own edits: stack.yml without search, the env provider, access/anonymous.yml. preview_attributes: anonymous_preview_security_test.py. Full checks: High main_duckdb and template_removal | D11 |
| stack/e2e/test_demo_project.py::copy_core | 227 (VM, cold) | 80 (VM, warm), 315 (VM, first build of a commit) | A new core SHA per run that invalidated the layers already built for the checkout's commit | The installed wheel still runs `mb build --core` and builds all four project images, and its disposable core tags must be absent first. The copy keeps the checkout's HEAD and current files, so Docker reuses layers; no cached tag is trusted, and the prebuild's image-ID check is unchanged. The one-byte refusal stays | D11 |
| stack/e2e/test_demo_project.py::demo, health polling | 39 first compose up (VM) | 16 (VM, warm) | Production health polling cadence during start periods and through restore's whole run, in this Medium group | Each readiness command, timeout, start period and retry count stays. Services with a start period poll every second during it (start_interval) and at their own interval after; restore, which has none, polls every second with its retries scaled to the same window. High main_duckdb keeps production startup | D11 |
| stack/tests/warehouse_relay_security_test.py::test_relay_health_and_full_child_cap[arm64] on an amd64 host | Did not run (no arm64 emulation in the test image) | 36 (25 November VM) | The relay's 64-task budget under qemu-user, which adds one task per emulated process; this case gets 64 + 33 tasks and asserts 33 processes at two tasks each | The native case on each host: amd64 on the VM, arm64 on a Mac, each at 64 tasks with 33 processes at one task each | Martin, in the phase pull request review (security reviewed 25 November 2026) |
| stack/tests/warehouse_gateway_network_security_test.py::test_real_main_and_relay_isolate_every_transport, emulated case | Failed on the VM: the arm64 relay's cgroup peak was 69,271,552 bytes under qemu-user (3 December gate) | Unchanged; the native case still asserts the cap | The relay's 64 MiB cap under emulation, where the cgroup also holds the emulator's translation of every relay process; the emulated case records its peak and memory.events | The native case on each host: amd64 on the VM, arm64 on a Mac (16.22 MiB at most, `docs/decisions/runner.md`), the arm64 run a recorded release step (`docs/decisions/release.md`, Native image builds). The emulated case keeps every transport assertion, the 16 tunnels and the gateway's 503 overflow | Martin, 4 December 2026, in the pull request review (security reviewed) |
| stack/tests/test_railway_cloud_images.py::test_railway_mb_build_canary | 188 (stack_tests' three non-security files 405 s wall and 26 s CPU, load 7) | 0 (deleted; the three files 181 s wall and 7 s CPU, load 12) | Its own `mb build --target railway` of a copied core, a second build of the same five images the railway e2e test builds. The proof now runs in `--e2e` runs only, not in area or `--all` runs | stack/e2e/test_railway_images.py: its throwaway Postgres passwords already include `WAREHOUSE_PASSWORD`; it now also plants untracked `reader_credentials.json` and `semantic/sa.json` canaries, scans every layer and config of all five images for them, history included, and asserts the reported tags equal `project_images(..., target="railway")`; that test 248 s before (load 16), 208 s after (load 12) | D11 |
| stack/tests/test_railway_cloud_images.py::test_railway_cloud_image[bigquery\|snowflake] | 124, 87 | 88, 89 (kept) | Nothing. Each builds the runner image with its warehouse's SDK extra, which `mbr write-data-source` imports to write that warehouse's railway data source; the two writers are different code | The same tests | D11 |
| stack/e2e/test_end_to_end.py::test_a_failed_startup_bootstrap_does_not_stop_jobs_or_the_next_publish (bootstrap_failure) | 629 alone at load 22: image wait 347 (its own and the sample group's prebuild, 190 each, side by side), mb dev up 189, catalog 11, chain 60 | 629 (kept) | Nothing. It already runs at scale 0.01; a stack start with a bad startup manifest is its subject. Its project turns report previews off, so its images are its own; sharing another Postgres group's images would put preview rendering back into its chain | The same test | D11 |

The own-source group measured 1,224 test seconds across 16 cases on the VM on 25 November.
After the cut, two warm VM runs measured 797 and 802 test seconds, under the 900 s target.
Its planned figure is 51 s per case, from 802 / 16 rounded up.

The demo module measured 731 s on the VM; after the cuts, its second warm VM run measured 465 s.
That misses a third. What remains is the deploy chain, `mbr run chain --trigger deploy`,
at 270 s on the VM (244 s before), and the warm `mb build --core` at 80 s.
The earlier reading of a 244 s first compose up was the chain; the first up is 16 s.
Cutting the chain is follow-up work, measured step by step first.
Its planned figure is 470 s, the measured 465 s rounded up.
On the Mac the warm module took 213 s: build 80 s, chain 78 s.

## apps/web stack project (phase 5)

Seconds are Vitest's wall duration for `vitest run --project stack` alone through a slot: before at 07adfab82 (382 s, 88 tests, load 6 to 7), after on task/k5-demo-cut (348 s, 87 tests, load 10). About 113 s of each run is the shared global setup: the production web build, the seed and one anfra. Each query-limit case waits for one real minute window of the api's limiter, between 10 and 60 seconds.

| File | Before s | After s | No longer measures | Still covered by | Decided by |
|---|---|---|---|---|---|
| apps/web/src/reports/reports.stack.test.ts::retries real query limits once, exhausted again: false | 26 | 0 (deleted) | That the report renders the retried answer with no status after a real 429 window ends | apps/web/src/reports/host.test.ts: retryQuery waits the Retry-After and returns the second answer (fake timers). The real 429, the browser's wait of at least each Retry-After, the single retry, and that the api's Retry-After reaches the window's end (the next window's row counts all nine retries) stay in the exhausted case | D11 |
| apps/web/src/reports/reports.stack.test.ts::retries a real query limit once, then shows it when the limit still holds (was ..., exhausted again: true) | 60 | 46 | Nothing. It gains the next-window count that the deleted case's 200 used to imply. Its 20 s guard against a window boundary is replaced by fillQueryLimit, which fills the database's current window with at least 10 s left | The same test | D11 |
| apps/web/src/reports/reports.stack.test.ts::cancels a query retry timer when the report closes | 3 (90, timed out, in one run) | 3 | Nothing. It filled the window the page load used, so a minute boundary during the load let every query through and the test waited for a 429 until its timeout; it now uses fillQueryLimit | The same test | Tests independent of the machine |
| apps/web/src/search/search.stack.test.ts (setup) | 23 setup, 13 tests | 8 setup, 13 tests | A second staged project, a second anfra and a second catalog seed cache. Search borrows the global setup's project and anfra and restores the global cached seed into its own database | Every fault assertion: its faults stop only its own Cerbos and change only its own Postgres. A new case checks that the project and anfra URL are the global ones. A borrowed project refuses `prepareProject`. A seed input edited during a run misses the cache and runs `dbt deps` in the shared project while later files copy it | D11 |
| apps/web/src/catalog/dataset/dataset.stack.test.ts::fits <dataset> at 375 in <theme> | 26 file, 16 fit cases | 18.5 file, 9 fit cases | Seven dark-theme fit checks and their PNGs. Every dataset fits in light, Sales also in dark. tokens.css dark rules and palettes/render.py change colours and shadows only, and the theme toggle is the same 16 px icon | The same width, scroll and title-position assertions on all eight datasets; Sales in both themes; the 1280 captures and the focus and shared-selection case | D11 |

## One warm anfra per API test worker (phase 3, shared setup piece 5)

Files that only read anfra reuse their Vitest worker's warm container (`warmAnfraFixture` in apps/api/test/anfra-fixture.ts) instead of starting their own; the run's global teardown removes it.
The web tests read the API tests' key-hashed semantic build; the second build in `.metrics_book/state/web-semantic` is gone.
Measured on the test VM, five security files in one worker, run side by side at 02046f9fe (before) and c1b4501a4 (after), per-file seconds:

| File | Before s | After s |
|---|---|---|
| src/access/authorize_security_test.ts | 7.5 | 3.2 |
| src/services/reports_security_test.ts | 9.4 | 6.2 |
| src/rest/monitoring-key_security_test.ts | 6.7 | 2.8 |
| src/services/query-evidence_security_test.ts | 29.2 | 24.6 |
| src/services/catalog_security_test.ts (first file, starts the warm anfra) | 26.8 | 30.5 |

Each avoided start saves about 3 to 4 s on the VM; 20 files no longer start one.
No assertion changed.

Python callers: the CLI tests' `tool_container` fixture (apps/cli/tests/conftest.py) and `test_semantic_lineage_matches_anfra.py` no longer run `docker run` for anfra; both enter `testkit.anfra` (stack/testkit/src/testkit/anfra.py).
Each pytest worker starts at most one anfra tool container, and the lineage test starts one server.

Kept on a container of their own, and why:

| File | Reason |
|---|---|
| src/services/query.test.ts, the case that pauses anfra | pausing a shared container would stall every other file in the worker |
| src/http/health.test.ts, the engine failure case | it stops anfra to prove health reports the failure |
| src/semantic/anfra-fixture.test.ts | it proves the fixture itself, including other data sources |
| src/semantic/engine-oversized.test.ts | a burst of oversized answers can wedge anfra, so it never touches the shared warm one |
| test/warning-decisions.ts | the D8 sweep (High) reads definitions from, and to re-record compiles every pair on, a fresh anfra on a repository volume |
| apps/web/scripts/check-ui-stack.ts | it renames the container into the preview namespace |
| apps/cli/tests/anfra_answers_support.py (the cassette fixture) | with `MB_RECORD_ANFRA=1`, and for cases absent from the cassette, `mb`'s own `serving` starts anfra: the cassette records replies of the pinned image as `mb check` starts it (read-only, no network, its own mounts), which a shared exec container does not reproduce |
| apps/cli/tests/anfra_check/test_container.py (the refusal and interrupt cases) | they prove the product's own `docker run` start, refusal and interrupt cleanup by wrapping that call; a fixture-owned container never goes through it |

Policy Cerbos and VictoriaMetrics: `startPolicyCerbos` (apps/api/test/policy-cerbos.ts) and `startVictoriaMetrics` (apps/api/test/victoria-metrics.ts) are the only places the API tests start these images, with the image from stack/compose.yml and the strictest hardening any caller had. Callers: `startCerbosPolicy` (apps/api/test/cerbos-policy.ts) and its callers, `auth/impersonation`, `services/preferences` and `services/report-previews` security tests for Cerbos; `http/monitoring-fetch_security_test.ts`, test/ops-usage.ts and test/ops-ui.ts for VictoriaMetrics. No assertion changed.

## CLI check, project_check and anfra_check (phase 3)

Measured 23 Nov on the Mac at load 50 to 70, so wall seconds are noisy; where pytest's own call time differs from wall time both are given.

| File | Before s (cases) | After s (cases) | No longer measures | Still covered by |
|---|---|---|---|---|
| apps/cli/tests/check/test_check_conventions.py | 397 (32) | 314 (32); test call 174 to 122 | Every .sql and .aml file handed to each tool; now five of each. The tools judge the whole project (sqlfluff lints every model node, dbt_rules runs per project, semantic_rules takes no file arguments), so every rule still runs. | The same test; dbt_catalog still runs the whole project |
| apps/cli/tests/check/test_python_tools.py | 109 (10) | 97 (9) | The other tools run on each case's file, and a separate no-leftovers run. | `test_clean_files_pass_every_python_tool`, which now asserts nothing is left behind |
| apps/cli/tests/project_check/test_project_files_check.py | 99 (17) | 36 (17); test call 52 to 1 | Every other check's selection and run on one changed file; the test registers only project_files, so its failing exit must come from that check. | The same test |
| apps/cli/tests/project_check/test_sql_dialect.py | 137 (6) | test call 46 to 21 (wall 223 under load) | The duckdb run in the dialect test. | `test_dbt_decides_which_sql_files_are_macros[False]` |
| apps/cli/tests/anfra_check/test_anfra_entry.py | 92 (18) | 17 cases; merged call 14 s vs 24 s (wall 143 under load) | One real anfra run: the missing-metric and missing-filter cases share one run, and each finding is asserted on its own line. | The merged case and `test_container.py::test_every_broken_report_declaration_is_found` |
| apps/cli/tests/anfra_check/test_dialect_compile.py | 624 (9) | about 90 for the two compile cases (10 cases) | 113 golden queries per dialect; both dialects now compile the 48 that together name all 115 metrics of every dataset. | `test_chosen_queries_name_every_metric_of_every_dataset` fails if a metric has no covering query |

Not cut: anfra_check/test_container.py (its 700 s is the shared eval_image build, piece 3 of the shared setup layer) and project_check/test_fresh_project.py (one `mb check --all` on a fresh project is its point).

## CLI dbt_rules (phase 3)

Measured 23 Nov on the test VM, `uv run pytest apps/cli/tests/dbt_rules -n 4`, at the base a8ece7e5f (load 0.1) and at the cut 583325782 (load 2.1).
Seconds are the sum of pytest's call, setup and teardown times; wall time fell from 397 to 358.

| File | Before s | After s | No longer measures | Still covered by |
|---|---|---|---|---|
| test_contracts.py | 319 | 294 | The filled-contract variant of the unfilled-names case; adapter names as their own parameter (each case now names its adapter) | The unfilled case, which names the same marts and metrics |
| test_evaluator.py | 277 | 191 | The full severity by materialization and severity by plain-rows products; two pairs each now. The separate model-directories run | The rows case, whose one failure proves fct_model_directories is left out with its test; the four naming-style cases, default included |
| test_lint.py | 195 | 163 | The separate leaves-nothing run; one lint run per odd file name and per manifest folder | One run over all three odd names that asserts each name in the findings; one run over models, analyses and snapshots |
| test_dialect.py | 136 | 190 | Nothing it proved: compiles now share a module fixture per dialect, and the example project compiles under bigquery and snowflake | The same file |
| test_lint_conventions.py | 127 | 133 | The full style by not-equal product; three pairs now | The project-fails, templates-pass case |
| test_catalog_rules.py | 93 | 70 | A separate build for declared sources with and without loaded tables | One case over both source shapes |
| test_conventions_rules.py | 67 | 68 | The intermediate-folder variant of the excepted layer case | The marts variant |
| test_layout_rules.py | 48 | 25 | One case per layer name; one project names all three | The same test |
| test_gitignore_selection.py | 22 | 10 | One case per ignored folder | One case over target, logs and dbt_packages |
| test_registration.py | 10 | 7 | One project per parse and build check | One project that turns each check off in turn and asserts the others stay selected |
| Whole folder | 1,514 (381 cases) | 1,365 (350 cases) | | |

Short of one third. The first cut reached 1,430 from 2,435 on the Mac under load, but the review restored six proofs it had dropped (snowflake compile of the example project, each odd file name, the project-fails case, the default naming style, the int prefix, sqlfluff under snowflake).

### Round 2: fewer dbt processes per case

Measured 23 Nov on the test VM's new image (20:22), one run at a time: the base 36a8b93e2 with `uv run pytest apps/cli/tests/dbt_rules -q -p no:randomly -n 4 --durations=0` (load 5.6), and the cut 73a790e56 with the same command plus `--dist loadgroup`, as `mb check` runs it (load 4.8).
Seconds are the sum of call, setup and teardown; wall time fell from 370 to 231. The cut under plain `-n 4` is 1,036 s (270 wall), since plain load scheduling builds a module fixture once on every worker that runs one of its cases.
The dbt census on the Mac (one line per dbt process) fell from 164 processes and 337 CPU seconds to 115 and 212.
Each fold puts independent cases in one project, runs dbt once, and asserts each finding by its own file, field or package, so a lost finding still fails its own test.

| File | Before s | After s | No longer measures | Still covered by |
|---|---|---|---|---|
| test_contracts.py | 320 | 173 | A parse per broken case, per house prefix case and per excepted filler case: each set is one project, each case a package of its own numbered apart. Those contracts ref their fillers directly instead of through staging_adapters(). A Python start per rule run: the rule runs in process. The other checks of `mb check --staged` | Each case asserts its own finding by package and code. The column_unfilled and house unfilled notes keep their own projects, since they exit 0. staging_adapters() runs in the missing-column, passing and unfilled cases. `test_default_conventions_keep_contract_output_bytes` runs `python -m`. `mb check --only staging_contracts --json` keeps the passing note |
| test_evaluator.py | 207 | 153 | dbt deps of a local evaluator package: the package is linked into dbt_packages, as dbt deps installs a local one. A written project per naming style | `test_a_finding_in_an_installed_package_names_its_file_from_the_project_root` installs through dbt deps; all four naming styles still run |
| test_dialect.py | 197 | 104 | A separate compile of the probes alone: they compile inside the example project. A separate lint per dialect for the adapter render. One item per compiled sample | Every probe and sample is asserted per dialect on the example's compile, which still runs under bigquery and snowflake. The compiled lint case sets the dead proxy and holds a model that fails to compile under a wrong adapter |
| test_lint_conventions.py | 137 | 124 | The not-excepted variant of the exact-source-exceptions case. A separate run for an exception without a finding: an unused exception is no longer run on a project that otherwise passes, so a bug where it alone fails the run would go unseen | The house project of `test_mixed_projects_emit_every_finding_as_json` lints the same orders.sql and finds it; that run now holds the unmatched exception and asserts no `exception_matched` |
| test_lint.py | 178 | 101 | A lint run per passing case (dbt macros, two projects, ignore files, analysis, write_json flag, supplied snapshot) and per failing file (finding, disabled, empty, git-ignored node, odd names, unsupplied model, analysis and snapshot). Two of the manifest case's three runs | One passing run over two projects and one failing run over one project. Each test asserts its own file's line and code |
| test_warehouse_spend_guards.py | 74 | 10 | One parse per way to switch the warehouse | One project holds all seven switches and the literals model; one item asserts each file's refusals |
| test_catalog_rules.py | 75 | 48 | A separate build for the declared source and for the project's own loader | One build with a loaded and a declared source; each case asserts its own models |
| test_conventions_rules.py | 70 | 50 | A direct house-conventions parse and a second house run after a model is added | The house JSON run asserts the one column finding and the ruleless layer finding |
| test_manifest_rules.py | 48 | 26 | A parse per model no yml lists (no yml, .SQL, .Sql) | One parse; each file asserts its own failure |
| test_identifier_length_rules.py | 18 | 8 | The short-names project | The shared long-names project, where every 63-byte name passes |
| Other files | 100 | 97 | Nothing | |
| Whole folder | 1,423 (350 cases) | 895 (318 cases) | | |

Short of one third: 1.6x. The new module fixtures are in `EXPENSIVE_MODULE_FIXTURES` (apps/cli/tests/conftest.py), so loadgroup builds each once.
The rest is cases that still need a dbt run of their own: each evaluator case parses and builds (8 naming and rows cases), each lint conventions case lints its own project, and the contracts passing-note case runs `mb check` on a project from `mb init`.
A cache cannot take that away; see "No built-project cache in the shared layer" above. Further cuts would fold more of those cases or drop proofs, which this round did not do.

## stack/runner (phase 4)

Measured 23 Nov on the test VM (load 1 to 2), each file run alone at the base a8ece7e5f and at the cut.

| File | Before s (cases) | After s (cases) | No longer measures | Still covered by |
|---|---|---|---|---|
| warehouses/test_serving_recovery.py | 354 (89) | 179 (91) | Random kill rounds fall from 20 to 6. Later rollback and publish journeys run once per operation instead of after every crash point. Published setup uses copies of prefixes of one real publication sequence. Planted folders fall from 600 to 96 against a proportionally smaller artifact cap. Publication with planted folders runs once. Measured on the test VM at load 1 to 2, 91 cases passed: 2.0x, short of one third. The rest is the per-crash-point child process (about 5 s each), which each point needs | All 7 publish and 6 rollback crash points still check recovered data, history and cleanup. `test_recovered_switch_can_rollback_and_publish_again` covers both later journeys. The existing retention, damage, handoff and diagnostic cases retain their subject assertions. `test_folders_a_step_plants_cannot_wedge_publish_rollback_or_redeploy` retains publish, rollback, redeploy and pruning |
| catalog/test_template_lineage.py | 379 (2) | 236 (2) | The second full template build after a comment-only SQL change, and the cache hit on that build. The cache case falls from 154 s to 14 s; 129 s of the rest is the shared template build a fresh checkout pays once | Cache reuse and the SQL input key change are proved in `stack/testkit/tests/test_semantic.py` (the runner test moved there on 23 Nov). `test_template_metric_has_a_column_path_to_raw_order_lines` keeps the real build and catalog integration |

## apps/cli checks, non-security files (phase 1)

Each file's old and new version ran in its own session on the test VM at load 1 to 2 (commit 58acb4aed), and back to back on the Mac at load 15 to 27.
Seconds are the sum of every test's setup, call and teardown. They leave out the session's Docker sweeps, which a folder run pays once.
On the VM the six changed files fall from 168 to 111 test seconds, 1.5x; the four files under 4 s were not cut. The Mac gains more (about 400 to 180), because Docker Desktop takes 10 to 50 s per image build and per sweep where the VM takes 1 to 5.
That is short of one third. What is left is one image build per behaviour `test_test_images.py` proves, real process deadlines and signals in `test_concurrent_checks.py`, and one `mb check --all --dry-run` over the core checkout (12 s on the VM) in its small-budget test.

Second pass, 24 Nov, on the Mac against the pre-cut files (d34343c19^) at load 8 to 15, the ten files as one pytest session each, before and after alternating.
CPU seconds of pytest and its children: 50.4, 52.9, 58.1 before and 32.9, 38.5, 36.3 after, 1.5x. Test seconds: 121.6 and 119.1 before, 70.8 and 58.6 after, 1.7x to 2.0x.
The one remaining planning cut is the small-budget test (3.4 s to 0.2 s). The rest is still short of one third, and each part is the only proof of its behaviour:
`test_anonymous_trust.py` (10.9 CPU s) runs one real `mb check --staged` from a project nested in its parent's repository, and `--only` refuses beside `--staged`;
`test_test_images.py` (10.4) builds one tiny image per behaviour, and the moved-checkout image guards against a sweep of abandoned checkouts coming back;
`test_concurrent_checks.py` (9.1) crosses real deadlines and signals with child Pythons, whose deadlines must outlast interpreter start on a busy machine.
About 1 CPU s per file is interpreter start and collection, which a folder run pays once.

| File | VM s before, after | Mac s before, after | No longer measures | Still covered by |
|---|---|---|---|---|
| `checks/test_anonymous_project.py` | 12.1, 7.8 | 15.2, 4.1 | The twelve changed data and policy files are written into one project and checked in one `check_root` call, not one project each | The test asserts that each of the twelve fields is refused |
| `checks/test_anonymous_trust.py` | 29.6, 12.5 | 29.4, 6.7 | The eleven forged lock entries share one project, and `check_root`, the build commands and `mb build` each run once over all of them. Lock versions, secret files, unreadable files, sensitive names and excluded outputs loop over one copy instead of one copy per case. The anonymous secret refusal runs 4 of the 8 command, path and package combinations, so every pair still occurs | Every forged path is asserted at each of the three entry points; every value of every former parameter still runs |
| `checks/test_check_artifacts.py` | 9.5, 9.3 | 9.6, 2.3 | Nothing: the nested pytest of `test_deadline_keeps_an_earlier_traceback[pytest]` runs with `-m "not docker"`, so it skips a Docker sweep it never needed | The same assertions |
| `checks/test_concurrent_checks.py` | 77.4, 43.8 | 60.0, 31.6 | The interrupt test runs each signal once (SIGINT with one group, SIGTERM and SIGHUP with two) plus the runner error: 4 cases, not 7. The real-process deadline is 3 s, not 10. The escaped-descendant case uses a 3 s deadline and a 0.5 s stop grace, not 10 and 10. The small-budget CLI test runs the default budget only, not also `--jobs 2`, and since 24 Nov plans only the two suites instead of every check over the core checkout | Every signal and both group counts still run, and real processes still cross the deadline and the grace. `test_json_names_what_chose_the_default_budget[4]` covers an explicit `--jobs`; `test_suite_workers_fit_the_budget` covers the worker arithmetic; `test_registered_checks_declare_their_shared_resources` covers selecting the suites among every registered check |
| `check/test_failure_findings.py` | Not measured | Not measured | Failures of a Vitest file whose other test is still running at the deadline. Vitest 5.0.5's task update throttle (`dist/chunks/run.BPv-BBRv.js:3804`, `throttle`) keeps its fired timer in `pendingCall`, so a batch sent at exactly 100 ms is never rescheduled and waits until the file ends; the product can lose those failures too when mb check's deadline comes before the test's own timeout (60 s in apps/api). Nothing in our reporter or stop grace can flush it; the fix is upstream (reset `pendingCall` in the delayed call) | Failures from a finished file survive a deadline that stops another, still running file: both records complete, chatter, counts, source locations, redaction and the deadline finding. Two workers (`maxWorkers: 2`) keep the failing file from queueing behind the hanging one |
| `checks/test_test_images.py` | 32.7, 30.2 | 283, 131 | The stage cleanup test runs once, with an in-use old jobs image and a free old api image side by side: 7 builds, not 12. `test_standalone_build_supports_pytest_capture` is gone. `test_stage_builds_images_concurrently` replaces its HTTP gate (`ADD http://host.docker.internal`, which only Docker Desktop resolves, so it failed on Linux) with a barrier on the build step, and its successful case is gone. `test_source_change_during_build_preserves_the_snapshot` no longer builds the changed source a second time | Keeping and removing are both asserted in the one stage run, with failure markers and project tags. `test_older_failure_marker_allows_a_retry` builds through `ensure_image` under capsys and asserts the build line. The barrier fails unless the three builds run at once, and all three refusals are asserted. A new source getting a new image is `test_tag_tracks_inputs_and_ignores_unrelated_files` and the stage test's rebuild |
| `checks/test_cpu_budget.py`, `test_check_cpu.py`, `test_borrowed_services.py`, `test_assignments_retired.py`, `test_python_packages.py` | 3.3, 0.8, 0.4, 0.7, 7.2 | | Not cut. The first four are under 4 s each. Running `test_python_packages.py`'s suggestion test from the subfolder only saved no measurable time, so both cases stay | |

## stack/e2e operations groups (phase 4)

| File or group | Before seconds | After seconds | What it no longer measures | Which test still covers it |
|---|---:|---:|---|---|
| `ops_duckdb` and `monitoring_duckdb`, each on its own stack | 1544 and 1202 | 1408 and 855 | The monitoring merge was undone because the merged group took 1692 s. The remaining cuts are prune's DuckDB nested full project check and duplicate failed-build round, and the duplicate quiet/stale refresh and chain | Eleven phase 7 DuckDB cases remain across two stacks in main's order, with quiet-query removed. `test_end_to_end.py::test_removing_the_template_leaves_a_project_that_passes_every_check` retains the complete DuckDB project check. `prune_security_test.py::test_chain_waits_then_drops_only_listed_objects` retains failed-build pruning on both warehouses. The quiet/stale round remains covered by CLI `test_quiet_query_is_success_but_stale_transform_exits_one`, API "quiet query windows pass as no_evidence while stale transforms fail" and native `test_quiet_query_does_not_alert_but_stale_transform_does` |
| `ops_diagnostics_postgres` and `ops_publish_postgres`, merged into `ops_diagnostics_postgres`; `ops_prune_postgres` stays separate | 842 and 1380; 1229 | 1393; 1107 | One redundant stack setup and initial chain; prune's duplicate failed-build round | All four phase 7 Postgres cases remain across two stacks. Prune is terminal on its own stack. Its check after removal is narrowed to the warehouse-dependent checks by the `test_removed_template_prunes_only_proven_unused_objects[postgres]` row below. `prune_security_test.py::test_chain_waits_then_drops_only_listed_objects` retains the failed-build proof |
| All four operations groups at scale 0.01 instead of 0.1 (`chain_scale`) | 1408, 855, 1393 and 1107 | 1233, 831, 1158 and 795 | Operations over sample-scale data: the mart and disk report sizes, prune volumes, and the chain, republish and deploy runs over ten times as many rows. Backups are unchanged: they hold the app database, not the sample data. No operations case proves a slow statement: `queries --slow` asserts exit 0 only, and bench already ran at 0.01 | Every operations case still runs on the same warehouses and checks exactly at 0.01: pruned object lists and their before and after counts, the second publish's order count less one, the measured memory budget failure. Every non-operations group keeps its scale, and the sample goldens stay at 0.1 |
| `test_removed_template_prunes_only_proven_unused_objects[postgres]` | 51 (Mac, the nested check alone); case 433 (VM) | 12 (Mac); case 329 (VM) | The checks whose result does not depend on the warehouse, after removal on a Postgres project: ruff, yamllint, sqlfmt, shellcheck, shfmt, gitleaks, semgrep, trivy, the dbt layout, catalog, contract and evaluator checks (which build on DuckDB either way), brand, palettes, perf, monitoring config and the access checks | The six checks that read the warehouse type, dialect or drops file still run on the Postgres project and are asserted present (`WAREHOUSE_CHECKS`). The High `template_removal` case runs the complete `mb check --all` after removal on DuckDB (rule 9) |

Before and after are wall seconds on a Linux test VM, 23 November 2026, each group alone in `metrics-book-test`: before on 2e7d6b112, after on f7331865e. The six groups before took 6197 s; the four after take 4763 s, 23 percent less, which is short of a third. Most of what is left is one stack start and one chain per stack, which every operations case reads. `GROUP_SECONDS` only orders groups, and the other entries are Mac figures, so it scales the old figures by the measured ratios: 765 s ops, 400 s monitoring, 705 s diagnostics and 655 s prune.

The scale 0.01 row is VM wall seconds, each group alone in `metrics-book-test`: before on f7331865e (23 November), after on 0b8ed5ebf (24 November). The four groups went from 4763 to 4017 s, 16 percent less; against the six groups of 23 November (6197 s) that is 35 percent less, still short of a third. `GROUP_SECONDS` scales again by the measured ratios: 670 s ops, 389 s monitoring, 586 s diagnostics and 470 s prune. Two merges would save a stack start and an initial chain each, but neither is made: monitoring onto DuckDB ops comes to about 1740 s and Postgres prune onto diagnostics to about 1620 s, too close to the 1800 s deadline of an e2e run. What is left is each case's own chain, republish, bench or prune rounds, which are what the case proves.

Where the operations groups end, 24 November 2026. Wall seconds on the VM at scale 0.01 on 0b8ed5ebf, each group alone, before the Postgres prune check cut above. That cut took the prune case from 433 to 329 s on the VM (af5bbd64a, 24 November), while its setup ran 596 s against 334 because another proof shared the VM, so the group's 951 s is not comparable with the 795 below; setup is the stack start, sign-in and any initial chain:

| Group | Setup | Cases |
|---|---:|---|
| `ops_duckdb` (1233) | 163 | ops leaves 331, second publish 273, prune 268, bench 122, backups 29, volume repair 21, thirty-day retention 13 |
| `monitoring_duckdb` (831) | 321 | missing scrape and restarts 215, measured budget 121, exporter 81, native profile 67 |
| `ops_diagnostics_postgres` (1158) | 316 | ops leaves 416, second publish 194, bench 211 |
| `ops_prune_postgres` (795) | 334 | prune 450 |

Together 4017 s, 35 percent below the 6197 s of 23 November; a third would be 2066 s. Every case left is its own proof: ops leaves needs a second deployed SHA (a refresh and a deploy chain), the second publish runs the only project-defined republish job, bench and prune run their own isolated or failing chains, the backup cases run real backups and restores, and the monitoring cases wait for real alert rules. Rule 11 keeps each warehouse case on both warehouses. Reaching a third would mean dropping one of these proofs or a warehouse. Sharing stacks does not help either: the monitoring cases merged onto the Postgres prune stack took 1621 s on the VM against 1626 s apart, because the merged setup grew from 334 to 621 s, and every other merge passes about 1600 s, close to the 1800 s deadline.

`test_removed_template_prunes_only_proven_unused_objects[duckdb]` failed in both runs, on the base too. `test_thirty_day_sql_and_backup_retention_use_real_artifacts` planted its backup copies under the process umask, so they kept a group or world read bit, and prune's check that every backup file is uid 1001 and mode 0600 found them on the shared stack. The planted copies are now made 0600, as the backup job writes them, and the check is unchanged.

## stack/e2e scale_1 and sample groups (phase 4)

| File | Before s | After s | No longer measures | Still covered by |
|---|---:|---:|---|---|
| `scale_1_postgres` | 1663 | 1392 | The `test_end_to_end` Postgres cases at scale 1; they run at scale 0.1 in `sample_postgres`. | Every `test_end_to_end` Postgres case in `sample_postgres`. Memory and unchanged volume preview security cases remain at scale 1 on both warehouses. |
| `scale_1_duckdb` | 500 | not timed | Nothing. This group already contained only the production memory proof and its shared security preview chain. | The same `test_dbt_memory_bound` and unchanged `volume_previews_security_test`, with the original monitored stack and scale 1 data. |
| `sample_postgres` | 1102 | 956 | Every metric/field endpoint in the numeric warning sample, and preview renders that no sample assertion reads. It now also runs the `test_end_to_end` Postgres cases and shares one chain with them. | Postgres keeps 18 field-type, copied/local and filter/breakdown representatives, every golden under `MB_TEST_ROTATION=all`, `test_every_metric_of_every_dataset_answers_by_month_with_a_value[postgres]`, six filtered-rate cases, four composites, both child-model cases, date/fan-out cases and exact monthly warehouse reconciliation. Existing main, Postgres preview and both volume security readers retain PNG assertions. |

Before and after are wall seconds on a Linux test VM, 23 November 2026, each group alone in `metrics-book-test`: before on 2e7d6b112, after on 2f16afac6. Together the two Postgres groups went from 2765 to 2348 s, 15 percent less, which is short of a third. `scale_1_postgres` is now one scale 1 stack and chain (1348 s of setup), which the High `volume_previews_security_test` needs; the memory proof reads the same chain. In `sample_postgres` the numeric warning oracle fell from 290 to 102 s, and 638 s is its own sample stack and chain. That chain is the Medium cost left, and cutting it further means sharing it with another Postgres stack. `GROUP_SECONDS` only orders groups, and the other entries are Mac figures, so it scales the old 900 and 650 s by the measured ratios: 750 and 565 s. `volume_previews_security_test[postgres]` failed in both runs, on the base too, with a 503 on `/health` and then `preview_query_unavailable`; it is reported apart from this cut.

## Medium e2e rounds, reconciled with main on 25 November 2026

These cuts supersede the operations and Postgres rows above. Baseline seconds
come from the interrupted full VM run at a644e08e6, with eight e2e workers.
After seconds are estimates for scheduling, not measurements or passing proofs.
The heavy track must check CPU seconds as well as wall seconds.

| Group | Before s | After s, plan | No longer measured | Remaining proof |
|---|---:|---:|---|---|
| `ops_duckdb` | 1795, interrupted | 590, estimate | The separate nonempty republish and benchmark rounds, and a failed catalog chain before prune | Diagnostics retain main's refresh, second deployed SHA, successful diff, unsafe crash-dump observation and safe restoration in finally. All viewer refusals, hidden-request equivalence, measurements, backups, retention, volume repair, successful prune and rollback remain. Runner publish, rollback, benchmark and prune tests retain the mechanisms on both warehouses. Lost: the project-defined republish job changing the API number on named volumes, the full ecommerce benchmark through CLI, and the catalog-failure injection through a full template chain. |
| `sample_postgres` | 1394, interrupted | 450, estimate | Scale 0.1 data, normal-run golden constants and member sets, fixed-day and cohort constant comparisons, and every metric of every dataset in the monthly smoke | Scale 0.01 retains both warehouse modules, exact monthly raw/mart/API reconciliation, six filtered rates, both child breakdown cases and the unchanged numeric warning sample. Monthly smoke selects one registered metric per dataset. DuckDB main retains every case; `MB_TEST_ROTATION=all` restores Postgres scale 0.1, every monthly metric, every golden, four composite member-set cases and both fixed-number date/fan-out cases. |
| `scale_1_postgres` | 1795, interrupted | 750, unchanged main plan | The Postgres variant of the DuckDB memory-bound case | DuckDB still proves the 1.5 GiB dbt setting under the jobs container cap. Postgres chain and publish success remain in `sample_postgres`. The unchanged High `volume_previews_security_test[postgres]` still uses its monitored scale 1 stack, chain and all 16 report assertions. |

The first two estimates target less than a third of 1795 and 1394 s.
Main's ops plan was 724 s from the VM runs in 3ca8ba69b, before these three
remaining round cuts. The 590 s replacement is an estimate, not a timing.
Main already folded the separate doctor case into diagnostics; its removed
collection rounds are not counted again. Main's own-source and demo cuts
and measured plans also remain unchanged.

Removing the redundant Postgres memory case completes the Medium work in
`scale_1_postgres`. Its sole remaining case is
`volume_previews_security_test[postgres]`, a High security test. Its scale 1
data, monitored stack, chain and all preview assertions stay unchanged.
The Medium one-third target does not apply to that remaining High proof.
The group keeps main's 750 s plan; no saving is claimed for its shared chain.

Each e2e group now runs as its own mb check with its own 1800 s deadline
under the slot scheduler (fcce44f32, 5bdaa0ca1 and d39882230). That is main's
scheduling change, not another reduction in what these tests measure.
Postgres diagnostics and prune estimates become 400 and 350 s respectively.
Diagnostics keeps its refresh and deployed-SHA diff. Monitoring, DuckDB
scale 1 and every High group retain their existing setup, data and assertions.
No timings were collected on the shared machine. The heavy track must verify
the estimates with `mb check --only "e2e <group>" --json`.

## Fewer stacks for the full run's security groups (8 December 2026)

Step 4 of `docs/build/full-run-plan.md`. Two e2e groups each started a stack
and ran a chain for a few minutes of security proofs. Their cases now read
another group's chain. Every assertion is unchanged.

| Group | Before | After | No longer measured | Still proved by |
|---|---|---|---|---|
| `main_policy_duckdb` | its own DuckDB stack and 0.1 chain, 802 to 846 CPU-seconds (VM, 7 and 8 December) | `preview_store_security_test` and `policy_tags_security_test` run in `main_duckdb`, after main's readers | Nothing: the same project copy, prepare, monitoring and 0.1 chain | The same cases, on main's chain |
| `previews_postgres` | its own Postgres stack and 0.1 chain rendering flash.html, 981 CPU-seconds | `test_one_postgres_report_preview` runs last in `sample_postgres`, whose chain now renders flash.html and no page | The flash render at scale 0.1: it renders at the sample's 0.01 outside release runs. Who may read the definition, the audit of each read and the PNG rows do not depend on the data's size | The same `assert_previews` and named store observation on Postgres; DuckDB's 16 report renders in `main_duckdb`, and both warehouses' page renders at scale 1 in the volume proof |

`sample_postgres` loses the pages, blocks, goals and shell of its copy and
every report but flash.html. None of its modules read them
(`test_end_to_end`, `test_semantic_filters` and `policy_tags_security_test`
query datasets, the catalog and access). Its chain renders 2 reports more
than before, when previews were off.

The e2e harness now waits for a run inside the jobs container, on one
read-only connection, instead of a compose ps, a docker inspect and a compose
exec of Python from the host every 0.5 s. It measures nothing less: the same
query decides when a run ended, and a jobs restart still ends the wait with
the log.

## A browser test reads the core palettes through the CLI (8 December 2026)

`apps/web/src/shell/kit-browser.test.ts::corePalettes` runs `uv run python`
once to render each core palette's stylesheet, because the palettes live in
the CLI's Python (`metrics_book.palettes`) and the test must draw a field on
every one of them. The setup guard does not flag it, so it is listed here.

| Test or assert | Action | Kind | Still guarded by |
|---|---|---|---|
| `apps/web/src/shell/test-palettes.ts::corePalettes`, used by `kit-browser.test.ts` and `pivot-heat.test.ts`, shells out to `uv run python` | Kept | Setup outside the shared layer: no testkit piece renders a palette's stylesheet; one helper reads each core palette's roles for both tests | The palettes' own rules in `apps/cli/tests/palettes`; a testkit helper that returns the core palettes' stylesheets replaces this one call when one exists |

## Setup outside the shared layer

| File | Kind | Reason |
|---|---|---|
| `apps/api/src/http/anonymous-limits_security_test.ts` | setup.service | Runs a throwaway --network none container whose two 16k tmpfs mounts are the filesystems it measures; Postgres, Cerbos and anfra come from the shared layer |
| `apps/api/src/http/health.test.ts` | setup.service | One warm anfra per API test worker (phase 3, shared setup piece 5): it stops anfra to prove health reports the failure |
| `apps/api/src/rest/query-memory_security_test.ts` | setup.service | Only with QUERY_MEMORY_SHAPE set, a manual measurement: runs the API under --memory=512m (QUERY_MEMORY_LIMIT and ANFRA_QUERIES_IN_FLIGHT set a host-sized api) and reads its cgroup memory.peak and memory.events; the limit is what it proves. Linux hosts only: the probe container mounts the checkout's node_modules, and a Mac install has no Linux build of @resvg/resvg-js |
| `apps/api/src/semantic/engine-oversized.test.ts` | setup.service | It sends a burst of oversized answers to an anfra of its own, which a failing fix would leave unable to answer; the warm anfra every file in the worker reads must not be wedged |
| `apps/api/src/semantic/anfra-fixture.test.ts` | setup.service | One warm anfra per API test worker (phase 3, shared setup piece 5): it proves the fixture itself, including other data sources |
| `apps/api/src/services/query.test.ts` | setup.service | One warm anfra per API test worker (phase 3, shared setup piece 5): pausing a shared container would stall every other file in the worker |
| `apps/cli/tests/agent_first/test_atomic_rollback.py` | setup.project | Callers moved onto testkit.project: Creates three arbitrary files and specific modes to test atomic rollback, not a Metrics Book project. |
| `apps/cli/tests/anfra_check/test_anfra_contract.py::test_modules_are_staged_by_check_and_dev_like_production` | setup.image_build | Exports the anfra Dockerfile's build context to a folder and keeps no image; which files that build stages is the subject |
| `apps/cli/tests/anfra_check/test_container.py::test_local_validator_selection` | setup.service | Proves the product's own `docker run` start, refusal and interrupt cleanup by wrapping that call; a fixture-owned container never goes through it |
| `apps/cli/tests/brand/brand_clean_security_test.py` | setup.project | Callers moved onto testkit.project: Creates a minimal stack file and caller-supplied brand bytes for brand validation, races and cleanup. It does not call init. |
| `apps/cli/tests/brand/brand_files_security_test.py` | setup.project | Callers moved onto testkit.project: Creates a minimal stack file and caller-supplied brand bytes for brand validation, races and cleanup. It does not call init. |
| `apps/cli/tests/brand/brand_input_security_test.py` | setup.project | Callers moved onto testkit.project: Creates a minimal stack file and caller-supplied brand bytes for brand validation, races and cleanup. It does not call init. |
| `apps/cli/tests/brand/brand_race_security_test.py` | setup.project | Callers moved onto testkit.project: Creates a minimal stack file and caller-supplied brand bytes for brand validation, races and cleanup. It does not call init. |
| `apps/cli/tests/brand/test_brand_colours.py` | setup.project | Callers moved onto testkit.project: Creates a minimal stack file and caller-supplied brand bytes for brand validation, races and cleanup. It does not call init. |
| `apps/cli/tests/brand/test_brand_command.py` | setup.project | Callers moved onto testkit.project: Creates a minimal stack file and caller-supplied brand bytes for brand validation, races and cleanup. It does not call init. |
| `apps/cli/tests/brand/test_brand_theme.py` | setup.project | Calls the same `brand_support.make_project` as the brand tests above: a minimal stack file for the palette `mb brand theme` writes. It does not call init. |
| `apps/cli/tests/brand/test_icons.py` | setup.project | Calls the same `brand_support.make_project` as the brand tests above: a minimal stack file and caller-supplied logo bytes for the icon checks. It does not call init. |
| `apps/cli/tests/brand/kit_components_security_test.py` | setup.project | Calls the same `brand_support.make_project` as the brand tests above: a minimal stack file whose look holds a hostile variant value, to prove `mb kit components` never writes it into markup. It does not call init. |
| `apps/cli/tests/brand/test_kit_components.py` | setup.project | Calls the same `brand_support.make_project` as the brand tests above: a minimal stack file with the look settings whose variants `mb kit components` reports. It does not call init. |
| `apps/cli/tests/brand/test_look.py` | setup.project | Calls the same `brand_support.make_project` as the brand tests above: a minimal stack file and caller-supplied brand and font bytes for the look settings. It does not call init. |
| `apps/cli/tests/brand/test_sign_in_media.py` | setup.project | Calls the same `brand_support.make_project` as the brand tests above: a minimal stack file beside the sign-in photo and video bytes `mb brand apply` copies and checks. It does not call init. |
| `apps/cli/tests/brand/test_tokens.py` | setup.project | Calls the same `brand_support.make_project` as the brand tests above: a minimal stack file and caller-supplied font bytes for the kit's tokens, font block and `mb brand show`. It does not call init. |
| `apps/cli/tests/checks/anonymous_image_security_test.py` | setup.image_build | Shared image setup (phase 5, partial): Expose, modify and run product build commands; context exclusion also depends on Dockerfile-specific ignore files, which the stdin testkit interface does not select |
| `apps/cli/tests/checks/dbt_packages_security_test.py` | setup.image_build | Asserts the refusal and exit output of builds that fail on purpose |
| `apps/cli/tests/checks/monitoring_assets_security_test.py` | setup.wheel_build | Shared wheel setup (phase 5): Asserts that the build fails |
| `apps/cli/tests/checks/test_test_images.py` | setup.image_build | Tests ensure_image itself: a pinned tag's verification and that hashed files equal the real Docker context |
| `apps/cli/tests/conftest.py::shipped` | setup.wheel_build | The seeded checkout copy and its wheel and sdist are the packaging proof |
| `apps/cli/tests/conftest.py::start` | setup.service | The CLI tests' session tool runner: one container per tool image per session, shared by every test that runs mb's tools; anfra already goes through testkit.anfra.tool |
| `apps/cli/tests/dev/checkout_docker_cleanup_security_test.py::proof_image` | setup.image_build | Shared image setup (phase 5, partial): Uses a per-call proof label and unowned image to prove cleanup ownership; testkit adds a checkout ownership label |
| `apps/cli/tests/dev/checkout_docker_cleanup_security_test.py::test_inherited_run_labels_do_not_authorize_container_removal` | setup.image_build | Builds an unowned image with its own labels to prove cleanup removes only owned objects |
| `apps/cli/tests/dev/checkout_docker_cleanup_security_test.py::test_standalone_image_replaces_only_its_checkout_and_kind` | setup.image_build | Builds a foreign checkout's tag to prove cleanup replaces only its own checkout and kind |
| `apps/cli/tests/dev/project_images_security_test.py::test_anfra_compiles_with_rust_from_a_library_it_cannot_change_under_compose` | setup.service | Runs the built project image with compose's own command, user and tmpfs mounts: the image and its engine setting are the subject, and testkit.anfra serves the upstream image. |
| `apps/cli/tests/dev/test_agent_configs.py` | setup.project | Callers moved onto testkit.project: The test's subject is init writing every tool config and devcontainer, with exact generated bytes and no unresolved placeholders. |
| `apps/cli/tests/dev/test_images.py::test_failed_docker_build_keeps_output_tail` | setup.image_build | Runs a fake docker on PATH that prints 80 lines and exits 1; no image is built, and the executor's kept output tail is the subject |
| `apps/cli/tests/dev/test_warehouse_extras.py` | setup.wheel_build | Shared wheel setup (phase 5): The sdist round trip is the subject |
| `apps/cli/tests/init/project_ownership_security_test.py::owned_project` | setup.project | Callers moved onto testkit.project: Exercises generated ownership rules and required review gates. |
| `apps/cli/tests/init/project_ownership_security_test.py::test_encrypted_project_files_require_the_operators_review` | setup.project | Callers moved onto testkit.project: Proves init's placeholder ownership cannot authorize encrypted-file changes. |
| `apps/cli/tests/init/test_gitignore_anchor.py` | setup.project | Callers moved onto testkit.project: Proves init's ignore rules preserve selection of model folders named like dbt outputs. |
| `apps/cli/tests/init/test_init_project.py::acme` | setup.project | Callers moved onto testkit.project: Shared setup for tests of generated init files. |
| `apps/cli/tests/init/test_init_project.py::test_init_commits_the_project_to_a_new_repository_on_main` | setup.project | Callers moved onto testkit.project: Proves init's first commit, branch, message and clean status. |
| `apps/cli/tests/init/test_init_project.py::test_init_inside_a_git_repository_makes_no_second_one_and_no_commit` | setup.project | Callers moved onto testkit.project: Proves nested init makes neither a repository nor a commit. |
| `apps/cli/tests/init/test_init_project.py::test_init_refuses_a_file` | setup.project | Callers moved onto testkit.project: Proves a file destination is refused. |
| `apps/cli/tests/init/test_init_project.py::test_init_refuses_a_folder_that_is_not_empty` | setup.project | Callers moved onto testkit.project: Proves nonempty destinations are refused without changes. |
| `apps/cli/tests/init/test_init_project.py::test_init_refuses_a_name_that_does_not_fit_and_writes_nothing` | setup.project | Callers moved onto testkit.project: Proves invalid names are refused without writes. |
| `apps/cli/tests/init/test_init_project.py::test_init_refuses_a_name_yaml_reads_as_a_value_and_leaves_the_folder_empty` | setup.project | Callers moved onto testkit.project: Proves names YAML interprets as values are refused. Proves init can use the same folder after a refused name. |
| `apps/cli/tests/init/test_init_project.py::test_init_uses_database_access_without_an_assignment_file` | setup.project | Callers moved onto testkit.project: Proves init uses database access without a retired assignments file. |
| `apps/cli/tests/init/test_init_project.py::test_init_writes_a_project_that_loads_pinned_to_this_mb` | setup.project | Callers moved onto testkit.project: Proves the generated project loads with the current pinned core and stack configuration. |
| `apps/cli/tests/init/test_init_project.py::test_init_writes_exact_modes_under_a_group_writable_umask` | setup.project | Proves init writes 0644 files and 0755 scripts under umask 002; init under that umask is the subject, so a cached copy cannot stand in |
| `apps/cli/tests/init/test_init_project.py::test_the_new_project_ignores_the_monitoring_textfiles` | setup.project | Callers moved onto testkit.project: Proves init's generated ignore rules exclude collector output. |
| `apps/cli/tests/init/test_init_project.py::test_without_a_git_identity_the_project_is_left_uncommitted` | setup.project | Callers moved onto testkit.project: Proves init leaves the project uncommitted without a Git identity. |
| `apps/cli/tests/init/test_managed_lock.py` | setup.project | Callers moved onto testkit.project: Proves init locks every generated agent config's bytes. |
| `apps/cli/tests/init/test_monitoring_assets.py::test_asset_refresh_preserves_project_budget_801` | setup.project | Callers moved onto testkit.project: Init-area coverage of asset refresh preserving a project budget. |
| `apps/cli/tests/init/test_monitoring_assets.py::test_check_refuses_rendered_drift_and_reports_working_suggestion` | setup.project | Callers moved onto testkit.project: Init-area coverage of generated monitoring drift and its repair suggestion. |
| `apps/cli/tests/init/test_monitoring_assets.py::test_disabled_previews_have_no_gatus_heartbeat` | setup.project | Callers moved onto testkit.project: Init monitoring preview coverage. |
| `apps/cli/tests/init/test_monitoring_assets.py::test_empty_budgets_keep_the_runtime_rules_bind` | setup.project | Callers moved onto testkit.project: Init-area coverage of the runtime rules bind with empty budgets. |
| `apps/cli/tests/perf/test_perf_format.py` | setup.project | Callers moved onto testkit.project: The test's subject is init writing the same budget rules as fmt and producing a project that passes fmt check. |
| `apps/cli/tests/project_check/test_sql_dialect.py` | setup.project | Callers moved onto testkit.project: Already calls `testkit.project`, then sets the warehouse and writes the model whose dialect is tested. |
| `apps/cli/tests/release/public_documents_security_test.py::test_wheel_refuses_a_nonregular_public_document` | setup.wheel_build | Builds a wheel from a damaged copy of the shared source distribution to verify the build hook rejects it before writing a wheel. |
| `apps/cli/tests/secrets/host_launch_security_test.py` | setup.image_build | The probe stands in for the jobs and anfra images under the test's own Docker endpoint and is removed with the test's stack |
| `apps/cli/tests/secrets/test_provision.py::test_each_login_reaches_a_server_made_from_the_host_file` | setup.service | Proves the generated host bootstrap settings initialize logins that can authenticate to that server. |
| `apps/cli/tests/templates/drops_image_security_test.py` | setup.image_build | Its subject is which optional files the built jobs image copies |
| `stack/e2e/anfra_upgrade_support.py::engine_versions` | setup.image_build | Shared image setup (phase 5, partial): Project anfra build uses Dockerfile-specific semantic exclusions; testkit's stdin recipe would select different ignore rules and change the compared image |
| `stack/e2e/anfra_upgrade_support.py::engine_versions` | setup.service | Starts the previous anfra pin on the e2e stack's internal query network. Both versions read the same published generation and the current service stays running. |
| `stack/e2e/demo_flood.py` | setup.project | Calls `e2e_support.make_project`, the e2e stack's project (row above): testkit.example plus the warehouse, run identity and service account the stack needs; no project of its own |
| `stack/e2e/duckdb_scale.py` | setup.project | Calls the same `e2e_support.make_project`. Sample measures the current chain; multiply measures only transform, publish, catalog and prune, excluding load, record_orphans and report_previews. Restart timing is not complete startup. Stop at the first break, with at most two smaller bracket runs after a 10 GB failure; no generator or limit changes. |
| `stack/e2e/demo_flood_test.py` | setup.project | Calls `e2e_support.make_project`, the e2e stack's project (row above): testkit.example plus the warehouse, run identity and service account the stack needs; no project of its own, through demo_flood |
| `stack/e2e/e2e_support.py` | setup.project | Stack callers moved onto testkit: it copies through testkit.example, then sets the warehouse, the run identity and the service account, and commits. Those edits belong to the e2e stack. |
| `stack/e2e/reverse_etl_support.py::enabled_stack` | setup.service | Starts the e2e stack's own api with sync enabled. Full-stack lifecycle proofs exercise the product's build, startup, health and reset paths. |
| `stack/e2e/reverse_etl_support.py::fixture_image` | setup.image_build | Shared image setup (phase 5, partial): Its context holds a certificate and key made fresh each run on that run's `mb build --core` image, so its key never repeats; a shared entry would only outlive the run |
| `stack/e2e/test_e2e_selection.py::test_dead_e2e_run_sweep_removes_only_exact_recorded_objects` | setup.service | Uses the Cerbos image only as a pinned image to prove exact image and container cleanup ownership. |
| `stack/e2e/test_e2e_selection.py::test_image_tag_kept_while_a_container_uses_it_then_swept` | setup.image_build | Shared image setup (phase 5, partial): Proves a unique tag's deletion after container removal; testkit's shared lease would prevent that deletion |
| `stack/e2e/test_e2e_selection.py::test_postgres_sample_previews_one_report_and_no_page` | setup.project | Calls `e2e_support.make_project`, the e2e stack's project (row above): testkit.example plus the warehouse, run identity and service account the stack needs; no project of its own |
| `stack/e2e/test_end_to_end.py` | setup.project | Calls `e2e_support.make_project`, the e2e stack's project (row above): testkit.example plus the warehouse, run identity and service account the stack needs; no project of its own |
| `stack/e2e_real/conftest.py` | setup.project | Calls `e2e_support.make_project`, the e2e stack's project (row above): testkit.example plus the warehouse, run identity and service account the stack needs; no project of its own |
| `stack/monitoring/tests/monitoring_compose_security_test.py::native_monitoring_checks` | setup.service | Brings up the product's monitoring compose file; its services as configured are the subject |
| `stack/monitoring/tests/test_memory_measurement.py::test_plain_script_owns_run_ids_and_removes_recorded_images` | setup.project | Stack callers moved onto testkit: the project name holds a new uuid each run, so a cache entry would never be used twice. |
| `stack/runner/tests/jobs/backup_security_test.py::start` | setup.service | Starts an old initialized volume, then restarts it with current startup scripts to prove the upgrade path. |
| `stack/runner/tests/jobs/backup_security_test.py::test_compose_hba_confines_every_login_to_its_database` | setup.service | Starts Postgres with the product's compose pg_hba and init scripts; those files are the subject |
| `stack/runner/tests/jobs/chromium_archive_security_test.py::test_chromium_archive_checksum_is_enforced` | setup.image_build | Shared image setup (phase 5, partial): Asserts the failed build's checksum output |
| `stack/runner/tests/jobs/sync_packaging_security_test.py` | setup.image_build | Builds the product's jobs image with the sync build arguments; that packaging is the subject |
| `stack/runner/tests/restore_server_support.py::capped_sandbox` | setup.service | Proves the product restore sandbox's network isolation, resource limits, roles and clean-state checks on a separate server. |
| `stack/runner/tests/sync_joined_security_test.py` | setup.image_build | Copies this run's published marts into the image, so its content is new every run and a cache entry would never be reused |
| `stack/runner/tests/test_secret_reach_security_test.py` | setup.image_build | Bakes an age identity generated for this run into the image, so it never repeats |
| `stack/runner/tests/warehouses/anfra_serving_security_test.py` | setup.service | Runs the serving runner image hardened as in compose (read-only, uid 1001, caps dropped, 256m memory) with a store volume shared with its own anfra, and measures what that topology allows; Postgres comes from testkit |
| `stack/tests/anfra_render_support.py::build_anfra_image` | setup.image_build | Shared image setup (phase 5, partial): Its own tests prove per-call unique images, deletion and failure cleanup |
| `stack/tests/anfra_render_security_test.py::test_each_anfra_spills_to_a_folder_of_its_own_and_clears_the_dead_ones` | setup.service | anfra's own render entrypoint is the subject: it gives a scratch volume anfra's owner, as the project's image does |
| `stack/tests/anfra_render_security_test.py::start_on_scratch` | setup.service | anfra's own render entrypoint is the subject: containers on one scratch volume prove that each keeps its own folder and only a dead one's is cleared. No query runs, so a testkit anfra server would not exercise it |
| `stack/tests/anfra_render_support.py::run_anfra` | setup.service | anfra's own render entrypoint is the subject: it runs the anfra image with its credential tmpfs, render on or off, to prove what it scrubs (rule 12's exception), so a shared anfra cannot stand in |
| `stack/tests/api_image_files_security_test.py::test_api_copy_files` | setup.image_build | Shared image setup (phase 5, partial): Asserts build failure or the resulting copied file types; only the two core fixtures were in scope |
| `stack/tests/jobs_packages_security_test.py` | setup.image_build | Shared image setup (phase 5, partial): Callers assert failed build status and output, successful image sizes and package contents; all builds remain direct |
| `stack/tests/test_dev_clean_real_cache.py` | setup.image_build | Builds two images of random layers inside a Docker daemon of its own: what a prune of that daemon's build cache frees is the subject |
| `stack/tests/test_railway_cloud_images.py::test_railway_cloud_image` | setup.image_build | Builds the Railway cloud image itself; the product build is the subject |
| `stack/tests/warehouse_gateway_network_security_test.py::start` | setup.service | Proves transport isolation between the gateway, relay and anfra across several Docker networks, so the networks each container joins are what it tests |
| `stack/tests/warehouse_gateway_security_test.py` | setup.service | Proves the gateway's --internal network isolation, so the network and the containers on it are what it tests; Postgres comes from testkit |

## Onboarding eval reads project files, not `get_page` (guides wave B)

`stack/agent_evals/tasks/onboarding/` cannot limit the agent to the `get_page`
and `search` MCP tools, because the agent eval harness keeps external MCP tools
off (`stack/agent_evals/README.md`). The agent answers from the project's pages,
terms and metric definitions on disk, so the task passes from project files
alone.

It no longer measures spec G7's claim that a new person or agent learns the
business through `get_page` and `search` alone, nor that the API serves the book
pages those tools return. The files still hold the same facts, so the task
proves they are enough to answer the eight questions.

Follow-up: an onboarding variant that serves `get_page` once the API serves book
pages.

## Template values test compares doubles closely (storage order, #99)

`apps/cli/tests/templates/test_portable_sql.py::test_duckdb_marts_keep_their_rows_and_values`
builds the baseline commit and the branch on one sample load and compares
every mart. Every column but a `double` still compares exactly, row for row,
the decimals of every amount included. Each row is paired with its twin by
those columns, and only its doubles compare within a relative 1e-12.

No longer measured: a double's last binary digits. A double summed in another
row order moves there: storing fact marts in date order moved
`expected_return_rate` by a relative 6.6e-15. A change below 1e-12 of a double
passes; a changed row, key or decimal still fails.

The sample loads an order's discount codes and a refund's lines as JSON since
5 December 2026, and the template unnests them in dbt. The baseline's models
read them as dlt's child tables, so the test gives the baseline build views of
those tables over the same load, with a refund line's key built as the template
builds it, so `refund_line_id` still compares exactly like every other column.

## Warning sweep asks a combined scope's warned metric alone

`stack/e2e/test_semantic_filters.py::test_warning_oracle`, the D8 sweep (High),
asks every metric of a dataset in one query. A warned metric whose answer
moved from its total fails the sweep, unless all of these hold, which mark the
pair `scope_context`:

- The query asked other metrics beside it, and the metric repeats one value.
- The field's value selects nothing: a breakdown repeats the value on two or
  more rows, and a filter answers the same in the same scope for the field's
  other values.
- Asked alone, the metric repeats its own total and carries the same
  `filter_not_applied` or `breakdown_not_applied` warning.

This corrects the oracle; it is not a cut. The warnings claim that the field
does not filter or split the metric (`docs/decisions/semantic.md`), never which
value anfra gives it beside other metrics. Asked together, metrics can change
anfra's join context. The VM proof of 5f7e1286 (6 December 2026) failed on
`plan_variance_of_number_of_new_customers` by customer lifetime fields: warned,
and not its total when asked with the other customers metrics. Every pair the sweep warns is still
compared with its total, alone, and a combined answer where the field's value
selects rows still fails. A one-row breakdown proves nothing about splitting,
so it still fails.

## Warning sweep approves three plan variance breakdowns by name

`stack/e2e/test_semantic_filters.py::test_warning_oracle` passes three pairs
as `target_not_split`: `plan_variance_of_number_of_new_customers` in
`ecommerce_customers` broken down by
`fct_ecommerce_high_level__customer_lifetimes.has_finished_90_days`,
`has_finished_365_days` and `lifecycle_stage` (`APPROVED_TARGET_BREAKDOWNS` in
`stack/e2e/warning_sweep.py`). Plan variance is new customers less the daily
target, and no customer lifetime field reaches the target. A breakdown splits
new customers and repeats the whole target on every row, so the numbers move,
and `breakdown_not_applied` names the field for the part it cannot split. The
other lifetime fields repeat one value beside the other metrics and pass as
`scope_context`; these three do not. The pairs are already among the 7,789
warned pairs the sweep pins. What it no longer measures: that these three
warnings leave the metric's numbers unchanged. Each pair must still be
observed warned and moved in every full sweep, so the approval fails once the
warning or the split changes.

## Plan allowlist proof names Postgres shapes over the anfra budget

`stack/e2e/test_semantic_filters.py::test_every_template_metric_passes_the_plan_allowlist`
asks one query per template metric and shape on each warehouse. On the Postgres
sample, about ten shapes of `number_of_active_customers` and its kin do not
answer within the api's 30 s anfra budget (VM proofs of 5a87677 and dfbdf86,
6 December 2026, retried four times each). The proof names them in its summary
and fails when a refusal appears, when any other shape goes unanswered, when
more than ten time out on Postgres, or when any times out on DuckDB. What it no
longer measures: those shapes' plans through the running stack. Their plans
are still proved compile-only on Postgres by
`apps/api/src/semantic/masked-plan-functions_security_test.ts`, which compiles
every template metric there. Making those queries answer within the budget on
Postgres is a follow-up.

## Own-font proof serves a stand-in api (design kit, step 6)

`stack/runner/tests/jobs/test_report_own_fonts.py::test_a_report_and_a_custom_block_draw_the_projects_own_font`
draws a report's font block and a custom block's frame in Chromium, through
the renderer's own request policy and its rewrite of PUBLIC_BASE_URL, and
measures that the project's own face is drawn. The api it meets is a small
HTTP server in the test, not the api: it answers `/report-preview`,
`/report-preview-frame` and the font file itself, under the frame policy read
from `REPORT_FRAME_POLICY` in `apps/api/src/spa/report-frame.ts`. The custom
block's `@font-face` rules are written by the test from the Python kit
(`metrics_book.brand.tokens.frame`), in the shape `look.ts` writes.

No longer measured there: the api's real `/report-preview-frame` route (its
headers, its policy as served, its brand routes' answer for the font file),
and the `@font-face` rules `apps/web/src/pages/blocks/custom/look.ts` itself writes into a
custom block's frame. Nor does it meet the content policy the anfra SDK
writes inside the frame, which refuses the font's address:
`apps/web/src/reports/fonts_security_test.ts` draws a report and a block
through the real SDK host under both policies, with the address as its
control. Still measured: the frame route and its policy by
`apps/api/src/spa/report-preview_security_test.ts`, and the faces `look.ts`
writes, with their hostile cases, by `look.test.tsx` and
`frame_security_test.tsx` beside it.

## The incremental sequence proves a chain's full refresh by its rows (15 December 2026)

| Test or assert | Action | Kind | Still guarded by |
|---|---|---|---|
| `stack/runner/tests/jobs/test_chain.py::test_a_chain_hands_full_refresh_to_transform` | Deleted | Copy: a whole chain to read one recorded flag | `incremental_chain_security_test.py`: the rows and the new column are wrong if a chain's `full_refresh` does not reach dbt |

No longer measured: that the `dbt build` step of a chain records
`full_refresh: true`. `test_transform.py::test_a_full_refresh_rebuilds_an_incremental_mart_that_lost_a_column`
still reads that record.
