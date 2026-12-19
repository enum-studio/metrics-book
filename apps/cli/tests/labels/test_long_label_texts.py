"""A label's long description is shown shortened: nothing refuses the project.
A character the database cannot store is refused."""

import json
from pathlib import Path

import pytest

from metrics_book.checks.labels import main
from metrics_book.project.labels import load_labels, shortened


def project(root: Path, description: str) -> Path:
    (root / "stack.yml").write_text("")
    entry = {"description": description, "applies_when": "Shopify work."}
    (root / "labels.yml").write_text(json.dumps({"labels": {"shopify": entry}}))
    return root


@pytest.mark.parametrize("length", [499, 500, 501, 1_000_000])
def test_a_long_label_loads_whole_and_the_check_only_warns(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], length: int
) -> None:
    text = ("word " * length)[:length]
    root = project(tmp_path, text)

    labels = load_labels(root)

    assert labels["shopify"].description == text
    assert main([str(root / "labels.yml")]) == 0
    findings = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    if length <= 500:
        assert shortened(labels) == []
        assert findings == []
        return
    ((name, field, shown, written),) = shortened(labels)
    assert (name, field, written) == ("shopify", "description", length)
    assert shown <= 500
    (finding,) = findings
    assert finding["severity"] == "warning"
    assert finding["field"] == "labels.yml:labels.shopify.description"
    assert f"shown shortened, {shown} of {length} characters" in finding["rule"]


@pytest.mark.parametrize("text", ["a\x00b", "a\ud800b"])
def test_text_the_database_cannot_store_is_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], text: str
) -> None:
    root = project(tmp_path, text)

    assert main([str(root / "labels.yml")]) == 1
    (finding,) = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert finding["code"] == "labels.invalid"
    assert finding["field"] == "labels.yml:labels.shopify.description"
