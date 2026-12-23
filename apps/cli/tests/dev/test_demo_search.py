import re
from pathlib import Path

import pytest
from dev_support import COMMIT

from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import project_images
from metrics_book.dev.stack import Stack
from metrics_book.project import ProjectError


@pytest.mark.parametrize("open_demo", [True, False])
def test_only_an_open_demo_opens_its_stack_without_search(
    acme: Path, open_demo: bool
) -> None:
    # access/anonymous.yml lets a demo leave search out; any other project needs it.
    path = acme / "stack.yml"
    # Edited as text: a YAML round trip would turn the key `off` into false.
    text = re.sub(r"^search:\n(?:  .*\n)*", "", path.read_text(), flags=re.M)
    assert "search:" not in text
    path.write_text(text)
    if open_demo:
        (acme / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    (acme / "overlay").write_text("services: {}\n")
    stack = Stack(
        acme,
        derive_dev_identity(acme),
        project_images("acme", COMMIT),
        acme / "overlay",
        (),
        with_monitoring=True,
    )
    if not open_demo:
        for opening in (stack.environment, lambda: stack.compose("down")):
            with pytest.raises(ProjectError) as refused:
                opening()
            assert refused.value.field == "stack.yml:search"
        return
    assert stack.environment()["ALERT_RECEIVER"] == "webhook"
    assert stack.compose("down")[0] == "docker"
