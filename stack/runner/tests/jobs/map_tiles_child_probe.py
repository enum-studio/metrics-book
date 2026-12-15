"""The real child, reading a build from a folder instead of from the network.

The tests start it in place of `map_tiles/child.py`: the same code in the same
kind of process, with the host's answers made here."""

import os
import sys
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import httpx

# python -I leaves the script's own folder out.
sys.path.insert(0, str(Path(__file__).parent))

from map_tiles_support import OCEAN, Answer, Host

from metrics_book_runner.map_tiles import archive, child


def die(answer: Answer) -> Answer:
    if OCEAN in answer.body:
        os.kill(os.getpid(), 9)
    return answer


CHANGES: dict[str, Callable[[Answer], Answer]] = {
    "": lambda answer: answer,
    "cut-off": lambda answer: (
        replace(answer, body=answer.body[:-1]) if OCEAN in answer.body else answer
    ),
    "dies": die,
}


def main(folder: Path, day: str) -> None:
    host = Host((folder / "build").read_bytes(), day)
    change = CHANGES[(folder / "change").read_text()]

    def answer(made: Answer) -> Answer:
        with (folder / "asked").open("a") as log:
            log.write(f"{host.asked[-1]}\n")
        return change(made)

    host.change = answer
    client = archive.open_client
    archive.open_client = lambda: client(httpx.MockTransport(host))
    child.main()


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2])
