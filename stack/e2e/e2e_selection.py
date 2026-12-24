"""Warehouse coverage is a deliberate choice for every end-to-end module."""

import importlib
import os

# Each case remains an xdist group inside its module's scheduled check.
OWN_CASE_MODULES = ("test_own_source",)
# Collection tests guard these counts when cases or warehouse coverage change.
OWN_CASE_COUNTS = {"test_own_source": 16}

MODULE_WAREHOUSES = {
    "test_end_to_end": ("duckdb", "postgres"),
    # On postgres the build runs in Postgres, at its own sized limit and settings.
    "test_dbt_memory_bound": ("duckdb", "postgres"),
    "test_semantic_filters": ("duckdb", "postgres"),
    "policy_tags_security_test": ("duckdb", "postgres"),
    "test_phase_7": ("duckdb", "postgres"),
    "full_template_previews_security_test": ("postgres",),
    "template_previews_security_test": ("duckdb",),
    "preview_store_security_test": ("duckdb",),
    "volume_previews_security_test": ("duckdb", "postgres"),
    "test_phase_eight_screens": ("duckdb",),
    "test_anfra_upgrade": ("duckdb",),
    "test_upgrade_from_wheel": ("duckdb",),
    # DuckLake marts and their rollback refusal are duckdb's alone.
    "test_format_4_upgrade": ("duckdb",),
    "test_demo_project": ("duckdb",),
    "test_conventions": ("duckdb",),
    "test_own_source": ("duckdb", "postgres"),
    "test_reverse_etl": ("duckdb", "postgres"),
    "test_railway_images": ("duckdb",),
    "test_anfra_upgrade_contract": ("duckdb",),
    "test_phase_7_prepare": ("duckdb",),
    "test_warning_sweep_mode": ("duckdb",),
    "test_group_isolation": ("duckdb",),
    "demo_flood_test": ("duckdb",),
    "duckdb_scale_test": ("duckdb",),
    "test_e2e_selection": ("duckdb",),
    "test_navigation_preview": ("duckdb",),
    # No row of the warehouse stands behind an app's action.
    "test_app_press": ("duckdb",),
    # An app's page is drawn from no row of the warehouse either.
    "apps_preview_security_test": ("duckdb",),
}

# Main's modules in the order they run, cut in parts so each fits the check
# deadline: whole, main_duckdb ran past 1800 s twice in the full gate on a
# Linux test VM (3 December 2026), and with test_conventions after the policy
# modules the third part still did at 3dd8443d2. Each part starts its own stack
# of the same project copy and runs its own chain; test_end_to_end, which needs
# a fresh stack, leads the first, and test_conventions, which commits, runs alone.
# The policy modules rejoined the first part on 8 December 2026: apart they
# cost a whole stack and chain (800 to 850 CPU-seconds on the VM) for about 70 s
# of tests. Alone on the VM, main took 852 s (591 s of it the stack and chain)
# and the policy part 869 s (799 s), so together they take about 930 s. The
# named store observation restarts jobs, so its module runs after main's readers.
MAIN_GROUPS = {
    "main": (
        "test_end_to_end",
        "test_phase_eight_screens",
        "template_previews_security_test",
        "preview_store_security_test",
        "policy_tags_security_test",
    ),
    "main_semantic": ("test_semantic_filters",),
    "main_conventions": ("test_conventions",),
}

# Reverse ETL sync cases that run on a second enabled stack of their warehouse,
# for the same deadline; the rest stay on reverse_etl_sync. Within a stack the
# tests run in source order, and a moved test publishes the generation it
# replays. On Postgres the crash proof shared the sync stack until 4 December
# 2026, when that stack ran past 1800 s with it.
REVERSE_ETL_SYNC_GROUPS = {
    "reverse_etl_replay": (
        ("test_crash_preserves_renderer_publish_and_replay", "duckdb"),
        ("test_crash_preserves_renderer_publish_and_replay", "postgres"),
    ),
}

# Cases that leave their module's group for a further stack, for the same
# deadline: each name maps to the group the cases leave and the cases it runs.
# The further group builds the same project copy and runs its own chain, and
# its cases keep their module's order. Whole, main_semantic_duckdb ran out of
# the 1800 s at 98b943306 on the test VM (4 December 2026, load 17), four cases
# short: the three warning oracles wait on the warning queue and move. The
# anfra upgrade captures its numbers on one stack and its grouped answers on
# another; each compares its captures with the same pins.
CASE_GROUPS: dict[str, tuple[str, tuple[str, ...]]] = {
    # The oracles' datasets are cut across six stacks: ORACLE_DATASETS.
    **{
        name: ("main_semantic", tuple(tests))
        for name, tests in {
            "main_semantic_oracles": (
                "test_warning_oracle",
                "test_warning_shapes_oracle",
            ),
            "main_semantic_oracles_profit": ("test_warning_oracle",),
            "main_semantic_oracles_marketing": ("test_warning_oracle",),
            "main_semantic_oracles_customers": ("test_warning_oracle",),
            "main_semantic_oracles_inventory": (
                "test_warning_oracle",
                "test_parent_copy_oracle",
            ),
            "main_semantic_oracles_copies": ("test_parent_copy_oracle",),
        }.items()
    },
    "anfra_upgrade_grouped": (
        "anfra_upgrade",
        (
            "test_grouped_answers_match_approved_upgrade",
            "test_changed_pinned_grouped_answer_is_refused",
        ),
    ),
}

# Diagnostics supplies the deploy chain. Monitoring and ops have separate stacks.
OPERATIONS_GROUPS = {
    "ops": (
        "test_ops_leaves_preserve_causes_and_refuse_viewers",
        "test_encrypted_backups_restore_exact_counts_and_schedule_selects_latest",
        "test_thirty_day_sql_and_backup_retention_use_real_artifacts",
        "test_existing_named_volumes_are_repaired_before_rendering",
        "test_removed_template_prunes_only_proven_unused_objects",
    ),
    "monitoring": (
        "test_measured_budget_failure_reaches_cli_and_native_receiver",
        "test_http_healthy_exporter_without_selected_samples_fails",
        "test_native_profile_scrapes_real_key_and_public_health",
        "test_native_missing_scrape_deadline_and_restart_alerts",
    ),
    "ops_diagnostics": ("test_ops_leaves_preserve_causes_and_refuse_viewers",),
    "ops_prune": ("test_removed_template_prunes_only_proven_unused_objects",),
}

# Figures include setup. Previews and reverse ETL legacy use planned
# figures. Estimates for the remaining cuts await heavy-track timings;
# other groups retain main's observations and plans.
GROUP_SECONDS = {
    "reverse_etl_legacy_duckdb": 500,  # Planned.
    # Measured alone on a Linux test VM at 3dd8443d2, 3 December 2026, one
    # worker, two other proofs beside it: pytest's own seconds.
    "reverse_etl_sync_duckdb": 1200,
    # Unchanged; full gate at d01a6f9c9 on the same VM, 3 December 2026. Without
    # the crash proof it took 1202 s at 3dd8443d2.
    "reverse_etl_sync_postgres": 1744,
    # Measured like the sync groups: 852 s, 591 s of it the stack and chain.
    # With the policy modules, measured apart like main at 4cc7c75c9 (869 s,
    # 799 s of it the stack and chain): planned, not measured.
    "main_duckdb": 930,
    # Measured like main at 3dd8443d2: 1628 s, its chain 452 s, with the oracles.
    # Without them, alone at a558b111e on the test VM, 4 December 2026, load
    # 12.2: 977 s, of which 563 s the stack and the chain; its images were
    # already built for the oracles (59 s, against 236 s cold there).
    "main_semantic_duckdb": 977,
    # Measured alone at a558b111e on the test VM, 4 December 2026, load 14.7:
    # 1353 s, of which 745 s waiting for images, the stack and the chain, and
    # the warning oracle 460 s. The full sweep ran 3,750 s there at 5f7e128
    # (6 December 2026) and is cut in six by ORACLE_DATASETS. Planned for
    # the full sweep: the stack and chain (about 600 s once images are built)
    # plus each part's share, not yet measured.
    "main_semantic_oracles_duckdb": 1353,
    "main_semantic_oracles_profit_duckdb": 1150,
    "main_semantic_oracles_marketing_duckdb": 1100,
    "main_semantic_oracles_customers_duckdb": 1100,
    "main_semantic_oracles_inventory_duckdb": 1100,
    "main_semantic_oracles_copies_duckdb": 1200,
    # Measured like main at 4cc7c75c9: 1711 s, the house style proof 1058 s of
    # it. With its mb check runs beside the refresh and publish, alone at
    # 83a9858e9 on the test VM, 4 December 2026, load 12.9: 1763 s, of which
    # 823 s waiting for images, the stack and the chain, and the proof 908 s.
    # In a second run at 11c3b65c0 the two checks ran side by side: the dry-run
    # took 8 s and the real check 258 s, both done before the refresh and
    # publish, which are the long part (refresh 182 s, the chain after it);
    # that run passed the 1800 s limit before the chain finished.
    "main_conventions_duckdb": 1763,
    # Measured like the sync groups: 1173 s, stopping where the crash proof
    # fails on main too, before its two later chains and prune.
    "reverse_etl_replay_duckdb": 1173,
    # Planned: the crash proof's own stack, before a VM measurement.
    "reverse_etl_replay_postgres": 1744,
    # On a Linux test VM: the four cases captured both engines on one publication in
    # 1,503 s at dd7801540, including setup and teardown. Split, each alone on
    # the test VM on 4 December 2026, both engines: the numbers at fd3553bda in
    # 954 s at load 10.1, the stack and chain 797 s of it; the grouped answers
    # at 83a9858e9 in 1581 s at load 11.9, their two captures about 930 s of it.
    "anfra_upgrade_duckdb": 954,
    "anfra_upgrade_grouped_duckdb": 1581,
    # Main planned 724 s from VM runs (3ca8ba69b), before removing the
    # republish, bench and failed-catalog rounds. Refresh and diff stay.
    "ops_duckdb": 590,  # Estimate: reduced rounds, not a measurement.
    "monitoring_duckdb": 389,
    "ops_diagnostics_postgres": 400,  # Estimate: keep refresh and deployed-SHA diff.
    "ops_prune_postgres": 350,  # Estimate: no failed catalog chain.
    # High: only volume_previews_security_test remains, unchanged.
    "scale_1_postgres": 750,
    # Estimate: scale 0.01, one monthly metric per dataset; +60 s, 57 s measured.
    # Planned +40 s for the Postgres report preview and named store proof,
    # which had a stack and chain of their own until 8 December 2026.
    "sample_postgres": 550,
    "scale_1_duckdb": 500,
    "bootstrap_failure": 450,
    "test_demo_project": 470,  # Observed: 465 s warm on the VM, 25 Nov 2026.
    "test_upgrade_from_wheel": 400,
    # Planned, not measured: one stack, three rebuilds and four chains at scale
    # 0.01 with stored previews off, and 28 shots of the navigation.
    "test_navigation_preview": 1100,
    # Planned, not measured: one stack that runs no chain, and six runs of
    # mb apps try --queued.
    "test_app_press": 500,
    # Planned, not measured: one stack that runs one small chain, a second mb dev
    # up and eight shots of one app.
    "apps_preview_security_test": 500,
    # Observed: 1,651 s on the test VM at load 20, 12 December 2026, with three
    # chains at scale 0.01, two rollbacks and three golden captures; one capture
    # was cut since. The upgrade runs without its mb check --all.
    "format_upgrade_duckdb": 1500,
    # Per case: 802 test seconds / 16 cases on the VM, warm, 25 Nov 2026,
    # rounded up (1,224 before the older-project cut).
    "test_own_source": 51,
    "railway": 200,
    "template_removal": 100,
    # Observed: 222 cases in 28 s with 8 workers on the Mac, 24 Nov 2026.
    "no_stack": 30,
}


# The compose file of the stack each group keeps up, one at a time, and the
# profiles it turns on; None starts no stack. mb check admits a group without an
# entry in docs/build/check-cpu.json at a fifth of that file's CPU limits
# (architecture D13). Stacks are copies of examples/ecommerce; railway runs the
# same services with docker run.
PROJECT_COMPOSE = "examples/ecommerce/compose.yml"
MONITORING = ("restarts_only",)
GROUP_STACKS: dict[str, tuple[str, tuple[str, ...]] | None] = {
    "reverse_etl_legacy_duckdb": (PROJECT_COMPOSE, ()),
    "reverse_etl_sync_duckdb": (PROJECT_COMPOSE, MONITORING),
    "reverse_etl_sync_postgres": (PROJECT_COMPOSE, MONITORING),
    "main_duckdb": (PROJECT_COMPOSE, MONITORING),
    "main_semantic_duckdb": (PROJECT_COMPOSE, MONITORING),
    **{
        f"main_semantic_oracles{part}_duckdb": (PROJECT_COMPOSE, MONITORING)
        for part in ("", "_profit", "_marketing", "_customers", "_inventory", "_copies")
    },
    "main_conventions_duckdb": (PROJECT_COMPOSE, MONITORING),
    "reverse_etl_replay_duckdb": (PROJECT_COMPOSE, MONITORING),
    "reverse_etl_replay_postgres": (PROJECT_COMPOSE, MONITORING),
    "anfra_upgrade_duckdb": (PROJECT_COMPOSE, MONITORING),
    "anfra_upgrade_grouped_duckdb": (PROJECT_COMPOSE, MONITORING),
    "ops_duckdb": (PROJECT_COMPOSE, MONITORING),
    "monitoring_duckdb": (PROJECT_COMPOSE, MONITORING),
    "ops_diagnostics_postgres": (PROJECT_COMPOSE, MONITORING),
    "ops_prune_postgres": (PROJECT_COMPOSE, MONITORING),
    "scale_1_postgres": (PROJECT_COMPOSE, MONITORING),
    "sample_postgres": (PROJECT_COMPOSE, ()),
    "scale_1_duckdb": (PROJECT_COMPOSE, MONITORING),
    "bootstrap_failure": (PROJECT_COMPOSE, ()),
    "test_demo_project": ("stack/compose.yml", ()),
    "test_upgrade_from_wheel": ("apps/api/test/compose.yml", ()),
    "test_navigation_preview": (PROJECT_COMPOSE, ()),
    "test_app_press": (PROJECT_COMPOSE, ()),
    "apps_preview_security_test": (PROJECT_COMPOSE, ()),
    "format_upgrade_duckdb": (PROJECT_COMPOSE, ()),
    # Each case builds on the shared testkit Postgres; no stack of its own.
    "test_own_source": None,
    "railway": (PROJECT_COMPOSE, ()),
    # Runs mb check --all on a project copy; its scanners come and go.
    "template_removal": None,
    "no_stack": None,
}


# The groups a full run (mb check --all --e2e) keeps: each that holds a
# *_security_test file, the template removal proof (rule 9) and the stackless
# cases. Every other group runs on release runs, which set MB_TEST_ROTATION=all
# (Martin, 8 December 2026): the 0.1.2 gate ran 220 minutes, and the groups
# were half of its CPU. sample_postgres is the Postgres chain, so a full run
# still publishes on both warehouses (rule 11 for the core path).
FULL_RUN_GROUPS = frozenset(
    {
        "main_duckdb",
        "sample_postgres",
        "scale_1_duckdb",
        "scale_1_postgres",
        "template_removal",
        "no_stack",
        "apps_preview_security_test",
    }
)


def case_group(module: str, test: str) -> str:
    """One case's xdist group. xdist reads a name ending in "]" as no group."""
    return f"{module}::{test.replace('[', '_').replace(']', '')}"


def split_case_group(group: str, test: str) -> str:
    """The group a case runs in: its module's group, or the first it moved to."""
    return case_groups(group, test)[0]


def case_groups(group: str, test: str) -> tuple[str, ...]:
    """Every group a case runs in: a case cut by dataset runs in several."""
    return tuple(
        name
        for name, (origin, tests) in CASE_GROUPS.items()
        if origin == group and test in tests
    ) or (group,)


# The datasets each oracle stack asks, for the oracles cut by dataset. Whole,
# the DuckDB full sweep on one stack took 2,118 s for the warning oracle and
# 835 s for the parent copies at 5f7e128 on the test VM (6 December 2026),
# beside a 745 s stack and chain. Cut by their requests (0.19 s a warning
# candidate, 0.39 s a copy query), each part is about 450 to 580 s. The union
# of each oracle's parts is every dataset with a metric
# (test_warning_sweep_mode.py), so no pair is dropped. A stack outside this
# table, such as Postgres's sample, asks every dataset.
ORACLE_DATASETS: dict[str, dict[str, tuple[str, ...]]] = {
    "main_semantic_oracles": {"test_warning_oracle": ("ecommerce_sales",)},
    "main_semantic_oracles_profit": {
        "test_warning_oracle": ("ecommerce_profit", "ecommerce_operations")
    },
    "main_semantic_oracles_marketing": {
        "test_warning_oracle": ("ecommerce_marketing", "ecommerce_site")
    },
    "main_semantic_oracles_customers": {
        "test_warning_oracle": ("ecommerce_customers", "ecommerce_returns")
    },
    "main_semantic_oracles_inventory": {
        "test_warning_oracle": ("ecommerce_inventory",),
        "test_parent_copy_oracle": ("ecommerce_sales",),
    },
    "main_semantic_oracles_copies": {
        "test_parent_copy_oracle": (
            "ecommerce_customers",
            "ecommerce_inventory",
            "ecommerce_marketing",
            "ecommerce_operations",
            "ecommerce_profit",
            "ecommerce_returns",
            "ecommerce_site",
        )
    },
}


def oracle_datasets(group: str, test: str) -> tuple[str, ...] | None:
    """The datasets an oracle asks on a group's stack; None asks every one."""
    return ORACLE_DATASETS.get(group, {}).get(test)


def group_seconds(group: str) -> int:
    """A group's planned seconds; a case group takes its module's entry."""
    return GROUP_SECONDS[group.split("::")[0]]


def operations_group(test: str, warehouse: str) -> str:
    return next(
        group
        for group, tests in OPERATIONS_GROUPS.items()
        if test in tests and (group in {"ops", "monitoring"}) == (warehouse == "duckdb")
    )


def reverse_etl_sync_group(test: str, warehouse: str) -> str:
    return next(
        (
            group
            for group, cases in REVERSE_ETL_SYNC_GROUPS.items()
            if (test, warehouse) in cases
        ),
        "reverse_etl_sync",
    )


def warehouses(module: str, test: str | None = None) -> tuple[str, ...]:
    if module not in MODULE_WAREHOUSES:
        raise ValueError(f"{module} must declare its warehouses in MODULE_WAREHOUSES")
    if test is not None and module in {
        "test_phase_7",
        "test_reverse_etl",
        "test_end_to_end",
    }:
        choices: dict[str, tuple[str, ...]] = importlib.import_module(
            module
        ).TEST_WAREHOUSES
        if test not in choices:
            raise ValueError(f"{module}::{test} must declare its warehouses")
        return choices[test]
    if module == "test_own_source" and test == (
        "test_a_narrow_decimal_is_refused_by_mb_check"
    ):
        return ("postgres",)
    if (module, test) in {
        ("test_own_source", "test_null_filter_flags_fail_on_real_rows"),
        ("test_semantic_filters", "test_child_copies_are_not_catalog_breakdowns"),
    }:
        return ("duckdb",)
    if module == "test_semantic_filters" and test in {
        "test_parent_copy_oracle",
        "test_warning_queue_reports_pending_work",
        "test_warning_shapes_oracle",
        "test_existing_template_goldens",
        "test_composite_breakdowns_match_marts",
        "test_child_date_filter_keeps_total_but_dates_selects_the_day",
        "test_fan_out_filter_names_the_relationship",
    }:
        # Golden values and member sets need the approved scale 0.1 sample.
        restore = (
            os.environ.get("MB_TEST_ROTATION") == "all"
            and test != "test_parent_copy_oracle"
        )
        return MODULE_WAREHOUSES[module] if restore else ("duckdb",)
    return MODULE_WAREHOUSES[module]


def full_warning_sweep(requested: bool, warehouse: str) -> bool:
    # The full numeric approval runs on DuckDB; Postgres keeps the number sample.
    return requested and warehouse == "duckdb"


def chain_scale(group: str) -> str:
    # These groups prove that a chain publishes, not what it computes, and
    # operations groups prove what an operation does to whatever was published.
    # format_upgrade compares the numbers a project serves before and after
    # its own publishes, not pinned values. test_navigation_preview draws the
    # navigation, which reads no number here.
    if group in {
        "bootstrap_failure",
        "reverse_etl_legacy",
        "format_upgrade",
        "test_navigation_preview",
        "apps_preview_security_test",
        *OPERATIONS_GROUPS,
    }:
        return "0.01"
    if group == "sample" and os.environ.get("MB_TEST_ROTATION") != "all":
        return "0.01"
    return "1" if group == "scale_1" else "0.1"


def monthly_metric_sample(metrics: dict[str, list[str]]) -> dict[str, list[str]]:
    return {
        dataset: [min(names)] if names else [] for dataset, names in metrics.items()
    }
