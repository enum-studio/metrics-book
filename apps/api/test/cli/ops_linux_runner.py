"""Own a native Linux jobs filesystem for a prepared DuckDB CLI fixture."""

import shutil
import signal
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from testkit.runner import runner


def interrupted(_signum: int, _frame: object) -> None:
    raise SystemExit(1)


def main() -> None:
    image, network, name, root = sys.argv[1:]
    source = Path(root)
    repository = Path(__file__).resolve().parents[4]
    with (
        TemporaryDirectory(prefix="mb-ops-linux-", dir=source.parent) as temporary,
        runner(
            image, Path(temporary), name=name, network=network, environment={}
        ) as worker,
    ):
        api = worker.project / "apps/api/test/cli"
        api.mkdir(parents=True)
        shutil.copyfile(
            Path(__file__).with_name("ops_jobs_fixture.py"), api / "ops_jobs_fixture.py"
        )
        tests = worker.project / "stack/runner/tests"
        support = repository / "stack/runner/tests"
        shutil.copytree(
            support / "jobs/fixtures/transform", tests / "jobs/fixtures/transform"
        )
        for filename in ("runner_support.py", "jobs/jobs_support.py"):
            shutil.copyfile(support / filename, tests / filename)
        project = worker.project / "fixture-project"
        project.mkdir()
        for filename in ("stack.yml", "secrets.yml"):
            shutil.copyfile(source / filename, project / filename)
        shutil.copytree(source / "semantic/apps", project / "semantic/apps")
        print("ready", flush=True)
        sys.stdin.read(1)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    main()
