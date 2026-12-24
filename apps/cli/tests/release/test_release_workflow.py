"""The release workflow's own rules: what each job may do and what it may not."""

import re
from collections.abc import Iterator
from pathlib import Path

import pytest
import yaml

WORKFLOW = Path(__file__).resolve().parents[4] / ".github/workflows/release.yml"
TEXT = WORKFLOW.read_text() if WORKFLOW.is_file() else ""
DOCUMENT = yaml.safe_load(TEXT) or {}
JOBS = DOCUMENT.get("jobs", {})
PUSH_ONLY = "github.event_name == 'push'"
PERMISSIONS = {
    "checks": {"contents": "read"},
    "check": {"contents": "read"},
    "images": {"contents": "read", "packages": "write"},
    "manifests": {"packages": "write", "id-token": "write"},
    "wheel": {"contents": "read"},
    "docs": {"contents": "read"},
    "pypi": {"id-token": "write"},
    "npm-packages": {"contents": "read"},
    "npm": {"contents": "read", "id-token": "write"},
    "github-release": {"contents": "write"},
}
# A step that changes something outside the runner: a registry, PyPI or GitHub.
PUBLISHING = (
    "docker/login-action",
    "pypa/gh-action-pypi-publish",
    "imagetools create",
    "docker push",
    "cosign sign",
    "gh release",
    "npm publish",
)
# The one npm publish that may run on a manual run: it writes nothing.
NPM_DRY_RUN = (
    'for tarball in npm/*.tgz; do npm publish "./$tarball" --dry-run --access public '
    "--ignore-scripts; done"
)
# The only steps of the images job that may run on a manual run: they write nothing.
IMAGES_UNGATED = (
    "actions/checkout@",
    "docker/setup-buildx-action@",
    "docker/build-push-action@",
    "astral-sh/setup-uv@",
)


DOCKER_STORE = (
    "if [ ! -f /etc/docker/daemon.json ]; then\n"
    "  echo '{}' | sudo tee /etc/docker/daemon.json > /dev/null\n"
    "fi\n"
    "sudo jq '.features[\"containerd-snapshotter\"] = true' "
    '/etc/docker/daemon.json > "$RUNNER_TEMP/daemon.json"\n'
    'sudo cp "$RUNNER_TEMP/daemon.json" /etc/docker/daemon.json\n'
    "sudo systemctl restart docker\n"
    "docker info -f '{{json .DriverStatus}}' | grep -q io.containerd.snapshotter.v1\n"
)


def steps() -> Iterator[tuple[str, dict]]:
    for name, job in JOBS.items():
        for step in job.get("steps", []):
            yield name, step


def test_top_level_permissions_are_empty():
    assert DOCUMENT.get("permissions") == {}


def test_the_jobs_are_exactly_the_release_jobs():
    assert set(JOBS) == set(PERMISSIONS)


@pytest.mark.parametrize("job", PERMISSIONS)
def test_each_job_names_exactly_its_permissions(job):
    assert JOBS.get(job, {}).get("permissions") == PERMISSIONS[job]


def test_every_action_is_pinned_by_full_sha_with_a_version_comment():
    uses = [step["uses"] for _, step in steps() if "uses" in step]
    assert uses
    assert [use for use in uses if not re.search(r"@[0-9a-f]{40}$", use)] == []
    # The comment is how a reader and Dependabot know what the SHA is.
    pinned = re.findall(r"uses: \S+@[0-9a-f]{40} # v\d+\.\d+\.\d+", TEXT)
    assert len(pinned) == len(uses)


def test_checkout_never_persists_credentials():
    checkouts = [
        step
        for _, step in steps()
        if step.get("uses", "").startswith("actions/checkout@")
    ]
    assert checkouts
    unsafe = [c for c in checkouts if c["with"].get("persist-credentials") is not False]
    assert unsafe == []


def test_pypi_publishes_by_trusted_publishing_after_the_rest():
    job = JOBS.get("pypi", {})
    assert job.get("environment") == "pypi"
    assert {"manifests", "wheel", "docs"} <= set(job.get("needs", []))
    publish = [
        step
        for step in job.get("steps", [])
        if "gh-action-pypi-publish" in step.get("uses", "")
    ]
    assert len(publish) == 1
    assert "password" not in publish[0].get("with", {})


def step_index(job: str, marker: str) -> int:
    found = [
        index
        for index, step in enumerate(JOBS[job]["steps"])
        if marker in step.get("uses", "") + step.get("run", "")
    ]
    assert len(found) == 1, (job, marker, found)
    return found[0]


def core_image_downloads(job: str) -> list[int]:
    return [
        index
        for index, step in enumerate(JOBS[job]["steps"])
        if "download-artifact" in step.get("uses", "")
        and step["with"].get("path") == "core-images"
    ]


def test_only_a_signed_digest_is_handed_to_the_wheel():
    job = JOBS["manifests"]
    assert job["strategy"]["matrix"]["image"] == ["api", "jobs"]
    assert job["outputs"] == {
        "api": "${{ steps.sign.outputs.api }}",
        "jobs": "${{ steps.sign.outputs.jobs }}",
    }
    sign = job["steps"][step_index("manifests", "cosign sign")]
    assert sign["id"] == "sign"
    script = sign["run"]
    signed = script.index('cosign sign --yes "$IMAGE@$manifest"')
    assert script.index('[[ "$manifest" =~ ^sha256:[0-9a-f]{64}$ ]]') < signed
    assert signed < script.index('> "core-images/$NAME"')
    assert signed < script.index(
        '"$NAME=$IMAGE:$VERSION@$manifest" >> "$GITHUB_OUTPUT"'
    )
    assert step_index("manifests", "upload-artifact") > job["steps"].index(sign)


@pytest.mark.parametrize(
    ("job", "name"),
    [("manifests", "core-image-${{ matrix.image }}"), ("wheel", "dist")],
)
def test_a_rerun_replaces_what_the_first_run_uploaded(job, name):
    upload = JOBS[job]["steps"][step_index(job, "upload-artifact")]
    assert upload["with"]["name"] == name
    assert upload["with"]["overwrite"] is True
    assert upload["with"]["if-no-files-found"] == "error"


@pytest.mark.parametrize("job", ["wheel", "pypi"])
def test_the_core_images_come_from_this_run_by_exact_name(job):
    downloads = [JOBS[job]["steps"][index] for index in core_image_downloads(job)]
    # No pattern, and no run-id or repository that would reach another run.
    assert [step["with"] for step in downloads] == [
        {"name": "core-image-api", "path": "core-images"},
        {"name": "core-image-jobs", "path": "core-images"},
    ]
    assert [step.get("if") for step in downloads] == [PUSH_ONLY] * 2


def test_the_wheel_is_built_with_the_core_images_on_a_tag_only():
    write = step_index("wheel", "jq -n")
    assert JOBS["wheel"]["steps"][write]["if"] == PUSH_ONLY
    assert (
        "> apps/cli/src/metrics_book/assets/core_images.json"
        in (JOBS["wheel"]["steps"][write]["run"])
    )
    built = step_index("wheel", "unzip -p")
    assert JOBS["wheel"]["steps"][built]["if"] == PUSH_ONLY
    assert step_index("wheel", "uv build") < built
    assert built < step_index("wheel", "upload-artifact")
    assert max(core_image_downloads("wheel")) < write
    assert write < step_index("wheel", "uv build --package metrics-book")
    # A manual run still builds and uploads.
    assert "if" not in JOBS["wheel"]["steps"][step_index("wheel", "uv build")]
    assert "if" not in JOBS["wheel"]["steps"][step_index("wheel", "upload-artifact")]


@pytest.mark.parametrize(
    ("check", "manifests", "event", "runs"),
    [
        ("success", "success", "push", True),
        ("success", "failure", "push", False),
        ("success", "skipped", "push", False),
        ("success", "cancelled", "push", False),
        ("failure", "skipped", "push", False),
        ("failure", "success", "push", False),
        ("success", "skipped", "workflow_dispatch", True),
        ("failure", "skipped", "workflow_dispatch", False),
        ("skipped", "skipped", "workflow_dispatch", False),
    ],
)
def test_the_wheel_waits_for_the_signed_manifests_on_a_tag(
    check, manifests, event, runs
):
    job = JOBS["wheel"]
    assert job["needs"] == ["check", "manifests"]
    results = {"check": check, "manifests": manifests}
    assert evaluate(job["if"], results, event=event) is runs


def test_pypi_compares_the_core_images_before_it_publishes():
    job = JOBS["pypi"]
    assert {"check", "manifests"} <= set(job["needs"])
    compare = step_index("pypi", "core_images.json")
    publish = step_index("pypi", "pypa/gh-action-pypi-publish")
    assert max(core_image_downloads("pypi")) < compare
    # Nothing between the comparison and the publish can change what is published.
    assert publish == compare + 1 == len(job["steps"]) - 1
    step = job["steps"][compare]
    assert step["if"] == PUSH_ONLY and "continue-on-error" not in step
    assert "shell" not in step
    assert step["env"] == {
        "VERSION": "${{ needs.check.outputs.version }}",
        "SIGNED_API": "${{ needs.manifests.outputs.api }}",
        "SIGNED_JOBS": "${{ needs.manifests.outputs.jobs }}",
        "WHEEL_SHA256": "${{ needs.wheel.outputs.wheel_sha256 }}",
        "SDIST_SHA256": "${{ needs.wheel.outputs.sdist_sha256 }}",
    }
    lines = [line.strip() for line in step["run"].splitlines()]
    inside = "metrics_book/assets/core_images.json"
    for line in (
        '[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]',
        'test "$ref" = "$REGISTRY/metrics-book-$name:$VERSION@$digest"',
        'test "$api" = "$SIGNED_API"',
        'test "$jobs" = "$SIGNED_JOBS"',
        'test "$(find dist -mindepth 1 | wc -l)" -eq 2',
        f'test "$(unzip -p "$wheel" {inside})" = "$expected"',
        'test "$(tar -xzOf "$sdist" '
        f'"metrics_book-$VERSION/src/{inside}")" = "$expected"',
    ):
        assert line in lines


def test_the_job_that_publishes_to_pypi_executes_nothing_from_an_artifact():
    job = JOBS["pypi"]
    actions = {step["uses"].split("@")[0] for step in job["steps"] if "uses" in step}
    assert actions == {"actions/download-artifact", "pypa/gh-action-pypi-publish"}
    scripts = [step["run"] for step in job["steps"] if "run" in step]
    assert len(scripts) == 1
    assert not re.search(
        r"\b(python3?|uvx?|pip|pipx|eval|source|bash|sh|xargs|chmod)\b", scripts[0]
    )
    # Values reach the shell as variables, never as text of the script.
    assert "${{" not in scripts[0]
    # `|| true` and the like would let a difference through.
    assert "||" not in scripts[0] and "set +e" not in scripts[0]


def test_the_images_job_names_each_pushed_digest_by_image_and_platform() -> None:
    images = JOBS["images"]
    matrix = images["strategy"]["matrix"]
    names = {
        f"{image['name']}_{platform['arch']}"
        for image in matrix["image"]
        for platform in matrix["platform"]
    }
    assert images["outputs"] == {
        name: f"${{{{ steps.push.outputs.{name} }}}}" for name in names
    }
    push = next(step for step in images["steps"] if step.get("id") == "push")
    assert push["env"]["OUTPUT"] == (
        "${{ matrix.image.name }}_${{ matrix.platform.arch }}"
    )
    assert 'echo "$OUTPUT=$digest" >> "$GITHUB_OUTPUT"' in push["run"]


def test_manifests_signs_only_the_digests_the_images_job_pushed() -> None:
    signing = next(
        step
        for step in JOBS["manifests"]["steps"]
        if "cosign sign" in step.get("run", "")
    )
    for variable, arch in (("AMD64", "amd64"), ("ARM64", "arm64")):
        assert signing["env"][variable] == (
            f"${{{{ needs.images.outputs[format('{{0}}_{arch}', matrix.image)] }}}}"
        )
    run = signing["run"]
    # The artifacts are compared before anything is made of them, and the index
    # is made of the outputs, never of what an artifact names.
    assert run.index('test "$(ls -A digests | sort)"') < run.index("imagetools create")
    assert '"$IMAGE@$AMD64" "$IMAGE@$ARM64"' in run
    assert "basename" not in run


@pytest.mark.parametrize(
    ("job", "publishes"),
    [("pypi", "gh-action-pypi-publish"), ("github-release", "gh release create")],
)
def test_the_packages_are_published_only_as_the_wheel_job_built_them(
    job: str, publishes: str
) -> None:
    assert JOBS["wheel"]["outputs"] == {
        "wheel_sha256": "${{ steps.digests.outputs.wheel_sha256 }}",
        "sdist_sha256": "${{ steps.digests.outputs.sdist_sha256 }}",
    }
    assert {"check", "wheel"} <= set(JOBS[job]["needs"])
    steps_of = JOBS[job]["steps"]
    check = next(s for s in steps_of if "sha256sum --check" in s.get("run", ""))
    publish = next(
        s for s in steps_of if publishes in s.get("uses", "") + s.get("run", "")
    )
    assert steps_of.index(check) <= steps_of.index(publish)
    assert check["env"]["WHEEL_SHA256"] == "${{ needs.wheel.outputs.wheel_sha256 }}"
    assert check["env"]["SDIST_SHA256"] == "${{ needs.wheel.outputs.sdist_sha256 }}"
    run = check["run"]
    # Exactly two: the publish takes whatever else lies there too.
    assert re.search(r'test "\$\(find dist -(type f|mindepth 1) \| wc -l\)" -eq 2', run)
    assert "sha256sum --check --strict" in run
    if publish is check:
        assert run.index("sha256sum --check --strict") < run.index(publishes)


def test_npm_publishes_by_trusted_publishing_after_pypi():
    job = JOBS.get("npm", {})
    assert job.get("environment") == "npm"
    assert {"check", "pypi", "npm-packages"} <= set(job.get("needs", []))
    assert "npm" in JOBS["github-release"]["needs"]
    runs = [step.get("run", "") for step in job.get("steps", [])]
    publish = [run for run in runs if "npm publish" in run]
    assert len(publish) == 1
    assert (
        'npm publish "./$tarball" --provenance --access public --ignore-scripts'
        in publish[0]
    )
    # Only the tarballs the credential-free job packed and proved are published.
    assert "pnpm" not in "".join(runs) and "npm install" not in "".join(runs)
    assert not re.search(r"NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|registry-url", TEXT)
    downloaded = [s for s in job["steps"] if "download-artifact" in s.get("uses", "")]
    assert [s["with"]["name"] for s in downloaded] == ["npm-packages"]
    # The artifact is published only if it is byte for byte what npm-packages
    # packed, and holds nothing but the three packages.
    packed = JOBS["npm-packages"].get("outputs", {})
    assert set(packed) == {"app_sha512", "client_sha512", "tokens_sha512"}
    publishing = next(s for s in job["steps"] if "npm publish" in s.get("run", ""))
    assert publishing["env"]["APP_SHA512"] == (
        "${{ needs.npm-packages.outputs.app_sha512 }}"
    )
    assert publishing["env"]["CLIENT_SHA512"] == (
        "${{ needs.npm-packages.outputs.client_sha512 }}"
    )
    assert publishing["env"]["TOKENS_SHA512"] == (
        "${{ needs.npm-packages.outputs.tokens_sha512 }}"
    )
    script = publishing["run"]
    assert script.index("sha512sum --check --strict") < script.index("npm publish")
    assert "@metrics-book/client | @enum-studio/tokens) ;;" in script
    assert script.index("@enum-studio/tokens) ;;") < script.index("npm publish")


def test_a_release_leaves_out_the_app_package_until_it_is_on_npm():
    # The first publish of a package is a maintainer's own (docs/decisions/release.md),
    # so until its switch is on the job goes on to the next tarball.
    publishing = next(
        step for step in JOBS["npm"]["steps"] if "npm publish" in step.get("run", "")
    )
    assert publishing["env"]["PUBLISH_APP"] == "${{ vars.NPM_PUBLISH_APP }}"
    case = publishing["run"].split("@metrics-book/app)", 1)[1].split(";;", 1)[0]
    assert 'if [ "$PUBLISH_APP" != "true" ]; then' in case
    assert "continue" in case and "exit" not in case
    # Left out is not unchecked: its digest is proved with the others.
    checked = publishing["run"].split("sha512sum --check --strict")[0]
    assert '"$APP_SHA512" "npm/metrics-book-app-$VERSION.tgz"' in checked


def test_npm_packages_are_built_tested_and_proved_without_a_credential():
    job = JOBS.get("npm-packages", {})
    assert job.get("needs") == ["check"] and "if" not in job
    assert "environment" not in job
    runs = [step.get("run", "") for step in job.get("steps", [])]
    assert NPM_DRY_RUN in runs
    for name in ("app", "client"):
        tested = f"pnpm --filter @metrics-book/{name} test"
        assert tested in runs
        assert runs.index(tested) < runs.index(NPM_DRY_RUN)
    uploads = [s for s in job["steps"] if "upload-artifact" in s.get("uses", "")]
    assert [s["with"]["name"] for s in uploads] == ["npm-packages"]


def test_the_only_secret_is_the_github_token():
    assert TEXT
    assert re.findall(r"\bsecrets\b", TEXT) == []
    assert "github.token" in TEXT


def test_the_manual_ref_never_reaches_a_shell():
    runs = [step["run"] for _, step in steps() if "run" in step]
    assert runs
    assert [run for run in runs if "inputs.ref" in run] == []
    assert "inputs.ref" in TEXT


@pytest.mark.parametrize("job", ["manifests", "pypi", "npm", "github-release"])
def test_a_job_that_publishes_is_skipped_on_a_manual_run(job):
    condition = JOBS.get(job, {}).get("if", "")
    assert condition == PUSH_ONLY or condition.startswith(f"{PUSH_ONLY} && ")
    assert "||" not in condition.split("(", 1)[0]


NPM_PUBLISH_ON = "github.event_name == 'push' && vars.NPM_PUBLISH == 'true'"


def evaluate(condition: str, results: dict[str, str], event: str = "push") -> bool:
    """Evaluates a job condition built from ==, &&, ||, ! and parentheses."""
    allowed = (
        r"(github\.event_name|needs\.[\w-]+\.result|'[\w]*'"
        r"|!cancelled\(\)|==|&&|\|\||[()\s])+"
    )
    assert re.fullmatch(allowed, condition), condition
    python = re.sub(
        r"needs\.([\w-]+)\.result", lambda m: repr(results[m.group(1)]), condition
    )
    python = python.replace("github.event_name", repr(event))
    python = python.replace("!cancelled()", repr("cancelled" not in results.values()))
    python = python.replace("&&", " and ").replace("||", " or ")
    return bool(eval(python, {"__builtins__": {}}))  # our own workflow, checked above


def test_npm_publishes_only_when_the_repository_variable_is_on():
    assert JOBS["npm"]["if"] == NPM_PUBLISH_ON
    # The packages stay proven on every release while publishing is off.
    assert "if" not in JOBS["npm-packages"]


@pytest.mark.parametrize(
    ("npm", "runs"),
    [("success", True), ("skipped", True), ("failure", False), ("cancelled", False)],
)
def test_the_github_release_follows_npm_unless_it_failed(npm, runs):
    job = JOBS["github-release"]
    needs = set(job["needs"])
    assert needs == {"check", "pypi", "npm-packages", "npm", "docs", "wheel"}
    results = dict.fromkeys(needs, "success") | {"npm": npm}
    assert evaluate(job["if"], results) is runs
    assert evaluate(job["if"], results, event="workflow_dispatch") is False


@pytest.mark.parametrize("need", ["check", "pypi", "npm-packages", "docs", "wheel"])
@pytest.mark.parametrize("result", ["failure", "skipped", "cancelled"])
def test_the_github_release_waits_for_every_other_need(need, result):
    job = JOBS["github-release"]
    results = dict.fromkeys(job["needs"], "success") | {need: result, "npm": "skipped"}
    assert evaluate(job["if"], results) is False


def test_every_publishing_step_runs_on_a_tag_push_only():
    published = [
        step
        for _, step in steps()
        if any(
            marker in step.get("uses", "") + step.get("run", "")
            for marker in PUBLISHING
        )
        and step.get("run") != NPM_DRY_RUN
    ]
    assert len(published) >= 6
    assert [s for s in published if s.get("if") != PUSH_ONLY] == []


def test_a_new_step_in_the_images_job_must_be_gated_or_known() -> None:
    loose = [
        step
        for step in JOBS.get("images", {}).get("steps", [])
        if step.get("if") != PUSH_ONLY
        and not step.get("uses", "").startswith(IMAGES_UNGATED)
        and step.get("run") != DOCKER_STORE
        and step.get("run")
        != "uv run --frozen --package metrics-book python "
        '-m metrics_book.checks.image_scan --require-images "$REGISTRY/$IMAGE_NAME"'
    ]
    assert loose == []


def test_the_image_build_loads_without_pushing() -> None:
    builds = [
        step for _, step in steps() if "build-push-action" in step.get("uses", "")
    ]
    assert len(builds) == 1
    assert builds[0]["with"]["load"] is True
    assert "outputs" not in builds[0]["with"]
    assert "push" not in builds[0]["with"]
    assert builds[0]["with"]["tags"] == "${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}"


def test_release_authenticates_after_scanning_and_records_the_pushed_digest() -> None:
    images = JOBS["images"]["steps"]
    build = next(s for s in images if s.get("id") == "build")
    scan = next(
        s for s in images if "metrics_book.checks.image_scan" in s.get("run", "")
    )
    login = next(s for s in images if "docker/login-action" in s.get("uses", ""))
    push = next(s for s in images if "docker push" in s.get("run", ""))
    digest = next(s for s in images if "DIGEST" in s.get("env", {}))
    assert build["with"]["load"] is True
    assert build["with"]["sbom"] is True and build["with"]["provenance"] == "mode=max"
    assert "continue-on-error" not in scan and "if" not in scan
    assert (
        images.index(build)
        < images.index(scan)
        < images.index(login)
        < images.index(push)
        < images.index(digest)
    )
    assert images.index(push) == images.index(login) + 1
    assert not any("uv run" in s.get("run", "") for s in images[images.index(login) :])
    assert digest["env"]["DIGEST"] == "${{ steps.push.outputs.digest }}"
    assert (
        push["id"] == "push"
        and 'pushed="$(docker push "$REGISTRY/$IMAGE_NAME")"' in push["run"]
    )
    assert '"$pushed"' in push["run"] and "digest=$digest" in push["run"]
    assert push["env"]["BUILD_DIGEST"] == "${{ steps.build.outputs.digest }}"
    assert 'test "$digest" = "$BUILD_DIGEST"' in push["run"]


MAX_TIMEOUT_MINUTES = 90


def reaches_checks(job: str, seen: frozenset[str] = frozenset()) -> bool:
    needs = JOBS[job].get("needs", [])
    needs = [needs] if isinstance(needs, str) else needs
    return "checks" in needs or any(
        reaches_checks(n, seen | {job}) for n in needs if n not in seen
    )


def test_the_release_check_set_is_the_first_job_and_gates_every_other():
    assert JOBS["checks"]["uses"] == "$/.github/workflows/release-checks.yml"
    assert "needs" not in JOBS["checks"]
    assert [j for j in JOBS if j != "checks" and not reaches_checks(j)] == []


@pytest.mark.parametrize("job", [j for j in JOBS if "uses" not in JOBS[j]])
def test_every_job_has_a_bounded_timeout(job):
    timeout = JOBS[job].get("timeout-minutes")
    assert isinstance(timeout, int) and not isinstance(timeout, bool)
    assert 1 <= timeout <= MAX_TIMEOUT_MINUTES


def test_one_release_runs_at_a_time_per_ref_and_is_never_cancelled():
    concurrency = DOCUMENT.get("concurrency")
    assert concurrency is not None
    assert concurrency["cancel-in-progress"] is False
    assert "github.workflow" in concurrency["group"]
    assert "github.ref" in concurrency["group"]


def test_release_uses_preinstalled_docker_and_the_shared_registry() -> None:
    assert "setup-docker-action" not in TEXT
    assert all(
        "${{ env." not in str(value)
        for job in JOBS.values()
        for value in job.get("env", {}).values()
    )
    assert JOBS["images"]["env"]["IMAGE_NAME"].startswith("metrics-book-")
    setup = next(
        step
        for _, step in steps()
        if step.get("name") == "Enable the preinstalled Docker containerd store"
    )
    assert setup["run"] == DOCKER_STORE


def test_local_release_proof_loads_and_scans_before_pushing() -> None:
    script = (WORKFLOW.parents[2] / "apps/cli/scripts/release_dry_run.py").read_text()
    build = script[
        script.index("def build_image(") : script.index("def check_attestations(")
    ]
    assert (
        build.index('"--load"')
        < build.index("scan_image(tag, scans)")
        < build.index('"push", tag')
    )
    scan = script[script.index("def scan_image(") : script.index("def build_image(")]
    assert '"metrics_book.checks.image_scan", "--require-images"' in scan
    assert scan.index("if done.returncode:") < scan.index("raise DryRunError(")
    assert "pushed_digest == digest" in build
    assert "push-by-digest=true" not in build
