"""The CLI's lake and the runner's lake step make the same lake.

`lake_step` runs as a child without the CLI on its path, so it keeps its own
copy of the options set at creation and of the small-file threshold. A local
build (`mb marts build`, `dev_build.sh`) uses the CLI's copy. If they drift, a
local file count stops matching production's.
"""

from metrics_book import lake as cli_lake
from metrics_book_runner.warehouses import lake_step


def test_the_options_set_at_creation_match() -> None:
    assert tuple(lake_step.SET_AT_CREATION) == tuple(cli_lake.SET_AT_CREATION)


def test_the_small_file_threshold_matches() -> None:
    assert lake_step.SMALL_FILE_BYTES == cli_lake.SMALL_FILE_BYTES
