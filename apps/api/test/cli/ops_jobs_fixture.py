"""Synthetic warehouse setup and restore bridge for the ops CLI integration."""

import json
import os
import shutil
import stat
import subprocess
import sys
import traceback
from importlib import import_module
from pathlib import Path
from uuid import UUID

import psycopg
import yaml

from metrics_book.project import load_project
from metrics_book_runner import records
from metrics_book_runner.cli import build_lane_quiet, take_and_run
from metrics_book_runner.context import JobContext, secret_values
from metrics_book_runner.jobs import backup, publish, transform
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import load_warehouse
from metrics_book_runner.warehouses.duckdb import GENERATION_MODE
from metrics_book_runner.warehouses.lake_generation import CATALOG_COPY


def linux_project() -> Path:
    assert os.geteuid() == 1001 and os.getegid() == 1000
    root = Path("/tmp/ops-project")
    if not root.exists():
        shutil.copytree("/project/fixture-project", root)
        stack = root / "stack.yml"
        document = json.loads(stack.read_text())
        assert document["warehouse"]["type"] == "duckdb"
        document["warehouse"]["settings"]["path"] = "/data/build/build.duckdb"
        stack.write_text(json.dumps(document))
    return root


def main() -> None:
    if os.environ.get("MB_TEST_OPS") != "1":
        raise RuntimeError("Synthetic ops harness only")
    action = sys.argv[1]
    isolated = action == "linux"
    if isolated:
        # The direct fixture exec bypasses mbr. Apply the same worker umask
        # and process protection before reading the synthetic credentials.
        import_module("metrics_book_runner.entry")
    if action == "restore" or isolated:
        # One line: the sentinel reader keeps stdin open for its requests.
        settings = json.loads(sys.stdin.readline())
        os.environ.update(settings)
    if isolated:
        action = sys.argv[2]
        root = linux_project()
        os.environ["PROJECT_ROOT"] = str(root)
    else:
        root = Path(os.environ["PROJECT_ROOT"])
    project = load_project(root)
    if action in {"prepare", "prepare_three"}:
        for folder in sorted((root / "semantic/apps").iterdir()):
            (folder / "_meta.yaml").write_text(
                yaml.safe_dump(
                    {
                        "apps": {
                            path.name: {
                                "name": path.stem,
                                "audience": ["viewer"],
                                "owner": "synthetic@example.com",
                            }
                            for path in folder.glob("*.html")
                        }
                    }
                )
            )
        fixture = (
            Path(__file__).resolve().parents[4]
            / "stack/runner/tests/jobs/fixtures/transform"
        )
        shutil.copytree(fixture, root / "transform", dirs_exist_ok=True)
        sys.path.insert(0, str(fixture.parents[2]))
        from jobs.jobs_support import declare_sample_source

        declare_sample_source(root)
        path = root / "transform/dbt_project.yml"
        document = yaml.safe_load(path.read_text())
        with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
            for value in ("0", "1", "2") if action == "prepare_three" else ("1", "2"):
                document["vars"] = {"fixture_net_sales": value}
                path.write_text(yaml.safe_dump(document))
                assert take_build_lock(connection, 0)
                run_id = records.start_run(
                    connection,
                    job="transform",
                    trigger="manual",
                    git_sha=os.environ["GIT_SHA"],
                )
                context = JobContext(
                    connection=connection,
                    run_id=run_id,
                    project=project,
                    warehouse=load_warehouse(project.stack.warehouse),
                    git_sha=os.environ["GIT_SHA"],
                    args={},
                    secret_values=secret_values(project, os.environ),
                )
                transform.run(context)
                publish.run(context)
                if isolated:
                    generation = Path.from_uri(os.environ["MARTS_URI"]) / run_id
                    info = generation.stat()
                    assert (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (
                        1001,
                        1000,
                        GENERATION_MODE,
                    )
                records.finish_run(connection, run_id, "passed", None)
    elif action in {"sentinel", "sentinels"}:
        sys.path.insert(
            0, str(Path(__file__).resolve().parents[4] / "stack/runner/tests")
        )
        from jobs.jobs_support import served_net_sales

        def served() -> str:
            # The project and warehouse load afresh for every read, as a
            # process of its own would.
            warehouse = load_warehouse(load_project(root).stack.warehouse)
            return json.dumps(
                [str(value.normalize()) for value in served_net_sales(warehouse)]
            )

        if action == "sentinel":
            print(served())
        else:
            # One process for a stack's whole life answers each "sentinel"
            # line, so a check costs a read, not a Python start in the
            # container. It ends when stdin closes.
            for line in sys.stdin:
                if line != "sentinel\n":
                    raise ValueError("Unknown sentinel request")
                print(served(), flush=True)
    elif isolated and action == "work":
        assert build_lane_quiet()
        with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
            take_and_run(connection, project, os.environ["GIT_SHA"])
    elif isolated and action == "mart_mode":
        run_id = str(UUID(sys.argv[3]))
        mode = int(sys.argv[4])
        assert mode in {0o640, 0o664}
        marts = Path.from_uri(os.environ["MARTS_URI"])
        # A mart's files sit in its folder of the generation: <mart>/<n>.parquet.
        files = sorted((marts / run_id / "fct_orders").glob("*.parquet"))
        assert files
        for path in files:
            path.chmod(mode)
    elif isolated and action in {"unseal", "reseal"}:
        # A generation from before DuckLake has no catalog copy; setting it
        # aside makes a published one look like that, and reseal puts it back.
        folder = Path.from_uri(os.environ["MARTS_URI"]) / str(UUID(sys.argv[3]))
        copy, aside = folder / CATALOG_COPY, folder / f"{CATALOG_COPY}.aside"
        mode = stat.S_IMODE(folder.stat().st_mode)
        folder.chmod(mode | stat.S_IWUSR)
        try:
            (copy if action == "unseal" else aside).rename(
                aside if action == "unseal" else copy
            )
        finally:
            folder.chmod(mode)
    elif action == "restore":
        assert os.geteuid() == 1001, "Restore must use the production worker uid"
        identity = subprocess.check_output(
            ["/usr/local/bin/age-keygen"], stderr=subprocess.DEVNULL
        )
        recipient = (
            subprocess.check_output(["/usr/local/bin/age-keygen", "-y"], input=identity)
            .decode()
            .strip()
        )
        os.environ.update(
            BACKUP_AGE_RECIPIENT=recipient,
            BACKUP_AGE_IDENTITY=identity.decode(),
            BACKUP_URI="file:///tmp/backups",
        )
        with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
            assert take_build_lock(connection, 0)
            run_id = records.start_run(
                connection,
                job="backup",
                trigger="manual",
                git_sha=os.environ["GIT_SHA"],
            )
            context = JobContext(
                connection=connection,
                run_id=run_id,
                project=project,
                git_sha=os.environ["GIT_SHA"],
                args={},
                secret_values=secret_values(project, os.environ),
            )
            backup.run(context)
            records.finish_run(connection, run_id, "passed", None)
            assert take_and_run(
                connection, project, os.environ["GIT_SHA"], restore_only=True
            )
    else:
        raise ValueError("Unknown fixture action")


if __name__ == "__main__":
    try:
        main()
    # The runner's stop handler raises a KeyboardInterrupt, and a job can raise
    # SystemExit; name those too, or the harness reports no reason.
    except BaseException as error:
        if isinstance(error, SystemExit) and error.code in (0, None):
            raise
        frames = "/".join(
            f"{frame.name}:{frame.lineno}"
            for frame in traceback.extract_tb(error.__traceback__)
        )
        print(f"fixture_failure: {type(error).__name__} {frames}", file=sys.stderr)
        # Keep a job's numeric exit code; a text code could carry a value.
        code = error.code if isinstance(error, SystemExit) else None
        raise SystemExit(code if isinstance(code, int) else 1) from None
