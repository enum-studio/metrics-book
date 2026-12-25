import json
from importlib import resources
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from project_support import STACK, write

from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, load_database_project, load_project
from metrics_book.project.syncs import load_syncs

SERVICE_ACCOUNTS = """\
- name: agent_readonly
  owner: data@example.com
  roles: [ops_reader]
  attributes:
    markets: [DK, SE]
  credential_kinds: [key_pair]
  max_key_age_days: 90
  source_cidrs: [10.0.0.0/8]
"""

ASSIGNMENTS = """\
- email: martin@example.com
  roles: [admin]
- domain: example.com
  roles: [viewer]
- idp_group: data-team
  provider: okta
  roles: [analyst]
  attributes:
    markets: [DK]
"""

TERM = """\
---
name: Cohort
aliases: [Customer cohort]
related: [ecommerce_customers.cohort_retention_rate]
owner: data@example.com
template: ecommerce@1
---
The customers whose first order fell in the same calendar month.
"""

APPS_META = """\
folders:
  sales:
    name: Sales
apps:
  sales/overview.html:
    name: Sales overview
    endorsed: true
    audience: [finance_viewer]
    owner: data@example.com
    template: ecommerce@1
"""


@pytest.fixture
def project(tmp_path: Path) -> Path:
    """A project with one of every file load_project checks, each of them valid."""
    write(tmp_path, "stack.yml", STACK)
    write(tmp_path, "access/service_accounts.yml", SERVICE_ACCOUNTS)
    write(tmp_path, "access/assignments.yml", ASSIGNMENTS)
    write(tmp_path, "terms/cohort.md", TERM)
    write(tmp_path, "semantic/apps/_meta.yaml", APPS_META)
    return tmp_path


def problem(project: Path, name: str, text: str) -> str:
    write(project, name, text)
    with pytest.raises(ProjectError) as raised:
        load_project(project)
    return str(raised.value)


def test_every_schema_is_a_valid_json_schema() -> None:
    schemas = resources.files("metrics_book") / "schemas"
    names = sorted(entry.name for entry in schemas.iterdir())

    assert names == [
        "action.schema.json",
        "action_test.schema.json",
        "alert.schema.json",
        "anonymous.schema.json",
        "app.schema.json",
        "apps.schema.json",
        "apps_meta.schema.json",
        "area.schema.json",
        "assignments.schema.json",
        "budgets.schema.json",
        "connection.schema.json",
        "connection_test.schema.json",
        "documentation.schema.json",
        "domains.schema.json",
        "goals.schema.json",
        "labels.schema.json",
        "layout.schema.json",
        "page.schema.json",
        "palette.schema.json",
        "people.schema.json",
        "policy_tags.schema.json",
        "quality.schema.json",
        "record_type.schema.json",
        "service_accounts.schema.json",
        "shell.schema.json",
        "stack.schema.json",
        "syncs.schema.json",
        "term.schema.json",
        "warehouse_drops.schema.json",
    ]
    for name in names:
        Draft202012Validator.check_schema(json.loads((schemas / name).read_text()))


def test_a_project_whose_files_are_all_valid_loads(project: Path) -> None:
    assert load_project(project).root == project.resolve()


def test_a_service_account_problem_names_the_file_and_the_entry(
    project: Path,
) -> None:
    found = problem(
        project,
        "access/service_accounts.yml",
        SERVICE_ACCOUNTS.replace("[key_pair]", "[password]"),
    )

    assert found == (
        "access/service_accounts.yml: [0].credential_kinds[0]: "
        'must be one of "key_pair", "api_key"'
    )


def test_retired_assignment_matchers_are_refused_before_parsing(project: Path) -> None:
    for text in (
        ASSIGNMENTS.replace("- email: martin@example.com\n  roles", "- roles"),
        ASSIGNMENTS.replace(
            "roles: [viewer]", "email: a@example.com\n  roles: [viewer]"
        ),
    ):
        write(project, "access/assignments.yml", text)
        with pytest.raises(RefusalError) as caught:
            load_database_project(project)
        assert caught.value.refusals[0].code == "project.assignments_retired"


def test_a_term_problem_names_the_term_file_and_the_key(project: Path) -> None:
    found = problem(project, "terms/cohort.md", TERM.replace("Cohort\n", "cohort\n"))

    assert found.startswith("terms/cohort.md: name: a term's name is")


@pytest.mark.parametrize("name", ["Årsomsætning", "Æ", "Ø", "À", "Ö", "Þ"])
def test_term_names_accept_latin_capitals_outside_ascii(
    project: Path, name: str
) -> None:
    write(project, "terms/cohort.md", TERM.replace("name: Cohort", f"name: {name}"))
    assert load_project(project).root == project.resolve()


def test_term_files_in_subfolders_are_checked_too(project: Path) -> None:
    found = problem(
        project,
        "terms/templates/ecommerce/season.md",
        TERM.replace("owner: data@example.com\n", ""),
    )

    assert found == (
        "terms/templates/ecommerce/season.md: 'owner' is a required property"
    )


def test_a_term_file_without_frontmatter_is_refused(project: Path) -> None:
    assert "has no frontmatter" in problem(project, "terms/season.md", "A season.\n")
    assert "no closing ---" in problem(project, "terms/season.md", "---\nname: X\n")


def test_a_yaml_error_in_frontmatter_names_its_line_in_the_file(
    project: Path,
) -> None:
    broken = TERM.replace("owner: data@example.com", "owner: data@example.com: x")

    assert problem(project, "terms/cohort.md", broken).startswith(
        "terms/cohort.md: line 5:"
    )


def test_meta_checks_our_keys_and_leaves_the_hosts_alone(project: Path) -> None:
    found = problem(
        project,
        "semantic/apps/_meta.yaml",
        APPS_META.replace("    owner: data@example.com\n", ""),
    )

    assert found == (
        'semantic/apps/_meta.yaml: apps["sales/overview.html"]: '
        "'owner' is a required property"
    )


def test_a_term_needs_aliases_and_related_though_they_may_be_empty(
    project: Path,
) -> None:
    for key in ("aliases", "related"):
        without = "".join(
            line for line in TERM.splitlines(keepends=True) if not line.startswith(key)
        )

        assert problem(project, "terms/cohort.md", without) == (
            f"terms/cohort.md: '{key}' is a required property"
        )
    write(project, "terms/cohort.md", TERM.replace("[Customer cohort]", "[]"))
    load_project(project)


def test_an_app_names_a_role_or_more_and_only_the_keys_of_the_host_and_ours(
    project: Path,
) -> None:
    empty = problem(
        project,
        "semantic/apps/_meta.yaml",
        APPS_META.replace("[finance_viewer]", "[]"),
    )
    unknown = problem(
        project,
        "semantic/apps/_meta.yaml",
        APPS_META.replace("    endorsed: true\n", "    color: red\n"),
    )

    assert empty == (
        'semantic/apps/_meta.yaml: apps["sales/overview.html"].audience: '
        "must not be empty"
    )
    assert unknown == (
        'semantic/apps/_meta.yaml: apps["sales/overview.html"].color: unknown key'
    )


def test_a_meta_holds_only_folders_apps_and_redirects(project: Path) -> None:
    found = problem(project, "semantic/apps/_meta.yaml", APPS_META + "pages: {}\n")

    assert found == ("semantic/apps/_meta.yaml: pages: unknown key")


def test_folders_and_redirects_are_keyed_inside_their_folder(project: Path) -> None:
    for section, key in (("folders", "../up"), ("redirects", "/old.html")):
        found = problem(
            project, "semantic/apps/_meta.yaml", f"{section}:\n  {key}: x\n"
        )

        assert found == (
            f"semantic/apps/_meta.yaml: {section}: a key is a path inside this folder"
        )


def test_every_meta_under_apps_is_loaded_not_only_the_root_one(
    project: Path,
) -> None:
    nested = "semantic/apps/fixtures/ecommerce/_meta.yaml"
    write(project, nested, APPS_META)
    load_project(project)

    found = problem(project, nested, APPS_META.replace("data@example.com", "data"))

    assert found.startswith(f'{nested}: apps["sales/overview.html"].owner: an owner')


@pytest.mark.parametrize(
    "section,key,value",
    [
        ("apps", "icon", "Chart_Up"),
        ("apps", "icon", "7"),
        ("apps", "tags", "sales"),
        ("apps", "tags", "[7]"),
        ("apps", "endorsed", "'true'"),
        ("folders", "description", "7"),
        ("folders", "icon", "Chart_Up"),
        ("folders", "tags", "[7]"),
    ],
)
def test_host_metadata_types_are_checked(
    project: Path,
    section: str,
    key: str,
    value: str,
) -> None:
    text = (
        APPS_META.replace("    endorsed: true\n", "") + f"    {key}: {value}\n"
        if section == "apps"
        else (f"folders:\n  sales:\n    {key}: {value}\n")
    )
    assert key in problem(project, "semantic/apps/_meta.yaml", text)


@pytest.mark.parametrize("value", ["7", "[]", "endorsed: true", "junk: true"])
def test_folder_metadata_refuses_non_objects_and_report_only_keys(
    project: Path,
    value: str,
) -> None:
    entry = "{" + value + "}" if ":" in value else value
    assert "folders" in problem(
        project, "semantic/apps/_meta.yaml", f"folders:\n  sales: {entry}\n"
    )


@pytest.mark.parametrize("syncs", [None, "", "version: 1\nsyncs: []\n"])
@pytest.mark.parametrize("notifications", ["", "notifications: {slack: false}\n"])
def test_no_syncs_preserves_stack_error_output(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    syncs: str | None,
    notifications: str,
) -> None:
    from metrics_book.checks.project_files import main

    stack = STACK.replace('cron: "0 * * * *"', 'cron: "wrong"')
    write(tmp_path, "stack.yml", stack + notifications)
    write(tmp_path, "secrets.yml", "[]")
    if syncs is not None:
        write(tmp_path, "syncs.yml", syncs)
    with pytest.raises(ProjectError) as error:
        load_project(tmp_path)
    assert main([str(tmp_path / "stack.yml")]) == 1
    assert capsys.readouterr().out == f"{tmp_path}/{error.value}\n"


@pytest.mark.parametrize("outbound", ["notifications", "invalid_notifications", "sync"])
def test_outbound_stack_error_keeps_structured_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], outbound: str
) -> None:
    from metrics_book.checks.project_files import main

    stack = STACK.replace('cron: "0 * * * *"', 'cron: "wrong"')
    if outbound == "sync":
        write(
            tmp_path,
            "syncs.yml",
            """version: 1
syncs:
  - name: contacts
    owner: '@example/data'
    principal: contacts_exporter
    model: model.test.dim_contacts
    columns: {contact_id: external_id}
    primary_key: [contact_id]
    trigger: after_publish
    limits: {max_rows: 8}
    destination:
      adapter: test_contacts
      origin: https://recipient.example.com
      secret_names: [DESTINATION__CONTACTS__API_KEY]
""",
        )
    else:
        channel = "true" if outbound == "notifications" else '"invalid"'
        stack += f"notifications: {{slack: {channel}}}\n"
    source = write(tmp_path, "stack.yml", stack)
    write(tmp_path, "secrets.yml", "[]")
    write(
        tmp_path,
        ".github/CODEOWNERS",
        "/secrets/ @reviewer\n/secrets.yml @reviewer\n/.github/CODEOWNERS @reviewer\n",
    )
    if outbound == "sync":
        assert load_syncs(tmp_path)
    assert main([str(source)]) == 1
    [line] = capsys.readouterr().out.splitlines()
    finding = json.loads(line)
    assert (finding["code"], finding["file"], finding["field"]) == (
        "project.unusable",
        str(source),
        "stack.yml:schedules[0].cron"
        if outbound != "invalid_notifications"
        else "stack.yml:notifications.slack",
    )
