from pathlib import Path

import yaml

from metrics_book.init import make_project
from metrics_book.templates.install import install_template
from metrics_book.templates.library import find_template, installed_templates


def prepare() -> None:
    root = Path.cwd()
    project, _ = make_project(root, "agent_eval", code_owner="@metrics-book-eval")
    install_template(project, find_template("ecommerce"), installed_templates())
    config_path = root / "transform/dbt_project.yml"
    settings = yaml.safe_load(config_path.read_text())
    settings["models"]["agent_eval"].pop("+pre-hook")
    config_path.write_text(yaml.safe_dump(settings, sort_keys=False))
    # No local connector participates in a coding evaluation.
    (root / ".mcp.json").unlink()
    config = root / ".codex/config.toml"
    config.write_text(
        config.read_text().replace(
            '[mcp_servers.metrics_book]\nurl = "http://localhost:<port>/api/mcp"',
            "[mcp_servers.metrics_book]\nenabled = false",
        )
    )
