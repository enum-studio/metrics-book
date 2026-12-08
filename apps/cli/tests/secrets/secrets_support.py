"""Helpers the secrets tests share; the fixtures are in conftest.py."""

import subprocess
from collections.abc import Callable
from pathlib import Path

from typer.testing import Result

from metrics_book.init import access_files
from metrics_book.project import load_project
from metrics_book.secrets import provider_for

MANIFEST = """\
- name: SOURCES__SHOPIFY__ACCESS_TOKEN
  used_by: [jobs]
  description: Shopify Admin API token with read_orders and read_products
  required: true
  rotate_days: 180
- name: SOURCES__EXAMPLE__API_KEY
  used_by: [jobs]
  description: Embeddings for search
  required: true
  rotate_days: 365
- name: DESTINATION__DUCKDB__CREDENTIALS__TOKEN
  used_by: [jobs]
  description: Optional destination credential
  required: false
  rotate_days: 365
"""

# The metadata block of a file sops wrote under the project's creation rules, as
# far as reading its names checks it. An empty block is refused.
SOPS_METADATA = {"unencrypted_suffix": "_unencrypted"}

# Long enough to be redacted, and shaped so a stray copy is easy to find in a file.
VALUE = "shpat_test_not_a_real_token_8f3a1c"

# The project's name in stack.yml, which differs from its folder's so that a test
# that read the folder's name would fail.
PROJECT_NAME = "acme_shop"

Mb = Callable[..., Result]


def stack_yml(provider: str, warehouse: str = "duckdb", **settings: str) -> str:
    lines = "".join(f"\n  {key}: {value}" for key, value in settings.items())
    return f"""\
format: 2
name: {PROJECT_NAME}
core: 0.1.0
warehouse:
  type: {warehouse}
  settings: {{}}
secrets:
  provider: {provider}{lines}
schedules: []
search:
  provider: openai
  model: text-embedding-3-large
checks:
  off: []
"""


def write_access(project: Path) -> None:
    """The default policies mb init writes, which mb build checks before secrets."""
    for target, text in access_files().items():
        path = project / target
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


def names_held(project: Path, container: str) -> set[str]:
    """The names the container's encrypted file holds a value for."""
    return provider_for(load_project(project)).names(container)


def new_age_key(path: Path) -> Path:
    """A key from the real age-keygen that no container's file is encrypted to."""
    subprocess.run(["age-keygen", "-o", str(path)], capture_output=True, check=True)
    return path


class Terminal:
    """Stands in for a person at a terminal typing a value at the prompt."""

    def __init__(self) -> None:
        self.value = VALUE
        self.prompts: list[str] = []

    def read(self, prompt: str) -> str:
        self.prompts.append(prompt)
        return self.value


Start = Callable[..., subprocess.CompletedProcess[str]]


class FakeClipboard:
    """Stands in for the system clipboard: a seam, so no test touches the real one."""

    def __init__(self, text: str = "") -> None:
        self.text = text
        self.concealed = False
        self.scheduled: list[str] = []

    def read(self) -> str:
        return self.text

    def write(self, value: str) -> None:
        self.text = value
        self.concealed = True

    def clear(self) -> None:
        self.text = ""

    def clear_later(self, digest: str) -> None:
        self.scheduled.append(digest)
