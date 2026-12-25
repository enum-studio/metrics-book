"""Which container starts with which model provider's key (core.yml).

Ask AI's key reaches the api alone, and jobs never holds a key for Ask AI's sake
(docs/specs/2026-12-23-ask-in-search.md, security test 12).
"""

from pathlib import Path

import pytest
from secrets_support import Mb, Terminal, names_held, stack_yml
from test_core_secrets import listed


def ask_stack(search: str, ask: str | None) -> str:
    text = stack_yml("sops").replace("provider: openai", f"provider: {search}")
    if ask is None:
        return text
    model = {
        "anthropic": "claude-sonnet-5-6",
        "openai": "gpt-6-luna",
        "gemini": "gemini-3.8-flash",
    }[ask]
    return f"{text}ask_in_search:\n  provider: {ask}\n  model: {model}\n"


@pytest.mark.parametrize(
    ("search", "ask", "api", "jobs"),
    [
        ("openai", None, {"OPENAI_API_KEY"}, {"OPENAI_API_KEY"}),
        (
            "openai",
            "anthropic",
            {"OPENAI_API_KEY", "ANTHROPIC_API_KEY"},
            {"OPENAI_API_KEY"},
        ),
        (
            "gemini",
            "openai",
            {"GEMINI_API_KEY", "OPENAI_API_KEY"},
            {"GEMINI_API_KEY"},
        ),
        ("openai", "openai", {"OPENAI_API_KEY"}, {"OPENAI_API_KEY"}),
        (
            "openai",
            "gemini",
            {"OPENAI_API_KEY", "GEMINI_API_KEY"},
            {"OPENAI_API_KEY"},
        ),
    ],
)
def test_ask_ai_gives_its_key_to_the_api_and_never_to_jobs_for_it(
    project: Path,
    keys_dir: Path,
    mb: Mb,
    search: str,
    ask: str | None,
    api: set[str],
    jobs: set[str],
) -> None:
    (project / "stack.yml").write_text(ask_stack(search, ask))

    names = listed(mb)

    providers = {"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"}
    assert providers & names["api"] == api
    assert providers & names["jobs"] == jobs


@pytest.mark.parametrize(
    ("search", "ask", "key"),
    [
        ("gemini", "openai", "OPENAI_API_KEY"),
        ("openai", "gemini", "GEMINI_API_KEY"),
    ],
)
def test_set_writes_a_key_only_ask_ai_uses_to_the_api_alone(
    project: Path,
    keys_dir: Path,
    mb: Mb,
    terminal: Terminal,
    search: str,
    ask: str,
    key: str,
) -> None:
    (project / "stack.yml").write_text(ask_stack(search, ask))

    result = mb("set", key)

    assert result.exit_code == 0, result.output
    assert key in names_held(project, "api")
    assert key not in names_held(project, "jobs")
