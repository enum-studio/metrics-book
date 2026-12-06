"""Write the plan wall's deny list into the CLI from the one list that owns it.

`READS_BEYOND_ARGUMENTS` and its name forms live in
`apps/api/src/semantic/masked-plan.ts`, where the API refuses them in every
compiled plan. `mb check` refuses the same names in a model field's raw `@sql`
(`semantic_rules/raw_sql.py`), so the list is copied here, never typed twice:
this script reads the TypeScript and writes
`src/metrics_book/semantic_rules/plan_wall.py`. A test fails when the two
differ (`tests/semantic_rules/plan_wall_security_test.py`).

    uv run python apps/cli/scripts/sync_plan_wall.py          # rewrite the module
    uv run python apps/cli/scripts/sync_plan_wall.py --check  # exit 1 on drift
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "apps/api/src/semantic/masked-plan.ts"
OUTPUT = ROOT / "apps/cli/src/metrics_book/semantic_rules/plan_wall.py"
SET = re.compile(
    r"export const READS_BEYOND_ARGUMENTS: ReadonlySet<string> = new Set\(\[(.*?)\]\);",
    re.S,
)
FORMS = re.compile(
    r"const READS_BEYOND_ARGUMENTS_FORMS =\s*/(.*?)/;\n",
    re.S,
)
HEADER = '''"""The plan wall's deny list, generated: do not edit by hand.

Copied from `READS_BEYOND_ARGUMENTS` and `READS_BEYOND_ARGUMENTS_FORMS` in
`apps/api/src/semantic/masked-plan.ts` by `apps/cli/scripts/sync_plan_wall.py`.
`plan_wall_security_test.py` fails when this module and the TypeScript differ.
"""

import re

'''


def read_source(path: Path = SOURCE) -> tuple[list[str], str]:
    """The names on READS_BEYOND_ARGUMENTS in file order, and the source of its
    name-form regular expression."""
    text = path.read_text()
    names_match, forms_match = SET.search(text), FORMS.search(text)
    if names_match is None or forms_match is None:
        raise SystemExit(f"{path}: READS_BEYOND_ARGUMENTS not found")
    without_comments = re.sub(r"//[^\n]*", "", names_match[1])
    names = re.findall(r'"([^"]+)"', without_comments)
    if len(set(names)) != len(names):
        raise SystemExit(f"{path}: READS_BEYOND_ARGUMENTS names a function twice")
    return names, forms_match[1]


def render(names: list[str], forms: str) -> str:
    lines = [HEADER, "READS_BEYOND_ARGUMENTS = frozenset(\n    {\n"]
    lines.extend(f'        "{name}",\n' for name in names)
    lines.append("    }\n)\n")
    if '"' in forms or "\n" in forms:
        raise SystemExit("READS_BEYOND_ARGUMENTS_FORMS holds a quote or a newline")
    lines.append(f'READS_BEYOND_ARGUMENTS_FORMS = re.compile(\n    r"{forms}"\n)\n')
    return "".join(lines)


def main(argv: list[str]) -> int:
    names, forms = read_source()
    rendered = render(names, forms)
    if "--check" in argv:
        if OUTPUT.read_text() == rendered:
            return 0
        print(
            f"{OUTPUT.relative_to(ROOT)} differs from {SOURCE.relative_to(ROOT)}: "
            "run uv run python apps/cli/scripts/sync_plan_wall.py",
            file=sys.stderr,
        )
        return 1
    OUTPUT.write_text(rendered)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
