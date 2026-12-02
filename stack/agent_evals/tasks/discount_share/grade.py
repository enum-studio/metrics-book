import sys
from pathlib import Path

from metrics_book.agent_evals.grading import grade

grade("discount_share", Path(sys.argv[1]))
