"""What the project tests share: a valid stack.yml and a way to write a file."""

from pathlib import Path

STACK = """\
format: 1
name: acme
core: 0.1.0
warehouse:
  type: duckdb
  settings: {}
secrets:
  provider: sops
schedules:
  - job: chain
    cron: "0 * * * *"
    max_wait_seconds: 600
search:
  provider: openai
  model: text-embedding-3-large
checks:
  off: []
"""


def write(root: Path, name: str, text: str) -> Path:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path
