"""Measure named-store access under the image's real worker and child identities."""

import json
import os
import subprocess
import sys

from metrics_book_runner.identity import child_command, render_command

MAKE_STORES = """
import duckdb, os
os.umask(0o002)
with duckdb.connect('/data/build/preview-reader-probe.duckdb') as connection:
    connection.execute('create table sample as select i from range(5) t(i)')
    connection.execute(
        "copy sample to '/data/marts/preview-reader-probe.parquet' (format parquet)"
    )
"""
READ_STORES = """
import errno, json, os
from pathlib import Path
import duckdb
result = {'uid': os.getuid(), 'gid': os.getgid(), 'files': []}
for path in ['/data/build/preview-reader-probe.duckdb',
             '/data/marts/preview-reader-probe.parquet']:
    try:
        os.close(os.open(path, os.O_RDONLY))
    except PermissionError as error:
        result['files'].append(error.errno)
    else:
        if path.endswith('.duckdb'):
            with duckdb.connect(path, read_only=True) as connection:
                count = connection.execute('select count(*) from sample').fetchone()[0]
        else:
            with duckdb.connect() as connection:
                count = connection.execute(
                    'select count(*) from read_parquet(?)', [path]
                ).fetchone()[0]
        result['files'].append(count)
print(json.dumps(result))
"""


def main() -> None:
    environment = {"PATH": os.defpath, "HOME": "/tmp"}
    subprocess.run(
        child_command([sys.executable, "-I", "-c", MAKE_STORES]),
        env=environment,
        check=True,
    )
    observations = []
    for command in (
        child_command([sys.executable, "-I", "-c", READ_STORES]),
        child_command([sys.executable, "-I", "-c", READ_STORES], maintenance=True),
        render_command([sys.executable, "-I", "-c", READ_STORES]),
    ):
        observed = subprocess.run(
            command, env=environment, check=True, capture_output=True, text=True
        )
        observations.append(json.loads(observed.stdout))
    print(json.dumps(observations))


if __name__ == "__main__":
    main()
