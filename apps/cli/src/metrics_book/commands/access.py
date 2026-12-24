import json
from enum import StrEnum
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote import JsonObject
from metrics_book.remote.access import (
    action_rights_text,
    apply_change,
    change_file,
    explain_person,
    issue_password_link,
    list_action_rights,
    list_pauses,
    list_roles,
    paused_text,
    pauses_text,
    person_actions,
    person_actions_text,
    person_text,
    preview_change,
    preview_text,
    read_access,
    set_paused,
    test_address,
)
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption

app = typer.Typer(
    help=(
        "Manage people's database access as a signed-in person. "
        "Writes require explicit access:write approval. "
        "--preview on a change says what it opens in the project's apps, and for whom. "
        "Nobody gives a sensitive permission to themselves while another administrator "
        "could. "
        "Agents run access-changing commands only when a person tells them to."
    )
)
ATTRIBUTE_PARSE_SUGGESTION = (
    "Use a JSON file of attributes, each a string array or one number."
)
people = typer.Typer(help="Read people and explicitly suspend or unsuspend sign-in.")
assignments = typer.Typer(help="Read and change provider-bound role assignments.")
invitations = typer.Typer(
    help="Manage pending address invitations with manual delivery."
)
app.add_typer(people, name="people")
app.add_typer(assignments, name="assignments")
app.add_typer(invitations, name="invitations")
policies = typer.Typer(
    help="Write an action's own policy, and refresh the core's policy files."
)
app.add_typer(policies, name="policies")

RoleOption = Annotated[
    list[str], typer.Option("--role", help="Replacement role; repeat for each role.")
]
AttributesOption = Annotated[
    Path | None,
    typer.Option(
        "--attributes",
        help="JSON file of attributes, each a string array or one number, the most "
        'the person may, like {"markets": ["DK"], "refund_limit": 1000}; default is '
        "an empty object.",
    ),
]
RevisionOption = Annotated[
    str,
    typer.Option(
        "--revision", help="Current displayed revision; stale revisions refuse."
    ),
]
LimitOption = Annotated[int, typer.Option("--limit", help="Page size, from 1 to 200.")]
CursorOption = Annotated[
    str | None, typer.Option("--cursor", help="Cursor from the previous page.")
]
PreviewOption = Annotated[
    bool,
    typer.Option(
        "--preview",
        help="Ask the deployment what the change would open in the project's apps, for "
        "whom, and who is told; change nothing. Needs a login, not access:write. "
        "Not with --dry-run.",
    ),
]
ACCESS_CODES = (*codes.REMOTE_CODES, *codes.ACCESS_CODES)
CHANGE_CODES = (codes.USAGE, *ACCESS_CODES)


class Pausable(StrEnum):
    """What a person can pause."""

    app = "app"
    connection = "connection"


KindArgument = Annotated[Pausable, typer.Argument(help="app or connection.")]
NameArgument = Annotated[
    str, typer.Argument(help="Its file's name, as mb access pauses lists it.")
]


def answer(name: str, result: Result, json_output: bool) -> None:
    diff = result.details.get("diff")
    emit(
        name,
        result,
        json_output=json_output,
        text=diff if isinstance(diff, str) else json.dumps(result.details, indent=2),
    )


def write(
    name: str,
    change: JsonObject,
    url: str | None,
    dry_run: bool,
    json_output: bool,
    preview: bool,
) -> None:
    if preview and dry_run:
        raise refuse(
            codes.USAGE,
            "--preview asks the deployment and --dry-run makes no request, so only "
            "one of them",
            field="--preview",
            suggestion="Keep --preview to see what the change opens, or --dry-run to "
            "see the request.",
            exit_code=2,
        )
    if preview:
        result = preview_change(change, url=url)
        data = result.details["data"]
        assert isinstance(data, dict)
        emit(name, result, json_output=json_output, text=preview_text(data))
    answer(name, apply_change(change, url=url, dry_run=dry_run), json_output)


@people.command("list")
@refusing("access people list", ACCESS_CODES)
def list_people(
    url: UrlOption = None,
    limit: LimitOption = 50,
    cursor: CursorOption = None,
    json_output: JsonOption = False,
) -> None:
    """List people visible to the signed-in administrator.

    Example: mb access people list --json
    """
    answer(
        "access people list",
        read_access("people", url=url, limit=limit, cursor=cursor),
        json_output,
    )


@people.command("view")
@refusing("access people view", ACCESS_CODES)
def view_person(
    identifier: str, url: UrlOption = None, json_output: JsonOption = False
) -> None:
    """Find a person by ID in the authorized people pages.

    Example: mb access people view person_id --json
    """
    answer(
        "access people view",
        read_access("people", url=url, identifier=identifier),
        json_output,
    )


@people.command("explain")
@refusing("access people explain", ACCESS_CODES)
def explain(
    person: Annotated[str, typer.Argument(help="The person's address or ID.")],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Show what one person can do now, and which of their roles gives it.

    The policies decide it, as for the person's next request. --json holds what
    the roles open together, what each opens alone, the policy tags whose values
    stay hidden from them, and the rules that give the roles and attributes.

    A number among the attributes is the most they may, and "At most" names the
    rule that gives the one that holds. A number nobody gave them is not listed: a
    policy that needs it refuses them, so it is neither no limit nor 0.

    Example: mb access people explain person@example.com --json
    """
    result = explain_person(person, url=url)
    data = result.details["data"]
    assert isinstance(data, dict)
    emit(
        "access people explain",
        result,
        json_output=json_output,
        text=person_text(data),
    )


@people.command("actions")
@refusing("access people actions", ACCESS_CODES)
def actions_of(
    person: Annotated[str, typer.Argument(help="The person's address or ID.")],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Show what one person may do with each action now, and through which role.

    It is what mb actions show tells that person themselves, with no row named:
    their own values, how much each time and what is left of their totals. Where a
    rule cannot be read it says that more rules apply. It says why, where they may
    not. A help and never the decision, which each press makes with the real values.

    Example: mb access people actions person@example.com --json
    """
    result = person_actions(person, url=url)
    data = result.details["data"]
    assert isinstance(data, dict)
    emit(
        "access people actions",
        result,
        json_output=json_output,
        text=person_actions_text(data),
    )


@people.command("suspend")
@refusing("access people suspend", CHANGE_CODES)
def suspend(
    identifier: str,
    reason: Annotated[
        str, typer.Option("--reason", help="Audit reason for suspension.")
    ],
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    preview: PreviewOption = False,
    json_output: JsonOption = False,
) -> None:
    """Suspend sign-in and revoke the person's connections. Repeats are safe.

    Example: mb access people suspend person_id --reason "Operator request" --json
    """
    write(
        "access people suspend",
        {"kind": "suspend", "person_id": identifier, "reason": reason},
        url,
        dry_run,
        json_output,
        preview,
    )


@people.command("unsuspend")
@refusing("access people unsuspend", CHANGE_CODES)
def unsuspend(
    identifier: str,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    preview: PreviewOption = False,
    json_output: JsonOption = False,
) -> None:
    """Restore sign-in eligibility. Repeats are safe.

    Example: mb access people unsuspend person_id --dry-run --json
    """
    write(
        "access people unsuspend",
        {"kind": "unsuspend", "person_id": identifier},
        url,
        dry_run,
        json_output,
        preview,
    )


@assignments.command("list")
@refusing("access assignments list", ACCESS_CODES)
def list_assignments(
    url: UrlOption = None,
    limit: LimitOption = 50,
    cursor: CursorOption = None,
    json_output: JsonOption = False,
) -> None:
    """List assignments, including stable IDs and revisions.

    Example: mb access assignments list --json
    """
    answer(
        "access assignments list",
        read_access("assignments", url=url, limit=limit, cursor=cursor),
        json_output,
    )


@invitations.command("list")
@refusing("access invitations list", ACCESS_CODES)
def list_invitations(
    url: UrlOption = None,
    limit: LimitOption = 50,
    cursor: CursorOption = None,
    json_output: JsonOption = False,
) -> None:
    """List pending address invitations, including expiry.

    Example: mb access invitations list --json
    """
    answer(
        "access invitations list",
        read_access("invitations", url=url, limit=limit, cursor=cursor),
        json_output,
    )


@assignments.command("view")
@refusing("access assignments view", ACCESS_CODES)
def view_assignment(
    identifier: str, url: UrlOption = None, json_output: JsonOption = False
) -> None:
    """Find an assignment by stable ID in the authorized pages.

    Example: mb access assignments view f6cce546-f39c-444e-9d01-65ab4af16c7a --json
    """
    answer(
        "access assignments view",
        read_access("assignments", url=url, identifier=identifier),
        json_output,
    )


@invitations.command("view")
@refusing("access invitations view", ACCESS_CODES)
def view_invitation(
    identifier: str, url: UrlOption = None, json_output: JsonOption = False
) -> None:
    """Find a pending invitation by stable ID in the authorized pages.

    Example: mb access invitations view f6cce546-f39c-444e-9d01-65ab4af16c7a --json
    """
    answer(
        "access invitations view",
        read_access("invitations", url=url, identifier=identifier),
        json_output,
    )


@assignments.command("create")
@refusing("access assignments create", CHANGE_CODES)
def create_assignment(
    provider: Annotated[
        str, typer.Option("--provider", help="Provider that proves the identity.")
    ],
    role: RoleOption,
    email: Annotated[
        str | None, typer.Option("--email", help="Address matcher.")
    ] = None,
    domain: Annotated[
        str | None, typer.Option("--domain", help="Domain matcher.")
    ] = None,
    idp_group: Annotated[
        str | None, typer.Option("--idp-group", help="Provider group matcher.")
    ] = None,
    attributes: AttributesOption = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    preview: PreviewOption = False,
    json_output: JsonOption = False,
) -> None:
    """Create exactly one address, domain or group assignment. Duplicate creates refuse.

    Example: mb access assignments create --domain x.io --provider oidc --role viewer
    """
    change: JsonObject = {
        "kind": "create",
        "provider": provider,
        "roles": list(role),
        "attributes": change_file(attributes, suggestion=ATTRIBUTE_PARSE_SUGGESTION),
    }
    change.update(
        {
            key: value
            for key, value in {
                "email": email,
                "domain": domain,
                "idp_group": idp_group,
            }.items()
            if value is not None
        }
    )
    write("access assignments create", change, url, dry_run, json_output, preview)


@invitations.command("create")
@refusing("access invitations create", CHANGE_CODES)
def create_invitation(
    email: Annotated[
        str, typer.Option("--email", help="Address that must prove provider ownership.")
    ],
    provider: Annotated[str, typer.Option("--provider", help="Sign-in provider.")],
    role: RoleOption,
    attributes: AttributesOption = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    preview: PreviewOption = False,
    json_output: JsonOption = False,
) -> None:
    """Create an address grant with manual delivery. No email is sent.

    Example: mb access invitations create --email a@x.test --provider oidc --role viewer
    """
    write(
        "access invitations create",
        {
            "kind": "create",
            "email": email,
            "provider": provider,
            "roles": list(role),
            "attributes": change_file(
                attributes, suggestion=ATTRIBUTE_PARSE_SUGGESTION
            ),
        },
        url,
        dry_run,
        json_output,
        preview,
    )


@assignments.command("edit")
@refusing("access assignments edit", CHANGE_CODES)
def edit_assignment(
    identifier: str,
    revision: RevisionOption,
    role: RoleOption,
    attributes: AttributesOption = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    preview: PreviewOption = False,
    json_output: JsonOption = False,
) -> None:
    """Replace roles and attributes at an explicit revision. Never retries writes.

    Example: mb access assignments edit ID --revision 1 --role viewer --dry-run
    """
    write(
        "access assignments edit",
        {
            "kind": "update",
            "id": identifier,
            "revision": revision,
            "roles": list(role),
            "attributes": change_file(
                attributes, suggestion=ATTRIBUTE_PARSE_SUGGESTION
            ),
        },
        url,
        dry_run,
        json_output,
        preview,
    )


@assignments.command("revoke")
@refusing("access assignments revoke", CHANGE_CODES)
def revoke_assignment(
    identifier: str,
    revision: RevisionOption,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    preview: PreviewOption = False,
    json_output: JsonOption = False,
) -> None:
    """Revoke an assignment at its displayed revision. Repeats are safe.

    Example: mb access assignments revoke ID --revision 1 --dry-run --json
    """
    write(
        "access assignments revoke",
        {"kind": "revoke", "id": identifier, "revision": revision},
        url,
        dry_run,
        json_output,
        preview,
    )


@invitations.command("revoke")
@refusing("access invitations revoke", CHANGE_CODES)
def revoke_invitation(
    identifier: str,
    revision: RevisionOption,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    preview: PreviewOption = False,
    json_output: JsonOption = False,
) -> None:
    """Revoke an invitation at its displayed revision. Repeats are safe.

    Example: mb access invitations revoke ID --revision 1 --dry-run --json
    """
    write(
        "access invitations revoke",
        {"kind": "revoke", "id": identifier, "revision": revision},
        url,
        dry_run,
        json_output,
        preview,
    )


@app.command("roles")
@refusing("access roles", ACCESS_CODES)
def roles(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List the roles access can be given with, and what each opens by itself.

    Each role says where its name comes from (source), the domain, policy tag or
    metric folder it covers (scope), and how many people, open invitations and
    service accounts hold it.

    Example: mb access roles --json
    """
    answer("access roles", list_roles(url=url), json_output)


@app.command("actions")
@refusing("access actions", ACCESS_CODES)
def actions(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List the actions, and what each role may do with them.

    Each role that may run an action has a line: how many people hold it, on which
    rows, how much each time and how much in total. A person's own values stand as
    names, such as own markets. The words are read from the action's policy, and
    what cannot be read says that more rules apply.

    Example: mb access actions --json
    """
    result = list_action_rights(url=url)
    data = result.details["data"]
    assert isinstance(data, dict)
    emit(
        "access actions",
        result,
        json_output=json_output,
        text=action_rights_text(data),
    )


@app.command("test")
@refusing("access test", ACCESS_CODES)
def test(
    email: Annotated[
        str, typer.Option("--email", help="Address to preview conditionally.")
    ],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read the conditional address match report; never grants access.

    Example: mb access test --email person@example.com --json
    """
    answer("access test", test_address(email, url=url), json_output)


@app.command("password-link")
@refusing("access password-link", ACCESS_CODES)
def password_link(
    email: str,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Issue a one-time set-password link for a person who signs in with a password.

    Needs password in stack.yml's sign_in.providers, an admin and the person's
    explicit access:write grant (mb login --scopes access:write). The address
    must have an active assignment or a pending invitation for provider
    password. The link works once, lives 24 hours and revokes the address's
    earlier links; setting a password with it ends the person's sessions, so
    the same command resets a forgotten password. It outlasts the grant's hour,
    and ends unused when the grant is revoked or its maker signs out
    everywhere. Nothing is emailed: the link
    is printed here once and never stored or logged. Give it to the person
    yourself. Agents run this only when a person tells them to.

    Example: mb access password-link person@example.com --dry-run --json
    """
    result = issue_password_link(email, url=url, dry_run=dry_run)
    data = result.details.get("data")
    if isinstance(data, dict):
        text = (
            f"Set-password link for {data['email']}, until {data['expires_at']}. "
            "It works once; give it to the person yourself, nothing was emailed.\n"
            f"{data['link']}"
        )
    else:
        diff = result.details.get("diff")
        text = diff if isinstance(diff, str) else json.dumps(result.details, indent=2)
    emit("access password-link", result, json_output=json_output, text=text)


@app.command("pauses")
@refusing("access pauses", ACCESS_CODES)
def pauses(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List the project's apps and connections, and which are paused by whom and why.

    waiting counts the sends still pending that a pause ends as not sent: for an app
    those of the actions on it, for a connection its own and those of every handler
    that may call it. A connection also shows its host and the actions that go
    through it. With --json an app also says its owner and permissions: what people
    can do there, the roles that give each as the policies decide, and how many
    people hold the role, or null where only some of them have it or there were too
    many to ask about.

    Example: mb access pauses --json
    """
    result = list_pauses(url=url)
    data = result.details["data"]
    assert isinstance(data, dict)
    emit("access pauses", result, json_output=json_output, text=pauses_text(data))


def _set_paused(
    command: str,
    kind: Pausable,
    name: str,
    hold: bool,
    url: str | None,
    dry_run: bool,
    json_output: bool,
    reason: str | None = None,
) -> None:
    result = set_paused(
        kind.value, name, hold=hold, url=url, dry_run=dry_run, reason=reason
    )
    data = result.details.get("data")
    emit(
        command,
        result,
        json_output=json_output,
        text=paused_text(kind.value, data)
        if isinstance(data, dict)
        else str(result.details["diff"]),
    )


@app.command("pause")
@refusing("access pause", ACCESS_CODES)
def pause(
    kind: KindArgument,
    name: NameArgument,
    reason: Annotated[
        str | None,
        typer.Option(
            help="Why: one line, at most 200 characters, for those who can read "
            "Access or the audit log."
        ),
    ] = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Stop an app or a connection at once, for everyone. Repeats are safe.

    Needs an admin and the person's explicit access:write grant (mb login
    --scopes access:write). A paused app opens for nobody, its server is refused,
    what waits in it is not shown or told, and its feeds keep their last rows. A
    paused app or connection takes no new action, and what waits to be sent to it
    ends as failed with the reason paused: nothing was sent. What is being sent
    already goes on.
    It changes no file, and a deploy keeps it. A restore keeps the pauses of its
    backup. Other people are told at most who made it, by display name, never
    --reason. To change a reason, resume and pause again. Agents run this only
    when a person tells them to.

    Example: mb access pause connection shop --reason "Double orders" --dry-run --json
    """
    _set_paused("access pause", kind, name, True, url, dry_run, json_output, reason)


@app.command("resume")
@refusing("access resume", ACCESS_CODES)
def resume(
    kind: KindArgument,
    name: NameArgument,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Let a paused app or connection work again. Repeats are safe.

    Needs the same grant as mb access pause. An app's open work is listed again. A
    send that the pause ended stays ended: press the action again. Agents run this
    only when a person tells them to.

    Example: mb access resume app purchasing --dry-run --json
    """
    _set_paused("access resume", kind, name, False, url, dry_run, json_output)


@app.command("bootstrap")
@refusing("access bootstrap", codes.ACCESS_CODES)
def bootstrap(
    email: Annotated[str, typer.Option("--email", help="First admin address.")],
    provider: Annotated[
        str, typer.Option("--provider", help="Provider that proves ownership.")
    ],
    if_needed: Annotated[
        bool,
        typer.Option(
            "--if-needed",
            help="Keep an existing live dev claim; requires both dev locks.",
        ),
    ] = False,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Stage the first admin locally. No session is issued.

    Example: mb access bootstrap --email a@x.test --provider oidc --dry-run --json
    """
    from metrics_book.project.local_access import local_claim

    answer(
        "access bootstrap",
        local_claim(email, provider, reason=None, dry_run=dry_run, if_needed=if_needed),
        json_output,
    )


@app.command("recover-admin")
@refusing("access recover-admin", codes.ACCESS_CODES)
def recover_admin(
    email: Annotated[str, typer.Option("--email", help="Recovery admin address.")],
    provider: Annotated[
        str, typer.Option("--provider", help="Provider that proves ownership.")
    ],
    reason: Annotated[
        str, typer.Option("--reason", help="Operator's audited recovery reason.")
    ],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Add a local pending admin claim while preserving initialized state and anchors.

    Example: mb access recover-admin --email a@x.test --provider oidc --reason recovery
    """
    from metrics_book.project.local_access import local_claim

    answer(
        "access recover-admin",
        local_claim(email, provider, reason=reason, dry_run=dry_run),
        json_output,
    )


@app.command("title")
@refusing("access title", ACCESS_CODES)
def title(
    email: str,
    title: str,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Set a person's title as an admin with access:write.

    Agents run this only when a person tells them to.

    Example: mb access title person@example.com "Finance lead" --dry-run --json
    """
    from metrics_book.commands.owners import metric_people_request

    answer(
        "access title",
        metric_people_request(
            "set_person_title",
            url=url,
            parameters={"email": email},
            body={"title": title},
            dry_run=dry_run,
        ),
        json_output,
    )


@policies.command("sync")
@refusing(
    "access policies sync",
    (
        codes.PROJECT_UNUSABLE,
        codes.FILESYSTEM,
        codes.SYMLINK,
        codes.ACCESS_POLICIES_OVERWRITE,
    ),
)
def sync_policies(
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
    overwrite: Annotated[
        list[str] | None,
        typer.Option(
            "--overwrite",
            help="A shipped file the project changed to replace, as "
            "access/policies/<name>; repeat for each.",
        ),
    ] = None,
) -> None:
    """Copy the core's access policies and their tests over the project's.

    mb init copies the policies and the project owns them, so an older project
    can lack rules a newer core needs, such as domain.yaml and the declared and
    restricted reader rules (domains.policies_outdated). Writes every file under
    access/policies and access/tests that differs from the core's copy, all or
    none, and keeps files the core does not ship. A shipped file the project
    has with other contents may hold its own narrowed rules: the sync refuses
    it (access.policies_overwrite) and writes nothing unless --overwrite names
    it. Read the --dry-run diff first and carry the project's rules over, for
    example a wider rule in domain.yaml. --json lists under retired_tags every
    dataset, model or field still tagged sensitivity:, which the current
    policies ignore. Changes only files; no access is granted until the next mb
    build and deploy.

    Example: mb access policies sync --dry-run --json
    Example: mb access policies sync --overwrite access/policies/dataset_readers.yaml
    """
    from metrics_book.access_policies import sync_policies as sync
    from metrics_book.commands import project_unusable
    from metrics_book.project import ProjectError, find_root

    try:
        root = find_root()
    except ProjectError as error:
        raise project_unusable(error) from error
    result = sync(root, dry_run=dry_run, overwrite=overwrite or ())
    diff = result.details.get("diff")
    changes = diff.rstrip("\n") if isinstance(diff, str) and diff else ""
    lines = [changes or "Nothing to change."]
    retired = result.details.get("retired_tags")
    lines += [
        f"{each['code']}: {each['field']}: {each['value']}; {each['suggestion']}"
        for each in (retired if isinstance(retired, list) else [])
    ]
    emit(
        "access policies sync",
        result,
        json_output=json_output,
        text="\n".join(lines),
    )


@policies.command("new")
@refusing(
    "access policies new",
    (
        codes.ACCESS_POLICY_EXISTS,
        codes.ACCESS_POLICY_NAME,
        codes.PROJECT_UNUSABLE,
        codes.FILESYSTEM,
        codes.SYMLINK,
    ),
)
def new_policy(
    name: Annotated[
        str, typer.Argument(help="The policy: what `policy:` in the action names.")
    ],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Write an action's own Cerbos policy and its test, to change into your rule.

    Writes access/policies/actions/NAME.yaml and access/tests/NAME_test.yaml, both
    or neither, with one case allowed and one refused. They pass mb check once an
    action names the policy, with a warning (actions.policy_placeholder) until you
    write the rule's sentence. Where the action says roles: everyone it is refused
    until then, and a test must refuse a person. It never overwrites a file.

    Where an action already says `policy: NAME`, the rule has a condition for each
    value under its `decide_on`, with a value of its own to compare with: change
    those. Otherwise the rule reads no value and lets in every person with the role,
    so it narrows nothing yet: `narrows` in the answer is then false. `next` lists
    what is left to do. Changes only files: a person reviews and merges a policy.

    Example: mb access policies new refund --json
    """
    from metrics_book.commands import project_unusable
    from metrics_book.new_action_policy import write_policy
    from metrics_book.project import ProjectError, find_root

    try:
        result = write_policy(find_root(), name, dry_run=dry_run)
    except ProjectError as error:
        raise project_unusable(error) from error
    steps = result.details["next"]
    assert isinstance(steps, list)
    emit(
        "access policies new",
        result,
        json_output=json_output,
        text=str(result.details["diff"]).rstrip("\n")
        if dry_run
        else "\n".join(
            [
                *(f"wrote {each}" for each in result.changed),
                *(f"{at}. {step}" for at, step in enumerate(steps, 1)),
            ]
        ),
    )
