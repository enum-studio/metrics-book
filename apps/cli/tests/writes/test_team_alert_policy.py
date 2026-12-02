from pathlib import Path

from metrics_book.semantic_rules.writes import check_writes


def test_missing_team_alert_policy_names_sync(tmp_path: Path) -> None:
    (tmp_path / "stack.yml").write_text("format: 1\n")
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    problems = [
        p for p in check_writes(semantic, []) if p.code == "alerts.policies_outdated"
    ]
    assert len(problems) == 1
    assert problems[0].suggestion == "mb access policies sync --dry-run"
    policy = tmp_path / "access/policies/team_alert.yaml"
    policy.parent.mkdir(parents=True)
    policy.write_text("apiVersion: api.cerbos.dev/v1\n")
    assert not [
        p for p in check_writes(semantic, []) if p.code == "alerts.policies_outdated"
    ]
