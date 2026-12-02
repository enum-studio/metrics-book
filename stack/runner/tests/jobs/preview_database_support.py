"""A preview consumer borrows the API server and owns only a migrated clone."""

import hashlib
import json
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from testkit.postgres import Database


@contextmanager
def preview_database(
    root: Path, folder: Path, environment: dict[str, str]
) -> Iterator[Database]:
    metadata = folder / "database.json"
    metadata.unlink(missing_ok=True)
    run_id = hashlib.sha256(str(folder).encode()).hexdigest()[:32]
    worker = environment.get("PYTEST_XDIST_WORKER", "main")
    # Keep the clone's advisory lease alive until the Python consumer finishes.
    child = subprocess.Popen(
        [
            str(root / "apps/api/node_modules/.bin/tsx"),
            "--input-type=module",
            "--eval",
            "import {writeFileSync,renameSync} from 'node:fs'; "
            "import {createInterface} from 'node:readline'; "
            "import {startDatabase,createHarnessDatabase,postgresContainerId} "
            "from './apps/api/test/database.ts'; "
            "startDatabase(); "
            "const database = await createHarnessDatabase("
            "process.argv[2], process.argv[3], 'preview'); "
            "try { const url = new URL(database.url('migrator')); "
            "writeFileSync(process.argv[1]+'.tmp', "
            "JSON.stringify({port:Number(url.port),"
            "name:postgresContainerId(),database:url.pathname.slice(1)})); "
            "renameSync(process.argv[1]+'.tmp',process.argv[1]); "
            "for await (const line of createInterface({input:process.stdin})) break; "
            "} finally { await database.close(); }",
            str(metadata),
            run_id,
            worker,
        ],
        cwd=root,
        env=environment,
        stdin=subprocess.PIPE,
    )
    failure: BaseException | None = None
    try:
        deadline = time.monotonic() + 180
        while not metadata.exists():
            assert child.poll() is None, "Preview database setup failed"
            assert time.monotonic() < deadline, "Preview database setup timed out"
            time.sleep(0.1)
        value = json.loads(metadata.read_text())
        yield Database(value["name"], value["port"], dbname=value["database"])
    except BaseException as error:
        failure = error
        raise
    finally:
        try:
            assert child.stdin is not None
            child.stdin.close()
            try:
                result = child.wait(timeout=60)
            except subprocess.TimeoutExpired:
                child.terminate()
                child.wait(timeout=30)
                raise
            assert result == 0, "Preview database cleanup failed"
        except BaseException as cleanup_error:
            if failure is None:
                raise
            failure.add_note(f"Preview database cleanup failed: {cleanup_error}")
        finally:
            metadata.unlink(missing_ok=True)
