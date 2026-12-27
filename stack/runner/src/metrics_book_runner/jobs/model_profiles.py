"""Measure only the published model and approved columns bound to the request."""

import json
import time
from datetime import UTC, datetime

from psycopg.sql import SQL
from psycopg.types.json import Jsonb

from metrics_book.project.profile_settings import approved_category_labels
from metrics_book_runner import records
from metrics_book_runner.catalog.graph import (
    dbt_column_id,
    dbt_model_id,
    raw_column_id,
    raw_table_id,
)
from metrics_book_runner.catalog.model_preview import (
    stable_model_build,
    stable_raw_packages,
)
from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation
from metrics_book_runner.warehouses.model_profile import (
    CLASSIFIER_VERSION,
    ModelProfile,
    apply_declared_role,
)
from metrics_book_runner.warehouses.run_schemas import replay_publications

LATEST = (
    "select id,git_sha from catalog_sync where status='passed' "
    "order by started_at desc,id desc limit 1"
)
UNSCOPED = """not exists (
    select from unnest(p.datasets) as scope(name)
    left join catalog_node d on d.id='dataset:'||scope.name and d.kind='dataset'
    where d.attrs->'row_scoped' is distinct from 'false'::jsonb
      or d.attrs @> '{"hidden":true}'::jsonb
)"""
SERVED = """select case when s.kind='publish' then
      coalesce(s.detail->>'run_id',s.run_id::text) else s.detail->>'run_id' end as id
    from run_step s join run r on r.id=s.run_id
    where s.status='passed' and s.kind in ('publish','rollback') and r.trigger<>'bench'
    order by s.started_at desc,s.id desc limit 1"""
BINDINGS = """select model_id,sync_id,publication_run_id,datasets,
      columns,relation,true as synthetic,true as full_profile
    from catalog_demo_profile_binding
    union all
    select preview.model_id,preview.sync_id,preview.publication_run_id,preview.datasets,
      array(select jsonb_array_elements_text(preview.relation->'columns')),
      preview.relation,preview.synthetic,false
    from catalog_model_preview preview
    where split_part(preview.model_id,':',1)='dbt_model'
      and not exists (select from catalog_demo_profile_binding full_scope
        where full_scope.model_id=preview.model_id
          and full_scope.sync_id=preview.sync_id)
"""
BOUND_MODEL = SQL("""select p.relation,p.datasets,p.synthetic,p.columns,p.full_profile
    from ({BINDINGS}) p join ({LATEST}) c on c.id=p.sync_id
    join run source on source.id=p.publication_run_id
      and source.git_sha=c.git_sha and source.trigger<>'bench'
    join catalog_node n on n.id=p.model_id and n.kind in ('dbt_model','raw_table')
    where p.model_id=%s and p.publication_run_id=%s and p.sync_id=%s
      and c.git_sha=%s
      and not(n.attrs @> '{{"hidden":true}}'::jsonb
        or n.attrs @> '{{"pii":true}}'::jsonb)
      and {UNSCOPED}""").format(
    BINDINGS=SQL(BINDINGS), LATEST=SQL(LATEST), UNSCOPED=SQL(UNSCOPED)
)
DUE = SQL("""insert into job_request(job,args,trigger,requested_by)
    select 'model_profiles', jsonb_build_object(
        'model_name',split_part(p.model_id,':',2),
        'publication_run_id',p.publication_run_id,'sync_id',p.sync_id
    ),'schedule','model_profiles'
    from ({BINDINGS}) p join ({LATEST}) c on c.id=p.sync_id
    join run source on source.id=p.publication_run_id
      and source.git_sha=c.git_sha and source.trigger<>'bench'
    join catalog_node n on n.id=p.model_id and n.kind in ('dbt_model','raw_table')
    join ({SERVED}) served on served.id=p.publication_run_id::text
    left join lateral (
        select args->>'publication_run_id' as publication,args->>'sync_id' as sync,
            requested_at
        from job_request
        where job='model_profiles' and args->>'model_name'=split_part(p.model_id,':',2)
        order by requested_at desc,id desc limit 1
    ) previous on true
    where c.git_sha=%s
      and not(n.attrs @> '{{"hidden":true}}'::jsonb
        or n.attrs @> '{{"pii":true}}'::jsonb)
      and {UNSCOPED}
      and (
        (p.full_profile and (previous.publication,previous.sync)
            is distinct from (p.publication_run_id::text,p.sync_id::text))
        or (not p.full_profile and (
          (n.attrs->'profile_on_publish' = 'true'::jsonb
            and previous.publication is distinct from p.publication_run_id::text)
          or (jsonb_typeof(n.attrs->'profile_every_hours')='number' and (
            previous.requested_at is null or previous.requested_at <
              now()-make_interval(hours=>(n.attrs->>'profile_every_hours')::int)
          ))
        ))
      )
      -- Reuse an observation from the same immutable generation and column scope.
      and not exists (
        select from catalog_model_profile cached
        where (p.full_profile or p.relation->'mart'='true'::jsonb)
          and cached.model_id=p.model_id
          and cached.publication_run_id=p.publication_run_id
          and cached.datasets=p.datasets and cached.synthetic=p.synthetic
          and cached.columns=p.columns
          and not exists (
            select from jsonb_array_elements(cached.body->'columns') col
            where col->'classification'->>'version'
                is distinct from %s
          )
      )
      and not exists (select from job_request
        where job='model_profiles' and completed_at is null)
    order by previous.requested_at nulls first,p.model_id
    limit 1 on conflict do nothing""").format(
    BINDINGS=SQL(BINDINGS),
    LATEST=SQL(LATEST),
    SERVED=SQL(SERVED),
    UNSCOPED=SQL(UNSCOPED),
)
# A tagged column is profiled with its real values and the API masks it per
# reader. One a tag cannot cover stays out: a pii flag with no `pii` tag, a
# tag declared nowhere, a `deny` tag, a tag unfit for the column's type, or a
# flag of the lineage check (policy_tags_lineage_untagged).
DECLARATIONS = """select c.name,
      case when c.attrs->'primary_key'='true'::jsonb then 'identifier'
        else c.attrs->>'profile_role' end, c.attrs->'profile_categories'
    from catalog_node c
    where c.kind in ('dbt_column','raw_column') and c.id=any(%s)
      and not(c.attrs @> '{"hidden":true}'::jsonb
        or (c.attrs @> '{"pii":true}'::jsonb
          and not coalesce(c.attrs->'policy_tags','[]'::jsonb) @> '"pii"'::jsonb)
        or coalesce(c.attrs->'policy_tags_unfit','[]'::jsonb) <> '[]'::jsonb
        or coalesce(c.attrs->'policy_tags_lineage_untagged','[]'::jsonb) <> '[]'::jsonb)
      and not exists (
        select from jsonb_array_elements_text(
            coalesce(c.attrs->'policy_tags','[]'::jsonb)) as tagged(name)
        left join catalog_node tag on tag.id='policy_tag:'||tagged.name
          and tag.kind='policy_tag'
        where tag.id is null or tag.attrs->>'mask'='deny'
      )"""
SAVE = """insert into catalog_model_profile(
      model_id,publication_run_id,datasets,columns,body,synthetic)
    values (%s,%s,%s,%s,%s,%s)
    on conflict(model_id) do update set
      publication_run_id=excluded.publication_run_id, measured_at=clock_timestamp(),
      datasets=excluded.datasets,columns=excluded.columns,body=excluded.body,
      synthetic=excluded.synthetic"""


def enqueue_due(connection: records.Connection, git_sha: str) -> None:
    connection.execute(DUE, (git_sha, str(CLASSIFIER_VERSION)))


def _fit_storage(profile: ModelProfile) -> None:
    # JSONB's text uses the same compact integer format and separator spaces.
    # Refusing additional optional histograms must keep the existing profile.
    for column in reversed(profile["columns"]):
        if len(json.dumps(profile)) <= 8192:
            return
        column.pop("category_frequencies", None)
        column.pop("numeric_distribution", None)
        column.pop("temporal_distribution", None)


PROFILE_FAILURES = frozenset(
    {
        "model_profile_request",
        "model_profile_source",
        "model_profile_unavailable",
        "model_profile_storage",
    }
)


def run(context: JobContext) -> None:
    started, tick = datetime.now(UTC), time.monotonic()
    name = context.args.get("model_name")
    publication = context.args.get("publication_run_id")
    sync = context.args.get("sync_id")
    measured: int | None = None
    failure = "model_profile_failed"
    try:
        if not all(isinstance(value, str) for value in (name, publication, sync)):
            raise ValueError("model_profile_request")
        assert isinstance(name, str) and isinstance(publication, str)
        schema, separator, table = name.partition(".")
        model_id = raw_table_id(schema, table) if separator else dbt_model_id(name)
        row = context.connection.execute(
            BOUND_MODEL, (model_id, publication, sync, context.git_sha)
        ).fetchone()
        if row is None:
            raise ValueError("model_profile_source")
        history = replay_publications(context.connection)
        if not history or history[0].run_id != publication:
            raise ValueError("model_profile_source")
        descriptor, datasets, synthetic, approved_columns, full_profile = row
        columns = tuple(approved_columns)
        if separator and (
            schema != "raw_sample_ecommerce"
            or not full_profile
            or descriptor.get("raw") is not True
            or descriptor["schema"] != schema
            or descriptor["alias"] != table
        ):
            raise ValueError("model_profile_source")
        column_ids = (
            [raw_column_id(schema, table, col) for col in columns]
            if separator
            else [dbt_column_id(name, col) for col in columns]
        )
        declarations = context.connection.execute(
            DECLARATIONS, (column_ids,)
        ).fetchall()
        if full_profile and (
            len(declarations) != len(columns)
            or {name for name, _, _ in declarations} != set(columns)
        ):
            raise ValueError("model_profile_source")
        roles = {col: role for col, role, _ in declarations if isinstance(role, str)}
        categories = {
            col: approved_category_labels(labels) or ()
            for col, role, labels in declarations
            if isinstance(col, str) and role == "category"
        }
        relation = ModelPreviewRelation(
            table if separator else name,
            descriptor["schema"],
            descriptor["alias"],
            columns,
            publication,
            descriptor["mart"],
            synthetic,
            raw=bool(separator),
            full_profile=full_profile,
            definition=descriptor.get("definition", ""),
            profile_categories=categories,
            profile_identifiers=frozenset(
                col for col, role in roles.items() if role == "identifier"
            ),
        )
        if relation.mart:
            if relation.alias not in history[0].marts:
                raise ValueError("model_profile_source")
        else:
            if synthetic and not stable_raw_packages(
                context.connection, publication, ["sample_ecommerce"]
            ):
                raise ValueError("model_profile_source")
            if not relation.raw and not stable_model_build(
                context.connection, publication
            ):
                raise ValueError("model_profile_source")
        warehouse = context.warehouse
        if warehouse.current_run() != publication:
            raise ValueError("model_profile_source")
        result = warehouse.profile_model(relation)
        if result is None or warehouse.current_run() != publication:
            raise ValueError("model_profile_unavailable")
        for column in result["columns"]:
            role = roles.get(column["name"])
            if isinstance(role, str):
                apply_declared_role(column, role)
            final_role = column["classification"]["role"]
            if final_role == "identifier":
                column["metrics"] = {
                    name: count
                    for name, count in column["metrics"].items()
                    if name
                    in {
                        "duplicate_key_count",
                        "unique_key_count",
                        "format_match_count",
                    }
                }
            else:
                column["metrics"].pop("duplicate_key_count", None)
                column["metrics"].pop("unique_key_count", None)
            if not synthetic and role != final_role:
                # Exact cut points can coincide with an individual source value.
                column.pop("numeric_distribution", None)
                column.pop("temporal_distribution", None)
            if final_role != "category":
                column.pop("category_frequencies", None)
        if full_profile:
            if len(json.dumps(result).encode()) > 128 * 1024:
                raise ValueError("model_profile_storage")
        else:
            _fit_storage(result)
        context.connection.execute(
            SAVE,
            (
                model_id,
                publication,
                datasets,
                list(relation.columns),
                Jsonb(result),
                relation.synthetic,
            ),
        )
        measured = result["row_count"]
    except ValueError as error:
        # Keep this job's own codes; anything else may carry a row value.
        if str(error) in PROFILE_FAILURES:
            failure = str(error)
        raise ValueError(failure) from None
    except Exception:
        # A warehouse driver can include a row value in its diagnostic.
        raise ValueError(failure) from None
    finally:
        context.record_step(
            "model_profiles",
            "ops",
            started_at=started,
            wall_ms=round((time.monotonic() - tick) * 1000),
            status="failed" if measured is None else "passed",
            rows=measured,
            detail={"code": failure if measured is None else "done"},
        )
