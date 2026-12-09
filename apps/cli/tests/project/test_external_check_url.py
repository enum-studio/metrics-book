import json
from pathlib import Path

import pytest

from metrics_book.project import FORMAT, ProjectError, load_project, parse_stack

EXAMPLE = Path(__file__).parents[4] / "examples/ecommerce"
STACK = (EXAMPLE / "stack.yml").read_text()
CASES = json.loads(
    Path(__file__).with_name("external_check_url_cases.json").read_text()
)


def with_url(url: str) -> str:
    return f"{STACK}monitoring:\n  external_check_url: {json.dumps(url)}\n"


@pytest.mark.parametrize("url", CASES["accepted"])
def test_https_url_is_recorded(url: str) -> None:
    assert parse_stack(with_url(url)).monitoring["external_check_url"] == url


def test_project_without_the_field_loads_unchanged() -> None:
    assert load_project(EXAMPLE).stack.monitoring == {}
    assert parse_stack(STACK).format == FORMAT


@pytest.mark.parametrize("url", CASES["refused"])
def test_other_urls_are_refused_with_the_value_masked(url: str) -> None:
    with pytest.raises(ProjectError) as refused:
        parse_stack(with_url(url))
    error = refused.value
    assert error.field == "stack.yml:monitoring.external_check_url"
    assert error.suggestion and "https://" in error.suggestion
    assert error.value == len(url)
    for credential in ("secret", "token@", "abc", "hunter2", "SECRET"):
        assert credential not in str(error) and credential not in str(error.value)
