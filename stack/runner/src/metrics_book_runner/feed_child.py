"""Fetches one feed's pages in a process that holds the app's token and nothing else.

`identity.start_feed_child` starts it as a user of its own. The name lookup, TLS, HTTP
and gzip with an app nobody here wrote happen here. `feed_fetch.py` checks every answer
and kills it. An error ends the process without a word: its text can quote the app.
"""

import json
import sys
from typing import BinaryIO

from metrics_book_runner.feed_confine import confine
from metrics_book_runner.feed_page import HEAD, REASONS
from metrics_book_runner.protection import protect_feed_child
from metrics_book_runner.sync_sender import FeedReader


def serve(source: BinaryIO, out: BinaryIO) -> None:
    given = json.loads(source.readline())
    reader = FeedReader(given["origin"], given["path"], given["token"])
    while line := source.readline():
        asked = json.loads(line)
        page = reader.page(asked["after"], asked["seconds"])
        head = HEAD.pack(REASONS.index(page.reason), page.status or 0, len(page.body))
        out.write(head + page.body)
        out.flush()


if __name__ == "__main__":
    protect_feed_child()
    confine()
    serve(sys.stdin.buffer, sys.stdout.buffer)
