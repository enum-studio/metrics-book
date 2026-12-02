import json

from typer.testing import CliRunner

from metrics_book.cli import app


def sync(*arguments: str) -> tuple[int, dict]:
    result = CliRunner().invoke(app, ["skills", "sync", *arguments, "--json"])
    return result.exit_code, json.loads(result.stdout)
