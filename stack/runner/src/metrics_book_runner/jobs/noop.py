"""noop: the runner's own test job, which waits args["seconds"] and does nothing.

It holds the build lock while it waits, so a test or the bench can measure the
runner alone: two runs at once, the queue, what a run costs with no work in it.
Before the first publication, a zero-second deploy noop records the image's
first-observed time for schedule health without attempting an empty catalog.
"""

import time

from metrics_book_runner.context import JobContext


def run(context: JobContext) -> None:
    seconds = context.args.get("seconds", 0)
    if isinstance(seconds, bool) or not isinstance(seconds, int | float):
        raise ValueError(f"noop takes a number of seconds, not {seconds!r}")
    time.sleep(seconds)
