"""What the feeds worker and the process that fetches a feed's pages say to each other.

The worker sends lines of JSON: the origin, the path and the token once, then for each
page an `after` and the seconds left. Each answer is one HEAD and the page's bytes.
"""

import struct
from dataclasses import dataclass, field
from typing import Final

# One page of an app's feed, decoded, and the longest one request may take.
FEED_PAGE_BYTES: Final = 5 * 1024 * 1024
FEED_SECONDS = 30.0

# The guard's reasons that a feed's page can end with, sent as their place here.
REASONS: Final = (
    "ok",
    "invalid",
    "address",
    "network",
    "timeout",
    "too_large",
    "redirect",
    "http",
)
# The reason, the HTTP status or 0 for none, and how many bytes follow.
HEAD: Final = struct.Struct(">BHI")


@dataclass(frozen=True)
class FeedPage:
    reason: str
    status: int | None
    # What the app sent. The reader checks it and nothing prints it.
    body: bytes = field(default=b"", repr=False)
