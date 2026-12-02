from pathlib import Path

import pytest
import yaml

from metrics_book.checks.access import check_root
from metrics_book.checks.registry import checks_for


@pytest.mark.parametrize("role", ["admin", "report_writer", "jobs_writer"])
def test_agent_readonly_refuses_writing_roles_without_anonymous_access(
    tmp_path: Path, role: str
) -> None:
    (tmp_path / "access").mkdir()
    (tmp_path / "access/service_accounts.yml").write_text(
        yaml.safe_dump(
            [
                {
                    "name": "agent_readonly",
                    "owner": "owner@example.com",
                    "roles": ["ops_reader", role],
                    "attributes": {},
                    "credential_kinds": ["api_key"],
                    "max_key_age_days": 90,
                }
            ]
        )
    )
    findings = check_root(tmp_path)
    assert any(
        item["code"] == "agent_readonly_writing_role" and role in item["value"]
        for item in findings
    )


def test_agent_readonly_domain_viewer_is_readonly(tmp_path: Path) -> None:
    (tmp_path / "access").mkdir()
    (tmp_path / "access/service_accounts.yml").write_text(
        yaml.safe_dump(
            [
                {
                    "name": "agent_readonly",
                    "owner": "owner@example.com",
                    "roles": ["ops_reader", "finance_viewer"],
                    "attributes": {},
                    "credential_kinds": ["api_key"],
                    "max_key_age_days": 90,
                }
            ]
        )
    )
    assert check_root(tmp_path) == []


def test_agent_readonly_check_is_required_on_project_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "access").mkdir()
    (tmp_path / "access/service_accounts.yml").write_text(
        yaml.safe_dump(
            [
                {
                    "name": "agent_readonly",
                    "owner": "owner@example.com",
                    "roles": ["ops_reader", "viewer"],
                    "attributes": {},
                    "credential_kinds": ["api_key"],
                    "max_key_age_days": 90,
                }
            ]
        )
    )
    (tmp_path / "stack.yml").write_text(
        (Path(__file__).parents[4] / "examples/ecommerce/stack.yml").read_text()
    )
    monkeypatch.chdir(tmp_path)
    rules = [
        rule
        for rule in checks_for([Path("README.md")], all=False)
        if rule.name == "agent_readonly_access"
    ]
    assert len(rules) == 1 and rules[0].required
