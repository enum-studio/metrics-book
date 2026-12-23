from pathlib import Path
from types import SimpleNamespace

import pytest

from metrics_book_runner.jobs.records_orphans import run
from metrics_book_runner.warehouses import OrphanAnswer, WarehouseRefusal


class FixedWarehouse:
    def __init__(self, failure: bool) -> None:
        self.failure = failure
        self.calls: list[tuple[str, str, str, int]] = []

    def orphaned_keys(
        self, table: str, model: str, column: str, limit: int
    ) -> OrphanAnswer:
        self.calls.append((table, model, column, limit))
        if self.failure:
            raise WarehouseRefusal(
                "warehouse_unavailable",
                field="warehouse",
                value=None,
                rule="read succeeds",
                suggestion="Retry",
            )
        return OrphanAnswer(103, ("C-2", "C-9"))


@pytest.mark.parametrize("failure", [False, True])
@pytest.mark.parametrize("entity", ["customers.customer_id", "customers.name"])
def test_orphans_record_fixed_answers_and_keep_failures_non_fatal(
    tmp_path: Path, failure: bool, entity: str
) -> None:
    records = tmp_path / "records"
    records.mkdir()
    for name, published in (("customer_note", "true"), ("private_note", "false")):
        (records / f"{name}.yml").write_text(
            f"entity: {entity}\nkey: customers.customer_id\n"
            f"fields: []\nedit: own\npublish: {published}\n"
        )
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "customers.model.aml").write_text(
        "Model customers {\n table_name: 'marts.dim_customers'\n"
        " dimension customer_id {\n primary_key: true\n"
        " definition: @sql {{ #SOURCE.customer_id }};;\n }\n"
        " dimension name {\n definition: @sql {{ #SOURCE.name }};;\n }\n}\n"
    )
    steps: list[dict[str, object]] = []

    def record_step(name: str, kind: str, **values: object) -> None:
        steps.append({"name": name, "kind": kind, **values})

    warehouse = FixedWarehouse(failure)
    context = SimpleNamespace(
        project=SimpleNamespace(root=tmp_path),
        warehouse=warehouse,
        record_step=record_step,
    )
    run(context)
    assert warehouse.calls == [("customer_note", "dim_customers", "customer_id", 100)]
    (step,) = steps
    assert step["name"] == "records_orphans"
    assert step["status"] == ("failed" if failure else "passed")
    detail = step["detail"]
    assert isinstance(detail, dict)
    assert detail["types"]["private_note"] == {"not_checked": "publish is off"}
    assert detail["types"]["customer_note"] == (
        {"entity": entity, "code": "warehouse_unavailable"}
        if failure
        else {"entity": entity, "count": 103, "keys": ["C-2", "C-9"]}
    )


def test_declaration_failure_uses_a_separate_error_key(tmp_path: Path) -> None:
    (tmp_path / "records").mkdir()
    (tmp_path / "records/error.yml").write_text("[broken")
    steps: list[dict[str, object]] = []
    run(
        SimpleNamespace(
            project=SimpleNamespace(root=tmp_path),
            record_step=lambda *args, **kwargs: steps.append(kwargs),
        )
    )
    assert steps[0]["status"] == "failed"
    assert steps[0]["detail"] == {
        "types": {},
        "error": {"code": "records.orphans_failed"},
    }


@pytest.mark.parametrize("report_failure", [False, True])
def test_chain_continues_after_orphan_failure_even_if_step_recording_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    report_failure: bool,
) -> None:
    from metrics_book_runner.jobs import chain, load

    called: list[str] = []
    executed: list[tuple[object, ...]] = []
    recorded: list[dict[str, object]] = []

    def job(name: str, root: Path):
        def run_job(context: object) -> None:
            called.append(name)
            if name == "records_orphans":
                raise RuntimeError("private diagnostic text")

        return run_job

    def record_step(name: str, kind: str, **values: object) -> None:
        if report_failure:
            raise RuntimeError("private connection text")
        recorded.append(values)

    monkeypatch.setattr(chain, "JOBS", ("load", "publish", "catalog"))
    monkeypatch.setattr(chain, "find_job", job)
    # What else the chain does after publish, with tests of its own.
    monkeypatch.setattr(chain.load, "mark_records_served", lambda context: None)
    monkeypatch.setattr(chain.serving_tables, "after_publish", lambda context: None)
    chain.run(
        SimpleNamespace(
            project=SimpleNamespace(root=tmp_path),
            args={},
            run_id="run-1",
            record_step=record_step,
            # After publish the chain marks its records as served (#931).
            connection=SimpleNamespace(
                execute=lambda *statement: executed.append(statement)
            ),
            # The chain checks the served generation before loading (#395).
            warehouse=SimpleNamespace(
                refuse_unreadable_served_generation=lambda context: None
            ),
        )
    )
    assert called == [
        "load",
        "publish",
        "records_orphans",
        "catalog",
        "report_previews",
    ]
    assert executed == [(load.MARK_SERVED, ("run-1",))]
    assert bool(recorded) is not report_failure
    assert capsys.readouterr().err == (
        "mbr: records.orphans_report_failed\n"
        if report_failure
        else "mbr: records.orphans_failed\n"
    )


def test_orphan_diagnostics_do_not_swallow_lost_build_locks(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.context import LockLost
    from metrics_book_runner.jobs import chain

    def failed(context: object) -> None:
        raise LockLost("records_orphans")

    monkeypatch.setattr(chain, "find_job", lambda name, root: failed)
    with pytest.raises(LockLost):
        chain.record_orphans(SimpleNamespace(project=SimpleNamespace(root=tmp_path)))
