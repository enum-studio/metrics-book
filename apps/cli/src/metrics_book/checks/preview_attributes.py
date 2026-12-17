"""Refuse role-wide PNGs when dataset access can narrow for a principal."""

import argparse
import json
import re
from collections.abc import Iterator
from fnmatch import fnmatchcase
from pathlib import Path

from metrics_book.checks.cerbos import policy_layout_refusal
from metrics_book.checks.files import is_test_fixture
from metrics_book.checks.planning import holds_file, holds_link
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.project import APPS, STACK_FILE, ProjectError, parse_stack, parse_yaml

PRINCIPAL = r"\b(?:P|request|principal|runtime)\b"
ROLES = re.compile(
    r"\b(?:P|(?:request\s*\.\s*)?principal)\b"
    + r"""\s*(?:\.\s*roles\b|\[\s*["']roles["']\s*\])"""
)
ROLE_LIST = "__preview_role_list__"
TOKENS = re.compile(
    r""""(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[a-zA-Z_]\w*|&&|\|\||==|!=|>=|<=|\S"""
)
COMPARISONS = ("==", "!=", "<", ">", "<=", ">=", "!", "not", "?", ":")


def parts(tokens: list[str], separators: tuple[str, ...]) -> list[list[str]]:
    depth = 0
    result: list[list[str]] = [[]]
    for token in tokens:
        if token in (")", "]", "}"):
            depth -= 1
        if depth < 0:
            return []
        if depth == 0 and token in separators:
            result.append([])
        else:
            result[-1].append(token)
        if token in ("(", "[", "{"):
            depth += 1
    return result if depth == 0 else []


def unwrapped(tokens: list[str]) -> list[str]:
    while tokens[:1] == ["("] and tokens[-1:] == [")"] and parts(tokens[1:-1], ()):
        tokens = tokens[1:-1]
    return tokens


def positive_membership(tokens: list[str]) -> bool:
    tokens = unwrapped(tokens)
    if ROLE_LIST not in tokens:
        return True
    if "?" in tokens:
        return False
    clauses = parts(tokens, ("&&", "||"))
    if len(clauses) != 1:
        return bool(clauses) and all(positive_membership(clause) for clause in clauses)
    membership = parts(tokens, ("in",))
    if len(membership) == 2:
        left, right = membership
        return (
            bool(left)
            and ROLE_LIST not in left
            and len(parts(left, COMPARISONS)) == 1
            and unwrapped(right) == [ROLE_LIST]
        )
    # Exists preserves a positive predicate over a collection independent of roles.
    for index, token in enumerate(tokens):
        if token != "(" or tokens[-1] != ")":
            continue
        prefix = tokens[:index]
        arguments = parts(tokens[index + 1 : -1], (",",))
        if prefix[-2:] != [".", "exists"] or len(arguments) != 2:
            continue
        receiver, predicate = prefix[:-2], arguments[1]
        if receiver == [ROLE_LIST]:
            return ROLE_LIST not in predicate and not any(
                token in ("!", "!=", "not", "false", "?") for token in predicate
            )
        return (
            bool(receiver)
            and ROLE_LIST not in receiver
            and len(parts(receiver, COMPARISONS)) == 1
            and positive_membership(predicate)
        )
    return False


def safe_expression(expression: str) -> bool:
    if "//" in expression or re.search(
        r"(?i)\b(?:rb|br|r)(?=[\"'])|'''|\"\"\"", expression
    ):
        return False
    normalized = ROLES.sub(ROLE_LIST, expression)
    normalized = re.sub(r"\brequest\s*\.\s*resource\b", "R", normalized)
    return not re.search(PRINCIPAL, normalized) and positive_membership(
        TOKENS.findall(normalized)
    )


def project_of(path: Path) -> Path | None:
    for root in path.parents:
        if holds_file(root, STACK_FILE) or holds_link(root, STACK_FILE):
            relative = path.relative_to(root)
            if (
                relative == Path(STACK_FILE)
                or relative.parts[0] in {"access", "pages"}
                or relative.is_relative_to(APPS)
            ):
                return root
            return None
    return None


def expressions(value: object) -> Iterator[str]:
    if isinstance(value, dict):
        for key, child in value.items():
            if key == "expr" and isinstance(child, str):
                yield child
            elif key in {"none", "not"}:
                for expression in expressions(child):
                    yield f"!({expression})"
            else:
                yield from expressions(child)
    elif isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for child in value:
            yield from expressions(child)


def findings(root: Path) -> Iterator[dict[str, object]]:
    if (root / STACK_FILE).is_symlink():
        raise ProjectError("stack.yml is a symlink; read only project files")
    stack = parse_stack(
        (root / STACK_FILE).read_text(),
        allow_missing_search=(root / "access/anonymous.yml").exists(),
    )
    if not stack.report_previews or not (
        any((root / APPS).rglob("*.html")) or any((root / "pages").rglob("*.yml"))
    ):
        return
    refused = policy_layout_refusal(root / "access", [root / "access/policies"])
    if refused:
        raise ProjectError(refused)
    documents = [
        (path, parse_yaml(str(path), path.read_text()))
        for path in sorted((root / "access/policies").rglob("*"))
        if path.suffix in {".yaml", ".yml", ".json"}
        and "testdata" not in path.parts
        and not path.name.endswith(("_test.yaml", "_test.yml", "_test.json"))
    ]
    # Derived roles and exported variables can hide the principal read from the
    # dataset file. Trace their named imports before inspecting expressions.
    shared = {}
    for _path, document in documents:
        for kind in ("derivedRoles", "exportVariables", "exportConstants"):
            if kind in document:
                shared[kind, document[kind]["name"]] = document[kind]
    for path, document in documents:
        policy = document.get("resourcePolicy", {})
        principal = document.get("principalPolicy", {})
        personal = any(
            fnmatchcase("dataset", rule.get("resource", ""))
            for rule in principal.get("rules", [])
        )
        role = document.get("rolePolicy", {})
        role_rules = [
            rule
            for rule in role.get("rules", [])
            if fnmatchcase("dataset", rule.get("resource", ""))
        ]
        if policy.get("resource") != "dataset" and not personal and not role_rules:
            continue
        pending = [policy, {**role, "rules": role_rules}]
        visited = set()
        unsafe = personal
        reads_roles = uses_aliases = False
        while pending:
            current = pending.pop()
            for expression in expressions(current):
                reads_roles |= ROLES.search(expression) is not None
                uses_aliases |= bool(
                    re.search(r"\b(?:V|variables|C|constants)\b", expression)
                )
                if expression == "EFFECT_DENY" or not safe_expression(expression):
                    unsafe = True
            imports = {
                "derivedRoles": current.get("importDerivedRoles", []),
                "exportVariables": current.get("variables", {}).get("import", []),
                "exportConstants": current.get("constants", {}).get("import", []),
            }
            for kind, names in imports.items():
                for name in names:
                    key = kind, name
                    if key not in visited:
                        visited.add(key)
                        if key in shared:
                            pending.append(shared[key])
        # A role-dependent alias's use cannot be classified from its definition alone.
        unsafe |= reads_roles and uses_aliases
        if unsafe:
            yield {
                "file": str(path),
                "line": None,
                "what": (
                    "Role previews cannot represent principal-dependent dataset access."
                ),
                "code": codes.REPORT_PREVIEW_ATTRIBUTES,
                "field": "reports.previews",
                "value": path.relative_to(root).as_posix(),
                "rule": (
                    "Enabled previews require dataset policies "
                    "with only positive role membership, no principal attributes "
                    "and no deny rules."
                ),
                "suggestion": (
                    "Set reports: { previews: false } in stack.yml, "
                    "or use positive membership or roles lists and remove "
                    "principal attributes and deny rules from dataset policies."
                ),
            }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    paths = parser.parse_args().paths
    refused = False
    for root in dict.fromkeys(
        root for path in paths if (root := project_of(path.absolute()))
    ):
        try:
            for finding in findings(root):
                print(json.dumps(finding))
                refused = True
        except ProjectError as error:
            print(
                json.dumps(
                    {
                        "file": str(root / STACK_FILE),
                        "line": None,
                        "what": str(error),
                        "code": codes.PROJECT_UNUSABLE,
                        "field": "project",
                        "value": str(root),
                        "rule": str(error),
                        "suggestion": "Fix the project file named by the rule.",
                    }
                )
            )
            refused = True
    return int(refused)


register(
    Check(
        "preview_attributes",
        "access",
        words("{python} -m metrics_book.checks.preview_attributes {files}"),
        lambda path: not is_test_fixture(path) and project_of(path) is not None,
    )
)

if __name__ == "__main__":
    raise SystemExit(main())
