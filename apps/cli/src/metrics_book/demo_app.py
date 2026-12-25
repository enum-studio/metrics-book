"""The Orders app of the public demo: the files that let a visitor without a sign-in
open one app as a guest and send a pretend order (docs/decisions/auth.md, "Give a
visitor of the demo an id of their own in an app").

They are the only app and action files, and the only policies of the version `guest`,
that a project with access/anonymous.yml may hold (metrics_book.checks.access), each
byte for byte as mb ships it. mb init, mb apps new and mb templates install never write
them."""

from pathlib import Path
from typing import Final

import yaml

from metrics_book.assets import ASSETS
from metrics_book.init.compose import project_compose

SOURCE: Final = ASSETS / "demo_app"
APP: Final = "app_starter"
# The policies' suite tells mb check what they answer; the image does not hold it.
FILES: Final = (
    f"apps/{APP}.yml",
    f"actions/{APP}_send_order.yml",
    "access/policies/app_guest.yaml",
    "access/policies/app_permission_guest.yaml",
    "access/tests/app_guest_test.yaml",
)
# What works together, so a demo has all of it or none.
WHOLE: Final = FILES[:4]
# The one secret such a project may name: what calls to the app are signed with. It is
# made for the demo and opens nothing but the pretend app.
SIGNING_SECRET: Final = f"CONNECTION__{APP.upper()}__SIGNING_KEY"
SECRETS: Final = "secrets.yml"
# The app's own entry in the sidebar, beside the sample's groups and not in them.
_GROUP: Final = (
    "    # prettier-ignore\n"
    '    {"name": "Purchasing", "pages": '
    f'[{{"app": "{APP}", "screen": "orders"}}]}},\n'
)
_SECRET: Final = {
    "name": SIGNING_SECRET,
    "used_by": ["jobs"],
    "description": "What calls to the operations of the demo's app are signed with",
    "required": False,
    "rotate_days": 180,
    "how_to_get": "Make one with echo whsec_$(openssl rand -base64 32), and give the "
    "app the same one as METRICS_BOOK_SIGNING_KEY",
}
_SAMPLE_GROUPS_END: Final = " shell groups end\n"


def demo_app_files() -> dict[str, bytes]:
    return {relative: (SOURCE / relative).read_bytes() for relative in FILES}


def with_demo_app(shell: str) -> str:
    """The sample's shell.yml with the app in its sidebar."""
    before, end, after = shell.partition(_SAMPLE_GROUPS_END)
    if not end:
        raise ValueError("shell.yml has no groups of the installed sample")
    return before + end + _GROUP + after


def add_demo_app(root: Path) -> None:
    """Writes the app into a demo's project, as stack/dev/demo_stack.py makes one."""
    shell = root / "shell.yml"
    text = with_demo_app(shell.read_text())
    name = yaml.safe_load((root / "stack.yml").read_text())["name"]
    for relative, content in demo_app_files().items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    shell.write_text(text)
    # As mb apps new writes it: with what jobs needs to send an action.
    (root / "compose.yml").write_text(
        project_compose(name, connection_actions_enabled=True)
    )
    # An open demo's project names no other secret, so its list is empty before.
    secrets = root / SECRETS
    head = secrets.read_text().rstrip().removesuffix("[]")
    secrets.write_text(head + yaml.safe_dump([_SECRET], sort_keys=False))
