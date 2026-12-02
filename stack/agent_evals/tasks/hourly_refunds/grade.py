import sys
from pathlib import Path

from metrics_book.agent_evals.grading import grade

grade("hourly_refunds", Path(sys.argv[1]))
