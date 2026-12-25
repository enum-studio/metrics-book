import json
import re
import shutil
from datetime import date
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
COMPONENT = Path("apps/site/src/lib/stack.ts")
DOCS = Path("apps/docs/src/content/docs")
DECISIONS = Path("docs/decisions/warehouses.md")
# What the site says of each warehouse until a recorded run proves it.
UNPROVEN = {
    "bigquery": "Planned as a place to build. DuckDB serves.",
    "snowflake": "Planned as a place to build. DuckDB serves. It does not work yet.",
}


def require_evidence(root: Path, name: str) -> None:
    section = f"## Real account run: {name}"
    match = re.search(
        rf"^{re.escape(section)}\n(.*?)(?=^## |\Z)",
        (root / DECISIONS).read_text(),
        re.M | re.S,
    )
    assert match, f"Missing {section} in {DECISIONS}"
    body = match[1]
    dated = re.search(r"^Date: (\d{4}-\d{2}-\d{2})$", body, re.M)
    assert dated, f"{section} needs Date: YYYY-MM-DD"
    date.fromisoformat(dated[1])
    assert re.search(r"^Commit: [0-9a-f]{7,40}$", body, re.M), (
        f"{section} needs Commit: <git sha>"
    )
    result = re.search(r"^```json\n(.*?)\n```$", body, re.M | re.S)
    assert result, f"{section} needs the run's JSON result"
    document = json.loads(result[1])
    assert isinstance(document, dict) and document.get("result") == "passed", (
        f"{section} needs a passed JSON result"
    )


def check_status(root: Path) -> None:
    source = (root / COMPONENT).read_text()
    for name in ("bigquery", "snowflake"):
        entry = re.search(rf'\{{\s*type: "{name}".*?\}}', source, re.S)
        assert entry, f"Missing warehouse entry: {name}"
        if re.search(r"built:\s*true\b", entry[0]):
            require_evidence(root, name)
        else:
            assert re.search(r"built:\s*false\b", entry[0])
            # The formatter may wrap the value onto the next line.
            assert re.search(rf'status:\s*"{re.escape(UNPROVEN[name])}"', entry[0])
    for page in sorted((root / DOCS).rglob("*")):
        if page.suffix not in {".md", ".mdx"}:
            continue
        headings: dict[int, str] = {}
        for paragraph in re.split(r"\n\s*\n", page.read_text()):
            heading = re.match(r"^(#{1,6}) (.*)", paragraph)
            if heading:
                level = len(heading[1])
                headings = {
                    depth: title for depth, title in headings.items() if depth < level
                }
                headings[level] = heading[2].lower()
            for sentence in re.split(r"(?<=[.!?])\s+", paragraph):
                plain = re.sub(r"[`*_]", "", sentence).lower()
                plain = re.sub(r"\b(?:not|never)\s+(?:yet\s+)?supported\b", "", plain)
                if not re.search(r"\bsupport(?:s|ed)?\b", plain):
                    continue
                for name in ("bigquery", "snowflake"):
                    if name in plain or any(
                        name in title for title in headings.values()
                    ):
                        try:
                            require_evidence(root, name)
                        except AssertionError as error:
                            raise AssertionError(
                                f"{page.relative_to(root)}: {error}"
                            ) from error


@pytest.fixture
def fixture_root(tmp_path: Path) -> Path:
    """A repository that has proven no warehouse and claims none."""
    (tmp_path / DOCS).mkdir(parents=True)
    (tmp_path / COMPONENT).parent.mkdir(parents=True)
    (tmp_path / COMPONENT).write_text(
        "".join(
            f'{{ type: "{name}", status: "{status}", built: false }},\n'
            for name, status in UNPROVEN.items()
        )
    )
    (tmp_path / DECISIONS).parent.mkdir(parents=True)
    (tmp_path / DECISIONS).write_text("# DuckDB serves\n")
    check_status(tmp_path)
    return tmp_path


def test_warehouse_status_requires_real_account_evidence() -> None:
    check_status(ROOT)


def test_the_recorded_run_carries_the_claims_of_this_repository(
    fixture_root: Path,
) -> None:
    for path in (COMPONENT, DECISIONS):
        shutil.copyfile(ROOT / path, fixture_root / path)
    shutil.copytree(ROOT / DOCS, fixture_root / DOCS, dirs_exist_ok=True)
    check_status(fixture_root)
    record = (fixture_root / DECISIONS).read_text()
    heading = "## Real account run: bigquery\n"
    (fixture_root / DECISIONS).write_text(record.replace(heading, "## A run\n"))
    with pytest.raises(AssertionError, match=f"Missing {heading.strip()}"):
        check_status(fixture_root)


@pytest.mark.parametrize("name", ["bigquery", "snowflake"])
def test_built_claim_names_missing_section(fixture_root: Path, name: str) -> None:
    path = fixture_root / COMPONENT
    path.write_text(
        re.sub(rf'(type: "{name}"[^}}]*built:) false', r"\1 true", path.read_text())
    )
    with pytest.raises(AssertionError, match=f"Missing ## Real account run: {name}"):
        check_status(fixture_root)


@pytest.mark.parametrize(
    "claim",
    [
        "BigQuery and Snowflake are supported.",
        "Metrics Book supports **BigQuery**.",
        "Supported warehouses: Snowflake.",
        "## BigQuery\n\nThis warehouse is supported.",
        "## BigQuery\n\n### Deployment\n\nThis warehouse is supported.",
        "BigQuery is not supported. Snowflake is supported.",
    ],
)
def test_docs_claim_requires_evidence(fixture_root: Path, claim: str) -> None:
    (fixture_root / DOCS / "claim.mdx").write_text(claim)
    with pytest.raises(AssertionError, match="Missing ## Real account run:"):
        check_status(fixture_root)


@pytest.mark.parametrize(
    "evidence",
    [
        "Date: 2026-11-06",
        "Date: 2026-11-06\nCommit: b50f95c5",
        'Date: 2026-11-06\nCommit: b50f95c5\n```json\n{"result":"failed"}\n```',
    ],
)
def test_incomplete_evidence_refuses(fixture_root: Path, evidence: str) -> None:
    (fixture_root / DOCS / "claim.md").write_text("BigQuery is supported.")
    with (fixture_root / DECISIONS).open("a") as output:
        output.write(f"\n## Real account run: bigquery\n{evidence}\n")
    with pytest.raises(AssertionError, match="needs"):
        check_status(fixture_root)


def test_evidence_is_scoped_to_one_warehouse(fixture_root: Path) -> None:
    page = fixture_root / DOCS / "claim.md"
    page.write_text("BigQuery is supported.")
    with (fixture_root / DECISIONS).open("a") as output:
        output.write(
            "\n## Real account run: bigquery\nDate: 2026-11-06\n"
            'Commit: b50f95c5\n```json\n{"result":"passed"}\n```\n'
        )
    check_status(fixture_root)
    path = fixture_root / COMPONENT
    path.write_text(
        re.sub(r'(type: "bigquery"[^}]*built:) false', r"\1 true", path.read_text())
    )
    check_status(fixture_root)
    page.write_text("Snowflake is supported.")
    with pytest.raises(AssertionError, match="Missing ## Real account run: snowflake"):
        check_status(fixture_root)
