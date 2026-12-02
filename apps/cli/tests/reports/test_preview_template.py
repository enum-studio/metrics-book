from pathlib import Path

import testkit

from metrics_book.templates.service_accounts import merge_accounts, remove_accounts


def test_preview_account_install_and_remove_preserve_project_accounts() -> None:
    project = b"# A project account\n- name: monitoring\n  roles: [ops_reader]\n"
    source = Path("templates/ecommerce/access/service_accounts.yml").read_bytes()
    merged = merge_accounts(project, source)
    assert merged.startswith(project)
    assert b"name: report_preview" in merged
    assert merge_accounts(merged, source) == merged
    assert remove_accounts(merged) == project
    assert remove_accounts(merge_accounts(b"[]\n", source)) == b"[]\n"


def test_account_edit_keeps_project_changes_on_reinstall_and_removal(
    tmp_path: Path,
) -> None:
    import json

    import yaml
    from typer.testing import CliRunner

    from metrics_book.cli import app
    from metrics_book.project import load_project

    root = tmp_path / "project"
    runner = CliRunner()
    testkit.project(root, "sample", code_owner="@your-github-handle")
    arguments = ["ecommerce", "--project", str(root), "--json"]
    installed = runner.invoke(app, ["templates", "install", *arguments])
    assert installed.exit_code == 0, installed.stdout
    accounts = root / "access/service_accounts.yml"
    addition = (
        "- name: own_reader\n  owner: data@example.com\n  roles: [viewer]\n"
        "  attributes: {}\n  credential_kinds: [key_pair]\n"
        "  max_key_age_days: 30\n"
    )
    accounts.write_text(accounts.read_text() + addition)
    unchanged = accounts.read_bytes()
    reinstalled = runner.invoke(app, ["templates", "install", *arguments])
    assert reinstalled.exit_code == 0, reinstalled.stdout
    assert accounts.read_bytes() == unchanged
    locked = yaml.safe_load((root / "templates.lock.yml").read_text())
    assert any(
        edit.startswith("service_accounts:ecommerce:")
        for edit in locked["templates"]["ecommerce"]["edits"]
    )
    removed = runner.invoke(app, ["templates", "remove", *arguments])
    assert removed.exit_code == 0, json.loads(removed.stdout)
    assert addition.encode() in accounts.read_bytes()
    assert "report_preview" not in accounts.read_text()
    assert "monitoring" in accounts.read_text()
    assert load_project(root).stack.name == "sample"


def test_install_refuses_an_unlabelled_preview_account_without_changing_files(
    tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    from metrics_book.cli import app

    root = tmp_path / "project"
    runner = CliRunner()
    testkit.project(root, "sample", code_owner="@your-github-handle")
    accounts = root / "access/service_accounts.yml"
    accounts.write_text(
        accounts.read_text()
        + '- name: "report_preview"\n  owner: own@example.com\n  roles: [viewer]\n'
        "  attributes: {}\n  credential_kinds: [key_pair]\n  max_key_age_days: 30\n"
    )
    before = {path: path.read_bytes() for path in root.rglob("*") if path.is_file()}
    result = runner.invoke(
        app, ["templates", "install", "ecommerce", "--project", str(root), "--json"]
    )
    assert result.exit_code == 1, result.stdout
    assert "unlabelled report_preview" in result.stdout
    assert before == {
        path: path.read_bytes() for path in root.rglob("*") if path.is_file()
    }
