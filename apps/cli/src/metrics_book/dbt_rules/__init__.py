"""The rules `docs/standards/sql.md` holds a dbt project to that no dbt package checks.

`python -m metrics_book.dbt_rules [--catalog | --evaluator] PATH...` runs them
through the interpreter that runs `mb`, so a project with no uv has them too.
"""
