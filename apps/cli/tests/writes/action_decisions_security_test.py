"""`mb check` asks the api's own decision, in containers that reach nothing else.

The first tests read the docker commands. The last ones run them, with this checkout's
api image and the pinned Cerbos, and take one protection out at a time: an own case that
notices nothing would be worth nothing."""

import json
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import testkit
import yaml

from metrics_book.checks import action_decisions, outbound_tests
from metrics_book.checks.action_decisions import NotProvenError, decide
from metrics_book.dev.images import ProofImage
from metrics_book.init.compose import project_compose

ROOT = Path(__file__).parents[4]
EXAMPLE = ROOT / "examples/ecommerce/demo/refund_order"
API = "ghcr.io/enum-studio/metrics-book-api:1.0.0@sha256:" + "a" * 64
TESTS = "tests/actions/refund_order.yml"
POLICY = "access/policies/actions/refund_order.yaml"
CASES = [{"id": "1"}, {"id": "2"}]


@pytest.fixture
def example(tmp_path: Path) -> Path:
    root: Path = testkit.example(tmp_path / "project")
    shutil.copytree(EXAMPLE, root, dirs_exist_ok=True, ignore=lambda *_: ["README.md"])
    name = yaml.safe_load((root / "stack.yml").read_text())["name"]
    (root / "compose.yml").write_text(
        project_compose(name, connection_actions_enabled=True)
    )
    return root


class Docker:
    """Docker with an answer for each command, that keeps what it was asked. Any other
    program runs: Python starts one of its own to name the machine it is on."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch, **answers: Any) -> None:
        self.commands: list[list[str]] = []
        self.given: list[str] = []
        self.answers = answers
        self.others = subprocess.run
        monkeypatch.setattr(action_decisions.subprocess, "run", self.run)
        monkeypatch.setattr(action_decisions.shutil, "which", lambda _: "/bin/docker")

    def run(self, command: list[str], **options: Any) -> Any:
        if Path(command[0]).name != "docker":
            return self.others(command, **options)
        self.commands.append(command)
        self.given.append(options["input"])
        kind = "api" if "--entrypoint" in command else command[1]
        said = {"returncode": 0, "stdout": "", "stderr": ""}
        if kind == "api":
            said["stdout"] = "".join(f"{json.dumps(each)}\n" for each in CASES)
        answer = self.answers.get(kind, {})
        if isinstance(answer, BaseException):
            raise answer
        return SimpleNamespace(**{**said, **answer})

    def started(self) -> tuple[list[str], list[str]]:
        cerbos, api = [each for each in self.commands if each[1] == "run"]
        return cerbos, api


def test_the_api_reaches_cerbos_alone_and_holds_nothing_of_the_project(
    example: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgres://example.com/x")
    docker = Docker(monkeypatch)
    assert decide(example, ProofImage(API), CASES) == {"1": CASES[0], "2": CASES[1]}
    cerbos, api = docker.started()
    for command in (cerbos, api):
        for option, value in (
            ("--pull", "never"),
            ("--cap-drop", "ALL"),
            ("--security-opt", "no-new-privileges:true"),
            ("--pids-limit", "256"),
        ):
            assert command[command.index(option) + 1] == value
        assert {"--read-only", "--memory", "--cpus", "--user", "--init"} <= {*command}
        assert not {"--privileged", "--publish", "--volume", "-v", "-p"} & {*command}
    assert cerbos[cerbos.index("--network") + 1] == "none"
    server = cerbos[cerbos.index("--name") + 1]
    assert api[api.index("--network") + 1] == f"container:{server}"
    # The policies and the core's own config, read only, and nothing for the api.
    mounts = [part for part in cerbos if part.startswith("--mount=")]
    assert [part.split(",target=")[1] for part in mounts] == [
        "/config/policies,readonly",
        "/config/config.yaml,readonly",
    ]
    assert str(example) not in " ".join(mounts)
    assert not [part for part in api if part.startswith("--mount")]
    # One variable of its own, and no name that docker would fill from this
    # environment. Each proxy is set empty, so Docker's client config adds none.
    empty = [
        f"{name}="
        for proxy in ("HTTP", "HTTPS", "FTP", "NO", "ALL")
        for name in (f"{proxy}_PROXY", f"{proxy.lower()}_proxy")
    ]
    assert [api[at + 1] for at, part in enumerate(api) if part == "--env"] == [
        *empty,
        "CERBOS_URL=http://127.0.0.1:3592",
    ]
    assert [cerbos[at + 1] for at, part in enumerate(cerbos) if part == "--env"] == (
        empty
    )
    assert api[-2:] == [API, "dist/decide.js"]
    # One start of each for all cases, and both are gone after.
    assert docker.given[docker.commands.index(api)].count("\n") == len(CASES)
    assert [each[-1] for each in docker.commands[-2:]] == [f"{server}-api", server]
    assert all(each[1] == "rm" for each in docker.commands[-2:])
    assert not [each for each in docker.commands if each[1] == "pull"]


@pytest.mark.parametrize(
    ("answers", "said"),
    [
        (
            {"image": {"returncode": 1, "stderr": "Error: No such image: x"}},
            "docker pull",
        ),
        ({"image": {"returncode": 1, "stderr": "no daemon"}}, "no daemon"),
        ({"run": {"returncode": 125, "stderr": "no room"}}, "no room"),
        ({"api": {"returncode": 2, "stderr": "case 1 is not one"}}, "same version"),
        ({"api": {"returncode": 3}}, "Cerbos did not answer"),
        ({"api": {"returncode": 1, "stderr": "boom"}}, "boom"),
        ({"api": {"stdout": '{"id": "1"}\n'}}, "every case"),
        ({"api": {"stdout": "not json"}}, "every case"),
        ({"api": subprocess.TimeoutExpired("docker", 1)}, "did not finish"),
    ],
)
def test_without_an_answer_to_every_case_nothing_is_proven(
    example: Path,
    monkeypatch: pytest.MonkeyPatch,
    answers: dict[str, Any],
    said: str,
) -> None:
    docker = Docker(monkeypatch, **answers)
    with pytest.raises(NotProvenError, match=said):
        decide(example, ProofImage(API), CASES)
    if any(each[1] == "run" for each in docker.commands):
        assert [each[1] for each in docker.commands[-2:]] == ["rm", "rm"]


@pytest.mark.parametrize("mark", ["\u2028", "\u0085"])
def test_a_separator_inside_an_answer_does_not_cut_it(mark: str) -> None:
    answer = {"id": "1", "allowed": False, "message": f"No.{mark}"}
    said = json.dumps(answer, ensure_ascii=False) + "\n"
    assert action_decisions._answers(said, [{"id": "1"}]) == {"1": answer}


def test_a_policy_that_nothing_asked_about_is_not_proven(
    example: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    Docker(monkeypatch)
    monkeypatch.setattr(outbound_tests, "scenarios", lambda *_: ([], [], []))
    code, [finding], _ = ran(example, capsys, "--full")
    assert (code, finding["code"], finding["value"]) == (
        1,
        "actions.test_not_run",
        "not proven",
    )


def test_a_project_starts_no_cerbos_of_its_own(
    example: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    docker = Docker(monkeypatch)
    compose = example / "compose.yml"
    compose.write_text(compose.read_text().replace("cerbos/cerbos:", "cerbos/other:"))
    with pytest.raises(NotProvenError, match="mb writes"):
        decide(example, ProofImage(API), CASES)
    assert docker.commands == []


def test_a_policy_that_is_a_link_is_not_read(
    example: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    docker = Docker(monkeypatch)
    outside = tmp_path / "outside.yaml"
    (example / POLICY).rename(outside)
    (example / POLICY).symlink_to(outside)
    with pytest.raises(NotProvenError, match="symlink"):
        decide(example, ProofImage(API), CASES)
    assert docker.commands == []


def ran(
    root: Path, capsys: pytest.CaptureFixture[str], *options: str
) -> tuple[int, list[dict[str, Any]], str]:
    code = outbound_tests.main([*options, str(root / TESTS)])
    said = capsys.readouterr()
    return code, [json.loads(line) for line in said.out.splitlines()], said.err


@pytest.mark.parametrize(("options", "code"), [((), 0), (("--full",), 1)])
def test_no_image_is_said_and_refused_in_a_full_run(
    example: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    options: tuple[str, ...],
    code: int,
) -> None:
    docker = Docker(monkeypatch, image={"returncode": 1, "stderr": "No such image"})
    images = {"api": ProofImage(API), "jobs": ProofImage(None, "none")}
    monkeypatch.setattr(outbound_tests, "_images", lambda _: images)
    exit_code, [finding], _ = ran(example, capsys, *options)
    assert (exit_code, finding["code"], finding["value"]) == (
        code,
        "actions.test_not_run",
        "not proven",
    )
    assert "docker pull ghcr.io/cerbos/cerbos" in finding["suggestion"]
    assert not [each for each in docker.commands if each[1] in ("run", "pull")]


@pytest.fixture(scope="session")
def api_image(docker_engine: None) -> ProofImage:
    return ProofImage(testkit.core_image("api"), own_build=True)


@pytest.fixture
def asked(
    example: Path, api_image: ProofImage, testkit_cerbos: Any, monkeypatch: Any
) -> Path:
    """The example, asked of the real images. The Cerbos fixture has its image here."""
    images = {"api": api_image, "jobs": ProofImage(None, "none")}
    monkeypatch.setattr(outbound_tests, "_images", lambda _: images)
    return example


def edit(root: Path, path: str, old: str, new: str) -> None:
    text = (root / path).read_text()
    assert old in text
    (root / path).write_text(text.replace(old, new))


def test_the_example_is_proven_by_the_api_and_cerbos(
    asked: Path, api_image: ProofImage, capsys: pytest.CaptureFixture[str]
) -> None:
    code, findings, said = ran(asked, capsys, "--full")
    assert (code, findings) == (0, [])
    assert f"your own build of the core, {api_image.reference}" in said


SHARED = "access/policies/actions.yaml"


@pytest.mark.parametrize(
    ("path", "old", "new", "code", "test"),
    [
        (POLICY, "<= 1000.0", "<= 1001.0", "scenarios.failed", "One more needs a lead"),
        (POLICY, "<= 1000.0", "<= 999.0", "scenarios.failed", "Support refunds up to"),
        (
            POLICY,
            "R.attr.row.shipping_country_code in P.attr.markets",
            'R.attr.row.shipping_country_code != ""',
            "scenarios.failed",
            "in another market",
        ),
        (
            POLICY,
            'R.attr.row.financial_status == "paid"',
            # In quotes: a bare "!has" is a YAML tag, and the policy no policy.
            "'!has(R.attr.row.financial_status) || "
            'R.attr.row.financial_status == "paid"\'',
            "scenarios.failed",
            "with financial_status masked",
        ),
        (
            SHARED,
            "hasIntersection(R.attr.roles, P.roles)",
            "size(R.attr.roles) > 0",
            # The refund's own policy names its roles too, so it still refuses, and
            # not for the reason the shared policy gave.
            "scenarios.wrong_reason",
            "with none of its roles",
        ),
    ],
)
def test_a_protection_that_is_gone_is_noticed(
    asked: Path,
    capsys: pytest.CaptureFixture[str],
    path: str,
    old: str,
    new: str,
    code: str,
    test: str,
) -> None:
    edit(asked, path, old, new)
    exit_code, findings, _ = ran(asked, capsys)
    assert exit_code == 1
    assert code in {each["code"] for each in findings if test in each["field"]}


def quoted(text: str) -> str:
    return text.replace("who:", '"who":')


def spaced(text: str) -> str:
    return text.replace("who:", "who :")


def flowed(text: str) -> str:
    return json.dumps(yaml.safe_load(text))


@pytest.mark.parametrize("spelled", [quoted, spaced, flowed])
def test_who_is_asked_however_the_file_writes_it(
    asked: Path,
    capsys: pytest.CaptureFixture[str],
    spelled: Callable[[str], str],
) -> None:
    edit(asked, POLICY, "<= 1000.0", "<= 1001.0")
    path = asked / TESTS
    path.write_text(spelled(path.read_text()))
    assert "who:" not in path.read_text()
    code, findings, _ = ran(asked, capsys)
    assert code == 1
    assert "scenarios.failed" in {
        each["code"] for each in findings if "One more needs" in each["field"]
    }


def test_a_number_without_a_floor_is_asked_for_one(
    asked: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    edit(asked, "actions/refund_order.yml", "min: 1, ", "")
    code, findings, _ = ran(asked, capsys)
    assert code == 1
    assert {each["field"].rpartition("(")[2] for each in findings} == {
        "with amount: 0)",
        "with amount: -1)",
    }
    assert all("min:" in each["suggestion"] for each in findings)


def test_a_policy_cerbos_cannot_read_proves_nothing(
    asked: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    edit(asked, SHARED, "resource: action", "resource: action\n  nonsense: 1")
    code, findings, _ = ran(asked, capsys, "--full")
    assert code == 1
    assert [each["value"] for each in findings] == ["not proven"]
