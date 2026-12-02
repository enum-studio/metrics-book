"""Only approved model profiles become due under the published schedule."""

from uuid import UUID, uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb
from runner_support import StubWarehouse
from testkit.postgres import Database

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import model_profiles
from metrics_book_runner.lock import take_model_profile_lock
from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation
from metrics_book_runner.warehouses.model_profile import ModelProfile

SHA = "8" * 40
DATASET = "profile_scheduler_sales"


class UntouchedWarehouse(StubWarehouse):
    def bind_run(self, connection: records.Connection, run_id: str) -> None:
        pytest.fail(
            "profiles must refuse an older publication before loading its warehouse"
        )


def test_profile_cadence_uses_current_unscoped_preview_policy(
    database: Database,
    project: Project,
) -> None:
    source = uuid4()
    sync = uuid4()
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute(
            "insert into run(id,job,trigger,git_sha,status) "
            "values(%s,'chain','manual',%s,'passed')",
            (source, SHA),
        )
        owner.execute(
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) "
            "values(%s,'publish','publish',now(),0,'passed',%s)",
            (source, Jsonb({"run_id": str(source)})),
        )
        owner.execute(
            "insert into catalog_sync(id,run_id,git_sha,status,finished_at) "
            "values(%s,%s,%s,'passed',now())",
            (sync, source, SHA),
        )
        owner.execute(
            "insert into catalog_node(id,kind,layer,name,attrs) "
            "values(%s,'dataset','semantic',%s,'{\"row_scoped\":true}'), "
            "('dbt_model:profile_daily','dbt_model','mart','profile_daily',%s), "
            "('dbt_model:profile_manual','dbt_model','mart','profile_manual','{}')",
            (f"dataset:{DATASET}", DATASET, Jsonb({"profile_every_hours": 24})),
        )
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs:
            for name in ("profile_daily", "profile_manual"):
                jobs.execute(
                    "insert into catalog_model_preview("
                    "model_id,sync_id,publication_run_id,datasets,synthetic,relation,body"
                    ") values(%s,%s,%s,%s,false,'{}',%s)",
                    (
                        f"dbt_model:{name}",
                        sync,
                        source,
                        [DATASET],
                        Jsonb({"columns": ["status"], "rows": []}),
                    ),
                )

            def names() -> list[str]:
                return [
                    row[0]
                    for row in jobs.execute(
                        "select args->>'model_name' from job_request "
                        "where job='model_profiles' order by requested_at,id"
                    ).fetchall()
                ]

            model_profiles.enqueue_due(jobs, SHA)
            assert names() == []
            owner.execute(
                "update catalog_node set attrs='{\"row_scoped\":false}' where id=%s",
                (f"dataset:{DATASET}",),
            )
            model_profiles.enqueue_due(jobs, "7" * 40)
            assert names() == []
            # A deploy refreshed the catalog before publishing the new build.
            owner.execute("update run set git_sha=%s where id=%s", ("7" * 40, source))
            model_profiles.enqueue_due(jobs, SHA)
            assert names() == []
            profile_run = records.start_run(
                jobs,
                job="model_profiles",
                trigger="manual",
                git_sha=SHA,
            )
            assert take_model_profile_lock(jobs, 0)
            context = JobContext(
                connection=jobs,
                run_id=profile_run,
                project=project,
                warehouse=UntouchedWarehouse(),
                git_sha=SHA,
                args={
                    "model_name": "profile_daily",
                    "publication_run_id": str(source),
                    "sync_id": str(sync),
                },
                secret_values=(),
            )
            with pytest.raises(ValueError, match=r"^model_profile_source$"):
                model_profiles.run(context)
            records.finish_run(jobs, profile_run, "failed", "model_profile_failed")
            assert (
                jobs.execute(
                    "select 1 from catalog_model_profile "
                    "where model_id='dbt_model:profile_daily'"
                ).fetchone()
                is None
            )
            owner.execute("update run set git_sha=%s where id=%s", (SHA, source))
            model_profiles.enqueue_due(jobs, SHA)
            model_profiles.enqueue_due(jobs, SHA)
            assert names() == ["profile_daily"]
            request = records.take_request(jobs, SHA)
            assert request is not None
            records.finish_run(jobs, request.run_id, "failed", "model_profile_failed")
            model_profiles.enqueue_due(jobs, SHA)
            assert names() == ["profile_daily"]
            owner.execute(
                "update job_request set requested_at=now()-interval '25 hours' "
                "where id=%s",
                (request.id,),
            )
            owner.execute(
                "update catalog_model_preview set relation=%s where model_id=%s",
                (
                    Jsonb({"mart": True, "columns": ["status"]}),
                    "dbt_model:profile_daily",
                ),
            )
            jobs.execute(
                "insert into catalog_model_profile "
                "(model_id,publication_run_id,datasets,columns,synthetic,body) "
                "values (%s,%s,%s,%s,false,%s)",
                (
                    "dbt_model:profile_daily",
                    source,
                    [DATASET],
                    ["status"],
                    Jsonb(
                        {
                            "sample_limit": 10000,
                            "sampled": False,
                            "row_count": 0,
                            "columns": [
                                {
                                    "name": "status",
                                    "non_null_count": 0,
                                    "null_count": 0,
                                    "distinct_count": 0,
                                    "classification": {
                                        "version": 2,
                                        "role": "text",
                                        "reason": "insufficient_sample",
                                    },
                                }
                            ],
                        }
                    ),
                ),
            )
            model_profiles.enqueue_due(jobs, SHA)
            assert names() == ["profile_daily"]
            owner.execute(
                "update catalog_model_preview set relation=%s where model_id=%s",
                (
                    Jsonb({"mart": True, "columns": ["changed"]}),
                    "dbt_model:profile_daily",
                ),
            )
            model_profiles.enqueue_due(jobs, SHA)
            assert names() == ["profile_daily", "profile_daily"]


class GuardedProfileWarehouse(StubWarehouse):
    def __init__(self, publication: UUID) -> None:
        self.publication = str(publication)

    def current_run(self) -> str:
        return self.publication

    def profile_model(self, relation: ModelPreviewRelation) -> ModelProfile | None:
        pytest.fail("profiles must refuse an out-of-scope read before querying it")


@pytest.mark.parametrize(
    "refusal",
    [
        "stale_load",
        "wrong_relation",
        "hidden_column",
        "stale_staging",
        "stale_legacy_staging",
        "deny_tag",
        "unfit_tag",
        "undeclared_tag",
        "bare_pii",
        "sha256_tag",
    ],
)
def test_demo_profile_schedules_and_rechecks_the_bound_source_scope(
    database: Database,
    project: Project,
    refusal: str,
) -> None:
    publication, newer_load, sync = uuid4(), uuid4(), uuid4()
    dataset = f"demo_profile_raw_sales_{refusal}"
    table = f"orders_{refusal}"
    staging = refusal in {"stale_staging", "stale_legacy_staging"}
    legacy = refusal == "stale_legacy_staging"
    name = table if staging else f"raw_sample_ecommerce.{table}"
    asset_kind, column_kind, layer = (
        ("dbt_model", "dbt_column", "staging")
        if staging
        else ("raw_table", "raw_column", "raw")
    )
    asset_id = f"{asset_kind}:{name}"
    columns = [f"field_{index:02d}" for index in range(1 if legacy else 14)]
    relation = {
        "schema": {
            "wrong_relation": "raw_unbound",
            "stale_staging": "staging",
            "stale_legacy_staging": "staging",
        }.get(refusal, "raw_sample_ecommerce"),
        "alias": table,
        "columns": columns,
        "mart": False,
        **({"raw": True} if not staging else {}),
        **({"full_profile": True} if not legacy else {}),
    }
    with (
        psycopg.connect(database.url("migrator"), autocommit=True) as owner,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs,
    ):
        owner.execute(
            "insert into run(id,job,trigger,git_sha,status) values "
            "(%s,'chain','manual',%s,'passed'),(%s,'load','manual',%s,'passed')",
            (publication, SHA, newer_load, SHA),
        )
        owner.execute(
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) "
            "values(%s,'publish','publish',now(),0,'passed',%s),"
            "(%s,'sample_ecommerce','dlt_pipeline',now(),0,'passed','{}'),"
            "(%s,'dbt build','dbt_build',now(),0,'passed','{}')",
            (
                publication,
                Jsonb({"run_id": str(publication)}),
                newer_load
                if refusal in {"stale_load", "stale_staging", "stale_legacy_staging"}
                else publication,
                publication,
            ),
        )
        owner.execute(
            "insert into catalog_sync(id,run_id,git_sha,status,finished_at) "
            "values(%s,%s,%s,'passed',now())",
            (sync, publication, SHA),
        )
        owner.execute(
            "insert into catalog_node(id,kind,layer,name,attrs) "
            "values(%s,'dataset','semantic',%s,'{\"row_scoped\":false}'), "
            "(%s,%s,%s,%s,%s)",
            (
                f"dataset:{dataset}",
                dataset,
                asset_id,
                asset_kind,
                layer,
                table,
                Jsonb({"profile_on_publish": True} if legacy else {}),
            ),
        )
        for tag, mask in (("hashed", "sha256"), ("secret", "deny")):
            owner.execute(
                "insert into catalog_node(id,kind,layer,name,attrs) "
                "values(%s,'policy_tag','semantic',%s,%s) on conflict do nothing",
                (
                    f"policy_tag:{tag}",
                    tag,
                    Jsonb(
                        {
                            "name": tag,
                            "mask": mask,
                            "aggregates": "deny" if mask == "deny" else "count_only",
                            "description": tag,
                            "applies_when": tag,
                            "examples": [],
                        }
                    ),
                ),
            )
        first_column = {
            "hidden_column": {"hidden": True},
            "deny_tag": {"policy_tags": ["secret"]},
            "unfit_tag": {"policy_tags": ["hashed"], "policy_tags_unfit": ["hashed"]},
            "undeclared_tag": {"policy_tags": ["ghost"]},
            "bare_pii": {"pii": True},
            "sha256_tag": {"policy_tags": ["hashed"]},
        }.get(refusal, {})
        for index, column in enumerate(columns):
            owner.execute(
                "insert into catalog_node(id,kind,layer,name,attrs) "
                "values(%s,%s,%s,%s,%s)",
                (
                    f"{column_kind}:{name}.{column}",
                    column_kind,
                    layer,
                    column,
                    Jsonb(first_column if index == 0 else {}),
                ),
            )
        if legacy:
            jobs.execute(
                "insert into catalog_model_preview "
                "(model_id,sync_id,publication_run_id,datasets,synthetic,"
                "relation,body) "
                "values(%s,%s,%s,%s,true,%s,%s)",
                (
                    asset_id,
                    sync,
                    publication,
                    [dataset],
                    Jsonb(relation),
                    Jsonb({"columns": columns, "rows": []}),
                ),
            )
        else:
            binding = (
                "insert into catalog_demo_profile_binding "
                "(model_id,sync_id,publication_run_id,datasets,columns,relation) "
                "values(%s,%s,%s,%s,%s,%s)"
            )
            binding_values = (
                asset_id,
                sync,
                publication,
                [dataset],
                columns,
                Jsonb(relation),
            )
            if refusal == "wrong_relation":
                with pytest.raises(psycopg.errors.CheckViolation) as error:
                    jobs.execute(binding, binding_values)
                assert (
                    error.value.diag.constraint_name
                    == "catalog_demo_profile_binding_relation_check"
                )
                model_profiles.enqueue_due(jobs, SHA)
                assert records.take_request(jobs, SHA) is None
                return
            jobs.execute(binding, binding_values)
        model_profiles.enqueue_due(jobs, SHA)
        request = records.take_request(jobs, SHA)
        assert request is not None and request.args["model_name"] == name
        assert request.args["publication_run_id"] == str(publication)
        assert take_model_profile_lock(jobs, 0)
        context = JobContext(
            connection=jobs,
            run_id=request.run_id,
            project=project,
            warehouse=GuardedProfileWarehouse(publication),
            git_sha=SHA,
            args=request.args,
            secret_values=(),
        )
        if refusal == "sha256_tag":
            # A tagged column is profiled: the run reaches the warehouse.
            with pytest.raises(pytest.fail.Exception, match="out-of-scope read"):
                model_profiles.run(context)
            return
        with pytest.raises(ValueError, match=r"^model_profile_source$"):
            model_profiles.run(context)
        records.finish_run(jobs, request.run_id, "failed", "model_profile_failed")
        assert (
            jobs.execute(
                "select from catalog_model_profile where model_id=%s", (asset_id,)
            ).fetchone()
            is None
        )
        model_profiles.enqueue_due(jobs, SHA)
        assert records.take_request(jobs, SHA) is None
