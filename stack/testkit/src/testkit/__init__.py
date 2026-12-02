"""The shared test setup layer. Tests get expensive setup from here, never
build their own: each thing is built once per content key, kept across workers
and runs, and every test gets a copy. stack/testkit/AGENTS.md has the rules."""

from testkit import anfra
from testkit.examples import example
from testkit.images import core_image, image
from testkit.projects import project
from testkit.semantic import semantic
from testkit.wheels import Wheel, wheel

__all__ = [
    "Wheel",
    "anfra",
    "core_image",
    "example",
    "image",
    "project",
    "semantic",
    "wheel",
]
