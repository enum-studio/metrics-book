"""What the palette tests share: a valid stack.yml."""

STACK = """\
format: 4
name: acme
core: 0.1.0
warehouse:
  type: duckdb
  settings: {}
secrets:
  provider: sops
schedules: []
search:
  provider: openai
  model: text-embedding-3-large
checks:
  off: []
"""
