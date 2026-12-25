"""What the api and jobs images hold.

The jobs image is built without dbt.

These boundaries are tested here, and a failure means one opened:

- the api starts through the secrets entrypoint, with sops beside it;
- the Infisical CLI (160 MB, and a credential holder's tool) is in the api and
  jobs images of a project on the infisical provider only;
- the api's image holds the project's two access files and nothing else of
  access/, root's and unwritable to the api's user, so who may sign in changes
  by a reviewed commit and a new image;
- the api's report catalog preserves report audiences, and the jobs image can
  read but not change the semantic definitions and terms it carries;
- the api's config accepts those files, which is what lets it start.

The core's api and jobs images are shared by source state across suites.
"""

import json
import os
import shutil
import subprocess
import time
from collections.abc import Iterator
from functools import partial
from pathlib import Path

import pytest
import testkit
import yaml
from cli_support import docker, resource_prefix
from dev_support import COMMIT

from metrics_book.dev.images import (
    CoreImages,
    base_images,
    project_build_commands,
)
from metrics_book.dev.test_resources import resource_labels
from metrics_book.dev.workspace import locate

INFISICAL_STACK = (
    "provider: infisical\n"
    "  project_id: 5f4e3d2c-1b0a\n"
    "  environment: prod\n"
    "  domain: https://secrets.example.com"
)
API_USER = "10001:10001"


def test_api_image_has_only_runtime_dependencies(sops_images: dict[str, str]) -> None:
    result = run(
        sops_images["api"],
        'node --input-type=module -e "for (const name of '
        "['./dist/app.js', 'echarts', '@metrics-book/charts']) await import(name)\" && "
        "test ! -d /usr/local/lib/node_modules && "
        'test -z "$(find /app/node_modules -type f '
        r"\( -name esbuild -o -path '*/typescript/bin/tsc' "
        "-o -path '*/tsx/dist/cli.mjs' -o -path '*/vitest/vitest.mjs' \\))\"",
        user=API_USER,
    )
    assert result.returncode == 0, result.stderr


def build(command: list[str]) -> None:
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr[-3000:]


@pytest.fixture(scope="module")
def tag() -> str:
    return resource_prefix() + "-" + os.environ["MB_CLI_RUN_ID"]


@pytest.fixture(scope="module")
def core(docker_engine: None) -> CoreImages:
    return CoreImages(testkit.core_image("api"), testkit.core_image("jobs"))


def project_images(
    root: Path,
    core: CoreImages,
    name: str,
    tag: str,
    services: tuple[str, ...] = ("api", "jobs", "anfra"),
) -> dict[str, str]:
    from testkit.reports import install_reports

    # The api image builds FROM the project's jobs image. Without jobs here its
    # build arg keeps the generator's placeholder tag, which Docker tries to pull.
    if "api" in services and "jobs" not in services:
        raise ValueError("an api image needs the project's jobs image built too")
    install_reports(root)
    workspace = locate(root)
    pinned = base_images(root / "compose.yml")
    commands = project_build_commands(workspace, COMMIT, core, pinned)
    # These assertions concern packaging; e2e startup proves real dbt parsing.
    (root / "transform/dbt_project.yml").unlink()
    built = {}
    for command in commands:
        service = Path(command[command.index("--file") + 1]).name.split(".")[0]
        if service in services:
            command[command.index("--tag") + 1] = built[service] = (
                f"{name}-{service}:{tag}-i1x3v"
            )
            # The api image builds FROM the project's jobs image, which jobs'
            # command (built first) just tagged as this test's own.
            if service == "api":
                command[:] = [
                    f"JOBS_IMAGE={built['jobs']}"
                    if part.startswith("JOBS_IMAGE=")
                    else part
                    for part in command
                ]
            build(command)
    return built


@pytest.fixture(scope="module")
def sops_images(
    core: CoreImages, tag: str, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[dict[str, str]]:
    root = tmp_path_factory.mktemp("sops") / "project"
    shutil.copytree(Path(__file__).resolve().parents[4] / "examples/ecommerce", root)
    (root / "access/assignments.yml").write_text("[]\n")
    # Synthetic credentials must never enter the catalog job's image.
    for relative, contents in (
        ("semantic/.anfra/data_sources.yml", "password: synthetic-catalog-password\n"),
        (
            "semantic/.git/config",
            '[remote "origin"]\nurl = https://synthetic:credential@example.com/repo\n',
        ),
        ("terms/nested/.git/config", "password = synthetic-git-password\n"),
    ):
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents)
    for folder in (root / "semantic", root / "terms"):
        for path in (folder, *folder.rglob("*")):
            path.chmod(0o777 if path.is_dir() else 0o666)
    built = project_images(root, core, "on_sops", tag)
    yield built
    docker("rmi", "--force", *built.values())


@pytest.fixture(scope="module")
def infisical_images(
    core: CoreImages, tag: str, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[dict[str, str]]:
    root = tmp_path_factory.mktemp("infisical") / "project"
    shutil.copytree(Path(__file__).resolve().parents[4] / "examples/ecommerce", root)
    (root / "access/assignments.yml").write_text("[]\n")
    stack = (root / "stack.yml").read_text()
    (root / "stack.yml").write_text(stack.replace("provider: sops", INFISICAL_STACK))
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("MB_INFISICAL_DOMAIN", "https://secrets.example.com")
        built = project_images(
            root, core, "on_infisical", tag, services=("api", "jobs")
        )
    yield built
    docker("rmi", "--force", *built.values())


def run(
    image: str, *command: str, user: str | None = None
) -> subprocess.CompletedProcess[str]:
    """Runs a command in the image through sh, with no network, removed after."""
    return subprocess.run(
        [
            "docker",
            "run",
            *(f"--label={key}={value}" for key, value in resource_labels().items()),
            "--rm",
            "--init",
            "--pids-limit",
            "64",
            "--name",
            resource_prefix() + "-image-check",
            "--network",
            "none",
            "--entrypoint",
            "sh",
            *(("--user", user) if user else ()),
            image,
            "-c",
            *command,
        ],
        capture_output=True,
        text=True,
        check=False,
    )


def test_the_api_image_starts_through_the_secrets_entrypoint(
    sops_images: dict[str, str],
) -> None:
    config = json.loads(docker("image", "inspect", sops_images["api"]))[0]["Config"]

    assert config["Entrypoint"] == ["with_secrets.sh", "api", "--"]
    assert config["Cmd"] == [
        "sh",
        "-c",
        "node dist/db/migrate.js && "
        "exec env -u MIGRATOR_DATABASE_URL node dist/main.js",
    ]
    assert config["User"] == API_USER
    assert "Healthcheck" in config
    assert run(sops_images["api"], "command -v sops with_secrets.sh").returncode == 0


def test_a_project_on_sops_has_no_infisical_binary_in_api_or_jobs(
    sops_images: dict[str, str],
) -> None:
    for service in ("api", "jobs"):
        found = run(
            sops_images[service],
            "if command -v infisical; then echo present; else echo absent; fi",
        )

        assert found.stdout == "absent\n", (service, found.stdout)


def test_a_project_on_infisical_has_the_pinned_cli_in_api_and_jobs(
    infisical_images: dict[str, str],
) -> None:
    for service in ("api", "jobs"):
        version = run(
            infisical_images[service],
            "INFISICAL_DISABLE_UPDATE_CHECK=true infisical --version",
        )

        assert version.returncode == 0, (service, version.stderr)
        assert "0.44.9" in version.stdout, service


def test_the_api_image_holds_only_the_two_access_files_and_the_api_cannot_write_them(
    sops_images: dict[str, str],
) -> None:
    listing = run(
        sops_images["api"],
        "ls -A /project/access && stat -c '%U %a %n' /project/access "
        "/project/access/assignments.yml /project/access/service_accounts.yml",
        user=API_USER,
    )

    assert listing.returncode == 0, listing.stderr
    lines = listing.stdout.splitlines()
    assert lines[:2] == ["assignments.yml", "service_accounts.yml"]
    for owner_mode_name in lines[2:]:
        owner, mode, _ = owner_mode_name.split(" ", 2)
        assert owner == "root"
        assert int(mode, 8) & 0o022 == 0
    for writing in (
        "echo - >> /project/access/assignments.yml",
        "rm /project/access/service_accounts.yml",
        "touch /project/access/extra.yml",
    ):
        refused = run(sops_images["api"], writing, user=API_USER)
        assert refused.returncode != 0, writing


@pytest.fixture(scope="module")
def database_images(
    core: CoreImages, tag: str, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[dict[str, str]]:
    root = tmp_path_factory.mktemp("database") / "project"
    shutil.copytree(Path(__file__).resolve().parents[4] / "examples/ecommerce", root)
    built = project_images(root, core, "database_config", tag, services=("api", "jobs"))
    yield built
    docker("rmi", "--force", *built.values())


def test_the_api_config_loads_the_access_files_of_its_image(
    database_images: dict[str, str],
) -> None:
    # The entrypoint, then the same import main.js makes at start. DATABASE_URL
    # is read as text only; nothing connects.
    started = subprocess.run(
        [
            "docker",
            "run",
            "--rm",
            "--name",
            resource_prefix() + "-config-check",
            "--network",
            "none",
            "--env",
            "MB_SECRETS_PROVIDER=env",
            "--env",
            "DATABASE_URL=postgres://api_rw:unused@postgres:5432/metrics_book",
            "--env",
            "PUBLIC_BASE_URL=http://localhost:3000",
            "--env",
            "TRUSTED_PROXIES=127.0.0.1",
            "--env",
            f"AUTH_SECRET={'0f' * 32}",
            database_images["api"],
            "node",
            "-e",
            "import('./dist/config.js').then((module) => {"
            " const config = module.loadConfig(process.env);"
            " console.log(JSON.stringify({"
            " keys: Object.keys(config.access), apps: config.access.apps.size }));"
            "})",
        ],
        capture_output=True,
        text=True,
        check=False,
    )

    assert started.returncode == 0, started.stderr[-2000:]
    loaded = json.loads(started.stdout)
    assert loaded["keys"] == ["assignments", "serviceAccounts", "apps"]
    # The example declares no frontend, so its image carries none.
    assert loaded["apps"] == 0


def test_catalog_snapshots_and_job_definitions_are_read_only(
    sops_images: dict[str, str],
) -> None:
    api_user = API_USER
    jobs_user = "1000:1000"
    api = run(
        sops_images["api"],
        "stat -c '%U %a' /project/catalog/reports.json && "
        "node -e \"const c=require('/project/catalog/reports.json'); "
        "if(c.reports.length !== 8 || c.reports.some(r => "
        'JSON.stringify(r.audience) !== \'[\\"viewer\\"]\')) process.exit(1)"',
        user=api_user,
    )
    assert api.returncode == 0, api.stderr
    assert api.stdout.splitlines()[0] == "root 644"
    refused = run(
        sops_images["api"],
        "echo changed >> /project/catalog/reports.json",
        user=api_user,
    )
    assert refused.returncode != 0

    jobs = run(
        sops_images["jobs"],
        "stat -c '%U %a %n' /project/semantic /project/terms && "
        "test -f /project/semantic/apps/fixtures/ecommerce/executive/flash.html && "
        "test -f /project/terms/templates/ecommerce/cohort.md",
        user=jobs_user,
    )
    assert jobs.returncode == 0, jobs.stderr
    assert jobs.stdout.splitlines() == [
        "root 755 /project/semantic",
        "root 755 /project/terms",
    ]
    for writing in (
        "touch /project/semantic/new.yml",
        "echo changed >> "
        "/project/semantic/apps/fixtures/ecommerce/executive/flash.html",
        "touch /project/semantic/apps/fixtures/ecommerce/executive/new.yml",
        "echo changed >> /project/terms/templates/ecommerce/cohort.md",
        "touch /project/terms/templates/ecommerce/new.md",
    ):
        refused = run(sops_images["jobs"], writing, user=jobs_user)
        assert refused.returncode != 0, writing


@pytest.mark.parametrize(
    "path",
    [
        "/project/semantic/.anfra/data_sources.yml",
        "/project/semantic/.git/config",
        "/project/terms/nested/.git/config",
    ],
)
def test_jobs_image_excludes_local_credentials(
    sops_images: dict[str, str], path: str
) -> None:
    result = run(sops_images["jobs"], f"test ! -e {path}")

    assert result.returncode == 0, path


def test_each_image_holds_its_containers_secret_names_root_owned(
    sops_images: dict[str, str],
) -> None:
    given = {
        "api": ("api", "AUTH_SECRET", API_USER),
        "jobs": ("jobs", "DATABASE_URL", "1000:1000"),
        # Neither serving container is given a secret.
        "serve_init": ("jobs", None, "1000:1000"),
        "anfra": ("anfra", None, "1000:1000"),
    }
    for service, (image, name, user) in given.items():
        path = f"/project/secret_names/{service}"
        listing = run(
            sops_images[image],
            "command -v tr wc >/dev/null && "
            f"stat -c '%U %a' /project/secret_names {path} && cat {path}",
            user=user,
        )

        assert listing.returncode == 0, (service, listing.stderr)
        folder, file, names = listing.stdout.split("\n", 2)
        assert (folder, file) == ("root 755", "root 644"), service
        assert (name in names.split()) if name else not names.strip(), service


def test_the_api_server_runs_without_the_migrators_url(
    sops_images: dict[str, str],
) -> None:
    # The migrator owns every table, audit_event included, and only the
    # migration needs its URL. Run the image's own command with the migration
    # and the server swapped for harmless stand-ins: the server's place reads
    # the environment of the process that takes it over, pid 1.
    config = json.loads(docker("image", "inspect", sops_images["api"]))[0]["Config"]
    script = config["Cmd"][2]
    assert script.count("node dist/db/migrate.js") == 1
    assert "exec env -u MIGRATOR_DATABASE_URL node dist/main.js" in script
    probe = script.replace("node dist/db/migrate.js", "true")
    probe = probe.replace("node dist/main.js", "cat /proc/1/environ")

    started = subprocess.run(
        [
            *("docker", "run", "--rm", "--network", "none", "--entrypoint", "sh"),
            "--name",
            resource_prefix() + "-entrypoint-check",
            *("--env", "MIGRATOR_DATABASE_URL=postgres://migrator:x@db/app"),
            *("--env", "DATABASE_URL=postgres://api_rw:x@db/app"),
            sops_images["api"],
            *("-c", probe),
        ],
        capture_output=True,
        check=False,
    )

    assert started.returncode == 0, started.stderr
    names = {entry.split(b"=")[0] for entry in started.stdout.split(b"\0") if entry}
    assert b"DATABASE_URL" in names
    assert b"MIGRATOR_DATABASE_URL" not in names


def test_the_images_carry_where_the_secrets_come_from_and_no_identity(
    sops_images: dict[str, str], infisical_images: dict[str, str]
) -> None:
    def baked(image: str) -> dict[str, str]:
        config = json.loads(docker("image", "inspect", image))[0]["Config"]
        return dict(entry.split("=", 1) for entry in config["Env"])

    for service in ("api", "jobs"):
        sops, infisical = baked(sops_images[service]), baked(infisical_images[service])

        assert sops["MB_SECRETS_PROVIDER"] == "sops"
        assert infisical["MB_SECRETS_PROVIDER"] == "infisical"
        assert infisical["MB_INFISICAL_DOMAIN"] == "https://secrets.example.com"
        assert infisical["MB_INFISICAL_PROJECT_ID"] == "5f4e3d2c-1b0a"
        assert infisical["MB_INFISICAL_ENV"] == "prod"
        for env in (sops, infisical):
            assert not [name for name in env if name.startswith("INFISICAL_")]


@pytest.mark.parametrize(
    ("service", "name"), [("api", "AUTH_SECRET"), ("jobs", "DATABASE_URL")]
)
def test_the_entrypoint_reads_the_folder_with_the_runtime_of_each_image(
    sops_images: dict[str, str], service: str, name: str
) -> None:
    # api has node and no python, jobs the reverse; each parses the export with
    # what it has. A stand-in CLI answers login and export from $FOLDER.
    folder = json.dumps(
        [
            {"key": name, "value": "line one\nline two  "},
            {"key": "NODE_OPTIONS", "value": "--require /tmp/evil.js"},
        ]
    )
    stub = (
        "#!/bin/sh\n"
        'case "$1" in login) echo token;; export) printf %s "$FOLDER";; esac\n'
    )
    script = (
        "mkdir /tmp/bin && cat > /tmp/bin/infisical && chmod +x /tmp/bin/infisical"
        " && printf 'id\\nsecret\\n' > /tmp/identity && chmod 400 /tmp/identity"
        f" && with_secrets.sh {service} -- sh -c"
        f""" 'printf "%s|%s" "${name}" "${{NODE_OPTIONS-unset}}"'"""
    )
    environment = {
        "MB_SECRETS_PROVIDER": "infisical",
        "MB_INFISICAL_PROJECT_ID": "p",
        "MB_INFISICAL_ENV": "prod",
        "MB_INFISICAL_DOMAIN": "https://secrets.example.com",
        "MB_INFISICAL_IDENTITY_FILE": "/tmp/identity",
        "PATH": "/tmp/bin:/usr/local/bin:/usr/bin:/bin",
        "FOLDER": folder,
    }

    started = subprocess.run(
        [
            *("docker", "run", "--rm", "-i", "--network", "none", "--entrypoint", "sh"),
            "--name",
            resource_prefix() + "-filter-check",
            *(
                option
                for k, v in environment.items()
                for option in ("--env", f"{k}={v}")
            ),
            sops_images[service],
            *("-c", script),
        ],
        input=stub,
        capture_output=True,
        text=True,
        check=False,
    )

    assert started.returncode == 0, started.stderr
    assert started.stdout == "line one\nline two  |unset"


def test_anfra_image_has_sops_name_filter_tools(sops_images: dict[str, str]) -> None:
    result = run(
        sops_images["anfra"],
        "printf 'a\\rb\\nc' | LC_ALL=C tr -cd '\\n -~' | wc -c",
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "4"


# Every native library anfra-node has mapped, or "none".
ADDONS = """for process in /proc/[0-9]*; do
  case "$(tr '\\0' ' ' < "$process/cmdline" 2> /dev/null)" in
    /home/anfra/.anfra/sidecars/anfra-node-*)
      grep -oE '/[^ ]+[.]node' "$process/maps" | sort -u | grep . || echo none ;;
  esac
done"""


@pytest.mark.parametrize("engine", [None, "ts"])
def test_anfra_compiles_with_rust_from_a_library_it_cannot_change_under_compose(
    sops_images: dict[str, str], tmp_path: Path, repo_root: Path, engine: str | None
) -> None:
    (tmp_path / "data_sources.yml").write_text(
        "data_sources:\n  serve:\n    type: duckdb\n"
        "    connection:\n      path: ':memory:'\n"
    )
    tmp_path.chmod(0o755)
    compose = yaml.safe_load((repo_root / "stack/compose.yml").read_text())
    service = compose["services"]["anfra"]
    name = f"{resource_prefix()}-anfra-engine-{engine or 'default'}"
    setting = "ANFRA_NODE_ENV_ANFRA_AML_ENGINE"
    assert service["environment"][setting] is None
    # As compose runs it; only the entrypoint's secrets step is left out.
    docker(
        *("run", "--detach", "--name", name, "--network", "none", "--read-only"),
        *(f"--label={key}={value}" for key, value in resource_labels().items()),
        *("--cap-drop", "ALL", "--security-opt", "no-new-privileges:true"),
        *("--memory", "2g", "--pids-limit", "512"),
        *(word for mount in service["tmpfs"] for word in ("--tmpfs", mount)),
        *("--volume", f"{tmp_path}:/data/anfra_config:ro"),
        *(("--env", f"{setting}={engine}") if engine else ()),
        *("--entrypoint", "/usr/bin/tini", sops_images["anfra"]),
        *("--", "anfra", *service["command"]),
    )
    try:
        inside = partial(docker, "exec", name)
        deadline = time.monotonic() + 60
        while True:
            try:
                inside("anfra", "status")
                break
            except AssertionError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.5)
        assert "valid: true" in inside("anfra", "validate")
        status = json.loads(inside("anfra", "status", "--json"))
        # One worker, whatever the machine's cores, and no trace leaves anfra.
        assert status["server"]["sidecars"]["node"]["pool"]["max_workers"] == 1
        assert status["observability"]["state"] == "off"
        assert "endpoint" not in status["observability"]
        folder = "/opt/anfra-rust"
        held = inside("find", folder, "-printf", "%y %U %m %p\n").splitlines()
        (top, library) = sorted(held)
        assert top == f"d 1000 500 {folder}"
        assert library.startswith(f"f 1000 400 {folder}/")
        path = library.split()[-1]
        # anfra-node is a parent and one worker; only the worker compiles, so
        # only it maps the library.
        worker = "none" if engine == "ts" else path
        assert sorted(inside("sh", "-c", ADDONS).split()) == sorted(["none", worker])
        before = inside("sha256sum", path)
        for change in (
            f"chmod 0700 {folder}",
            f"chmod 0600 {path}",
            f"echo x >> {path}",
            f"mv {path} {path}.old",
            f"rm -f {path}",
            f"touch {folder}/other.node",
            f"mv {folder} {folder}.old",
        ):
            refused = inside(
                "sh", "-c", f"{change} 2> /dev/null && echo done || echo no"
            )
            assert refused.strip() == "no", change
        assert inside("sha256sum", path) == before
        mounts = inside("cat", "/proc/mounts").splitlines()
        (root,) = (line.split()[3] for line in mounts if line.split()[1] == "/")
        (scratch,) = (line.split()[3] for line in mounts if line.split()[1] == "/tmp")
        assert "ro" in root.split(",")
        assert "noexec" in scratch.split(",")
    finally:
        docker("rm", "--force", "--volumes", name)


def test_database_project_image_preserves_readonly_service_declarations(
    database_images: dict[str, str],
) -> None:
    listing = run(
        database_images["api"],
        "ls -A /project/access && stat -c '%U %a' "
        "/project/access /project/access/service_accounts.yml",
        user=API_USER,
    )
    assert listing.returncode == 0, listing.stderr
    lines = listing.stdout.splitlines()
    assert lines[0] == "service_accounts.yml"
    for line in lines[1:]:
        owner, mode = line.split()
        assert owner == "root"
        assert int(mode, 8) & 0o022 == 0
    for write in (
        "echo - >> /project/access/service_accounts.yml",
        "touch /project/access/assignments.yml",
    ):
        assert run(database_images["api"], write, user=API_USER).returncode != 0
    loaded = run(
        database_images["api"],
        'node --input-type=module --eval "import {loadDatabaseProjectAccess} '
        "from './dist/access/project-access.js'; "
        "const a=loadDatabaseProjectAccess('/project'); "
        "if(a.peopleSource!=='database'||a.assignments.length) process.exit(1)\"",
        user=API_USER,
    )
    assert loaded.returncode == 0, loaded.stderr


@pytest.mark.parametrize("provider", ["infisical", "sops", "env"])
@pytest.mark.parametrize(
    "domain", [None, "https://synthetic-other.invalid", "https://secrets.example.com"]
)
def test_build_arguments_bind_only_infisical_domains(
    acme: Path, monkeypatch: pytest.MonkeyPatch, provider: str, domain: str | None
) -> None:
    from metrics_book.dev.images import secrets_arguments
    from metrics_book.output.refusal import RefusalError
    from metrics_book.project import load_project

    stack = acme / "stack.yml"
    stack.write_text(
        stack.read_text().replace(
            "provider: sops",
            INFISICAL_STACK if provider == "infisical" else f"provider: {provider}",
        )
    )
    monkeypatch.delenv("MB_INFISICAL_DOMAIN", raising=False)
    if domain:
        monkeypatch.setenv("MB_INFISICAL_DOMAIN", domain)
    project = load_project(acme)
    if provider == "infisical" and domain != "https://secrets.example.com":
        with pytest.raises(RefusalError) as caught:
            secrets_arguments(project)
        assert caught.value.refusals[0].field == "MB_INFISICAL_DOMAIN"
        assert "https://" not in str(caught.value.refusals)
    else:
        arguments = secrets_arguments(project)
        assert arguments["SECRETS_PROVIDER"] == provider
        assert arguments["INFISICAL_DOMAIN"] == (
            domain if provider == "infisical" else ""
        )
