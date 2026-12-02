from types import SimpleNamespace
from uuid import uuid4

import psycopg
import pytest
from testkit.postgres import Database

from metrics_book_runner.jobs import page_exports


@pytest.mark.parametrize("outcome", ["done", "render_failed", "too_large"])
def test_export_job_records_the_result_and_revokes_render_authority(
    database: Database, monkeypatch: pytest.MonkeyPatch, tmp_path, outcome: str
) -> None:
    person, export_id = str(uuid4()), str(uuid4())
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute(
            'insert into "user"(id,name,email,provider) values(%s,%s,%s,%s)',
            (person, "Export tester", person + "@example.test", "dev"),
        )
        owner.execute(
            "insert into page_export(id,page,format,filters,theme,requested_by,"
            "connection,datasets,required_filters) values(%s,'sales/overview',"
            "'pdf','{}','light',%s,'{}','{}','[]')",
            (export_id, person),
        )
        monkeypatch.setenv("REPORT_PREVIEW_API_URL", "http://api:3000")
        monkeypatch.setenv("REPORT_PREVIEW_ASSETS_URI", tmp_path.as_uri())
        monkeypatch.setattr(page_exports, "confirm_api_sha", lambda *a, **k: None)
        monkeypatch.setattr(page_exports, "exchange_export_grant", lambda *a: "test")

        def render(*args, **kwargs):
            assert owner.execute(
                "select status from page_export where id=%s", (export_id,)
            ).fetchone() == ("running",)
            if outcome == "render_failed":
                raise ValueError("preview_request_blocked")
            if outcome == "too_large":
                return b"%PDF-" + b" " * (20 * 1024 * 1024) + b"%%EOF"
            return b"%PDF-1.7\n%%EOF\n"

        monkeypatch.setattr(page_exports, "render_child", render)
        steps: list[dict[str, object]] = []
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as worker:
            context = SimpleNamespace(
                args={"export_id": export_id},
                connection=worker,
                git_sha="test",
                record_step=lambda *a, **fields: steps.append(fields),
            )
            if outcome == "done":
                page_exports.run(context)
            else:
                with pytest.raises(ValueError, match="page_export_failed"):
                    page_exports.run(context)
        row = owner.execute(
            "select status,reason,grant_digest,bearer_digest from page_export "
            "where id=%s",
            (export_id,),
        ).fetchone()
        assert row == (
            "done" if outcome == "done" else "failed",
            None if outcome == "done" else outcome,
            None,
            None,
        )
        assert steps[0]["status"] == ("passed" if outcome == "done" else "failed")
        owner.execute('delete from "user" where id=%s', (person,))
