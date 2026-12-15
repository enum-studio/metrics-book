"""Which nodes dbt's selectors name, asked of dbt itself before a build.

Runs as a child under `python -I` with the project's dbt, as the step identity.
argv: the path of a request, {"argv": dbt's shared flags, "queries": {name:
selection flags}, "answer": the path to write, "state": null or what the
worker's baseline knows (baseline.state_request)}.

One process parses the project once, into the target folder the build then
reuses. With a state it writes the manifest a `state:` selector compares with,
and then answers each query with `dbt ls` on the manifest it parsed.

dbt compares a node's own file and configuration. What it calls and reads is
compared here, by one rule: a node whose data was built from macros, parents or
sources other than the ones this run's manifest gives it is left out of the
state manifest, so dbt sees it as new. Each node is judged against the manifest
of the run that built it. dbt itself looks only at macros the node calls now,
and only for a change since one manifest, so it misses an override that is gone
again and one added by a run that was never published.

The answer is {"nodes": {name: [unique_id] or null}, "hooks_changed": bool}:
null when dbt could not answer, with dbt's own output printed. The exit code
stays 0 then, because the build that follows runs on the same flags and reports
the error as its own. The worker imports this module too, so it imports dbt
only where the child runs it.
"""

import contextlib
import io
import json
import os
import re
import sys
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from dbt.cli.main import dbtRunner

# var("x") and var.has_var("x"), in SQL, a macro or a config.
VAR_CALL = re.compile(r"\bvar\s*[(.]")
# A name something calls. dbt records a macro called only while it executes,
# as under `if execute`, in the manifest of a run that built the node and in no
# other, so the names in the code count beside the ones dbt recorded.
CALL = re.compile(r"\b(\w+)\s*\(")
SOURCE_FIELDS = ("database", "schema", "identifier", "quoting", "external")


def depends_on(node: Mapping[str, Any], kind: str) -> set[str]:
    return set((node.get("depends_on") or {}).get(kind) or [])


def hooks_of(manifest: Mapping[str, Any]) -> dict[str, Any]:
    """The on-run-start hooks of the project and its packages."""
    return {
        unique_id: node
        for unique_id, node in manifest["nodes"].items()
        if unique_id.startswith("operation.") and "-on-run-start-" in unique_id
    }


def reached(manifest: Mapping[str, Any], names: Iterable[str]) -> dict[str, str]:
    """The SQL of each of these macros the manifest has, and of every macro
    they call."""
    found: dict[str, str] = {}
    pending = list(names)
    while pending:
        name = pending.pop()
        macro = manifest["macros"].get(name)
        if macro is not None and name not in found:
            found[name] = macro["macro_sql"]
            pending += depends_on(macro, "macros")
    return found


class Comparison:
    """One built manifest, in part, against the one dbt parsed for this run."""

    def __init__(self, built: Mapping[str, Any], parsed: Mapping[str, Any]) -> None:
        self.built, self.parsed = built, parsed
        self.named: dict[str, set[str]] = {}
        for unique_id in built["macros"].keys() | parsed["macros"].keys():
            self.named.setdefault(unique_id.rsplit(".", 1)[-1], set()).add(unique_id)

    def same(self, node: Mapping[str, Any], now: Mapping[str, Any] | None) -> bool:
        """Whether the node calls and reads now what it was built from."""
        if now is None or depends_on(node, "nodes") != depends_on(now, "nodes"):
            return False
        before, calls = depends_on(node, "macros"), depends_on(now, "macros")
        names = before | calls
        for name in CALL.findall(node.get("raw_code") or ""):
            names |= self.named.get(name, set())
        macros = reached(self.built, names)
        return (
            calls <= before
            and macros == reached(self.parsed, names)
            and self.same_sources(node)
            and not (self.built["vars_changed"] and self.reads_var(node, macros))
        )

    def sources(self, node: Mapping[str, Any]) -> list[str]:
        return sorted(n for n in depends_on(node, "nodes") if n.startswith("source."))

    def same_sources(self, node: Mapping[str, Any]) -> bool:
        before, now = self.built["sources"], self.parsed["sources"]
        return all(
            unique_id in before
            and unique_id in now
            and all(
                before[unique_id].get(name) == now[unique_id].get(name)
                for name in SOURCE_FIELDS
            )
            for unique_id in self.sources(node)
        )

    def reads_var(self, node: Mapping[str, Any], macros: Mapping[str, str]) -> bool:
        """Whether a changed var can change what the node builds: its code, its
        configuration, a macro it calls or the source it reads names var()."""
        read = [self.built["sources"][name] for name in self.sources(node)]
        texts = [
            node.get("raw_code") or "",
            json.dumps([node.get("unrendered_config"), node.get("test_metadata")]),
            json.dumps(
                [
                    [source.get("unrendered_database"), source.get("unrendered_schema")]
                    for source in read
                ]
            ),
            *macros.values(),
        ]
        return any(VAR_CALL.search(text) for text in texts)

    def same_hooks(self) -> bool:
        """An on-run-start hook can change what any model returns, and dbt
        compares none."""
        before, now = self.built["hooks"], hooks_of(self.parsed)
        return before.keys() == now.keys() and all(
            hook.get("raw_code") == now[unique_id].get("raw_code")
            and self.same(hook, now[unique_id])
            for unique_id, hook in before.items()
        )


def section_of(unique_id: str) -> str:
    """The manifest section that holds a node dbt build runs."""
    kind = unique_id.split(".", 1)[0]
    return {"unit_test": "unit_tests", "function": "functions"}.get(kind, "nodes")


def state_manifest(
    state: Mapping[str, Any], parsed: Mapping[str, Any]
) -> tuple[dict[str, Any], bool]:
    """The manifest dbt compares with, and whether a hook changed. Its macros
    are this run's, since the rule above has compared them node by node."""
    manifest = {**state["base"], "macros": parsed["macros"]}
    hooks_changed = False
    for built in state["halves"]:
        comparison = Comparison(built, parsed)
        hooks_changed = hooks_changed or not comparison.same_hooks()
        for unique_id, node in built["nodes"].items():
            section = section_of(unique_id)
            if comparison.same(node, parsed.get(section, {}).get(unique_id)):
                manifest[section][unique_id] = node
    return manifest, hooks_changed


def ask(runner: "dbtRunner", argv: list[str]) -> list[str] | None:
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


def warnings_stay_warnings() -> list[str]:
    """The flags that keep a project's warn_error from failing a selection that
    names nothing. dbt has one way out of each of its two settings, and refuses
    both at once."""
    from dbt.flags import get_flags

    if get_flags().WARN_ERROR:  # type: ignore[no-untyped-call]
        os.environ["DBT_ENGINE_WARN_ERROR"] = "false"
        return []
    return ["--warn-error-options", '{"error": []}']


def main() -> None:
    from dbt.cli.main import dbtRunner
    from dbt.contracts.graph.manifest import Manifest

    request = json.loads(Path(sys.argv[1]).read_text())
    shared: list[str] = request["argv"]
    nodes: dict[str, list[str] | None] = dict.fromkeys(request["queries"])
    hooks_changed = False
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        parsed = dbtRunner().invoke(["parse", *shared])
    if parsed.success and isinstance(parsed.result, Manifest):
        target = Path(shared[shared.index("--target-path") + 1])
        if request["state"] is not None:
            manifest, hooks_changed = state_manifest(
                request["state"], json.loads((target / "manifest.json").read_text())
            )
            folder = Path(request["state"]["folder"])
            folder.mkdir()
            (folder / "manifest.json").write_text(json.dumps(manifest))
        runner = dbtRunner(manifest=parsed.result)
        quiet = warnings_stay_warnings()
        for name, flags in request["queries"].items():
            nodes[name] = ask(
                runner,
                [
                    *("ls", *shared, *quiet),
                    *("--output", "json", "--output-keys", "unique_id"),
                    *flags,
                ],
            )
    else:
        print(output.getvalue(), flush=True)
    Path(request["answer"]).write_text(
        json.dumps({"nodes": nodes, "hooks_changed": hooks_changed})
    )


if __name__ == "__main__":
    main()
