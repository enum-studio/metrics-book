"""The template owns its labelled pii block inside the project's own
access/policy_tags.yml: install merges it in, remove takes it out and keeps the
project's own tags (rule 9; docs/specs/2026-11-28-column-policy-tags-and-masking.md,
decision 2)."""

import json
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import pytest
import testkit
import yaml
from templates_support import install, lock_edits, run_templates

from metrics_book.project.policy_tags import load_policy_tags
from metrics_book.templates import TemplateError
from metrics_book.templates.library import find_template
from metrics_book.templates.policy_tags import (
    TAGS,
    markers,
    merge_tags,
    reconcile_tags,
    remove_tags,
    tag_block,
)

SALARY = """\
  salary:
    description: A person's pay.
    applies_when: Pay amounts and pay bands.
    examples: [base_salary]
    mask: sha256_number
    aggregates: deny
"""


ECOMMERCE = find_template("ecommerce")
BEGIN, END = markers(ECOMMERCE)


def template_block() -> bytes:
    block = tag_block((ECOMMERCE.root / TAGS).read_bytes(), ECOMMERCE)
    assert block is not None
    return block


def test_the_block_markers_come_from_the_template_id_and_version() -> None:
    # General L5: the labels follow the template, as its other labels do.
    assert (
        f"  # template:ecommerce@{ECOMMERCE.version} policy_tags begin\n".encode()
    ) == BEGIN
    assert BEGIN.replace(b"begin", b"end") == END


def test_a_block_an_earlier_version_labelled_is_found_and_replaced() -> None:
    # A project keeps the labels the version it installed wrote, so a new
    # version replaces that block rather than adding a second one.
    current = template_block()
    earlier = current.replace(
        f"ecommerce@{ECOMMERCE.version} ".encode(), b"ecommerce@0.9 "
    )
    assert earlier != current
    content = b"tags:\n" + earlier + SALARY.encode()

    assert tag_block(content, ECOMMERCE) == earlier
    assert merge_tags(content, current, ECOMMERCE) == b"tags:\n" + current + (
        SALARY.encode()
    )
    assert remove_tags(content, ECOMMERCE) == b"tags:\n" + SALARY.encode()
    other = content.replace(b"template:ecommerce@", b"template:shop@")
    assert tag_block(other, ECOMMERCE) is None


@pytest.fixture
def project(tmp_path: Path) -> Path:
    return testkit.project(tmp_path / "acme")


def check(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "metrics_book.checks.policy_tags", str(root / TAGS)],
        capture_output=True,
        text=True,
        check=False,
    )


def test_install_writes_the_labelled_block_and_remove_takes_it_out(
    project: Path,
) -> None:
    assert not (project / TAGS).exists()

    assert install(project).exit_code == 0

    content = (project / TAGS).read_bytes()
    # The lines above the block come from the template's own file.
    assert content == (find_template("ecommerce").root / TAGS).read_bytes()
    assert load_policy_tags(project)["pii"].mask == "sha256"
    edits = lock_edits(project) or []
    assert any(edit.startswith("policy_tags:ecommerce:") for edit in edits)
    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    assert not (project / TAGS).exists()


def test_a_project_with_its_own_tag_removes_the_template_and_keeps_its_tag(
    project: Path,
) -> None:
    assert install(project).exit_code == 0
    path = project / TAGS
    path.write_text(path.read_text() + SALARY)
    shop = project / "transform/models/shop.yml"
    shop.parent.mkdir(parents=True, exist_ok=True)
    shop.write_text(
        "sources:\n  - name: shop\n    tables:\n      - name: staff\n"
        "        columns:\n          - name: base_salary\n"
        "            data_type: numeric\n"
        "            meta: { policy_tags: [salary] }\n"
    )

    removed = run_templates("remove", project)

    assert removed.exit_code == 0, removed.output
    tags = load_policy_tags(project)
    assert list(tags) == ["salary"]
    assert BEGIN not in path.read_bytes()
    result = check(project)
    assert (result.returncode, result.stdout) == (0, ""), result.stderr
    # Installing again puts the block back beside the project's tag.
    assert install(project).exit_code == 0
    assert sorted(load_policy_tags(project)) == ["pii", "salary"]


def test_removing_the_block_from_the_project_s_only_file_leaves_empty_tags() -> None:
    own = b"# Ours.\ntags:\n" + template_block()

    rest = remove_tags(own, ECOMMERCE)

    assert rest == b"# Ours.\ntags: {}\n"
    assert merge_tags(rest, template_block(), ECOMMERCE) == own


def test_install_refuses_to_replace_a_tag_the_project_declared_itself() -> None:
    own = b"tags:\n  pii:\n    description: Ours.\n"

    with pytest.raises(TemplateError, match="project's own pii"):
        merge_tags(own, template_block(), ECOMMERCE)


def test_install_refuses_a_file_the_block_cannot_join() -> None:
    flow = b"tags: { salary: { description: Pay } }\n"

    with pytest.raises(TemplateError, match="cannot join"):
        merge_tags(flow, template_block(), ECOMMERCE)


def test_the_template_file_is_a_whole_policy_tags_file_around_its_block() -> None:
    source = (find_template("ecommerce").root / TAGS).read_bytes()
    document = yaml.safe_load(source)

    assert source.startswith(b"# The project's column policy tags.")
    assert source.endswith(END)
    assert list(document["tags"]) == ["pii"]
    assert document["tags"]["pii"]["mask"] == "sha256"
    assert document["tags"]["pii"]["aggregates"] == "count_only"


def test_a_template_block_labelled_for_another_version_is_refused(
    tmp_path: Path,
) -> None:
    # General L2 of fix 3d: a version bump must relabel the template's block,
    # or a project would get labels that name the wrong version.
    bumped = replace(ECOMMERCE, version=ECOMMERCE.version + 1)

    # The refusal names the labels the bumped version needs: ecommerce@2.
    with pytest.raises(TemplateError, match=f"ecommerce@{bumped.version} "):
        reconcile_tags(tmp_path, bumped, ())


def test_check_names_a_changed_block(project: Path) -> None:
    assert install(project).exit_code == 0
    path = project / TAGS
    path.write_text(path.read_text().replace("count_only", "allowed"))

    checked = install(project, "--check", "--json")

    assert checked.exit_code == 1
    document = json.loads(checked.stdout)
    assert document["problems"] == [
        "access/policy_tags.yml: the template's tags differ from template or lock"
    ]
    (refusal,) = document["refusals"]
    assert "label lines" in refusal["suggestion"]


def edit_the_block(project: Path) -> Path:
    assert install(project).exit_code == 0
    path = project / TAGS
    path.write_text(path.read_text().replace("count_only", "allowed"))
    return path


def test_remove_of_an_edited_block_suggests_taking_it_over_or_force(
    project: Path,
) -> None:
    path = edit_the_block(project)

    removed = run_templates("remove", project, "--json")

    assert removed.exit_code == 1
    (refusal,) = json.loads(removed.stdout)["refusals"]
    assert refusal["code"] == "template.refused"
    assert "label lines" in refusal["suggestion"]
    assert "--force" in refusal["suggestion"]
    # Taking the tags over, as the suggestion says, lets remove pass.
    lines = path.read_bytes().replace(BEGIN, b"").replace(END, b"")
    path.write_bytes(lines)
    assert run_templates("remove", project).exit_code == 0
    assert load_policy_tags(project)["pii"].aggregates == "allowed"


def test_install_over_an_edited_block_suggests_how_to_go_on(project: Path) -> None:
    edit_the_block(project)

    installed = install(project, "--json")

    assert installed.exit_code == 1
    (refusal,) = json.loads(installed.stdout)["refusals"]
    assert "label lines" in refusal["suggestion"]


def test_the_header_and_managed_block_say_how_to_take_a_tag_over() -> None:
    header = (find_template("ecommerce").root / TAGS).read_text()
    assets = Path(__file__).parents[2] / "src/metrics_book/assets"
    block = (assets / "project/agents_managed_block.md").read_text() + "".join(
        topic.read_text() for topic in sorted((assets / "agents").glob("*.md"))
    )

    assert "label lines" in header.split("tags:")[0]
    assert "label lines" in block


def test_remove_refuses_while_a_column_uses_pii_true(project: Path) -> None:
    assert install(project).exit_code == 0
    shop = project / "transform/models/shop.yml"
    shop.parent.mkdir(parents=True, exist_ok=True)
    shop.write_text(
        "sources:\n  - name: shop\n    tables:\n      - name: people\n"
        "        columns:\n          - name: email\n"
        "            data_type: varchar\n"
        "            meta: { pii: true }\n"
    )

    removed = run_templates("remove", project, "--force", "--json")

    assert removed.exit_code == 1
    (refusal,) = json.loads(removed.stdout)["refusals"]
    assert refusal["code"] == "template.refused"
    assert "shop.people.email" in refusal["rule"]
    assert "label lines" in refusal["suggestion"]
    assert BEGIN in (project / TAGS).read_bytes()
