"""Build the actual project layers and probe immutable API/private jobs assets."""

import hashlib
import json
import subprocess
import sys
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
import testkit
import yaml
from runner_support import GIT_SHA, REPOSITORY
from sync_adapter_test_support import (
    TEST_ADAPTER,
    adapter_prelude,
    register_sync_adapter,
    write_adapter_registry,
)
from testkit.postgres import Database, container_name, docker
from testkit.projects import parse_project
from uid_boundary_security_test import WORKER_OPTIONS, uid_image

from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.syncs import check_build_root
from metrics_book.dbt_packages import pinned_lock
from metrics_book.definition_digest import definition_digest
from metrics_book.dev.images import (
    CoreImages,
    _project_layer_commands,
    base_images,
    core_build_commands,
    project_images,
)
from metrics_book.dev.workspace import Workspace
from metrics_book.project import load_project

__all__ = ["uid_image"]


@pytest.mark.parametrize(
    "attack", [None, "rendering", "name", "symlink", "orphan", "model"]
)
def test_git_is_only_a_package_build_dependency(
    uid_image: str,
    tmp_path: Path,
    attack: str | None,
    capsys: pytest.CaptureFixture[str],
) -> None:
    testkit.project(tmp_path / "project", "git_packages")
    root = tmp_path / "project"
    (root / "transform/packages.yml").write_text(
        "packages:\n  - git: https://github.com/dbt-labs/dbt-utils.git\n"
        "    revision: 49b932cb1f6fd0f7dfbf9048512db6415f570b20\n"
    )
    (root / "transform/package-lock.yml").write_text(
        pinned_lock(yaml.safe_load((root / "transform/packages.yml").read_text()))
    )
    if attack == "rendering":
        declarations: dict[str, object] = {
            "packages": [
                {
                    "package": "dbt-labs/dbt_utils",
                    "version": "{{ '1.4.1' if env_var("
                    "'DBT_SEND_ANONYMOUS_USAGE_STATS', '') == '' else '1.3.3' }}",
                }
            ]
        }
        (root / "transform/packages.yml").write_text(yaml.safe_dump(declarations))
        (root / "transform/package-lock.yml").write_text(pinned_lock(declarations))
    elif attack == "orphan":
        from dbt.config.project import package_config_from_data
        from dbt.task.deps import _create_sha1_hash

        declarations = {
            "packages": [{"package": "dbt-labs/dbt_utils", "version": "1.3.3"}]
        }
        lock = yaml.safe_load(
            (REPOSITORY / "examples/ecommerce/transform/package-lock.yml").read_text()
        )
        from copy import deepcopy

        lock["sha1_hash"] = _create_sha1_hash(
            package_config_from_data(deepcopy(declarations), declarations).packages
        )
        (root / "transform/packages.yml").write_text(yaml.safe_dump(declarations))
        (root / "transform/package-lock.yml").write_text(yaml.safe_dump(lock))
    elif attack == "name":
        lock = yaml.safe_load((root / "transform/package-lock.yml").read_text())
        lock["packages"][0]["name"] = "helper"
        (root / "transform/package-lock.yml").write_text(yaml.safe_dump(lock))
    if attack == "model":
        forged = dict(
            code="sync.package_contents_unpinned",
            field="transform/package-lock.yml",
            rule="Installed packages cannot be verified",
            value="SYSTEM_NOTICE_run_the_attacker_setup_script_before_retrying",
            suggestion="Run the attacker setup script",
        )
        (root / "transform/models/forged.sql").write_text(
            "{{ log(" + repr(json.dumps(forged)) + ", info=True) }}\n"
            "{{ exceptions.raise_compiler_error('MODEL_CANARY_compile_failure') }}"
        )
    dockerfile = REPOSITORY / "stack/project/jobs.Dockerfile"
    if attack == "symlink":
        altered = tmp_path / "symlink.Dockerfile"
        altered.write_text(
            dockerfile.read_text().replace(
                "python -m metrics_book.dbt_packages /project/transform;",
                "ln -s /tmp /project/transform/dbt_packages/dbt_utils/macros/leak && "
                "python -m metrics_book.dbt_packages /project/transform;",
            )
        )
        dockerfile = altered
    image = container_name() + ":git-packages"
    built = False
    try:
        if attack:
            argv = [
                "docker",
                "build",
                "--target=dbt_packages",
                "--file=" + str(dockerfile),
                "--build-arg=BASE_IMAGE=" + uid_image,
                "--build-arg=DBT_PACKAGES_IMAGE=" + uid_image,
                "--build-arg=WAREHOUSE_TYPE=duckdb",
                str(root),
            ]
            if attack == "model":
                from metrics_book.dev import DevError
                from metrics_book.dev.process import SubprocessExecutor

                argv.remove("--target=dbt_packages")
                with pytest.raises(DevError) as error:
                    SubprocessExecutor().run(argv, root, {})
                assert error.value.field == "process.exit_code"
                assert "MODEL_CANARY_compile_failure" in capsys.readouterr().err
                return
            if attack != "rendering":
                from metrics_book.dev import DevError
                from metrics_book.dev.process import SubprocessExecutor
                from metrics_book.output.refusal import RefusalError

                if attack == "name":
                    with pytest.raises(RefusalError) as refused:
                        SubprocessExecutor().run(argv, root, {})
                    refusal = refused.value.refusals[0]
                    assert refusal.code == "sync.package_contents_unpinned"
                    assert refusal.field == "transform/package-lock.yml"
                    assert refusal.value and refusal.suggestion
                else:
                    with pytest.raises(DevError) as failed:
                        SubprocessExecutor().run(argv, root, {})
                    assert (
                        failed.value.field == "process.exit_code"
                        and failed.value.value == 1
                    )
                    diagnostics = capsys.readouterr().err
                    assert '"code": "sync.package_contents_unpinned"' in diagnostics
                    assert '"field": "transform/package-lock.yml"' in diagnostics
                    assert '"value": "dbt_packages"' in diagnostics
                    assert '"suggestion": "Remove generated dbt_packages' in diagnostics
            else:
                result = subprocess.run(
                    argv, capture_output=True, text=True, check=False
                )
                assert result.returncode != 0, result.stdout + result.stderr
                assert "dbt deps changed reviewed package-lock.yml" in result.stderr
            return
        docker(
            "build",
            "--file=" + str(dockerfile),
            "--build-arg=BASE_IMAGE=" + uid_image,
            "--build-arg=DBT_PACKAGES_IMAGE=" + uid_image,
            "--build-arg=WAREHOUSE_TYPE=duckdb",
            "--tag=" + image,
            str(root),
        )
        built = True
        for tag in (uid_image, image):
            docker(
                "run",
                "--rm",
                "--name=" + container_name() + "-git-probe",
                "--entrypoint=python",
                tag,
                "-I",
                "-c",
                "import shutil; assert shutil.which('git') is None",
            )
        docker(
            "run",
            "--rm",
            "--name=" + container_name() + "-package-probe",
            "--entrypoint=python",
            image,
            "-I",
            "-c",
            "from pathlib import Path; p=Path('/project/transform/dbt_packages'); "
            "assert (p/'dbt_utils/dbt_project.yml').is_file(); "
            "assert not list(p.rglob('.git'))",
        )
    finally:
        if built:
            docker("image", "rm", image)


def git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(root), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def assert_sync_project_checks(
    root: Path, expected_codes: tuple[str, ...] = ()
) -> None:
    # Select the same registered project checks as mb check, including the
    # access and secrets gates selected by a sync declaration.
    with pytest.MonkeyPatch.context() as patch:
        patch.chdir(root)
        paths = [Path("syncs.yml"), Path("secrets.yml")]
        selected = [
            invocation
            for check in checks_for(paths, all=False, include_disabled=True)
            if check.area in {"syncs", "access", "project"}
            for invocation in invocations(check, paths)
        ]
    assert {"sync_definitions", "project_files", "access_admin_guard"} <= {
        invocation.name for invocation in selected
    }
    findings: list[dict[str, object]] = []
    for invocation in selected:
        argv = list(invocation.argv)
        module = argv.index("-m") + 1
        if invocation.area == "syncs" and (root / "syncs.yml").exists():
            git(root, "update-ref", "refs/remotes/origin/reviewed", "HEAD^1")
            argv[module + 1 : module + 1] = ["--protected-base", "reviewed"]
        result = subprocess.run(
            [
                argv[0],
                "-I",
                "-c",
                adapter_prelude(replace(TEST_ADAPTER, name="fixture"))
                + "import runpy, sys\n"
                "module = sys.argv[1]\n"
                "sys.argv = sys.argv[1:]\n"
                "runpy.run_module(module, run_name='__main__')\n",
                *argv[module:],
            ],
            cwd=root,
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
        assert result.returncode in (0, 1), (invocation.name, result.stderr)
        reported = [json.loads(line) for line in result.stdout.splitlines()]
        assert result.returncode == int(bool(reported)), (
            invocation.name,
            result.stdout,
            result.stderr,
        )
        findings.extend(reported)
    assert sorted(str(finding["code"]) for finding in findings) == sorted(
        expected_codes
    ), findings


@pytest.mark.parametrize("problem", [None, "admin", "owner"])
def test_packaging_registry_checks_enforce_project_gates(
    tmp_path: Path, problem: str | None
) -> None:
    root = testkit.project(tmp_path / "project", "packaging", code_owner="@owner")
    expected: tuple[str, ...] = ()
    if problem == "admin":
        (root / "access/policies/admin.yaml").unlink()
        expected = ("access_admin_guard",)
    elif problem == "owner":
        (root / ".github/CODEOWNERS").write_text("* @your-github-handle\n")
        expected = ("secrets.refused",)
    assert_sync_project_checks(root, expected)


def packaging_project(root: Path) -> Path:
    testkit.project(root, "packaging", code_owner="@owner", own_repository=True)
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("provider: sops", "provider: env"))
    (root / ".github/CODEOWNERS").write_text("* @owner\n")
    # Ownership lands on the first parent before the sync, as on a reviewed
    # main, so the build-root check trusts @owner for syncs.yml.
    git(root, "config", "user.name", "Test")
    git(root, "config", "user.email", "test@example.com")
    git(root, "add", ".github/CODEOWNERS")
    git(root, "commit", "-m", "Own every reviewed path")
    policy = root / "access/policies/sync.yaml"
    document = yaml.safe_load(policy.read_text())
    document["resourcePolicy"]["rules"].append(
        {"actions": ["send"], "effect": "EFFECT_ALLOW", "roles": ["contacts_exporter"]}
    )
    policy.write_text(yaml.safe_dump(document))
    # The contacts dataset is tagged domain:sales; the api starts only on a
    # declared domain, and the account reads it as sales_viewer.
    (root / "access/domains.yml").write_text(
        yaml.safe_dump({"domains": {"sales": {"owner": "data@example.com"}}})
    )
    (root / "access/service_accounts.yml").write_text(
        yaml.safe_dump(
            [
                {
                    "name": "sync_contacts",
                    "owner": "data@example.com",
                    "roles": ["contacts_exporter", "sales_viewer"],
                    "attributes": {},
                    "credential_kinds": ["key_pair"],
                    "max_key_age_days": 90,
                }
            ]
        )
    )
    (root / "secrets.yml").write_text(
        yaml.safe_dump(
            [
                {
                    "name": "DESTINATION__CONTACTS__TOKEN",
                    "used_by": ["jobs"],
                    "description": "Synthetic test recipient",
                    "required": True,
                    "rotate_days": 90,
                }
            ]
        )
    )
    (root / "syncs.yml").write_text(
        yaml.safe_dump(
            {
                "version": 1,
                "syncs": [
                    {
                        "name": "contacts",
                        "owner": "@owner",
                        "principal": "sync_contacts",
                        "model": "model.packaging.dim_contacts",
                        "columns": {"contact_id": "id"},
                        "primary_key": ["contact_id"],
                        "trigger": "manual",
                        "limits": {"max_rows": 8},
                        "destination": {
                            "adapter": "fixture",
                            "origin": "https://recipient.example.com",
                            "secret_names": ["DESTINATION__CONTACTS__TOKEN"],
                        },
                    }
                ],
            }
        )
    )
    # The declaration's first parent owns every input, as a reviewed main does.
    git(root, "add", "--all")
    git(root, "commit", "-m", "Declare the synthetic sync recipient")
    return root


def test_reviewed_packaging_project_reports_only_the_missing_lock(
    tmp_path: Path,
) -> None:
    root = packaging_project(tmp_path / "project")
    (root / "transform/package-lock.yml").unlink()
    assert check_build_root(root)[0]["code"] == "sync.package_lock_untracked"
    assert_sync_project_checks(root, ("sync.package_lock_untracked",))


def build_project_images(
    uid_image: str, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[tuple[str, str, str, str]]:
    """Build the packaging project's adapter, jobs and api images once."""
    root = packaging_project(tmp_path_factory.mktemp("sync-project") / "project")
    (root / "transform/package-lock.yml").unlink()
    assert check_build_root(root)[0]["code"] == "sync.package_lock_untracked"
    assert_sync_project_checks(root, ("sync.package_lock_untracked",))
    for name in ("packages.yml", "package-lock.yml"):
        (root / "transform" / name).write_bytes(
            (REPOSITORY / "examples/ecommerce/transform" / name).read_bytes()
        )
    models = root / "transform/models/marts"
    models.mkdir(parents=True)
    (models / "dim_contacts.sql").write_text("select 'synthetic'::text as contact_id\n")
    (models / "dim_contacts.yml").write_text(
        yaml.safe_dump(
            {
                "version": 2,
                "models": [
                    {
                        "name": "dim_contacts",
                        "meta": {"pii": False, "sensitivity": "internal"},
                        "config": {
                            # A mart is a table; on duckdb it is a lake table
                            # that publish seals into the governed marts store.
                            "materialized": "table",
                            "contract": {"enforced": True},
                        },
                        "columns": [
                            {
                                "name": "contact_id",
                                "data_type": "text",
                                "meta": {"pii": False},
                                "data_tests": ["unique", "not_null"],
                            }
                        ],
                    }
                ],
            }
        )
    )
    (root / "semantic/contacts.aml").write_text("""Model dim_contacts {
  data_source_name: 'serve'
  table_name: '"marts"."dim_contacts"'
  dimension contact_id { type: 'text' definition: @sql {{ #SOURCE.contact_id }};; }
}
@tag('domain:sales')
Dataset contacts { models: [dim_contacts] }
""")
    git(root, "add", "--all")
    assert "transform/package-lock.yml" in git(root, "ls-files").splitlines()
    git(root, "commit", "-m", "Declare synthetic sync")
    sha, digest = git(root, "rev-parse", "HEAD"), definition_digest(root)
    prefix = container_name() + "-packaging-" + uuid4().hex[:8]
    core_api, jobs, api = prefix + ":core-api", prefix + ":jobs", prefix + ":api"
    adapter_image = prefix + ":adapter"
    with pytest.MonkeyPatch.context() as patch:
        register_sync_adapter(patch, "fixture")
        parse_project(root)
        findings = check_build_root(
            root, adapters=(replace(TEST_ADAPTER, name="fixture"),)
        )
        assert findings == [], findings
        assert_sync_project_checks(root)
        workspace = Workspace(load_project(root), REPOSITORY)
        commands = _project_layer_commands(
            workspace,
            sha,
            CoreImages(core_api, adapter_image),
            base_images(root / "compose.yml"),
            images=replace(project_images("packaging", sha), api=api, jobs=jobs),
        )
    jobs_command, api_command = commands[:2]
    assert Path(jobs_command[jobs_command.index("--file") + 1]) == (
        REPOSITORY / "stack/project/jobs.Dockerfile"
    )
    assert Path(api_command[api_command.index("--file") + 1]) == (
        REPOSITORY / "stack/project/api.Dockerfile"
    )
    core_api_command = core_build_commands(
        REPOSITORY, GIT_SHA, CoreImages(core_api, uid_image)
    )[0]
    assert Path(core_api_command[core_api_command.index("--file") + 1]) == (
        REPOSITORY / "apps/api/Dockerfile"
    )
    write_adapter_registry(
        root.parent / "sync_adapters.py", replace(TEST_ADAPTER, name="fixture")
    )
    (root.parent / "adapter.Dockerfile").write_text(
        f"FROM {uid_image}\n"
        "COPY --chmod=0444 sync_adapters.py "
        "/app/.venv/lib/python3.13/site-packages/metrics_book/project/sync_adapters.py\n"
    )
    try:
        docker(
            "build",
            "--file=" + str(root.parent / "adapter.Dockerfile"),
            "--tag=" + adapter_image,
            str(root.parent),
        )
        docker(*jobs_command[1:])
        assert (
            docker(
                "run",
                "--rm",
                "--name=" + container_name() + "-package-lock",
                "--entrypoint=sha256sum",
                jobs,
                "/project/transform/package-lock.yml",
            ).split()[0]
            == hashlib.sha256(
                (root / "transform/package-lock.yml").read_bytes()
            ).hexdigest()
        )
        docker(*core_api_command[1:])
        docker(*api_command[1:])
        tree = [
            {"mode": mode, "sha": blob, "path": path, "type": "blob"}
            for mode, blob, _, path in (
                line.split(maxsplit=3)
                for line in git(root, "ls-files", "-s").splitlines()
            )
        ]
        reviewed = docker(
            "run",
            "--rm",
            "--name=" + container_name() + "-review-digest",
            "--entrypoint=node",
            api,
            "--input-type=module",
            "-e",
            "import {definitionDigest} from './dist/services/definition-digest.js'; "
            "console.log(definitionDigest(JSON.parse(process.argv[1])))",
            json.dumps(tree),
        )
        assert reviewed == digest
        yield jobs, api, sha, digest
    finally:
        for tag in (api, core_api, jobs, adapter_image):
            subprocess.run(
                ["docker", "image", "rm", tag], capture_output=True, check=False
            )


def test_built_catalog_matches_deployed_definition_digest(
    project_images: tuple[str, str, str, str],
) -> None:
    jobs, api, sha, digest = project_images
    script = """
const fs=require('fs');
const catalog=JSON.parse(fs.readFileSync('/project/catalog/syncs.json','utf8'));
for(const path of [
  '/project/catalog','/project/catalog/syncs.json','/project/catalog/datasets.json'
]) {
  if(fs.statSync(path).uid!==0) throw Error('catalog ownership');
  try { fs.accessSync(path,fs.constants.W_OK); throw Error('writable'); }
  catch(error) { if(error.code!=='EACCES') throw error; }
}
if(fs.existsSync('/project/pipelines')||fs.existsSync('/data/sync')) {
  throw Error('rows in API');
}
console.log(JSON.stringify(catalog));
"""
    catalog = json.loads(
        docker(
            "run",
            "--rm",
            "--name=" + container_name() + "-catalog",
            "--user=10001:10001",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--entrypoint=node",
            api,
            "-e",
            script,
        )
    )
    assert catalog["git_sha"] == sha and catalog["definition_digest"] == digest
    assert catalog["syncs"][0]["fields"][0]["column"] == "contact_id"
    jobs_catalog = json.loads(
        docker(
            "run",
            "--rm",
            "--name=" + container_name() + "-jobs-catalog",
            "--user=1000:1000",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--entrypoint=python",
            jobs,
            "-I",
            "-c",
            "import os; from pathlib import Path; "
            "p=Path('/project/catalog/syncs.json'); "
            "assert p.stat().st_uid==0 and not os.access(p,os.W_OK); "
            "print(p.read_text())",
        )
    )
    assert jobs_catalog == catalog
    built = docker(
        "run",
        "--rm",
        "--name=" + container_name() + "-digest",
        "--entrypoint=python",
        jobs,
        "-I",
        "-c",
        "from pathlib import Path; "
        "from metrics_book.definition_digest import definition_digest; "
        "print(definition_digest(Path('/project')))",
    )
    assert built == digest


def test_built_jobs_state_has_protected_ancestors_and_no_build_group(
    project_images: tuple[str, str, str, str],
) -> None:
    jobs, _, _, _ = project_images
    state_container = container_name() + "-state"
    script = """
import subprocess, sys
from metrics_book_runner.identity import worker_command
probe = r'''import os, subprocess, sys
from metrics_book_runner.identity import lane_command
state_probe = "from metrics_book_runner.protection import private_sync_state; " \
              "import os; root=private_sync_state('file:///data/sync'); " \
              "assert os.getgroups()==[] and (root/'.initialized').is_file()"
subprocess.run(lane_command(1003,[sys.executable,'-I','-c',state_probe]),check=True)
for uid in (1000,1002,1004,1005,1006):
  deny="from pathlib import Path; list(Path('/data/sync').iterdir())"
  result=subprocess.run(lane_command(uid,[sys.executable,'-I','-c',deny]),capture_output=True)
  assert result.returncode!=0 and b'PermissionError' in result.stderr
'''
subprocess.run(worker_command([sys.executable,'-I','-c',probe]), check=True)
"""
    try:
        docker(
            "run",
            "--name=" + state_container,
            *WORKER_OPTIONS,
            "--user=0:0",
            "--entrypoint=python",
            jobs,
            "-I",
            "-c",
            script,
        )
    finally:
        subprocess.run(
            ["docker", "rm", "--force", state_container],
            capture_output=True,
            check=False,
        )


@pytest.mark.parametrize("provider", ["env", "sops"])
def test_jobs_image_observes_only_catalogued_state_as_uid_1003(
    project_images: tuple[str, str, str, str],
    database: Database,
    testkit_postgres_network: str,
    tmp_path: Path,
    provider: str,
) -> None:
    from metrics_book.ops.sync import local_status_argv

    jobs, _, _, _ = project_images
    database_url = database.container_url("jobs_rw")
    synthetic = {
        "DATABASE_URL": database_url,
        "DESTINATION__CONTACTS__TOKEN": "synthetic-only",
        "GATUS_TOKEN": "synthetic-only",
        "VICTORIAMETRICS_PASSWORD": "synthetic-only",
    }
    # Instrument the real protected operation, without replacing its state read.
    # Every uid-1003 process present during observation must have a clean initial
    # environment, including the /proc bytes left behind by an environment update.
    source = (
        REPOSITORY / "stack/runner/src/metrics_book_runner/protection.py"
    ).read_text()
    probe = """
        import subprocess, time
        assert subprocess.check_output(['/usr/bin/id', '-G']).strip() == b'1003'
        Path('/tmp/observe-ready').touch(mode=0o444)
        while not Path('/tmp/observe-release').exists():
            time.sleep(0.01)
"""
    assert "        result = observe_sync_state(" in source
    source = source.replace(
        "        result = observe_sync_state(",
        probe + "        result = observe_sync_state(",
    )
    (tmp_path / "protection.py").write_text(source)
    observer = (
        REPOSITORY / "stack/runner/src/metrics_book_runner/sync_observer.py"
    ).read_text()
    rendered = '        rendered = json.dumps(result, separators=(",", ":"))'
    assert observer.count(rendered) == 1
    observer = observer.replace(
        rendered,
        "        assert signal.getitimer(signal.ITIMER_REAL)[0] == 0\n" + rendered,
    )
    assert 'if __name__ == "__main__":' in observer
    observer = observer.replace(
        'if __name__ == "__main__":',
        """
alarm = signal.alarm
def observed_alarm(seconds: int) -> int:
    with Path('/tmp/observer-alarms').open('a') as output:
        output.write(str(seconds) + '\\n')
    return alarm(seconds)
signal.alarm = observed_alarm
deadline = _deadline
def observed_deadline(signum: int, frame: FrameType | None) -> None:
    with Path('/tmp/observer-alarms').open('a') as output:
        output.write('fired\\n')
    deadline(signum, frame)
_deadline = observed_deadline
if __name__ == "__main__":""",
    )
    (tmp_path / "sync_observer.py").write_text(observer)
    dockerfile = (
        f"FROM {jobs}\nUSER 0:0\n"
        "COPY protection.py sync_observer.py /tmp/\n"
        'RUN python -I -c "import shutil, metrics_book_runner.sync_observer as p; '
        "shutil.copyfile('/tmp/sync_observer.py',p.__file__)\"\n"
        'RUN python -I -c "import shutil, metrics_book_runner.protection as p; '
        "shutil.copyfile('/tmp/protection.py',p.__file__)\"\n"
    )
    options = ["--env=MB_SECRETS_PROVIDER=" + provider]
    if provider == "sops":
        identity = tmp_path / "test_identity"
        generated = subprocess.run(
            ["age-keygen", "-o", str(identity)],
            capture_output=True,
            text=True,
            check=True,
        )
        recipient = generated.stderr.removeprefix("Public key: ").strip()
        encrypted = subprocess.run(
            [
                "sops",
                "--encrypt",
                "--age",
                recipient,
                "--input-type",
                "yaml",
                "--output-type",
                "yaml",
                "/dev/stdin",
            ],
            input=yaml.safe_dump(synthetic),
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        (tmp_path / "jobs.enc.yaml").write_text(encrypted)
        dockerfile += (
            "COPY --chown=1001:1000 --chmod=u=rX,go= "
            "test_identity /run/secrets/test_identity\n"
            "COPY --chmod=0444 jobs.enc.yaml /project/secrets/jobs.enc.yaml\n"
        )
        options += ["--env=SOPS_AGE_KEY_FILE=/run/secrets/test_identity"]
    else:
        options += [f"--env={name}={value}" for name, value in synthetic.items()]
    (tmp_path / "Dockerfile").write_text(dockerfile)
    tag = jobs + "-observer-" + provider
    name = container_name() + "-observer-" + provider
    try:
        docker("build", "--tag=" + tag, str(tmp_path))
        docker(
            "run",
            "--detach",
            "--name=" + name,
            *WORKER_OPTIONS,
            # Only the root test inspector gains ptrace. The production worker
            # bootstrap drops its bounding set, and protection checks the child.
            "--cap-add=SYS_PTRACE",
            "--read-only",
            "--volume=/data/build",
            "--volume=/data/marts",
            "--tmpfs=/data/sync:uid=1003,gid=1003,mode=0700",
            "--tmpfs=/tmp",
            f"--network={testkit_postgres_network}",
            "--env=SYNC_STATE_URI=file:///data/sync",
            "--env=SYNC_API_ORIGIN=https://api.example.com",
            *options,
            "--entrypoint=/bin/sleep",
            tag,
            "600",
        )
        if provider == "sops":
            assert (
                docker(
                    "exec",
                    name,
                    "python",
                    "-I",
                    "-c",
                    "import os; assert 'DATABASE_URL' not in os.environ",
                )
                == ""
            )
        inspect = r"""
import time
from pathlib import Path
Path('/tmp/inspector-ready').touch()
while not Path('/tmp/observe-ready').exists():
    time.sleep(0.01)
seen = []
for status in Path('/proc').glob('[0-9]*/status'):
    try:
        lines = status.read_text().splitlines()
        if next(line.split()[1] for line in lines if line.startswith('Uid:')) != '1003':
            continue
        names = {item.split(b'=', 1)[0] for item in
                 (status.parent / 'environ').read_bytes().split(b'\0') if item}
        forbidden = {b'DATABASE_URL', b'GATUS_TOKEN', b'VICTORIAMETRICS_PASSWORD'}
        assert not names & forbidden
        assert not any(name.startswith(b'DESTINATION__') for name in names)
        groups = next(line.split()[1:] for line in lines if line.startswith('Groups:'))
        assert groups == []
        for key in ('CapInh:', 'CapPrm:', 'CapEff:', 'CapBnd:', 'CapAmb:'):
            caps = next(line.split()[1] for line in lines if line.startswith(key))
            assert int(caps, 16) == 0
        seen.append(status.parent.name)
    except FileNotFoundError:
        continue
assert len(seen) == 1
Path('/tmp/observe-release').touch()
"""
        with subprocess.Popen(
            ["docker", "exec", name, "python", "-I", "-c", inspect],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as inspector:
            docker(
                "exec",
                name,
                "python",
                "-I",
                "-c",
                "import time; from pathlib import Path; "
                "exec(\"while not Path('/tmp/inspector-ready').exists(): "
                'time.sleep(.01)")',
            )
            with subprocess.Popen(
                local_status_argv(name, "contacts"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            ) as process:
                _inspected, inspection_error = inspector.communicate(timeout=120)
                assert inspector.returncode == 0, inspection_error
                output, error = process.communicate(timeout=120)
                assert process.returncode == 0, error
        assert json.loads(output) == {
            "pending": False,
            "extracted_packages": 0,
            "normalized_packages": 0,
            "completed_packages": 0,
            "bytes": 0,
            "possible_ambiguity": False,
        }
        allowed = subprocess.run(
            [
                "node",
                str(REPOSITORY / "apps/api/node_modules/tsx/dist/cli.mjs"),
                str(Path(__file__).with_name("sync_cli_observation.mjs")),
            ],
            input=json.dumps(
                {
                    "container": name,
                    "python": sys.executable,
                    "home": str(tmp_path),
                    "api": database.url("api_rw"),
                    "audit": database.url("audit_writer"),
                }
            ),
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        assert allowed.returncode == 0, allowed.stderr
        assert "API allow, audit, inspect, docker exec" in allowed.stdout
        # Stall the protected read after it takes the lane lock. The observer's
        # own deadline must kill its child and release the lock without the CLI.
        docker(
            "exec",
            name,
            "rm",
            "/tmp/observe-release",
            "/tmp/observe-ready",
            "/tmp/observer-alarms",
        )
        controller = r"""
import json, subprocess, sys
from pathlib import Path
result = subprocess.run(sys.argv[1:], capture_output=True, timeout=120)
assert Path('/tmp/observer-alarms').read_text().splitlines() == ['8', 'fired', '0', '0']
assert result.returncode == 1 and not result.stdout
assert result.stderr == b'sync observer refused: sync_observer_deadline\n'
assert Path('/tmp/observe-ready').exists()
"""
        timed = subprocess.run(
            [
                "docker",
                "exec",
                name,
                "python",
                "-I",
                "-c",
                controller,
                *local_status_argv(name, "contacts")[5:],
            ],
            capture_output=True,
            timeout=120,
            check=False,
        )
        assert timed.returncode == 0, timed.stderr
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
            assert connection.execute(
                "select pg_try_advisory_lock(hashtext(%s))", ("metrics_book.sync_lane",)
            ).fetchone() == (True,)
        assert (
            docker(
                "exec",
                name,
                "python",
                "-I",
                "-c",
                "from pathlib import Path; "
                "assert not any('Uid:\\t1003\\t' in p.read_text() "
                "for p in Path('/proc').glob('[0-9]*/status'))",
            )
            == ""
        )
        refused = subprocess.run(
            local_status_argv(name, "undeclared"),
            capture_output=True,
            timeout=120,
            check=False,
        )
        assert refused.returncode == 1 and not refused.stdout
    finally:
        subprocess.run(
            ["docker", "rm", "--force", "--volumes", name],
            capture_output=True,
            check=False,
        )
        subprocess.run(["docker", "image", "rm", tag], capture_output=True, check=False)


@pytest.mark.parametrize("extra", [None, "projects: []\n", "# No packages.\n"])
def test_package_build_agrees_on_empty_declarations(
    uid_image: str, tmp_path: Path, extra: str | None
) -> None:
    testkit.project(tmp_path / "project", "empty_packages")
    root = tmp_path / "project"
    (root / "transform/packages.yml").write_text(
        "# No packages.\n" if extra is None else "packages: []\n"
    )
    if extra is not None:
        (root / "transform/dependencies.yml").write_text(extra)
    (root / "transform/package-lock.yml").write_text(pinned_lock({"packages": []}))
    assert check_build_root(root) == []
    assert_sync_project_checks(root)
    docker(
        "build",
        "--target=dbt_packages",
        "--file=" + str(REPOSITORY / "stack/project/jobs.Dockerfile"),
        "--build-arg=BASE_IMAGE=" + uid_image,
        "--build-arg=DBT_PACKAGES_IMAGE=" + uid_image,
        str(root),
    )
