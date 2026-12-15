"""Which nodes dbt's selectors name, asked of dbt itself before a build.

Runs as a child under `python -I` with the project's dbt, as the step identity.
argv: the path of a request, {"argv": dbt's shared flags, "queries": {name:
selection flags}, "answer": the path to write}. One process parses the project
once, into the target folder the build then reuses, and answers each query with
`dbt ls`.

The answer is {"nodes": {name: [unique_id] or null}}: null when dbt could not
answer, with dbt's own output printed. The exit code stays 0 then, because the
build that follows runs on the same flags and reports the error as its own.
"""

import contextlib
import io
import json
import sys
from pathlib import Path

from dbt.cli.main import dbtRunner
from dbt.contracts.graph.manifest import Manifest


def ask(runner: dbtRunner, argv: list[str]) -> list[str] | None:
    """The unique ids `dbt ls` lists; it prints them too, which no log needs."""
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        answer = runner.invoke(argv)
    if not answer.success or not isinstance(answer.result, list):
        print(output.getvalue(), flush=True)
        if answer.exception is not None:
            print(answer.exception, flush=True)
        return None
    return sorted({json.loads(line)["unique_id"] for line in answer.result})


def main() -> None:
    request = json.loads(Path(sys.argv[1]).read_text())
    shared: list[str] = request["argv"]
    nodes: dict[str, list[str] | None] = dict.fromkeys(request["queries"])
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        parsed = dbtRunner().invoke(["parse", *shared])
    if parsed.success and isinstance(parsed.result, Manifest):
        runner = dbtRunner(manifest=parsed.result)
        for name, flags in request["queries"].items():
            nodes[name] = ask(
                runner,
                [
                    *("ls", *shared),
                    *("--output", "json", "--output-keys", "unique_id"),
                    *flags,
                ],
            )
    else:
        print(output.getvalue(), flush=True)
    Path(request["answer"]).write_text(json.dumps({"nodes": nodes}))


if __name__ == "__main__":
    main()
