"""A change to anything a dataset's compile reads changes that dataset's digest.

The api keys a governed query's compiled SQL by its dataset's digest
(`dataset_digests` in the catalog), so a deploy that changes only other
datasets keeps it. A digest that misses an input would keep SQL anfra no
longer compiles; the api then proves the SQL anfra runs before a row is read
(query-masking_security_test.ts), so the miss costs a compile, never a wrong
answer. This test keeps the misses out.

The oracle here is textual and wider than the reader: a dataset's compile may
read every file that declares a name its own file mentions, and every file
that declares a name one of those mentions, to the end. Each such file,
changed by one byte, must change the dataset's digest; so must the warehouse
and its settings. Whatever cannot be placed falls back to the whole source.
"""

import re
import shutil
from pathlib import Path

import pytest

from metrics_book.dataset_catalog import compile_context
from metrics_book.semantic_rules.aml import tokenize
from metrics_book.semantic_source import semantic_source_catalog

EXAMPLE = Path(__file__).parents[3] / "examples" / "ecommerce"
# Text anfra shows people and never compiles.
PROSE = ("description", "label")
CONTEXT = b'{"settings": {}, "warehouse": "duckdb"}'

STANDALONE = {
    "orders.model.aml": "Model orders { type: 'table' table_name: 'orders' "
    "dimension order_id { type: 'text' } dimension rate_day { type: 'date' } }\n",
    "rates.model.aml": "Model rates { type: 'table' table_name: 'rates' "
    "dimension rate_id { type: 'text' } dimension valid_from { type: 'date' } "
    "dimension valid_to { type: 'date' } }\n",
    "stock.model.aml": "Model stock { type: 'table' table_name: 'stock' "
    "dimension sku { type: 'text' } }\n",
    "order_rate.relationship.aml": """\
Relationship order_rate {
  type: 'many_to_many'
  from: r(orders.order_id)
  to: r(rates.rate_id)
  match: @aql
    orders.rate_day >= rates.valid_from and orders.rate_day < rates.valid_to
  ;;
}
""",
    "sales.dataset.aml": "Dataset sales { models: [orders, rates] "
    "relationships: [relationship(order_rate, true)] }\n",
    "stock.dataset.aml": "Dataset stock_levels { models: [stock] }\n",
    # A query model reads another model its dataset does not list.
    "base.model.aml": "Model base { type: 'table' table_name: 'base' "
    "dimension id { type: 'text' } }\n",
    "derived.model.aml": """\
Model derived {
  type: 'query'
  models: [base]
  query: @sql select id from {{ #base }} ;;
  dimension id { type: 'text' }
}
""",
    "derived.dataset.aml": "Dataset derived_ids { models: [derived] }\n",
}


def digests(root: Path, context: bytes = CONTEXT) -> dict[str, str]:
    return dict(semantic_source_catalog(root, compile_context=context).dataset_digests)


def blocks(path: Path) -> list[tuple[str, str, set[str]]]:
    """Each top-level block of a file: its keyword, its name, and every word in
    its code, its strings and its SQL and AQL, but not in its comments or in
    the prose of a description or label."""
    tokens = tokenize(path.read_text(), path)
    found: list[tuple[str, str, set[str]]] = []
    depth = 0
    for index, token in enumerate(tokens):
        if depth == 0 and token.text in ("Model", "Dataset", "Relationship"):
            found.append((token.text, tokens[index + 1].text, set()))
        depth += token.kind == "{"
        depth -= token.kind == "}"
        prose = (
            index >= 2
            and tokens[index - 1].kind == ":"
            and tokens[index - 2].text in PROSE
        )
        if found and token.kind in ("word", "string", "heredoc") and not prose:
            found[-1][2].update(re.findall(r"[A-Za-z_]\w*", token.text))
    return found


def closures(root: Path) -> dict[str, set[Path]]:
    """Per dataset, every .aml file its compile may read: the files of the
    Model and Relationship blocks its block names, in any case, and of those
    they name, to the end. Not another Dataset: the reader refuses `extend`
    and every other form that reads one."""
    found_blocks = [
        (kind, name, path, {word.casefold() for word in words})
        for path in sorted(root.rglob("*.aml"))
        for kind, name, words in blocks(path)
    ]
    reachable = {
        name.casefold(): (path, words)
        for kind, name, path, words in found_blocks
        if kind != "Dataset"
    }
    found: dict[str, set[Path]] = {}
    for kind, dataset, path, words in found_blocks:
        if kind != "Dataset":
            continue
        reads: set[Path] = {path}
        seen, frontier = set(words), list(words)
        while frontier:
            entry = reachable.get(frontier.pop())
            if entry is None:
                continue
            reads.add(entry[0])
            for word in entry[1] - seen:
                seen.add(word)
                frontier.append(word)
        found[dataset] = reads
    return found


def write(root: Path, files: dict[str, str]) -> Path:
    for name, text in files.items():
        (root / name).write_text(text)
    return root


@pytest.fixture
def example(tmp_path: Path) -> Path:
    return Path(shutil.copytree(EXAMPLE / "semantic", tmp_path / "semantic"))


@pytest.mark.parametrize("source", ["example", "standalone"])
def test_a_byte_changed_in_any_file_a_dataset_may_read_changes_its_digest(
    source: str, example: Path, tmp_path: Path
) -> None:
    root = (
        example
        if source == "example"
        else write(_folder(tmp_path / "standalone"), STANDALONE)
    )
    before = digests(root)
    reads = closures(root)
    assert set(before) == set(reads) and before
    # No two datasets share a digest, even with the same inputs.
    assert len(set(before.values())) == len(before)
    left_alone = 0
    for path in sorted(root.rglob("*.aml")):
        original = path.read_bytes()
        path.write_bytes(original + b"\n")
        try:
            after = digests(root)
        finally:
            path.write_bytes(original)
        for dataset, files in reads.items():
            if path in files:
                assert after[dataset] != before[dataset], (dataset, path)
            elif after[dataset] == before[dataset]:
                left_alone += 1
    # The point of the key: a change leaves the datasets that never read it.
    assert left_alone > 0


def _folder(path: Path) -> Path:
    path.mkdir()
    return path


def test_a_change_to_a_model_a_query_model_reads_changes_its_datasets_digest(
    tmp_path: Path,
) -> None:
    root = write(_folder(tmp_path / "query"), STANDALONE)
    before = digests(root)
    base = root / "base.model.aml"
    base.write_text(base.read_text().replace("'base'", "'base_v2'"))
    after = digests(root)
    assert after["derived_ids"] != before["derived_ids"]
    assert after["sales"] == before["sales"]


def test_a_model_named_in_another_case_is_read_all_the_same(
    tmp_path: Path,
) -> None:
    root = write(
        _folder(tmp_path / "case"),
        {
            **STANDALONE,
            "derived.model.aml": STANDALONE["derived.model.aml"]
            .replace("[base]", "[BASE]")
            .replace("#base", "#BASE"),
        },
    )
    before = digests(root)
    base = root / "base.model.aml"
    base.write_text(base.read_text().replace("'base'", "'base_v2'"))
    assert digests(root)["derived_ids"] != before["derived_ids"]


def test_the_warehouse_and_its_settings_change_every_digest(
    example: Path, tmp_path: Path
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    stack = (EXAMPLE / "stack.yml").read_text()
    (project / "stack.yml").write_text(stack)
    duckdb = compile_context(project)
    (project / "stack.yml").write_text(
        stack.replace(
            "  type: duckdb\n  settings: {}\n",
            "  type: bigquery\n  settings: {project: sample, location: EU, "
            "max_bytes_billed_per_query: 1, max_chain_runs_per_day: 1440}\n",
            1,
        )
    )
    bigquery = compile_context(project)
    (project / "stack.yml").write_text(
        stack.replace("  settings: {}\n", "  settings:\n    threads: 4\n", 1)
    )
    tuned = compile_context(project)
    assert len({duckdb, bigquery, tuned}) == 3
    seen = [digests(example, context) for context in (duckdb, bigquery, tuned)]
    for dataset in seen[0]:
        assert len({each[dataset] for each in seen}) == 3, dataset


def test_a_dataset_whose_inputs_cannot_be_placed_gets_no_digest(
    tmp_path: Path,
) -> None:
    twice = _folder(tmp_path / "twice")
    _folder(twice / "more")
    write(twice, {**STANDALONE, "more/stock.model.aml": STANDALONE["stock.model.aml"]})
    found = digests(twice)
    # stock is declared twice: anfra decides which it reads, so stock_levels
    # is keyed by the whole source. sales reads neither copy.
    assert "stock_levels" not in found
    assert "sales" in found


def test_a_file_the_reader_does_not_parse_leaves_every_dataset_on_the_whole_digest(
    tmp_path: Path,
) -> None:
    root = write(_folder(tmp_path / "upper"), STANDALONE)
    assert digests(root)
    (root / "extra.AML").write_text("Model extra { type: 'table' table_name: 'x' }\n")
    assert digests(root) == {}


def test_without_a_context_no_dataset_gets_a_digest(example: Path) -> None:
    assert semantic_source_catalog(example).dataset_digests == ()
