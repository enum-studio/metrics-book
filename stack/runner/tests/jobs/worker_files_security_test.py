"""Keep image privileges and worker file reads outside project steps' control."""

import subprocess
from pathlib import Path

import pytest
import testkit
from runner_support import REPOSITORY, wait_until, write_project
from test_secret_reach_security_test import jobs_network, running_job
from testkit.postgres import Database, container_name, docker
from uid_boundary_security_test import uid_image

__all__ = ["jobs_network", "uid_image"]


@pytest.mark.parametrize(
    "suffix, refusal",
    [
        (b"\x00", "encrypted file has bytes sops does not write"),
        (b"UNDECLARED_NAME: ignored\n", "name outside container manifest"),
        (b"PATH: ignored\n", "name outside container manifest"),
    ],
)
def test_jobs_runs_sops_filters_after_dropping_root(
    database: Database, tmp_path: Path, uid_image: str, suffix: bytes, refusal: str
) -> None:
    with running_job(
        database, tmp_path, uid_image, provider="sops", sops_suffix=suffix
    ) as (name, _):
        completed = subprocess.run(
            ["docker", "wait", name],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        assert completed.stdout.strip() == "1"
        logs = subprocess.run(
            ["docker", "logs", name], capture_output=True, text=True, check=True
        )
        assert refusal in logs.stdout + logs.stderr


@pytest.mark.parametrize("kind", ["runner", "jobs"])
def test_images_have_only_the_named_shared_directory_setgid_bits(
    uid_image: str, tmp_path: Path, kind: str
) -> None:
    image = uid_image
    if kind == "jobs":
        root = write_project(tmp_path / "project")
        for folder in (
            "pipelines",
            "transform",
            "jobs",
            "semantic",
            "terms",
            "secrets",
            "access",
        ):
            (root / folder).mkdir()
        planted = root / "jobs" / "planted_login"
        planted.write_text("#!/bin/sh\nexit 1\n")
        planted.chmod(0o6755)
        recipe = (REPOSITORY / "stack/project/jobs.Dockerfile").read_text()
        for name, value in {
            "BASE_IMAGE": uid_image,
            "DBT_PACKAGES_IMAGE": uid_image,
            "SECRETS_PROVIDER": "env",
            "SECRET_NAMES": "MB_TEST_SOURCE_TOKEN",
            "SERVE_INIT_SECRET_NAMES": "MB_TEST_SERVE_TOKEN",
        }.items():
            recipe = recipe.replace(
                "ARG " + name + "\n", "ARG " + name + "=" + value + "\n"
            )
        image = testkit.image(recipe, context=root, base=uid_image)
    probe = """import subprocess, sys
print(subprocess.check_output(
    ['find', '/', '-xdev', '-perm', '/6000', '-print'], text=True), end='')
if sys.argv[1] == 'jobs':
    for uid in (1000, 1001):
        subprocess.run([sys.executable, '-c',
            "from pathlib import Path; "
            "assert all(Path('/project/secret_names', n).read_text().strip() "
            "for n in ('jobs', 'serve_init'))"],
            user=uid, group=1000, extra_groups=[], check=True)
"""
    found = docker(
        "run",
        "--rm",
        f"--name={container_name()}_setid_{kind}",
        "--user=0:0",
        "--cap-drop=ALL",
        "--cap-add=DAC_OVERRIDE",
        "--cap-add=SETUID",
        "--cap-add=SETGID",
        "--entrypoint=python",
        image,
        "-c",
        probe,
        kind,
    )
    # These directories share new files through group 1000; no file needs set-ID.
    assert set(found.splitlines()) == {"/data/build", "/data/marts"}


READ_PROBE = """\
import json, os, sys, tempfile
from pathlib import Path
from metrics_book_runner.artifacts import ArtifactError
from metrics_book_runner.identity import share_directory
from metrics_book_runner.jobs import transform, load
from metrics_book_runner.catalog.dbt import read_artifacts
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse, read_marts
from metrics_book_runner.warehouses.diagnostics import benchmark_root
def check(case, directory):
    root = Path(directory)
    share_directory(root)
    # anfra_config is step-writable here to stand for an unsafe old volume.
    for name in ('target', 'profiles', 'private', 'marts', 'artifacts', 'build',
                 'anfra_config'):
        (root / name).mkdir(mode=0o700 if name == 'private' else 0o775)
    model = 'model.probe.orders'
    node = dict(unique_id=model, resource_type='model', package_name='probe',
                original_file_path='models/orders.sql')
    manifest = dict(metadata=dict(project_name='probe', invocation_id='probe'),
                    nodes={model: node}, sources={})
    results = dict(metadata=dict(generated_at='2026-11-02T00:00:00Z'), results=[
        dict(unique_id=model, message='sample', status='success', timing=[],
             execution_time=0, adapter_response={})])
    profile = {section: dict.fromkeys(totals, 1)
               for section, totals in transform.PROFILE_TOTALS.items()}
    # A document that is refused for what it holds would hide a link that is followed.
    transform.profile_metrics(profile)
    documents = {'results': results, 'manifest': manifest, 'profile': profile,
                 'catalog_manifest': {}, 'catalog_catalog': {},
                 'dlt_report': {'resources': []},
                 'served_history': ['00000000-0000-0000-0000-000000000001'],
                 'marts_manifest': {'nodes': {}}}
    for path, document in ((root/'target/run_results.json', results),
                           (root/'target/manifest.json', manifest),
                           (root/'profiles'/f'{model}.json', profile),
                           (root/'manifest.json', {}), (root/'catalog.json', {})):
        path.write_text(json.dumps(document))
    paths = {'results': root/'target/run_results.json',
             'manifest': root/'target/manifest.json',
             'profile': root/'profiles'/f'{model}.json',
             'catalog_manifest': root/'manifest.json',
             'catalog_catalog': root/'catalog.json', 'dlt_report': root/'report.json',
             'served_history': root/'anfra_config/served.json',
             'marts_manifest': root/'marts_manifest.json',
             'benchmark_marker': root/'benchmark_run_id'}
    run = '00000000-0000-0000-0000-000000000001'
    payload = root/'private/payload'
    payload.write_text(run if case == 'benchmark_marker'
                       else json.dumps(documents.get(case, {})))
    payload.chmod(0o400)
    if case in ('target_directory', 'profiles_directory'):
        target = root / ('target' if case == 'target_directory' else 'profiles')
        payload = root/'private'
        for path in target.iterdir():
            (payload/path.name).write_bytes(path.read_bytes())
    else:
        target = paths[case]
    plant = ("import pathlib, shutil, sys; p=pathlib.Path(sys.argv[1]); "
             "shutil.rmtree(p) if p.is_dir() else p.unlink(missing_ok=True); "
             "p.symlink_to(sys.argv[2])")
    context.run_step('plant_' + case, 'dbt_build',
                     [sys.executable, '-c', plant, str(target), str(payload)])
    blocked = False
    try:
        if case.startswith('catalog_'):
            read_artifacts(root)
        elif case == 'dlt_report':
            load.read_reports(target)
        elif case == 'served_history':
            DuckdbWarehouse(build_path=root/'build/db', marts=root/'marts',
                            anfra_config=root/'anfra_config')._served()
        elif case == 'marts_manifest':
            read_marts(target)
        elif case == 'benchmark_marker':
            os.environ.update(MARTS_URI=(root/'marts').as_uri(),
                              BUILD_ARTIFACTS_URI=(root/'artifacts').as_uri())
            benchmark_root(run)
        else:
            transform.record_models(context, root)
    except (ArtifactError, WarehouseError):
        blocked = True
    return blocked
"""


LINKS = [
    "results",
    "manifest",
    "profile",
    "target_directory",
    "profiles_directory",
    "catalog_manifest",
    "catalog_catalog",
    "dlt_report",
    "served_history",
    "marts_manifest",
    "benchmark_marker",
]


def test_worker_refuses_step_planted_symlinks(
    database: Database, tmp_path: Path, uid_image: str
) -> None:
    with running_job(
        database,
        tmp_path,
        uid_image,
        body=READ_PROBE
        + f"\nlinks = {LINKS!r}\n"
        + """failures = []
for case in links:
    try:
        with tempfile.TemporaryDirectory() as directory:
            if not check(case, directory):
                failures.append((case, 'worker followed a step-planted symlink'))
    except Exception as error:
        failures.append((case, repr(error)))
assert not failures, failures
""",
    ) as (_, connection):
        wait_until(
            lambda: (
                connection.execute(
                    "select status from run where job = 'probe' and status <> 'running'"
                ).fetchone()
                is not None
            ),
            timeout_seconds=180,
        )
        assert connection.execute("select status, error from run").fetchone() == (
            "passed",
            None,
        )
