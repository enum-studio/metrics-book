"""mb sizing edits and reads the stack env file, which holds the stack's
secrets: it changes one sizing line and nothing else, and never prints another
value, in a diff, --json or a refusal."""

import json
import os
import stat
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book import sizing
from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.secrets.manifest import PROJECT_RESERVED_NAMES

# Plain lowercase and digits, as a sizing value might look.
SECRET = "hunter2secret"
HOST = ("--host-memory", "32g", "--host-cpus", "8")
runner = CliRunner()


def mb(*arguments: str, env: dict[str, str] | None = None) -> tuple[int, str, dict]:
    result = runner.invoke(app, [*arguments, "--json"], env=env)
    return result.exit_code, result.stdout + result.stderr, json.loads(result.stdout)


@pytest.fixture
def stack_env(tmp_path: Path) -> Path:
    path = tmp_path / "acme.env"
    path.write_text(f"POSTGRES_PASSWORD={SECRET}\nMB_JOBS_MEMORY=4g\n")
    path.chmod(0o600)
    return path


def test_set_changes_one_line_keeps_the_mode_and_shows_only_sizing_lines(
    stack_env: Path,
) -> None:
    flags = ("--env-file", str(stack_env), *HOST)
    code, output, preview = mb(
        "sizing", "set", "MB_JOBS_MEMORY", "8g", *flags, "--dry-run"
    )
    assert code == 0 and SECRET not in output
    assert "-MB_JOBS_MEMORY=4g" in preview["diff"]
    assert "+MB_JOBS_MEMORY=8g" in preview["diff"]
    assert "8g" not in stack_env.read_text()
    code, output, done = mb("sizing", "set", "MB_JOBS_MEMORY", "8g", *flags)
    assert code == 0 and SECRET not in output
    assert stack_env.read_text() == f"POSTGRES_PASSWORD={SECRET}\nMB_JOBS_MEMORY=8g\n"
    assert stat.S_IMODE(stack_env.stat().st_mode) == 0o600
    assert done["services"]["jobs"]["memory_mib"]["value"] == 8 * 1024
    code, _, _ = mb("sizing", "unset", "MB_JOBS_MEMORY", *flags)
    assert stack_env.read_text() == f"POSTGRES_PASSWORD={SECRET}\n"


@pytest.mark.parametrize(
    "value",
    [
        "4g\nMB_JOBS_IMAGE=attacker/image",
        "share\nFAKE_TOKEN=x",
        "4g #note",
        "${AUTH_SECRET}",
        "0",
        "4 g",
        "'4g'",
    ],
)
def test_set_refuses_anything_but_the_settings_grammar(
    stack_env: Path, value: str
) -> None:
    name = "MB_STACK_CPU_MODE" if value.startswith("share") else "MB_JOBS_MEMORY"
    before = stack_env.read_text()
    code, output, document = mb(
        "sizing", "set", name, value, "--env-file", str(stack_env), *HOST
    )
    assert code == 1
    assert document["refusals"][0]["code"] == codes.SIZING_VALUE_INVALID
    assert stack_env.read_text() == before
    assert SECRET not in output


def test_set_checks_the_value_written_even_when_the_shell_sets_it(
    stack_env: Path,
) -> None:
    before = stack_env.read_text()
    code, _, document = mb(
        "sizing",
        "set",
        "MB_JOBS_MEMORY",
        "100g",
        "--env-file",
        str(stack_env),
        *HOST,
        env={"MB_JOBS_MEMORY": "4g"},
    )
    assert code == 1
    assert document["refusals"][0]["code"] == codes.SIZING_PINS_EXCEED_BUDGET
    assert stack_env.read_text() == before
    code, _, done = mb(
        "sizing",
        "set",
        "MB_JOBS_MEMORY",
        "8g",
        "--env-file",
        str(stack_env),
        *HOST,
        env={"MB_JOBS_MEMORY": "4g"},
    )
    assert code == 0 and done["overridden_by_shell"] is True


def test_set_through_a_symlink_edits_the_file_it_names(
    stack_env: Path, tmp_path: Path
) -> None:
    link = tmp_path / "link.env"
    link.symlink_to(stack_env)
    code, _, _ = mb(
        "sizing", "set", "MB_JOBS_MEMORY", "8g", "--env-file", str(link), *HOST
    )
    assert code == 0 and link.is_symlink()
    assert stack_env.read_text() == f"POSTGRES_PASSWORD={SECRET}\nMB_JOBS_MEMORY=8g\n"
    assert stat.S_IMODE(stack_env.stat().st_mode) == 0o600


def test_a_line_inside_a_quoted_value_is_never_read_or_echoed(tmp_path: Path) -> None:
    stack_env = tmp_path / "acme.env"
    stack_env.write_text(
        f'PRIVATE_KEY="-----BEGIN KEY-----\nMB_JOBS_MEMORY={SECRET}\n'
        '-----END KEY-----"\n'
    )
    code, output, document = mb("sizing", "show", "--env-file", str(stack_env), *HOST)
    assert code == 0 and SECRET not in output
    assert document["services"]["jobs"]["memory_mib"]["source"] != "operator override"
    before = stack_env.read_text()
    code, output, _ = mb(
        "sizing", "unset", "MB_JOBS_MEMORY", "--env-file", str(stack_env), *HOST
    )
    assert code == 0 and SECRET not in output
    assert stack_env.read_text() == before


@pytest.mark.parametrize("shape", ["secrets", "header_then_secrets", "env_file"])
def test_apply_writes_only_a_file_of_its_own_and_never_prints_another(
    stack_env: Path, tmp_path: Path, shape: str
) -> None:
    target = {
        "secrets": stack_env,
        "header_then_secrets": tmp_path / "planted.env",
        "env_file": stack_env,
    }[shape]
    if shape == "header_then_secrets":
        target.write_text(
            f"# Written by mb sizing apply.\nPOSTGRES_PASSWORD={SECRET}\n"
        )
    before = target.read_text()
    extra = ("--env-file", str(stack_env)) if shape == "env_file" else ()
    code, output, document = mb("sizing", "apply", "--to", str(target), *extra, *HOST)
    assert code == 1
    assert document["refusals"][0]["code"] == codes.SIZING_ENV_FILE_FOREIGN
    assert target.read_text() == before
    assert SECRET not in output
    assert not [p for p in target.parent.iterdir() if p.name.startswith(".")]


def test_every_name_sizing_writes_or_reads_is_reserved_from_projects() -> None:
    # A project's secrets.yml naming one would set a limit or a Postgres flag.
    assert set(sizing.VARIABLES) <= set(PROJECT_RESERVED_NAMES)


def test_an_anfra_pin_stays_above_its_memory_reservation() -> None:
    code, _, document = mb("sizing", "show", *HOST, env={"MB_ANFRA_MEMORY": "768m"})
    assert code == 1
    refusal = document["refusals"][0]
    assert refusal["code"] == codes.SIZING_VALUE_INVALID
    assert refusal["suggestion"] == "MB_ANFRA_MEMORY=2048m"
    assert os.environ.get("MB_ANFRA_MEMORY") is None


def test_a_refused_value_is_echoed_only_when_sizing_shaped(stack_env: Path) -> None:
    stack_env.write_text(f"MB_JOBS_MEMORY={SECRET}\n")
    code, output, document = mb("sizing", "show", "--env-file", str(stack_env), *HOST)
    assert code == 1
    assert document["refusals"][0]["code"] == codes.SIZING_VALUE_INVALID
    assert SECRET not in output


def test_set_keeps_an_exported_line_to_its_own_name(stack_env: Path) -> None:
    stack_env.write_text(f"POSTGRES_PASSWORD={SECRET}\nexport MB_JOBS_MEMORY=4G\n")
    code, output, _ = mb(
        "sizing", "set", "MB_JOBS_MEMORY", "8G", "--env-file", str(stack_env), *HOST
    )
    assert code == 0 and SECRET not in output
    assert stack_env.read_text() == f"POSTGRES_PASSWORD={SECRET}\nMB_JOBS_MEMORY=8G\n"
