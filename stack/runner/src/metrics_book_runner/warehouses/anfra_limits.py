"""What each run anfra has open may take of its memory and its disk.

anfra keeps a run's file open for an hour after its last query, so a process has
the old runs beside the new one, and DuckDB gives every open file 80% of the
container unless told otherwise. Two runs of tables then took a 1,536 MiB process
past its limit, and anfra never starts its query worker again (docs/decisions/
anfra.md, "A sidecar that died"). So the manifest's path carries a share for each
run, and a scratch folder DuckDB writes to only when a query does not fit in it
(docs/decisions/serve_storage.md, "Memory and scratch disk").

The text depends on the run and on what `mb sizing` chose, and on nothing that
changes while a stack runs: DuckDB refuses a second open of one file with other
settings, and an idle one stays open in anfra.
"""

import os
import re

from metrics_book.sizing import (
    ANFRA_SCRATCH_MAX,
    DEFAULT_ANFRA_SCRATCH_MAX_BYTES,
    memory_mib,
)
from metrics_book_runner.disk_floor import byte_setting

MEMORY = "ANFRA_MEMORY"
PROCESSES = "ANFRA_PROCESSES"
# The link stack/secrets/anfra_render.sh makes in each anfra container, to that
# process's own folder on the anfra_scratch volume.
SCRATCH = "/tmp/anfra_scratch"
READ_ONLY = "?access_mode=read_only"
# anfra itself, and the answers its worker builds outside DuckDB's limit.
HELD_MIB = 512
# The run served now, the one before it, and one more published within the hour.
OPEN_RUNS = 3
LEAST_MIB = 128
LIMITS = re.compile(
    r"&memory_limit=[1-9][0-9]{0,6}MiB&temp_directory="
    + re.escape(SCRATCH)
    + r"/(?P<run>[A-Za-z0-9-]{1,64})&max_temp_directory_size=[0-9]{1,8}MiB"
)


def options(run: str) -> str:
    """What follows the file in the manifest's path. Outside a stack nothing gives
    anfra's size, and DuckDB keeps its own limits."""
    memory = os.environ.get(MEMORY)
    if not memory:
        return READ_ONLY
    share = max(LEAST_MIB, (memory_mib(memory, field=MEMORY) - HELD_MIB) // OPEN_RUNS)
    processes = max(1, byte_setting(PROCESSES, 1))
    scratch = (
        byte_setting(ANFRA_SCRATCH_MAX, DEFAULT_ANFRA_SCRATCH_MAX_BYTES) // processes
    )
    return (
        f"{READ_ONLY}&memory_limit={share}MiB&temp_directory={SCRATCH}/{run}"
        f"&max_temp_directory_size={scratch >> 20}MiB"
    )


def split(path: str) -> tuple[str, str | None]:
    """A manifest path's file, and the run its scratch folder names, or None when it
    has no limits. Raises ValueError when anything else follows the file."""
    file, mark, rest = path.partition("?")
    limits = (mark + rest).removeprefix(READ_ONLY)
    if not (mark + rest).startswith(READ_ONLY):
        raise ValueError("not opened read-only")
    if not limits:
        return file, None
    if (match := LIMITS.fullmatch(limits)) is None:
        raise ValueError("unexpected serving options")
    return file, match["run"]
