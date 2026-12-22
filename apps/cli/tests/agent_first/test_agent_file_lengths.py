"""The agent files an agent loads on its own stay short.

Claude Code recommends under 200 lines per instruction file, and Codex stops
adding AGENTS.md files at 32 KiB in all. Text that only some work needs goes
in a topic file under docs/agents/, with a line in the main file that says
when to read it.
"""

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
MAX_LINES = 220
MAX_BYTES = 16 * 1024
# Generated or frozen copies: the managed block's size is checked where it is made.
SKIPPED = ("examples/", "/fixtures/")


def agent_files() -> list[Path]:
    listed = subprocess.run(
        ["git", "ls-files", "AGENTS.md", "*/AGENTS.md"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    return [ROOT / name for name in listed if not any(part in name for part in SKIPPED)]


def test_every_agent_file_is_short() -> None:
    too_long = [
        f"{path.relative_to(ROOT)}: {lines} lines, {size} bytes"
        for path in agent_files()
        for text in [path.read_text()]
        for lines, size in [(text.count("\n") + 1, len(text.encode()))]
        if lines > MAX_LINES or size > MAX_BYTES
    ]
    assert not too_long, (
        f"over {MAX_LINES} lines or {MAX_BYTES} bytes; move what only some work needs "
        "to docs/agents/ and point to it from the file:\n" + "\n".join(too_long)
    )


def test_the_root_file_points_to_each_topic_file() -> None:
    root = (ROOT / "AGENTS.md").read_text()
    missing = [
        topic.name
        for topic in (ROOT / "docs/agents").glob("*.md")
        if f"docs/agents/{topic.name}" not in root
    ]
    assert not missing, f"AGENTS.md names no reading time for: {missing}"
