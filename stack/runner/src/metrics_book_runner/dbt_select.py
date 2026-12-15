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
sources other than the ones this run's manifest gives it, or under another name in
the warehouse, is left out of the state manifest, so dbt sees it as new. Each node
is judged against the manifest of the run that built it. dbt itself looks only at
macros the node calls now, and only for a change since one manifest, so it misses
an override that is gone again and one added by a run that was never published.

Two things change a node that names neither:

- A macro dbt builds every node with, such as create_table_as. One that a project
  or a package overrides differently than before leaves out every node.
- The columns a yml file declares, which code reads through `model` or `graph`.
  Such a node is compared on its own columns and its parents'.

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
# What dbt looks up by a name it makes from a node's configuration.
LOOKED_UP = re.compile(
    r"materialization_\w+|get_incremental_\w+_sql|snapshot_\w+_strategy"
)
# These only name a node's relation, which is compared itself.
NAMING = re.compile(r"generate_(?:alias|schema|database)_name")
# Code that can read declared columns. `model` does not count where it gives only
# the node's identity, nor before a word no expression allows there, as in a
# comment that says what "the model gives".
COLUMNS_READ = re.compile(
    r"\bgraph\b|\bmodel\b(?!\s*\.\s*(?:unique_id|name|resource_type|package_name)\b"
    r"|\s+(?!(?:and|else|for|if|in|is|not|or|recursive)\b)\w)"
)
# Prose about a column. Every other field counts, the ones a later dbt adds too.
COLUMN_PROSE = frozenset({"description", "doc_blocks"})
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


def columns_of(manifest: Mapping[str, Any]) -> dict[str, list[Any]]:
    """The columns each node and source declares, in their order, since a macro can
    give a table the same one."""
    return {
        unique_id: [
            [name, {k: v for k, v in column.items() if k not in COLUMN_PROSE}]
            for name, column in (node.get("columns") or {}).items()
        ]
        for section in ("nodes", "sources")
        for unique_id, node in manifest[section].items()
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


def names_in(code: Iterable[str], pattern: re.Pattern[str]) -> bool:
    return any(pattern.search(text) for text in code)


class Comparison:
    """One built manifest, in part, against the one dbt parsed for this run."""

    def __init__(self, built: Mapping[str, Any], parsed: Mapping[str, Any]) -> None:
        self.built, self.parsed = built, parsed
        self.columns = columns_of(parsed)
        self.named: dict[str, set[str]] = {}
        for unique_id in built["macros"].keys() | parsed["macros"].keys():
            self.named.setdefault(unique_id.rsplit(".", 1)[-1], set()).add(unique_id)
        # dbt's own macros, then the rest by the name dbt would know each by.
        adapter = parsed["metadata"]["adapter_type"]
        own: set[str] = set()
        others: dict[str, str] = {}
        for unique_id in built["macros"].keys() | parsed["macros"].keys():
            package, _, name = unique_id.removeprefix("macro.").partition(".")
            name = name.removeprefix("default__").removeprefix(f"{adapter}__")
            if package in ("dbt", f"dbt_{adapter}"):
                own.add(name)
            else:
                others[unique_id] = name
        # What dbt can build any node with: a macro named as one of dbt's, and
        # every materialization and strategy.
        overriding = [
            unique_id
            for unique_id, name in others.items()
            if (name in own or LOOKED_UP.fullmatch(name)) and not NAMING.fullmatch(name)
        ]
        macros = reached(built, overriding)
        self.same_overrides = macros == reached(parsed, overriding)
        self.overrides = [sql for name, sql in macros.items() if name in others]

    def same_build(
        self, unique_id: str, node: Mapping[str, Any], now: Mapping[str, Any] | None
    ) -> bool:
        """Whether dbt would build the node now as it was built."""
        return self.same_overrides and self.same(unique_id, node, now, self.overrides)

    def same(
        self,
        unique_id: str,
        node: Mapping[str, Any],
        now: Mapping[str, Any] | None,
        overrides: Iterable[str] = (),
    ) -> bool:
        """Whether the node calls and reads now what it was built from, and has the
        name it had. The overrides are read with the node's own code."""
        if now is None or depends_on(node, "nodes") != depends_on(now, "nodes"):
            return False
        before, calls = depends_on(node, "macros"), depends_on(now, "macros")
        names = before | calls
        for name in CALL.findall(node.get("raw_code") or ""):
            names |= self.named.get(name, set())
        macros = reached(self.built, names)
        code = [
            node.get("raw_code") or "",
            json.dumps([node.get("unrendered_config"), node.get("test_metadata")]),
            *macros.values(),
            *overrides,
        ]
        return (
            calls <= before
            and node.get("relation_name") == now.get("relation_name")
            and macros == reached(self.parsed, names)
            and self.same_sources(node)
            and (self.same_columns(unique_id, node) or not names_in(code, COLUMNS_READ))
            and not (self.built["vars_changed"] and self.reads_var(node, code))
        )

    def same_columns(self, unique_id: str, node: Mapping[str, Any]) -> bool:
        return all(
            self.built["columns"].get(name) == self.columns.get(name)
            for name in (unique_id, *depends_on(node, "nodes"))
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

    def reads_var(self, node: Mapping[str, Any], code: list[str]) -> bool:
        """Whether a changed var can change what the node builds: its code, its
        configuration, a macro it calls or the source it reads names var()."""
        read = [self.built["sources"][name] for name in self.sources(node)]
        places = json.dumps(
            [
                [source.get("unrendered_database"), source.get("unrendered_schema")]
                for source in read
            ]
        )
        return names_in([*code, places], VAR_CALL)

    def same_hooks(self) -> bool:
        """An on-run-start hook can change what any model returns, and dbt
        compares none."""
        before, now = self.built["hooks"], hooks_of(self.parsed)
        return before.keys() == now.keys() and all(
            hook.get("raw_code") == now[unique_id].get("raw_code")
            and self.same(unique_id, hook, now[unique_id])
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
            now = parsed.get(section, {}).get(unique_id)
            if comparison.same_build(unique_id, node, now):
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
