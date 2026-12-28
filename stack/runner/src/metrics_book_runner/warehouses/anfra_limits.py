"""What each run anfra has open may take of its memory and its disk.

anfra keeps a run's file open for over an hour after its last query, so a process has
the old runs beside the new one, and DuckDB gives every open file 80% of the
container unless told otherwise. Two runs of tables then took a 1,536 MiB process
past its limit, and anfra never starts its query worker again (docs/decisions/
anfra.md, "A sidecar that died"). So the manifest's path carries a share for each
run, and a scratch folder DuckDB writes to only when a query does not fit in it
(docs/decisions/serve_storage.md, "Memory and scratch disk").

serve_init works the limits out, because it runs before every anfra and with
anfra's own size. The jobs worker copies them from the manifest it replaces, so
the two cannot differ. They depend on what `mb sizing` chose and on nothing that
changes while a stack runs: DuckDB refuses a second open of one file with other
settings, and an idle one stays open in anfra.
"""

import json
import logging
import os
import re

from metrics_book import duckdb_open
from metrics_book.output import codes
from metrics_book.sizing import (
    ANFRA_SCRATCH_MAX,
    DEFAULT_ANFRA_SCRATCH_MAX_BYTES,
    SizingError,
    memory_mib,
)
from metrics_book_runner.disk_floor import ByteSettingError, byte_setting
from metrics_book_runner.warehouses import ServingRefusalError

logger = logging.getLogger(__name__)
MEMORY = "ANFRA_MEMORY"
PROCESSES = "ANFRA_PROCESSES"
# The link stack/secrets/anfra_render.sh makes in each anfra container, to that
# process's own folder on the anfra_scratch volume.
SCRATCH = "/tmp/anfra_scratch"
READ_ONLY = "?access_mode=read_only"
# How anfra opens every run's file: read-only, with this project's options.
OPENED = READ_ONLY + "".join(
    f"&{name}={value}" for name, value in duckdb_open.RIGHT_ANSWERS.items()
)
# Every opening a core has written into a manifest, longest first. An upgraded or
# running stack still has the last one, so a form stays here when OPENED changes.
OPENINGS = sorted(
    {
        OPENED,
        READ_ONLY,
        f"{READ_ONLY}&disabled_optimizers=statistics_propagation",
    },
    key=len,
    reverse=True,
)
# After a run's id in its views' scratch folder. anfra can have a run's views and
# its tables open at once, and DuckDB names spill files alike in every database of
# a process: two that spill into one folder crash it.
VIEWS = ".views"
# anfra itself, and the answers its worker builds outside DuckDB's limit.
HELD_MIB = 512
# The run served now, the one before it, and one more published in that time.
OPEN_RUNS = 3
LEAST_MIB = 128
# The most the pattern below reads back: 9.5 TiB of memory and 95 TiB of disk.
MOST_MIB = 9_999_999
MOST_SCRATCH_MIB = 99_999_999
LIMITS = re.compile(
    r"&memory_limit=(?P<memory>[1-9][0-9]{0,6})MiB&temp_directory="
    + re.escape(SCRATCH)
    + r"/(?P<folder>\.unpublished|[A-Za-z0-9-]{1,64}(?:\.views)?)"
    r"&max_temp_directory_size=(?P<scratch>[0-9]{1,8})MiB"
)


def options(folder: str, current: str | None) -> str:
    """What follows the file in the manifest's path: this host's limits in
    serve_init, and elsewhere those of the path it replaces. Outside a stack
    neither exists, and DuckDB keeps its own. In one, that takes a lost manifest:
    the log says so, and the next serve_init writes limits again."""
    if memory := os.environ.get(MEMORY):
        return limited(folder, *sized(memory))
    if current is None:
        logger.warning("serving_limits_missing run=%s", folder.removesuffix(VIEWS))
        return OPENED
    _, mark, rest = current.partition("?")
    found = LIMITS.fullmatch(after_opening(mark + rest))
    if found is None:
        return OPENED
    return limited(folder, int(found["memory"]), int(found["scratch"]))


def limited(folder: str, memory: int, scratch: int) -> str:
    return (
        f"{OPENED}&memory_limit={memory}MiB&temp_directory={SCRATCH}/{folder}"
        f"&max_temp_directory_size={scratch}MiB"
    )


def sized(memory: str) -> tuple[int, int]:
    """One open run's MiB of memory and of scratch disk."""
    try:
        share = (memory_mib(memory, field=MEMORY) - HELD_MIB) // OPEN_RUNS
        processes = max(1, byte_setting(PROCESSES, 1))
        allowed = byte_setting(ANFRA_SCRATCH_MAX, DEFAULT_ANFRA_SCRATCH_MAX_BYTES)
    except (SizingError, ByteSettingError) as error:
        raise ServingRefusalError(
            json.dumps(
                {
                    "code": codes.SERVING_LIMITS_INVALID,
                    "field": "stack env",
                    "value": str(error),
                    "rule": f"{MEMORY}, from MB_ANFRA_MEMORY, is a whole number of "
                    f"MiB or GiB, and {ANFRA_SCRATCH_MAX} a whole number of bytes",
                    "suggestion": "Write MB_ANFRA_MEMORY=2048m, or "
                    f"{ANFRA_SCRATCH_MAX}={DEFAULT_ANFRA_SCRATCH_MAX_BYTES}, in the "
                    "stack env and start the stack again.",
                }
            )
        ) from error
    return (
        min(max(LEAST_MIB, share), MOST_MIB),
        min((allowed // processes) >> 20, MOST_SCRATCH_MIB),
    )


def after_opening(options: str) -> str:
    """What follows the opening, in any of the forms a core has written."""
    for opening in OPENINGS:
        if options.startswith(opening):
            return options.removeprefix(opening)
    raise ValueError("not opened read-only")


def split(path: str) -> tuple[str, str | None]:
    """A manifest path's file, and its scratch folder's name, or None when it has no
    limits. Raises ValueError when anything else follows the file."""
    file, mark, rest = path.partition("?")
    limits = after_opening(mark + rest)
    if not limits:
        return file, None
    if (match := LIMITS.fullmatch(limits)) is None:
        raise ValueError("unexpected serving options")
    return file, match["folder"]
