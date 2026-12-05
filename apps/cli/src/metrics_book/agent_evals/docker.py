import io
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import NoReturn, Self

from metrics_book.agent_evals.process import (
    KEY_NAMES,
    MODELS,
    TOKEN_CAP_NAME,
    OutputLimitError,
    Usage,
    number,
    run_command,
    token_cap,
)
from metrics_book.output import codes
from metrics_book.output.refusal import refuse


class EvalInfrastructureError(RuntimeError):
    def __init__(self, message: str, attempts: int = 0) -> None:
        self.attempts = attempts
        message = re.sub(
            r'([A-Za-z][A-Za-z0-9+.-]*://)([^\s"<>]+)',
            lambda match: (
                match[1] + re.split(r"[?#]", match[2].rsplit("@", 1)[-1], maxsplit=1)[0]
            ),
            message,
        )
        for name in KEY_NAMES.values():
            if value := os.environ.get(name):
                message = message.replace(value, "[redacted]")
        super().__init__(message)


class EvalNetworkError(EvalInfrastructureError):
    pass


GRADING_MEMORY = "3g"

HARDENED = [
    "--log-driver=none",
    "--memory-swap=1g",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "128",
    "--memory",
    "1g",
    "--cpus",
    "1",
    "--user",
    "1000:1000",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=256m,mode=1777",
    "--tmpfs",
    "/home/agent:rw,nosuid,nodev,size=128m,uid=1000,gid=1000",
]


WORK_LIMIT = 1 << 30
ARCHIVE_LIMIT = WORK_LIMIT + (16 << 20)
MEMBER_LIMIT = 100_000


class SafeTarInfo(tarfile.TarInfo):
    @classmethod
    def frombuf(cls, buf: bytes | bytearray, encoding: str, errors: str) -> Self:
        return cls._bounded(super().frombuf(buf, encoding, errors))

    # Newer Pythons (3.13.16 here) read every header through _frombuf, never
    # through frombuf, so both carry the bounds.
    @classmethod
    def _frombuf(
        cls, buf: bytes | bytearray, encoding: str, errors: str, **options: bool
    ) -> Self:
        read = getattr(super(), "_frombuf", None)
        if read is None:
            return cls.frombuf(buf, encoding, errors)
        member: Self = read(buf, encoding, errors, **options)
        return cls._bounded(member)

    @staticmethod
    def _bounded[Member: tarfile.TarInfo](member: Member) -> Member:
        if member.type == tarfile.GNUTYPE_SPARSE:
            raise ValueError("worktree archive sparse metadata is refused")
        if (
            member.type
            in (
                tarfile.XHDTYPE,
                tarfile.XGLTYPE,
                tarfile.GNUTYPE_LONGNAME,
                tarfile.GNUTYPE_LONGLINK,
            )
            and member.size > 65536
        ):
            raise ValueError("worktree archive metadata exceeded limit")
        return member

    def _refuse_sparse(self, *arguments: object) -> NoReturn:
        raise ValueError("worktree archive sparse metadata is refused")

    _proc_gnusparse_00 = _proc_gnusparse_01 = _proc_gnusparse_10 = _refuse_sparse


class WorktreeArchive(tarfile.TarFile):
    members: list[tarfile.TarInfo]


class UnsafeWorktreeError(OSError):
    """The exported agent tree could not be received safely."""


class ArchiveReader(io.BufferedReader):
    total = 0

    def read(self, size: int | None = -1) -> bytes:
        size = 65536 if size is None or size < 0 else size
        data = super().read(min(size, ARCHIVE_LIMIT + 1 - self.total))
        self.total += len(data)
        if self.total > ARCHIVE_LIMIT:
            raise OutputLimitError("worktree archive exceeded limit")
        return data


def receive_tree(stream: io.BufferedIOBase | io.RawIOBase, tree: Path) -> None:
    from metrics_book.agent_evals.harness import safe_path

    seen: set[str] = set()
    shutil.rmtree(tree)
    tree.mkdir()
    size = 0
    types = tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE
    with ArchiveReader(stream) as bounded:
        with WorktreeArchive.open(
            fileobj=bounded, mode="r|", tarinfo=SafeTarInfo
        ) as archive:
            for count, member in enumerate(archive, 1):
                archive.members.clear()
                if count > MEMBER_LIMIT:
                    raise ValueError("worktree archive member limit exceeded")
                size += member.size
                unsafe = member.name.startswith("/") or ".." in member.name.split("/")
                regular = member.type in types
                if unsafe or not regular or member.size < 0 or size > WORK_LIMIT:
                    raise ValueError("unsafe worktree archive member")
                if not safe_path(Path(member.name), seen):
                    raise UnsafeWorktreeError("casefold conflict in worktree")
                archive.extract(member, tree, set_attrs=False, filter="fully_trusted")
                (tree / member.name).chmod(
                    (member.mode & 0o755) | (0o700 if member.isdir() else 0o600)
                )
        while bounded.read(65536):
            pass


def build_image(root: Path) -> str:
    try:
        available = run_command(["docker", "info"], root, timeout=600).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        available = False
    if not available:
        raise refuse(
            codes.CHECK_RUN,
            "Docker info is unavailable",
            field="docker",
            suggestion="install Docker and start its daemon before running evals",
        )
    file = root / "stack/agent_evals/Dockerfile"
    state = root / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=state) as work:
        identity = Path(work) / "image.id"
        if run_command(
            [
                "docker",
                "build",
                "--quiet",
                "-f",
                str(file),
                "--iidfile",
                str(identity),
                ".",
            ],
            root,
        ).returncode:
            raise refuse(
                codes.CHECK_RUN,
                "eval image build failed",
                field="docker",
                suggestion="check the pinned eval Dockerfile and build dependencies",
            )
        return identity.read_text().strip()


def setup_command(
    argv: list[str],
    root: Path,
    environment: dict[str, str] | None = None,
    *,
    check: bool = True,
    output_limit: int = 1_048_576,
) -> subprocess.CompletedProcess[str]:
    try:
        result = run_command(
            argv, root, environment, timeout=600, output_limit=output_limit
        )
    except (OSError, subprocess.TimeoutExpired, OutputLimitError) as error:
        raise EvalInfrastructureError(
            f"Docker {argv[1]} failed: {type(error).__name__}"
        ) from error
    if check and result.returncode:
        raise EvalInfrastructureError(
            "Docker " + argv[1] + " failed: " + result.stderr.strip()
        )
    return result


def execution_command(
    argv: list[str],
    root: Path,
    timeout: float = 1800,
    *,
    name: str,
    events: bool = False,
    output_limit: int = 1_048_576,
    completion: bytes | None = None,
) -> subprocess.CompletedProcess[str]:
    try:
        result = run_command(
            argv,
            root,
            timeout=timeout,
            events=events,
            output_limit=output_limit,
            completion=completion,
        )
    except subprocess.TimeoutExpired:
        state = setup_command(
            ["docker", "inspect", "--format", "{{.State.Status}}", name], root
        )
        if state.stdout.strip() not in ("running", "exited"):
            raise EvalInfrastructureError(
                "Docker execution timed out before start"
            ) from None
        raise
    except OSError as error:
        raise EvalInfrastructureError(
            f"Docker execution failed: {type(error).__name__}"
        ) from error
    if result.returncode:
        state = setup_command(
            ["docker", "inspect", "--format", "{{.State.Status}}", name], root
        )
        if state.stdout.strip() not in ("running", "exited"):
            raise EvalInfrastructureError(
                "Docker execution failed: " + result.stderr.strip()
            )
    return result


@contextmanager
def agent_cleanup() -> Iterator[None]:
    pending = sys.exception()
    try:
        yield
    except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired):
        if pending is None:
            raise
        pending.add_note("agent cleanup failed")


def cleanup_commands(commands: list[list[str]], root: Path) -> None:
    pending = sys.exception()
    failures = []
    for command in commands:
        try:
            result = setup_command(command, root, check=False)
            absent = (
                r"No such container:|removal of container .+ is already in progress"
            )
            if result.returncode and not (
                command[1] == "rm"
                and result.stderr.strip()
                and all(re.search(absent, line) for line in result.stderr.splitlines())
            ):
                raise EvalInfrastructureError(
                    "Docker " + command[1] + " failed: " + result.stderr
                )
            if command[1] == "rm":
                for name in command[3:]:
                    deadline = time.monotonic() + 600
                    probe = [
                        "docker",
                        "ps",
                        "-aq",
                        "--filter",
                        "name=^/" + re.escape(name) + "$",
                    ]
                    while setup_command(probe, root).stdout.strip():
                        if time.monotonic() >= deadline:
                            raise EvalInfrastructureError(
                                "Docker rm timed out: " + name
                            )
                        time.sleep(0.1)
        except EvalInfrastructureError as error:
            failures.append(str(error))
    if failures:
        message = "\n".join(failures)
        if pending is not None:
            pending.add_note(message)
        else:
            raise EvalInfrastructureError(message)


def create_network(name: str, root: Path, label: list[str], options: list[str]) -> None:
    value = os.environ.get("MB_EVAL_SUBNET_POOL")
    pool = None
    if value is not None:
        try:
            pool = ipaddress.IPv4Network(value)
            if pool.prefixlen > 28 or not any(
                pool.subnet_of(ipaddress.IPv4Network(private))
                for private in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
            ):
                raise ValueError("pool must contain private /28 subnets")
        except ValueError as error:
            raise refuse(
                codes.CHECK_RUN,
                "Use a private IPv4 CIDR containing /28 subnets",
                field="MB_EVAL_SUBNET_POOL",
                value=value,
                suggestion="Set MB_EVAL_SUBNET_POOL=10.200.0.0/16 if unused",
            ) from error
    for _attempt in range(1, 33 if pool else 2):
        arguments = ["docker", "network", "create"]
        if pool:
            address = int(pool.network_address) + 16 * (
                uuid.uuid4().int % (pool.num_addresses // 16)
            )
            arguments.append("--subnet=" + str(ipaddress.IPv4Network((address, 28))))
        result = setup_command([*arguments, *label, *options, name], root, check=False)
        if not result.returncode:
            return
        if not pool or "pool overlaps" not in result.stderr.lower():
            break
    raise EvalNetworkError(
        "eval network creation failed: " + result.stderr.strip(), _attempt
    )


@contextmanager
def containers(
    image: str, tree: Path, agent: str, argv: list[str], key: dict[str, str]
) -> Iterator[tuple[str, str]]:
    cap = token_cap()
    if argv and argv[0] == "codex":
        argv = ["/usr/local/bin/codex-native", *argv[1:]]
    namespace = os.environ.get("MB_TEST_DOCKER_RUN_ID")
    prefix = (
        Path(__file__).resolve().parents[5].name
        + "-"
        + os.environ.get("PYTEST_XDIST_WORKER", "main")
        + ("-" + namespace if namespace else "")
        + "-eval-"
        + uuid.uuid4().hex[:12]
    )
    label = ["--label", "metrics-book.agent-eval=" + prefix]
    name, proxy = prefix + "-agent", prefix + "-proxy"
    created: list[str] = []
    networks: list[str] = []
    try:
        for network, options in [(prefix, ["--internal"]), (prefix + "-egress", [])]:
            create_network(network, tree.parent, label, options)
            networks.append(network)
        subnet = setup_command(
            [
                "docker",
                "network",
                "inspect",
                "--format",
                "{{(index .IPAM.Config 0).Subnet}}",
                prefix,
            ],
            tree.parent,
        )
        try:
            addresses = ipaddress.ip_network(subnet.stdout.strip())
        except ValueError as error:
            raise EvalInfrastructureError(
                "Docker network inspect returned an invalid subnet"
            ) from error
        environment = {
            "HOME": "/home/agent",
            "CODEX_HOME": "/home/agent/.codex",
            "CLAUDE_CONFIG_DIR": "/home/agent/.claude",
            "ANTHROPIC_API_KEY"
            if agent == "claude"
            else "OPENAI_API_KEY": "eval-dummy",
            "ANTHROPIC_BASE_URL": "http://eval-proxy:8080",
            "DISABLE_NONESSENTIAL_TRAFFIC": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "NODE_OPTIONS": "--disable-sigusr1",
        }
        options = [
            part for item in environment.items() for part in ("-e", "=".join(item))
        ]
        operations = [
            (
                f"create --name {name} --network {prefix} -w /work".split()
                + HARDENED
                + label
                + [
                    "--ip",
                    str(addresses[2]),
                    "--mount",
                    f"type=bind,src={tree.resolve()},dst=/seed,readonly",
                    "--tmpfs",
                    "/work:rw,size=1g,mode=0700,uid=1000,gid=1000",
                    "--memory=4g",
                    "--memory-swap=4g",
                    *options,
                    "-e",
                    "MB_EVAL_EXIT_NONCE",
                    image,
                    "python",
                    "-Ic",
                    "import ctypes,json,os,shutil,signal,subprocess,sys,threading,time;"
                    "assert ctypes.CDLL(None).prctl(4,0,0,0,0)==0;"
                    "nonce=os.environ.pop('MB_EVAL_EXIT_NONCE');"
                    "from pathlib import Path;"
                    "Path(os.environ['CODEX_HOME']).mkdir();"
                    "shutil.copytree('/seed','/work',dirs_exist_ok=True);"
                    "p=subprocess.Popen(sys.argv[1:],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,close_fds=True);"
                    "relay=threading.Thread(target=shutil.copyfileobj,args=(p.stdout,sys.stdout.buffer));relay.start();p.wait();"
                    "pending=True\n"
                    "try: os.kill(-1,signal.SIGKILL)\n"
                    "except ProcessLookupError: pending=False\n"
                    "while pending:\n"
                    " try: os.waitpid(-1,0)\n"
                    " except ChildProcessError: break\n"
                    "relay.join();print('\\n'+json.dumps(dict(type='result',mb_exit=p.returncode,nonce=nonce)),flush=True);"
                    "time.sleep(10**9)",
                    *argv,
                ],
                {"MB_EVAL_EXIT_NONCE": uuid.uuid4().hex},
            ),
            (
                f"create --name {proxy} --network {prefix}-egress".split()
                + HARDENED
                + label
                + [
                    "-e",
                    next(iter(key)),
                    "-e",
                    f"MB_EVAL_AGENT_ADDRESS={addresses[2]}",
                    "-e",
                    f"MB_EVAL_MODEL={MODELS[agent]}",
                    "-e",
                    f"{TOKEN_CAP_NAME}={cap}",
                    image,
                    "node",
                    "/opt/core/stack/agent_evals/proxy.mjs",
                ],
                key,
            ),
            (
                [
                    "network",
                    "connect",
                    "--ip",
                    str(addresses[3]),
                    "--alias",
                    "eval-proxy",
                    prefix,
                    proxy,
                ],
                {},
            ),
            (["start", proxy], {}),
            (
                [
                    "exec",
                    "--env",
                    "MB_EVAL_EXIT_NONCE=",
                    proxy,
                    "node",
                    "-e",
                    "const net=require('node:net');let n=0;function ready(){"
                    "const s=net.connect(8080,'127.0.0.1',()=>{s.end();"
                    "process.exit(0)});"
                    "s.on('error',()=>{if(++n>50)process.exit(1);setTimeout(ready,100)})}ready()",
                ],
                {},
            ),
        ]
        for arguments, extra in operations:
            setup_command(["docker", *arguments], tree.parent, extra)
            if arguments[0] == "create":
                created.append(arguments[arguments.index("--name") + 1])
        yield name, proxy
    finally:
        commands = []
        if created:
            commands.append(["docker", "rm", "--force", "--volumes", *created])
        if networks:
            commands.append(["docker", "network", "rm", *networks])
        cleanup_commands(commands, tree.parent)


@dataclass(frozen=True)
class Ledger:
    """What the proxy measured. `tokens` is None when it could not be read."""

    tokens: int | None = None
    pending: int = 0
    valid: bool = False
    provider_errors: int = 0
    refused: dict[str, int] = field(default_factory=dict)
    last_refusal: str | None = None

    @property
    def cap_reached(self) -> bool:
        # A reservation refusal is transient unless no admitted request followed it.
        return (
            self.refused.get("eval_token_cap", 0) > 0
            or self.last_refusal == "eval_token_cap_reserved"
        )


def refusal_code(value: object) -> str | None:
    if value is None or isinstance(value, str):
        return value
    raise TypeError("ledger refusal code is not text")


def read_ledger(proxy: str, tree: Path) -> Ledger:
    """Seal the proxy and read its ledger; never raises, so every path can call it."""
    try:
        document = json.loads(
            setup_command(
                [
                    "docker",
                    "exec",
                    proxy,
                    "node",
                    "-e",
                    "const s=require('node:net').connect('/tmp/usage.sock');"
                    "s.pipe(process.stdout);s.on('error',()=>process.exit(1));"
                    "s.setTimeout(5000,()=>process.exit(1))",
                ],
                tree,
            ).stdout
        )
        return Ledger(
            number(document["tokens"]),
            number(document["pending"]),
            document["valid"] is True,
            number(document["provider_errors"]),
            {code: number(count) for code, count in document["refused"].items()},
            refusal_code(document["last_refusal"]),
        )
    except (
        EvalInfrastructureError,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
    ) as error:
        # The row shows no tokens; say why, since a crashed proxy looks the same.
        print(
            f"eval proxy ledger unreadable: {type(error).__name__}: {error}",
            file=sys.stderr,
        )
        return Ledger()


def proxy_usage(ledger: Ledger, cli: Usage) -> Usage:
    if ledger.tokens is None or not ledger.valid or ledger.pending:
        raise ValueError("incomplete proxy usage")
    return Usage(
        ledger.tokens,
        cli.cost_micro_usd if ledger.tokens == cli.tokens else None,
        cli.turns,
    )


def run_agent(
    name: str, tree: Path, timeout: float = 1800, *, events: bool = False
) -> subprocess.CompletedProcess[str]:
    environment = json.loads(
        setup_command(
            ["docker", "inspect", "--format", "{{json .Config.Env}}", name], tree
        ).stdout
    )
    nonce = next(
        value.partition("=")[2]
        for value in environment
        if value.startswith("MB_EVAL_EXIT_NONCE=")
    )
    command = ["docker", "exec", "--env", "MB_EVAL_EXIT_NONCE=", name]
    result = subprocess.CompletedProcess(command, 1, "", "")
    framed = False
    try:
        completed = execution_command(
            ["docker", "start", "--attach", name],
            tree,
            name=name,
            timeout=timeout,
            events=events,
            completion=('"nonce": "' + nonce + '"}\n').encode(),
        )
        # Only the protected supervisor inherits the Docker stderr channel.
        if completed.returncode and re.search(
            r"error during connect|cannot connect to the docker daemon",
            completed.stderr,
            re.I,
        ):
            raise EvalInfrastructureError(completed.stderr.strip())
        completed.stdout, _, frame = completed.stdout.rstrip("\n").rpartition("\n")
        try:
            envelope = json.loads(frame)
        except ValueError:
            envelope = {}
        if not isinstance(envelope, dict) or envelope.get("nonce") != nonce:
            state = setup_command(
                [
                    "docker",
                    "inspect",
                    "--format",
                    "{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}",
                    name,
                ],
                tree,
            )
            if state.stdout.strip() == "exited 137 false":
                raise EvalInfrastructureError(
                    "Docker agent container was killed by the host"
                )
            if not state.stdout.startswith("exited "):
                raise EvalInfrastructureError("Docker attach lost its exit frame")
            raise ValueError("invalid agent exit frame")
        status = envelope["mb_exit"]
        if (
            completed.returncode
            or type(status) is not int
            or envelope.get("nonce") != nonce
        ):
            raise ValueError("invalid agent exit frame")
        completed.returncode = status
        result, framed = completed, True
        return result
    finally:
        with agent_cleanup():
            if not framed:
                stop = [
                    "docker",
                    "exec",
                    "--env",
                    "MB_EVAL_EXIT_NONCE=",
                    "--user=1000:1000",
                    name,
                ]
                stop += ["python", "-c", "import os; os.kill(-1, 9)"]
                if run_command(stop, tree, timeout=600).returncode not in (0, 137):
                    raise RuntimeError("agent cleanup failed")
            with (
                tempfile.TemporaryFile() as errors,
                subprocess.Popen(
                    [*command, "tar", "-C", "/work", "-cf", "-", "."],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=errors,
                ) as process,
            ):
                assert process.stdout is not None
                export_failed = False
                try:
                    receive_tree(
                        io.FileIO(process.stdout.fileno(), closefd=False), tree
                    )
                    export_failed = bool(process.wait(timeout=600))
                except subprocess.TimeoutExpired as error:
                    raise EvalInfrastructureError(
                        "Docker exec tar timed out"
                    ) from error
                except (ValueError, tarfile.TarError):
                    export_failed = True
                except (OSError, RecursionError) as error:
                    raise UnsafeWorktreeError(
                        "cannot receive agent worktree"
                    ) from error
                finally:
                    export_status = process.poll()
                    if export_status is None:
                        process.kill()
                    process.wait()
                    errors.seek(0)
                    diagnostics = (
                        errors.read(65536).decode(errors="replace").splitlines()
                    )
                    for index, line in enumerate(diagnostics):
                        if (
                            index == 0
                            and sys.exception() is None
                            and re.match(
                                r"error during connect|"
                                r"cannot connect to the docker daemon",
                                line,
                                re.I,
                            )
                        ):
                            raise EvalInfrastructureError(line)
                        # Tar diagnostics can contain names chosen by the agent.
                        if line.startswith("Error response from daemon:"):
                            print(str(EvalInfrastructureError(line)), file=sys.stderr)
                    if export_failed and sys.exception() is None:
                        state = setup_command(
                            [
                                "docker",
                                "inspect",
                                "--format",
                                "{{.State.Status}}",
                                name,
                            ],
                            tree,
                        )
                        if (
                            export_status is not None and export_status < 0
                        ) or state.stdout.strip() != "running":
                            raise EvalInfrastructureError(
                                "Docker worktree export was interrupted"
                            )
                    if export_failed:
                        result.returncode = 1


def run_grader(
    image: str, tree: Path, task: Path, output: Path, run_id: str, seed: Path
) -> dict[str, object]:
    output.mkdir()
    prepared = output / "project"
    prepared.mkdir()
    module = Path(__file__).with_name("grading.py").resolve()
    mounts = [
        (seed, "/seed", "readonly"),
        (prepared, "/work", "readonly"),
        (task, "/task", "readonly"),
        (
            module,
            "/opt/core/.venv/lib/python3.13/site-packages/metrics_book/agent_evals/grading.py",
            "readonly",
        ),
    ]
    options = [
        part
        for source, target, mode in mounts
        for part in (
            "--mount",
            f"type=bind,src={source.resolve()},dst={target}"
            + ("," + mode if mode else ""),
        )
    ]
    namespace = os.environ.get("MB_TEST_DOCKER_RUN_ID")
    name = (namespace + "-" if namespace else "") + run_id + "-grade"
    limits = list(HARDENED)
    limits[limits.index("--memory") + 1] = GRADING_MEMORY
    limits.append("--memory-swap=" + GRADING_MEMORY)
    created = False
    try:
        result = setup_command(
            [
                "docker",
                "create",
                "--name",
                name,
                "--label",
                "metrics-book.agent-eval=" + run_id,
                "--network",
                "none",
                *limits,
                *options,
                image,
                "python",
                "-I",
                "-m",
                "metrics_book.agent_evals.grading",
            ],
            output.parent,
            output_limit=65536,
        )
        created = True
        from metrics_book.agent_evals.harness import prepare_grading

        prepare_grading(tree, seed, prepared, name)
        result = execution_command(
            ["docker", "start", "--attach", name],
            output.parent,
            name=name,
            output_limit=65536,
        )
    finally:
        try:
            with agent_cleanup():
                shutil.rmtree(prepared)
        finally:
            if created:
                cleanup_commands([["docker", "rm", "-f", name]], output.parent)
    return read_verdict(result)


def read_verdict(result: subprocess.CompletedProcess[str]) -> dict[str, object]:
    if result.returncode in (-9, 137):
        return dict(passed=False, reasons=["grader_killed"], refusal="grader killed")
    if result.returncode:
        raise ValueError("grader failed")
    lines = result.stdout.splitlines()
    prefix, size, data = (lines or [""])[-1].split(" ", 2)
    if (
        prefix != "MB-VERDICT"
        or sum(line.startswith("MB-VERDICT") for line in lines) != 1
        or str(len(data.encode())) != size
    ):
        raise ValueError("invalid verdict frame")
    document = json.loads(data)
    json.dumps(document, allow_nan=False)
    if (
        not isinstance(document, dict)
        or type(document.get("passed")) is not bool
        or not isinstance(document.get("reasons"), list)
    ):
        raise ValueError("invalid verdict document")
    return document
