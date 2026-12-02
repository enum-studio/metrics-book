"""Compile golden AQL without connecting to a warehouse, then check its SQL."""

import tempfile
from pathlib import Path

import yaml

from metrics_book.anfra_check.check import Finding, anfra_image, stage
from metrics_book.anfra_check.container import require_image, run_anfra, serving
from metrics_book.dbt_rules.dialect import sql_refusals
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.output.result import sentence
from metrics_book.semantic_roots import GOLDEN_FOLDER


def stand_in_data_source(dialect: str) -> dict[str, object] | None:
    if dialect == "bigquery":
        return {
            "type": "bigquery",
            "connection": {
                "project_id": "stand-in-project",
                "credentials_json": (
                    '{"type":"service_account","project_id":"stand-in-project"}'
                ),
            },
        }
    if dialect == "snowflake":
        return {
            "type": "snowflake",
            "connection": {
                "host": "stand-in.snowflakecomputing.com",
                "port": 443,
                "user": "stand_in",
                "dbname": "stand_in",
                "warehouse": "stand_in",
                "password": "not-a-secret",
            },
        }
    return None


def golden_query_failures(root: Path, dialect: str) -> list[Finding]:
    source = stand_in_data_source(dialect)
    queries = sorted((root / GOLDEN_FOLDER).glob("*.yml"))
    if source is None or not queries:
        return []
    image = anfra_image(root)
    require_image(image)
    findings: list[Finding] = []
    with tempfile.TemporaryDirectory(prefix="mb-anfra-dialect-") as folder:
        repo = Path(folder)
        stage(root, repo)
        (repo / ".anfra/data_sources.yml").write_text(
            yaml.safe_dump({"data_sources": {"serve": source}})
        )
        with serving(image, repo) as container:
            for path in queries:
                for index, query in enumerate(yaml.safe_load(path.read_text())):
                    field = f"{path}:{index + 1}:{query['dataset']}"
                    answer = run_anfra(
                        container,
                        "query",
                        "compile",
                        "--dataset",
                        query["dataset"],
                        query["aql"],
                    )
                    document = (
                        yaml.safe_load(answer.stdout) if not answer.returncode else None
                    )
                    sql = document.get("sql") if isinstance(document, dict) else None
                    if not isinstance(sql, str) or not sql.strip():
                        failures = [
                            Refusal(
                                codes.DIALECT_GOLDEN_COMPILE,
                                field,
                                f"exit status {answer.returncode}"
                                if answer.returncode
                                else "missing SQL",
                                "Every golden query must compile through anfra",
                                "Fix the dataset and AQL in this golden query",
                            )
                        ]
                    else:
                        failures = sql_refusals(sql, dialect, field)
                    findings.extend(
                        Finding(path, 1, sentence(failure), failure)
                        for failure in failures
                    )
    return findings
