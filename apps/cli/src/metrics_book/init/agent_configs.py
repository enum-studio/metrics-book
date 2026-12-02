"""The agent tool configs and the devcontainer mb init writes into a project.

Claude Code's .claude/settings.json is a plain copy (assets/project) of the
core's deny list with a project's allow list. These are templates: the
project's name and the command that installs its mb are filled in. Each names
the local connector, whose port `mb dev up` prints. The core's own configs are
their sources: apps/cli/scripts/sync_assets.py writes the templates from them.
"""

from string import Template

from metrics_book.assets import ASSETS

# The uv that stack/dev/setup.sh installs in the core's checkout, so a project
# and the core start from the same one.
UV_VERSION = "0.12.8"

INSTALL_MB = Template(
    "curl --fail --silent --show-error --location "
    "https://astral.sh/uv/$uv/install.sh | sh "
    "&& ~/.local/bin/uv tool install metrics-book==$core"
)

# Where each file goes in the project, and its source in assets/agent_configs.
TEMPLATES = {
    ".mcp.json": "mcp.json",
    ".codex/config.toml": "codex_config.toml",
    ".codex/rules/default.rules": "codex_rules.rules",
    ".cursor/mcp.json": "cursor_mcp.json",
    ".cursor/cli.json": "cursor_cli.json",
    ".cursorignore": "cursor_ignore",
    ".cursor/environment.json": "cursor_environment.json",
    ".devcontainer/devcontainer.json": "devcontainer.json",
}
# The sources with $name and $install_mb in them. The others are written as they
# are: a deny rule such as `echo $*` has a $ that no template fills.
FILLED_IN = frozenset({"cursor_environment.json", "devcontainer.json"})


def agent_config_files(name: str, core: str) -> dict[str, str]:
    """The files by their path in a project called name that pins core."""
    install_mb = INSTALL_MB.substitute(uv=UV_VERSION, core=core)
    files = {}
    for target, source in TEMPLATES.items():
        text = (ASSETS / "agent_configs" / source).read_text()
        if source in FILLED_IN:
            text = Template(text).substitute(name=name, install_mb=install_mb)
        files[target] = text
    return files
