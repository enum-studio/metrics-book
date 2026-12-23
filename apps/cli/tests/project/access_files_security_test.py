"""The access files as the api reads them (apps/api/src/access/project-access.ts): mb
check refuses a file the api would refuse to start with, and names no value from it,
which may be a person's address. The cases are the api's own, from
project-access-files_security_test.ts, each with the sentence mb says."""

import json
from pathlib import Path

import pytest
from project_support import STACK, write

from metrics_book.output.refusal import RefusalError
from metrics_book.project import (
    FORMAT,
    ProjectError,
    load_database_project,
    load_project,
)

RULE = "- email: a@example.com\n  roles: [viewer]\n"
ONE_MATCHER = "a rule matches exactly one of email, domain or idp_group"
TWICE = "a key is written once in a mapping, and this one is written again"
MERGE = "a merge key (<<) is not read; write the keys out instead"
UNKNOWN = "could not determine a constructor for the tag 'tag:yaml.org,2002:"
VERSIONS = "the %YAML directive names version 1.1 or 1.2"
LONE_CR = "a line ends with \\n or \\r\\n, never a lone \\r"
RANGE = (
    "an address range is written like 10.0.0.0/8 or 2001:db8::/32, and is no "
    "wider than /8 (IPv4) or /16 (IPv6): a wider range covers too much of the "
    "internet; name the networks your caller uses"
)
ASSIGNED = (
    "an assigned value is a list of text, like [DK, SE], or one number up to "
    "9007199254740991 either way, like 1000"
)
NAME_RULE = (
    "[0].name: a service account is named in snake_case, like agent_readonly,"
    " not with answer_warm_up_ and not compile_ahead, which the core's warm-ups"
    " reserve"
)
MAPPED = (
    "an IPv4-mapped IPv6 range (::ffff:) covers too much of the internet; "
    "name the networks your caller uses, as IPv4 ranges"
)
DAYS = "max_key_age_days is a whole number of days, from 1 to 365"
ALIASES = "aliases stand for more than 100 values; write the repeated part out instead"
BOMB = "\n".join(
    [
        "- email: a@example.com",
        "  roles: [viewer]",
        "  attributes:",
        "    a: &a [x, x, x, x, x, x, x, x, x, x]",
        "    b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
        f"    c: [{'*b, ' * 10}*b]",
    ]
)
MANY_USES = "- email: a@example.com\n  roles: &x [viewer]\n" + "".join(
    f"- domain: d{i}.com\n  roles: *x\n" for i in range(100)
)
AGENT = {
    "name": "agent",
    "owner": "data@example.com",
    "roles": ["ops_reader"],
    "attributes": {"markets": ["DK"]},
    "credential_kinds": ["key_pair", "api_key"],
    "max_key_age_days": 90,
    "source_cidrs": ["10.0.0.0/8", "2001:db8::/32"],
}


def problem(root: Path, name: str, text: str) -> str:
    write(root, "stack.yml", STACK)
    write(root, f"access/{name}.yml", text)
    if name == "assignments":
        with pytest.raises(RefusalError) as retired:
            load_database_project(root)
        return str(retired.value)
    with pytest.raises(ProjectError) as raised:
        load_project(root)
    return str(raised.value)


@pytest.mark.parametrize(
    ("text", "said"),
    [
        (f"{RULE}  role: admin", "[0].role: unknown key"),
        (f"{RULE}  domain: example.com", f"[0]: {ONE_MATCHER}"),
        ("- roles: [viewer]", f"[0]: {ONE_MATCHER}"),
        (
            "- domain: example.com\n  roles: [viewer, Admin]",
            "[0].roles[1]: a role is named in snake_case, like finance_viewer",
        ),
        (
            "- domain: example.com\n  roles: []",
            "[0].roles: roles lists at least one role, like [viewer]",
        ),
        (
            "- domain: gmail.com\n  roles: [viewer]",
            "[0].domain: domain names a mail service anyone can sign up to; give "
            "each person there an email rule instead",
        ),
        (
            "- idp_group: finance\n  roles: [viewer]",
            "[0]: an idp_group rule names the provider that asserts the group, "
            "like provider: okta",
        ),
        (
            '- idp_group: " finance"\n  provider: okta\n  roles: [viewer]',
            "[0].idp_group: idp_group is the group's name as the provider sends "
            "it, without spaces around it",
        ),
        (f"{RULE}  attributes: !!omap\n    - m: [DK]", f"line 3: {UNKNOWN}omap'"),
        (f"{RULE}  attributes: !!set\n    ? m", f"line 3: {UNKNOWN}set'"),
        (f"{RULE}  attributes: {{1: [DK], '1': [SE]}}", f"line 3: {TWICE}"),
        (
            f"{RULE}  attributes: {{[m]: [DK]}}",
            "line 3: a key is text, not a list or a mapping",
        ),
        (
            '- idp_group: "fin\\rance"\n  provider: okta\n  roles: [viewer]',
            "[0].idp_group: idp_group is the group's name as the provider sends "
            "it, without spaces around it",
        ),
        (
            "- email: !secret a@example.com\n  roles: [viewer]",
            "line 1: could not determine a constructor for the tag '!secret'",
        ),
        (
            "%YAML 1.1\n---\n- &a { domain: example.com, roles: [admin] }\n"
            f"- <<: *a\n  {RULE[2:]}",
            f"line 4: {MERGE}",
        ),
        (
            "- domain: example.com\n  roles: *nope",
            "line 2: found undefined alias 'nope'",
        ),
        (BOMB, f"line 6: {ALIASES}"),
        (MANY_USES, f"line 202: {ALIASES}"),
        (
            f"{RULE}  attributes: {{ my markets: DK }}",
            '[0].attributes["my markets"]: must be a list',
        ),
        ("email: a@example.com", "must be a list"),
        (f"{RULE}  email: b@example.com", f"line 3: {TWICE}"),
        (
            "- &a {domain: example.com, roles: [viewer]}\n"
            "- &a {domain: example.org, roles: [viewer]}",
            "line 2: an anchor is defined once in a file, and this one is "
            "defined again",
        ),
        (
            "\ufeff" + RULE,
            "line 1: starts with a byte order mark; save the file as UTF-8 without one",
        ),
        *(
            (f"%YAML {version}\n---\n{RULE}", f"line 1: {VERSIONS}")
            for version in ("1.0", "1.3", "1.10", "2.0")
        ),
        (RULE.replace("\n", "\r"), f"line 1: {LONE_CR}"),
        (RULE + "  attributes: {m: [DK]}\r- " + RULE[2:], f"line 3: {LONE_CR}"),
        # ECMA-262's $ is the end of the text; Python's also matches before a
        # final newline.
        (
            '- domain: "example.com\\n"\n  roles: [viewer]',
            "[0].domain: domain is lowercase without an @, like example.com",
        ),
        (
            '- domain: example.com\n  roles: ["admin\\n"]',
            "[0].roles[0]: a role is named in snake_case, like finance_viewer",
        ),
    ],
)
def test_assignments_the_api_refuses_are_refused(
    tmp_path: Path, text: str, said: str
) -> None:
    write(tmp_path, "stack.yml", STACK)
    write(tmp_path, "access/assignments.yml", text)
    with pytest.raises(RefusalError) as caught:
        load_database_project(tmp_path)
    refusal = caught.value.refusals[0]
    assert refusal.code == "project.assignments_retired"
    assert refusal.field == "access/assignments.yml"
    assert refusal.value == "present"
    assert refusal.suggestion == (
        "Delete access/assignments.yml and use mb access to manage people's access."
    )


@pytest.mark.parametrize(
    ("text", "said"),
    [
        (f"{RULE}  attributes: !!omap\n    - m: [DK]", f"line 3: {UNKNOWN}omap'"),
        (f"{RULE}  attributes: !!set\n    ? m", f"line 3: {UNKNOWN}set'"),
        (f"{RULE}  attributes: {{1: [DK], '1': [SE]}}", f"line 3: {TWICE}"),
        (
            f"{RULE}  attributes: {{[m]: [DK]}}",
            "line 3: a key is text, not a list or a mapping",
        ),
        (
            "- email: !secret a@example.com\n  roles: [viewer]",
            "line 1: could not determine a constructor for the tag '!secret'",
        ),
        (
            "%YAML 1.1\n---\n- &a { domain: example.com, roles: [admin] }\n"
            f"- <<: *a\n  {RULE[2:]}",
            f"line 4: {MERGE}",
        ),
        (
            "- domain: example.com\n  roles: *nope",
            "line 2: found undefined alias 'nope'",
        ),
        (BOMB, f"line 6: {ALIASES}"),
        (MANY_USES, f"line 202: {ALIASES}"),
        (f"{RULE}  email: b@example.com", f"line 3: {TWICE}"),
        (
            "- &a {domain: example.com, roles: [viewer]}\n"
            "- &a {domain: example.org, roles: [viewer]}",
            "line 2: an anchor is defined once in a file, and this one is "
            "defined again",
        ),
        (
            "\ufeff" + RULE,
            "line 1: starts with a byte order mark; save the file as UTF-8 without one",
        ),
        *(
            (f"%YAML {version}\n---\n{RULE}", f"line 1: {VERSIONS}")
            for version in ("1.0", "1.3", "1.10", "2.0")
        ),
        (RULE.replace("\n", "\r"), f"line 1: {LONE_CR}"),
        (RULE + "  attributes: {m: [DK]}\r- " + RULE[2:], f"line 3: {LONE_CR}"),
    ],
)
def test_remaining_service_accounts_preserve_yaml_defenses(
    tmp_path: Path, text: str, said: str
) -> None:
    assert (
        problem(tmp_path, "service_accounts", text)
        == f"access/service_accounts.yml: {said}"
    )


def agent_with(**change: object) -> str:
    """The service accounts file with AGENT changed; a key given None is left out."""
    agent = {key: value for key, value in (AGENT | change).items() if value is not None}
    return json.dumps([agent])


@pytest.mark.parametrize(
    ("text", "said"),
    [
        (agent_with(attributes=None), "[0]: 'attributes' is a required property"),
        (
            agent_with(roles=[]),
            "[0].roles: roles lists at least one role, like [ops_reader]",
        ),
        (agent_with(max_key_age_days=366), f"[0].max_key_age_days: {DAYS}"),
        (
            agent_with(source_cidrs=[]),
            "[0].source_cidrs: source_cidrs lists at least one address range, "
            "like [10.0.0.0/8]",
        ),
        *(
            (
                agent_with(source_cidrs=["2001:db8::/32", bad]),
                f"[0].source_cidrs[1]: {RANGE}",
            )
            for bad in (
                "10.0.0.0",
                "10.0.0.0/33",
                "300.0.0.0/8",
                "2001:db8::/129",
                "10.0.0.0/8/8",
                "10.0.0.0/+8",
                "fe80::/",
                "0.0.0.0/0",
                "10.0.0.0/0",
                "0.0.0.0/1",
                "128.0.0.0/1",
                "10.0.0.0/7",
                "::/0",
                "2001:db8::/0",
                "::/1",
                "8000::/1",
                "2001::/15",
                "10.0.0.0/8\n",
            )
        ),
        *(
            (
                agent_with(source_cidrs=["2001:db8::/32", mapped]),
                f"[0].source_cidrs[1]: {MAPPED}",
            )
            for mapped in (
                "::ffff:0:0/96",
                "::FFFF:0:0/96",
                "::ffff:a00:0/104",
                "0:0:0:0:0:ffff:0:0/96",
                "0000:0000:0000:0000:0000:ffff:0a00:0000/104",
                "::ffff:a00:1/128",
                "::/16",
                "0::/16",
            )
        ),
        (
            json.dumps([AGENT, AGENT | {"roles": ["admin"]}]),
            "[1].name: [0] already declares this name",
        ),
        (
            agent_with(name="agent\n"),
            NAME_RULE,
        ),
        # The core's answer warm-up reads as these names.
        (agent_with(name="answer_warm_up_0123456789abcdef"), NAME_RULE),
        # The core plans pages ahead as this name (compile-pages-ahead.ts).
        (agent_with(name="compile_ahead"), NAME_RULE),
        *(
            (
                agent_with().replace('["DK"]', bad),
                f"[0].attributes.markets: {ASSIGNED}",
            )
            for bad in ('"1000"', "true", "null", "{a: 1}", ".nan", ".inf", "1_000")
        ),
        # A whole number no double can hold.
        (
            agent_with(attributes={"refund_limit": 10**400}),
            f"[0].attributes.refund_limit: {ASSIGNED}",
        ),
        (
            agent_with(attributes={"refund_limit": 2**53}),
            "[0].attributes.refund_limit: must be at most 9007199254740991",
        ),
        (
            agent_with(attributes={"refund_limit": [1000]}),
            "[0].attributes.refund_limit[0]: must be text",
        ),
        # YAML 1.1's numbers are text in YAML 1.2.
        (agent_with().replace(": 90", ": 1_0"), f"[0].max_key_age_days: {DAYS}"),
        (agent_with().replace(": 90", ": 1:30"), f"[0].max_key_age_days: {DAYS}"),
        (
            agent_with().replace(": 90", ": !!int 1_0"),
            "line 1: tag:yaml.org,2002:int does not read this value",
        ),
    ],
)
def test_service_accounts_the_api_refuses_are_refused(
    tmp_path: Path, text: str, said: str
) -> None:
    found = problem(tmp_path, "service_accounts", text)

    assert found == f"access/service_accounts.yml: {said}"
    if said.endswith(MAPPED):
        with pytest.raises(ProjectError) as raised:
            load_project(tmp_path)
        assert raised.value.field == "access/service_accounts.yml:[0].source_cidrs[1]"


def test_numbers_and_ranges_the_api_takes_load(tmp_path: Path) -> None:
    ranges = [
        "0.0.0.0/8",
        "2001::/16",
        "10.0.0.1/32",
        "FE80::1:2/128",
        "1:2:3:4:5:6:7::/64",
    ]
    text = agent_with(source_cidrs=ranges).replace(": 90", ": 0x5A")
    write(tmp_path, "stack.yml", STACK)
    write(tmp_path, "access/service_accounts.yml", text)

    load_project(tmp_path)


@pytest.mark.parametrize(
    "text",
    [
        "- email: martin.brummerstedt@example\n  roles: [admin]",
        '- email: "martin.brummerstedt@example.com\\n"\n  roles: [admin]',
        "- martin.brummerstedt@example.com",
        "- martin.brummerstedt@example.com: [admin]\n  roles: [admin]",
        f"{RULE}  idp_group: martin.brummerstedt@example.com",
        "- domain: example.com\n  roles: [martin.brummerstedt@example.com]",
        "- domain: example.com\n  roles: [viewer]\n  attributes: martin.brummerstedt",
    ],
)
def test_no_message_names_a_value_from_the_file(tmp_path: Path, text: str) -> None:
    assert "brummerstedt" not in problem(tmp_path, "assignments", text)


@pytest.mark.parametrize("directive", ["%YAML 1.1\n---\n", "%YAML 1.2\n---\n"])
def test_the_two_yaml_versions_the_api_takes_load(
    tmp_path: Path, directive: str
) -> None:
    write(tmp_path, "stack.yml", STACK)
    write(
        tmp_path,
        "access/service_accounts.yml",
        directive + (agent_with() + "\n").replace("\n", "\r\n"),
    )

    load_project(tmp_path)


def test_a_stack_format_that_is_text_is_not_quoted(tmp_path: Path) -> None:
    write(tmp_path, "access/assignments.yml", "[]")
    write(
        tmp_path,
        "stack.yml",
        STACK.replace(f"format: {FORMAT}", "format: brummerstedt"),
    )
    with pytest.raises(ProjectError) as raised:
        load_project(tmp_path)

    assert (
        str(raised.value) == f"stack.yml: format must be a whole number, like {FORMAT}"
    )


@pytest.mark.parametrize("limit", ["1000", "-0.5", "9007199254740991"])
def test_a_service_account_may_hold_a_number(tmp_path: Path, limit: str) -> None:
    write(tmp_path, "stack.yml", STACK)
    text = agent_with().replace('["DK"]', limit)
    write(tmp_path, "access/service_accounts.yml", text)

    load_project(tmp_path)
