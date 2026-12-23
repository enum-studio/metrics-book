import subprocess
import sys
from pathlib import Path

from metrics_book.project import WarehouseConfig
from metrics_book.secrets import load_manifest
from metrics_book_runner.warehouses import child_environment


def test_project_source_can_read_forwarded_destination_credentials(
    tmp_path: Path,
) -> None:
    name = "DESTINATION__DUCKDB__CREDENTIALS__PASSWORD"
    other = "DESTINATION__SNOWFLAKE__CREDENTIALS__PASSWORD"
    (tmp_path / "secrets.yml").write_text(
        "".join(
            f"- name: {variable}\n  used_by: [jobs]\n  description: Synthetic\n"
            "  required: false\n  rotate_days: 90\n"
            for variable in (name, other)
        )
    )
    declared = {secret.name for secret in load_manifest(tmp_path).for_container("jobs")}
    policy = child_environment(WarehouseConfig("duckdb", {}), "dlt_pipeline", declared)
    assert name in policy.inherited
    assert other not in policy.inherited
    assert (
        name
        not in child_environment(
            WarehouseConfig("duckdb", {}), "dbt_build", declared
        ).inherited
    )
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import dlt, sys\n"
            "@dlt.source\n"
            "def source():\n"
            "    @dlt.resource\n"
            "    def probe():\n"
            "        yield {'value': dlt.secrets[sys.argv[1]]}\n"
            "    return probe()\n"
            "assert list(source()) == [{'value': 'synthetic-project-credential'}]\n",
            name.lower().replace("__", "."),
        ],
        cwd=tmp_path,
        env={
            variable: "synthetic-project-credential"
            for variable in (name, other)
            if variable in policy.inherited
        },
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
