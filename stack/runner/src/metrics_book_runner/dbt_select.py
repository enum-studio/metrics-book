"""Which nodes dbt's selectors name, asked of dbt itself before a build.

Runs as a child under `python -I` with the project's dbt, as the step identity.
argv: the path of a request, {"argv": dbt's shared flags, "queries": {name:
selection flags}, "answer": the path to write, "state": null or what the
worker's baseline knows (baseline.state_request)}.

One process parses the project once, into the target folder the build then
reuses. With a state it writes the manifest a `state:` selector compares with, and
a second one where views are behind (views_manifest). It then answers each query
with `dbt ls` on the manifest it parsed.

dbt compares a node's own file and configuration. What it calls and reads is
compared here, by one rule: a node whose data was built from macros, parents or
sources other than the ones this run's manifest gives it, or under another name in
the warehouse, is left out of the state manifest, so dbt sees it as new. Each node
is judged against the manifest of the run that built it. dbt itself looks only at
macros the node calls now, and only for a change since one manifest, so it misses
an override that is gone again and one added by a run that was never published.

dbt does not record every macro a macro calls. One held in a variable, passed as an
argument or looked up by name is in no list, so each word of a project's or a
package's code that is a macro's name counts as a call. Code that puts a name
together while it runs may call any of their macros (Comparison.calls_any).

Two things change a node that names neither:

- A macro dbt builds every node with, such as create_table_as. One that a project
  or a package overrides differently than before changes every node. Those are in
  the answer, and the worker refuses instead of building everything.
- The columns a yml file declares, which code reads through `model` or `graph`.
  Such a node is compared on its own columns and its parents'.

The answer is {"nodes": {name: [unique_id] or null}, "hooks_changed": bool,
"overrides_changed": [unique_id of a macro]}: null when dbt could not answer, with
dbt's own output printed. The exit code stays 0 then, because the build that
follows runs on the same flags and reports the error as its own. The worker
imports this module too, so it imports dbt only where the child runs it.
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

from metrics_book.dbt_profile import ADAPTER_PACKAGES

if TYPE_CHECKING:
    from dbt.cli.main import dbtRunner

# var("x") and var.has_var("x"), in SQL, a macro or a config.
# A bare `var` too, held in a variable, and what can reach it by a name put
# together: `render`, `context` and dbt's `builtins`, which holds every function of
# the context. relation.render() only writes a table's name.
BY_NAME = (
    r"\bcontext\b|(?<![\w.])render\b|\bbuiltins\b(?!\s*\.\s*(?:ref|source|config)\b)"
)
VAR_CALL = re.compile(rf"\bvar\b|{BY_NAME}")
# dbt records a macro called only while it executes, as under `if execute`, in the
# manifest of a run that built the node and in no other, so the names in the code
# count beside the ones dbt recorded.
WORD = re.compile(r"\w+")
# A lookup that can find a macro by a name the code puts together: in dbt's
# context, or a dispatch of anything but one name in quotes.
LOOKUP = (
    BY_NAME + r"|\bdispatch\b(?!\s*\(\s*(?:macro_name\s*=\s*)?"
    r"(?P<quote>['\"])\w+(?P=quote)\s*[,)])"
)
# What dbt looks up by a name it makes from a node's configuration.
LOOKED_UP = re.compile(
    r"materialization_\w+|get_incremental_\w+_sql|snapshot_\w+_strategy"
)
# These only name a node's relation, which is compared itself.
NAMING = re.compile(r"generate_(?:alias|schema|database)_name")
# Code that can read declared columns or tags. `model` does not count where it gives
# only the node's identity, nor before a word no expression allows there, as in a
# comment that says what "the model gives". `config` counts where it reads the
# tags: dbt's own macros read the rest of it in every node.
COLUMNS_READ = re.compile(
    r"\bgraph\b"
    r"|\bconfig\b['\"\]\s]*(?:\.\s*(?:get|require|meta_get)\s*\(|\[)"
    r"[^()%}]*['\"]tags['\"]"
    r"|\bmodel\b(?!\s*\.\s*(?:unique_id|name|resource_type|package_name)\b"
    r"|\s+(?!(?:and|else|for|if|in|is|not|or|recursive)\b)\w)"
)
# Prose about a column. Every other field counts, the ones a later dbt adds too.
COLUMN_PROSE = frozenset({"description", "doc_blocks"})
# Beside the state manifest, where views_manifest goes when it holds more.
VIEWS_FOLDER = "views"
# Lints the project in mb check. No run builds it.
EVALUATOR_PACKAGE = "dbt_project_evaluator"
# How many views a refusal names before it names the selector for all of them.
NAMED_VIEWS = 10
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
        # The tags a yml file or the project gives a node, which code reads as
        # model.tags or config.get("tags"). No column is named so.
        + [["", sorted(str(tag) for tag in node.get("tags") or [])]]
        for section in ("nodes", "sources")
        for unique_id, node in manifest[section].items()
    }


def strings(value: object) -> list[str]:
    """Every string in a configuration, as dbt renders it: JSON would escape its
    quotes and line ends, which the patterns below read."""
    if isinstance(value, Mapping):
        return [
            text for pair in value.items() for item in pair for text in strings(item)
        ]
    if isinstance(value, list):
        return [text for item in value for text in strings(item)]
    return [value] if isinstance(value, str) else []


def names_in(code: Iterable[str], pattern: re.Pattern[str]) -> bool:
    return any(pattern.search(text) for text in code)


class Comparison:
    """One built manifest, in part, against the one dbt parsed for this run."""

    def __init__(self, built: Mapping[str, Any], parsed: Mapping[str, Any]) -> None:
        self.built, self.parsed = built, parsed
        self.columns = columns_of(parsed)
        self.named: dict[str, set[str]] = {}
        for unique_id in built["macros"].keys() | parsed["macros"].keys():
            name = unique_id.rsplit(".", 1)[-1]
            # A dispatch of mask calls default__mask or one for the adapter.
            for known in {name, name.partition("__")[2]} - {""}:
                self.named.setdefault(known, set()).add(unique_id)
        # dbt's own macros, then the rest by the name dbt would know each by.
        adapter = parsed["metadata"]["adapter_type"]
        own: set[str] = set()
        others: dict[str, str] = {}
        for unique_id in built["macros"].keys() | parsed["macros"].keys():
            package, _, name = unique_id.removeprefix("macro.").partition(".")
            name = name.removeprefix("default__").removeprefix(f"{adapter}__")
            # An adapter's too, where the run before built in another warehouse.
            if package in ADAPTER_PACKAGES:
                own.add(name)
            else:
                others[unique_id] = name
        self.others = frozenset(others)
        # Where the run before built in another warehouse, dbt's own macros for it are
        # other ones. A project's or a package's code that calls them has not changed.
        self.moved = not any(
            name.startswith(f"macro.dbt_{adapter}.") for name in built["macros"]
        )
        # A package's name holds its macros too: shop['mask_' ~ kind]. It counts
        # wherever it is not the start of shop.mask, nor in quotes or a path.
        packages = "|".join(
            sorted({re.escape(unique_id.split(".")[1]) for unique_id in others})
        )
        self.calls_any = re.compile(
            LOOKUP + rf"|(?<![\w.'\"])(?:{packages})\b"
            r"(?!\s*\.\s*(?!(?:get|items|values)\b)\w)"
            if packages
            else LOOKUP
        )
        self.mentions: dict[str, set[str]] = {}
        # What dbt can build any node with: a macro named as one of dbt's, and
        # every materialization and strategy.
        overriding = [
            unique_id
            for unique_id, name in others.items()
            if (name in own or LOOKED_UP.fullmatch(name)) and not NAMING.fullmatch(name)
        ]
        macros = self.reached(built, overriding)
        self.overrides = [sql for name, sql in macros.items() if name in others]
        self.overrides_changed = self.changed_between(
            macros, self.reached(parsed, overriding)
        )

    def mentioned(self, text: str) -> set[str]:
        """The macros a project's or a package's code may call: each one a word of
        it names, and all of theirs where it can put a name together."""
        if text not in self.mentions:
            found = set().union(
                *(self.named.get(word, ()) for word in set(WORD.findall(text)))
            )
            if self.calls_any.search(text):
                found |= self.others
            self.mentions[text] = found
        return self.mentions[text]

    def reached(
        self, manifest: Mapping[str, Any], names: Iterable[str]
    ) -> dict[str, str]:
        """The SQL of each of these macros the manifest has, and of every macro
        they may call."""
        found: dict[str, str] = {}
        pending = list(names)
        while pending:
            name = pending.pop()
            macro = manifest["macros"].get(name)
            if macro is not None and name not in found:
                found[name] = macro["macro_sql"]
                pending += depends_on(macro, "macros")
                if name in self.others:
                    pending += self.mentioned(macro["macro_sql"])
        return found

    def changed_between(
        self, before: Mapping[str, str], now: Mapping[str, str]
    ) -> list[str]:
        """The macros that differ, by what dbt can build any node with before and
        now, or that read a var when one changed."""

        def text(manifest: Mapping[str, Any], name: str) -> object:
            return manifest["macros"].get(name, {}).get("macro_sql")

        differ = {
            name
            for name in before.keys() | now.keys()
            if before.get(name) != now.get(name)
        }
        # A macro another one began to call has not changed itself.
        edited = {n for n in differ if text(self.built, n) != text(self.parsed, n)}
        read = (
            {name for name, sql in now.items() if VAR_CALL.search(sql)}
            if self.built["vars_changed"]
            else set()
        )
        changed = (edited or differ) | read
        return sorted(changed & self.others if self.moved else changed)

    def same(
        self,
        unique_id: str,
        node: Mapping[str, Any],
        now: Mapping[str, Any] | None,
        overrides: Iterable[str] = (),
    ) -> bool:
        """Whether the node calls and reads now what it was built from, and has the
        name it had. The overrides' code can read its columns as its own can."""
        if now is None or depends_on(node, "nodes") != depends_on(now, "nodes"):
            return False
        before, calls = depends_on(node, "macros"), depends_on(now, "macros")
        own = [
            node.get("raw_code") or "",
            *strings([node.get("unrendered_config"), node.get("test_metadata")]),
        ]
        names = (before | calls).union(*(self.mentioned(text) for text in own))
        macros = self.reached(self.built, names)
        now_macros = self.reached(self.parsed, names)
        code = [*own, *macros.values(), *overrides]
        if self.moved and unique_id.startswith("operation."):
            # A model of that run has another name in the warehouse. A hook has none.
            macros, now_macros = (
                {name: sql for name, sql in found.items() if name in self.others}
                for found in (macros, now_macros)
            )
        return (
            calls <= before
            and node.get("relation_name") == now.get("relation_name")
            and macros == now_macros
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
        places = strings(
            [
                [source.get("unrendered_database"), source.get("unrendered_schema")]
                for source in read
            ]
        )
        return names_in([*code, *places], VAR_CALL)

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
) -> tuple[dict[str, Any], bool, list[str]]:
    """The manifest dbt compares with, whether a hook changed, and the changed
    macros dbt can build any node with. Its macros are this run's, since the rule
    above has compared them node by node."""
    manifest = {**state["base"], "macros": parsed["macros"]}
    hooks_changed = False
    overrides_changed: set[str] = set()
    for built in state["halves"]:
        comparison = Comparison(built, parsed)
        hooks_changed = hooks_changed or not comparison.same_hooks()
        if built["nodes"] or built["views"]:
            overrides_changed |= set(comparison.overrides_changed)
        for unique_id, node in built["nodes"].items():
            section = section_of(unique_id)
            now = parsed.get(section, {}).get(unique_id)
            if comparison.same(unique_id, node, now, comparison.overrides):
                manifest[section][unique_id] = node
    return manifest, hooks_changed, sorted(overrides_changed)


def views_manifest(
    state: Mapping[str, Any], parsed: Mapping[str, Any], manifest: Mapping[str, Any]
) -> dict[str, Any]:
    """The state manifest with the views too whose data is behind but whose SQL is
    known, so dbt says of each only whether the view itself changed."""
    nodes = dict(manifest["nodes"])
    for built in state["halves"]:
        if built["views"]:
            comparison = Comparison(built, parsed)
            nodes |= {
                unique_id: node
                for unique_id, node in built["views"].items()
                if comparison.same(
                    unique_id,
                    node,
                    parsed["nodes"].get(unique_id),
                    comparison.overrides,
                )
            }
    return {**manifest, "nodes": nodes}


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


# What keeps a project's warn_error from failing a selection that names nothing, as
# flags and environment. dbt has one way out of each of its two settings, and
# refuses both at once.
QUIET: Mapping[str, tuple[tuple[str, ...], Mapping[str, str]]] = {
    "warn_error": ((), {"DBT_ENGINE_WARN_ERROR": "false"}),
    "warn_error_options": (("--warn-error-options", '{"error": []}'), {}),
    "neither": ((), {}),
}


def warnings_are_errors() -> str:
    """The setting that turns this project's warnings into errors."""
    from dbt.flags import get_flags

    flags = get_flags()  # type: ignore[no-untyped-call]
    if flags.WARN_ERROR:
        return "warn_error"
    options = flags.WARN_ERROR_OPTIONS
    return "warn_error_options" if options and options.error else "neither"


def main() -> None:
    from dbt.cli.main import dbtRunner
    from dbt.contracts.graph.manifest import Manifest

    request = json.loads(Path(sys.argv[1]).read_text())
    shared: list[str] = request["argv"]
    nodes: dict[str, list[str] | None] = dict.fromkeys(request["queries"])
    hooks_changed = False
    overrides_changed: list[str] = []
    quiet = "neither"
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        parsed = dbtRunner().invoke(["parse", *shared])
    if parsed.success and isinstance(parsed.result, Manifest):
        target = Path(shared[shared.index("--target-path") + 1])
        if request["state"] is not None:
            state = request["state"]
            now = json.loads((target / "manifest.json").read_text())
            manifest, hooks_changed, overrides_changed = state_manifest(state, now)
            folder = Path(state["folder"])
            folder.mkdir()
            (folder / "manifest.json").write_text(json.dumps(manifest))
            if any(built["views"] for built in state["halves"]):
                views = folder / VIEWS_FOLDER
                views.mkdir()
                (views / "manifest.json").write_text(
                    json.dumps(views_manifest(state, now, manifest))
                )
        runner = dbtRunner(manifest=parsed.result)
        quiet = warnings_are_errors()
        quiet_flags, quiet_environment = QUIET[quiet]
        os.environ.update(quiet_environment)
        for name, flags in request["queries"].items():
            nodes[name] = ask(
                runner,
                [
                    *("ls", *shared, *quiet_flags),
                    *("--output", "json", "--output-keys", "unique_id"),
                    *flags,
                ],
            )
    else:
        print(output.getvalue(), flush=True)
    Path(request["answer"]).write_text(
        json.dumps(
            {
                "nodes": nodes,
                "hooks_changed": hooks_changed,
                "overrides_changed": overrides_changed,
                "quiet": quiet,
            }
        )
    )


if __name__ == "__main__":
    main()
