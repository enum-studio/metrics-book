"""mb check validates secrets.yml beside the files load_project reads."""

from pathlib import Path

import pytest

from metrics_book.checks.project_files import main, project_of

PASTED = "sk-test-pasted-into-the-manifest-0b1d"
ENTRY = (
    "- name: SOURCES__EXAMPLE__API_KEY\n  used_by: [jobs]\n"
    "  description: x\n  required: true\n"
)


@pytest.mark.parametrize(
    ("text", "complaint"),
    [
        (ENTRY + f"  rotate_days: 90\n  value: {PASTED}\n", "item 1: unexpected field"),
        (ENTRY + "  rotate_days: 90\n  format: '['\n", "item 1, field format"),
        (ENTRY + "  rotate_days: 90\n  generate: 2\n", "item 1, field generate"),
        (ENTRY + "  rotate_days: 90\n  hint: all\n", "item 1, field hint"),
        (ENTRY, "missing one of"),
    ],
)
def test_a_bad_secrets_yml_fails_with_its_file_and_key_and_never_quotes_a_value(
    project: Path, capsys: pytest.CaptureFixture[str], text: str, complaint: str
) -> None:
    (project / "secrets.yml").write_text(text)

    assert main([str(project / "secrets.yml")]) == 1

    printed = capsys.readouterr().out
    assert "secrets.yml: " in printed
    assert complaint in printed
    assert PASTED not in printed


def test_a_good_secrets_yml_passes_and_is_one_of_the_files_the_check_reads(
    project: Path,
) -> None:
    assert main([str(project / "secrets.yml")]) == 0
    assert project_of(project / "secrets.yml") == project
