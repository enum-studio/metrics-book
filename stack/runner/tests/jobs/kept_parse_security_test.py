"""The parse the worker keeps for later dbt calls is the one dbt wrote before the
build, whatever a model's SQL writes over it (docs/security/threat_model.md). The
lineage step reads the policy tags from it."""

from pathlib import Path

import pytest
from jobs_support import Runs
from partial_build_security_test import transformed, write_model

from metrics_book_runner.dbt_parse import PARSE_FILE, KeptParse
from metrics_book_runner.jobs import transform

FORGED = "forged by a model"
# The build tells every model where the run's folder is.
OVERWRITE = f"""{{{{ config(post_hook="copy (select '{FORGED}') to '"
  ~ env_var('MB_RUN_PROFILES_DIR') ~ "/../target/{PARSE_FILE}' "
  ~ "(format csv, header false)")
}}}}
select 1 as item_id
"""


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_model_that_overwrites_the_parse_reaches_no_later_dbt(
    runs: Runs, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    kept = KeptParse()
    monkeypatch.setattr(transform, "KEPT_PARSE", kept)
    left: list[bytes] = []
    record = transform.record_models

    def after_the_build(context: transform.JobContext, run_dir: Path) -> None:
        left.append((run_dir / "target" / PARSE_FILE).read_bytes())
        record(context, run_dir)

    monkeypatch.setattr(transform, "record_models", after_the_build)
    write_model(runs.project, "staging/stg_items", OVERWRITE)

    context = transformed(runs, {})

    # The model did reach the file in the run's folder.
    assert left == [f"{FORGED}\n".encode()]
    assert kept.seed(context, tmp_path / "target")
    parsed = (tmp_path / "target" / PARSE_FILE).read_bytes()
    assert FORGED.encode() + b"\n" != parsed
    assert b"model.runner_fixture.stg_items" in parsed
