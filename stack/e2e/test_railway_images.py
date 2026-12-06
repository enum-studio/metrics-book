"""Run Railway images on one Docker network without host or shared mounts."""

import gzip
import io
import json
import re
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path
from uuid import uuid4

import httpx
import yaml
import zstandard
from e2e_support import (
    CORE_ROOT,
    MB,
    READ_SQL,
    commit_project,
    docker_builds,
    e2e_name,
    run,
)
from test_end_to_end import HISTORY_MONTHS, raw_sums, to_the_cent

from metrics_book.checks.tools import words
from metrics_book.dev.images import project_images
from metrics_book.project.domains import load_domains

PREFIX = e2e_name("railway")


def docker(*arguments: str) -> str:
    return run(["docker", *arguments])


def execute(
    service: str, command: str, *arguments: str, variables: dict[str, str] | None = None
) -> str:
    supplied = variables or {}
    flags = [flag for name in supplied for flag in ("--env", name)]
    try:
        return run(
            [
                "docker",
                "exec",
                *flags,
                PREFIX + "_" + service,
                *words(command),
                *arguments,
            ],
            env=supplied,
        )
    finally:
        del variables, supplied


def wait_for(url: str) -> None:
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        try:
            if httpx.get(url, timeout=3).status_code == 200:
                return
        except httpx.TransportError:
            pass
        time.sleep(0.5)
    raise AssertionError("Railway image did not become ready")


def test_railway_images_run_without_shared_files_or_baked_passwords(
    tmp_path: Path,
) -> None:
    root = tmp_path / "railway"
    run(
        [
            *(str(MB), "init", str(root), "--name", "railway_test"),
            *("--code-owner", "@railway-owner", "--json"),
        ]
    )
    run([str(MB), "templates", "install", "ecommerce", "--json"], cwd=root)
    # Pytest's state directory is inside the core checkout; isolate project commits.
    run(["git", "init", "--quiet"], cwd=root)
    stack = root / "stack.yml"
    stack.write_text(
        stack.read_text()
        .replace("type: duckdb", "type: postgres")
        .replace("provider: sops", "provider: env")
        + "reports:\n  previews: false\n"
    )
    accounts = root / "access/service_accounts.yml"
    declarations = yaml.safe_load(accounts.read_text())
    declarations.append(
        {
            "name": "e2e_connector",
            "owner": "dev@metrics-book.test",
            "roles": ["sales_viewer"],
            "attributes": {},
            "credential_kinds": ["api_key"],
            "max_key_age_days": 1,
        }
    )
    accounts.write_text(yaml.safe_dump(declarations, sort_keys=False))
    canaries = [uuid4().hex for _ in range(3)]
    for path, value in zip(
        (
            root / ".env",
            root / "secrets/x.key",
            root / ".metrics_book/stack/postgres/init/.env",
        ),
        canaries,
        strict=True,
    ):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value)
    commit_project(root)
    # Untracked key files beside the project's own reach no image either.
    for path in (root / "reader_credentials.json", root / "semantic/sa.json"):
        canaries.append(uuid4().hex)
        path.write_text(json.dumps({"private_key": canaries[-1]}))
    bootstrap = yaml.safe_load((root / "compose.yml").read_text())["services"][
        "postgres"
    ]
    passwords = {
        name.removesuffix("_PASSWORD").lower(): uuid4().hex
        for name in bootstrap["environment"]
    }
    auth_secret = uuid4().hex + uuid4().hex
    throwaway = [
        value.encode() for value in (*passwords.values(), auth_secret, *canaries)
    ]

    def url(role: str, database: str = "metrics_book") -> str:
        return f"postgres://{role}:{passwords[role]}@postgres.railway.internal:5432/{database}"

    with docker_builds():
        built = run(
            [
                str(MB),
                "build",
                "--core",
                str(CORE_ROOT),
                "--target",
                "railway",
                "--json",
            ],
            cwd=root,
            env={
                **{
                    role.upper() + "_PASSWORD": value
                    for role, value in passwords.items()
                },
                "AUTH_SECRET": auth_secret,
                "PGPASSWORD": passwords["warehouse_reader"],
                "WAREHOUSE_READER_DATABASE_URL": url("warehouse_reader", "warehouse"),
            },
        )
    images = json.loads(built)["images"]
    commit = run(["git", "rev-parse", "HEAD"], cwd=root).strip()
    assert (
        images == project_images("railway_test", commit, target="railway").environment()
    )
    expected_users = {
        "MB_ANFRA_IMAGE": "1000:1000",
        "MB_CERBOS_IMAGE": "10001:10001",
        "MB_API_IMAGE": "10001:10001",
        "MB_JOBS_IMAGE": "1000:1000",
        "MB_POSTGRES_IMAGE": "999:999",
    }
    for key, expected in expected_users.items():
        actual = docker(
            "image",
            "inspect",
            "--format",
            "{{.Config.User}}",
            images[key],
        ).strip()
        assert actual == expected
    anfra_config = json.loads(
        docker(
            "image",
            "inspect",
            "--format",
            "{{json .Config}}",
            images["MB_ANFRA_IMAGE"],
        )
    )
    compose_anfra = yaml.safe_load((root / "compose.yml").read_text())["services"][
        "anfra"
    ]
    assert anfra_config["Cmd"] == compose_anfra["command"]
    assert "ANFRA_HIDE_ERROR_CAUSES=0" in anfra_config["Env"]
    assert "ANFRA_QUERY_CACHE_ENABLED=0" in anfra_config["Env"]

    started: list[str] = []
    network = PREFIX + "_network"

    def start(
        service: str,
        variables: dict[str, str],
        *options: str,
        command: tuple[str, ...] = (),
    ) -> None:
        name = PREFIX + "_" + service
        argv = ["docker", "run", "--detach", "--name", name, "--network", network]
        argv += ["--network-alias", service + ".railway.internal"]
        argv += [flag for variable in variables for flag in ("--env", variable)]
        image = images[f"MB_{service.upper()}_IMAGE"]
        run([*argv, *options, image, *command], env=variables)
        started.append(name)

    def published(service: str, port: int) -> str:
        return "http://" + docker("port", PREFIX + "_" + service, str(port)).strip()

    docker("network", "create", network)
    try:
        start(
            "postgres",
            {
                "RAILWAY_RUN_UID": "0",
                **{
                    role.upper() + "_PASSWORD": value
                    for role, value in passwords.items()
                },
            },
            "--user",
            "0",
        )
        deadline = time.monotonic() + 180
        while True:
            health = subprocess.run(
                [
                    "docker",
                    "inspect",
                    "--format",
                    "{{.State.Health.Status}}",
                    PREFIX + "_postgres",
                ],
                capture_output=True,
                check=False,
            )
            if health.returncode == 0 and health.stdout.decode().strip() == "healthy":
                break
            assert time.monotonic() < deadline, "Postgres did not initialize"
            time.sleep(0.5)
        start("cerbos", {}, "--publish", "127.0.0.1::3592")
        start("anfra", {"PGPASSWORD": passwords["warehouse_reader"]})
        start(
            "api",
            {
                "NODE_ENV": "development",
                "ALLOW_DEV_SIGN_IN": "1",
                "PUBLIC_BASE_URL": "http://localhost:3000",
                "AUTH_SECRET": auth_secret,
                "DATABASE_URL": url("api_rw"),
                "DATABASE_ALLOWED_HOSTS": "postgres.railway.internal",
                "MIGRATOR_DATABASE_URL": url("migrator"),
                "AUDIT_DATABASE_URL": url("audit_writer"),
                "ANFRA_URL": "http://anfra.railway.internal:7878",
                "CERBOS_URL": "http://cerbos.railway.internal:3592",
            },
            "--publish",
            "127.0.0.1::3000",
        )
        api = published("api", 3000)
        wait_for(api + "/health")
        start(
            "jobs",
            {
                "DATABASE_URL": url("jobs_rw"),
                "WAREHOUSE_DATABASE_URL": url("warehouse", "warehouse"),
                "WAREHOUSE_READER_DATABASE_URL": url("warehouse_reader", "warehouse"),
                "BUILD_ARTIFACTS_URI": "file:///tmp/build/artifacts",
                "SOURCES__SAMPLE_ECOMMERCE__SCALE": "0.01",
                "RAILWAY_RUN_UID": "0",
            },
            "--user",
            "0",
            "--ulimit",
            "core=1",
            command=("sleep", "infinity"),
        )
        execute(
            "jobs",
            "/app/.venv/bin/python3 -I -m metrics_book_runner.identity "
            "with_secrets.sh jobs -- mbr run chain --trigger deploy",
        )
        execute(
            "jobs",
            "python -c",
            "import httpx; assert httpx.get("
            "'http://anfra.railway.internal:7878/mcp', timeout=10).status_code != 200",
        )
        execute(
            "jobs",
            "mb access bootstrap --email dev@metrics-book.test --provider dev --json",
            variables={"MIGRATOR_DATABASE_URL": url("migrator")},
        )
        mounted: set[str] = set()
        for container in json.loads(docker("inspect", *started)):
            assert not any(mount["Type"] == "bind" for mount in container["Mounts"])
            volumes = {
                mount["Name"]
                for mount in container["Mounts"]
                if mount["Type"] == "volume"
            }
            assert not mounted.intersection(volumes)
            mounted.update(volumes)
        with httpx.Client(
            base_url=api, headers={"Origin": "http://localhost:3000"}, timeout=60
        ) as admin:
            signed_in = admin.post(
                "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
            )
            assert signed_in.status_code == 200
            created = admin.post(
                "/api/v1/admin/service-accounts/e2e_connector/api-keys",
                json={"expires_in_days": 1},
            )
            assert created.status_code == 201
            api_key = created.json()["key"]

            def diagnostics() -> str:
                private_values = [
                    *throwaway,
                    api_key.encode(),
                    *(
                        cookie.value.encode()
                        for cookie in admin.cookies.jar
                        if cookie.value
                    ),
                ]

                def safe(output: bytes) -> str:
                    for value in private_values:
                        output = output.replace(value, b"[REDACTED]")
                    text = output.decode(errors="replace")
                    text = re.sub(
                        r"(?i)([a-z0-9_-]*(?:password|secret|token|api[_-]?key)"
                        r"[a-z0-9_-]*\s*[:=]\s*)[^\s,;]+",
                        r"\1[REDACTED]",
                        text,
                    )
                    return re.sub(
                        r"(?i)(://[^:/\s]+:)[^@/\s]+@",
                        r"\1[REDACTED]@",
                        text,
                    )

                output = []
                for service in ("anfra", "api"):
                    captured = subprocess.run(
                        ["docker", "logs", "--tail", "40", PREFIX + "_" + service],
                        capture_output=True,
                        check=False,
                    )
                    output.append(
                        f"{service} logs (last 40 lines):\n"
                        + safe(captured.stdout + captured.stderr)
                    )
                listed = subprocess.run(
                    ["docker", "exec", PREFIX + "_anfra", "ls", "-ln", "/repo/.anfra"],
                    capture_output=True,
                    check=False,
                )
                output.append(
                    "anfra /repo/.anfra (ls -ln):\n"
                    + safe(listed.stdout + listed.stderr)
                )
                readable = subprocess.run(
                    [
                        "docker",
                        "exec",
                        PREFIX + "_anfra",
                        "test",
                        "-r",
                        "/repo/.anfra/data_sources.yml",
                    ],
                    capture_output=True,
                    check=False,
                )
                output.append(
                    "anfra can read data_sources.yml: "
                    + ("yes" if readable.returncode == 0 else "no")
                )
                return "\n\n".join(output)

            response = httpx.post(
                api + "/api/v1/query",
                timeout=60,
                headers={"Authorization": "Bearer " + api_key},
                json={
                    "dataset": "ecommerce_sales",
                    "limit": 1000,
                    "aql": "explore { measures { total_net_sales_excl_vat } "
                    "dimensions { month: dim_ecommerce_high_level__dates.calendar_date "
                    "| month() } }",
                },
            )
            assert response.status_code == 200, diagnostics()
            answer = response.json()
            assert answer["has_more"] is False
            actual = to_the_cent(
                {
                    int(month[:4]) * 100 + int(month[5:7]): total
                    for month, total in answer["result"]["records"]
                }
            )
        raw = json.loads(
            execute(
                "jobs",
                "python -c",
                READ_SQL,
                "WAREHOUSE_DATABASE_URL",
                raw_sums("postgres"),
                "[]",
            )
        )
        expected = to_the_cent({row["month"]: row["total"] for row in raw})
        assert len(expected) > HISTORY_MONTHS
        assert actual == expected
        decision_url = published("cerbos", 3592) + "/api/check/resources"
        # What the api sends for a dataset (apps/api/src/access/catalog.ts): its
        # domain and that domain's flags from access/domains.yml, and its tags.
        sales = load_domains(root)["sales"]
        sales_attributes = {
            "tags": ["domain:sales"],
            "domain": sales.name,
            "restricted": sales.restricted,
            "declared": True,
        }
        decision = httpx.post(
            decision_url,
            json={
                "requestId": "railway-denied",
                "principal": {"id": "denied", "roles": ["finance_viewer"]},
                "resources": [
                    {
                        "resource": {
                            "kind": "dataset",
                            "id": "ecommerce_sales",
                            "attr": sales_attributes,
                        },
                        "actions": ["query"],
                    }
                ],
            },
        )
        assert decision.status_code == 200
        assert decision.json()["results"][0]["actions"]["query"] == "EFFECT_DENY"
        allowed = httpx.post(
            decision_url,
            json={
                "requestId": "railway-allowed",
                "principal": {"id": "allowed", "roles": ["sales_viewer"]},
                "resources": [
                    {
                        "resource": {
                            "kind": "dataset",
                            "id": "ecommerce_sales",
                            "attr": sales_attributes,
                        },
                        "actions": ["query"],
                    }
                ],
            },
        )
        assert allowed.status_code == 200
        assert allowed.json()["results"][0]["actions"]["query"] == "EFFECT_ALLOW"
        source_path = "/repo/.anfra/data_sources.yml"
        execute("anfra", "test -f", source_path)
        execute("anfra", "test ! -L", source_path)
        assert (
            execute("anfra", "stat", "-c", "%u:%g %a", source_path).strip() == "0:0 444"
        )
        assert (
            execute("anfra", "stat", "-c", "%u:%g %a", "/repo/.anfra").strip()
            == "0:0 755"
        )
        assert execute("anfra", "stat", "-c", "%u:%g %a", "/repo").strip() == "0:0 555"
        source = execute("anfra", "cat", source_path).encode()
        assert not any(value in source for value in throwaway)
        found_password_free_data_source = False
        with subprocess.Popen(
            ["docker", "save", *images.values()], stdout=subprocess.PIPE
        ) as saved:
            assert saved.stdout is not None
            with tarfile.open(fileobj=saved.stdout, mode="r|") as archive:
                for member in archive:
                    if not member.isfile():
                        continue
                    extracted = archive.extractfile(member)
                    assert extracted is not None
                    stream = io.BufferedReader(extracted)
                    magic = stream.peek(4)[:4]
                    if magic.startswith(b"\x1f\x8b"):
                        is_layer = True
                        content = gzip.GzipFile(fileobj=stream)
                    elif magic.startswith(b"\x28\xb5\x2f\xfd"):
                        is_layer = True
                        content = zstandard.ZstdDecompressor().stream_reader(
                            stream, read_across_frames=True, closefd=False
                        )
                    else:
                        is_layer = member.name.endswith("/layer.tar")
                        content = stream
                    with content:
                        tail = b""
                        data_source_member = False
                        with tempfile.SpooledTemporaryFile(
                            max_size=8 * 2**20
                        ) as layer_content:
                            while block := content.read(2**20):
                                scanned = tail + block
                                assert not any(value in scanned for value in throwaway)
                                if is_layer:
                                    layer_content.write(block)
                                tail = block[-128:]
                            if is_layer:
                                layer_content.seek(0)
                                with tarfile.open(
                                    fileobj=layer_content, mode="r|"
                                ) as layer:
                                    for layer_member in layer:
                                        if (
                                            layer_member.name
                                            != "repo/.anfra/data_sources.yml"
                                        ):
                                            continue
                                        extracted_source = layer.extractfile(
                                            layer_member
                                        )
                                        assert extracted_source is not None
                                        data_source_member = (
                                            b"postgres.railway.internal"
                                            in extracted_source.read()
                                        )
                                        break
                                found_password_free_data_source |= data_source_member
            assert saved.wait() == 0
        assert found_password_free_data_source
    finally:
        leftovers: list[str] = []
        for name in reversed(started):
            mounts = json.loads(docker("inspect", "--format", "{{json .Mounts}}", name))
            leftovers.extend(
                mount["Name"] for mount in mounts if mount["Type"] == "volume"
            )
            docker("rm", "--force", name)
        docker("network", "rm", network)
        (CORE_ROOT / ".metrics_book/state/railway-leftovers.json").write_text(
            json.dumps(leftovers)
        )
