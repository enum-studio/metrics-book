"""Remote operational commands registered by their installed modules."""

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal

CHAIN_PENDING = Refusal(
    codes.OPS_CHAIN_PENDING,
    "job",
    "chain",
    "Only one chain request may be pending until its run finishes.",
    "Inspect the runner logs; wait for the pending chain to finish and retry.",
)
