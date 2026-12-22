import json
import threading
from collections.abc import Mapping, Sequence
from dataclasses import replace
from itertools import groupby, pairwise
from pathlib import Path

import pytest
import testkit
import yaml
from dev_support import COMMIT, OTHER_COMMIT, FakeExecutor, make_core
from sync_adapter_test_support import register_sync_adapter

from metrics_book import __version__
from metrics_book.dataset_catalog import catalog_json
from metrics_book.definition_digest import definition_digest
from metrics_book.dev import DevError
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import (
    CoreImages,
    base_images,
    build_images,
    build_layers,
    core_images,
    image_tag,
    project_build_commands,
    project_images,
)
from metrics_book.dev.workspace import SHIPPED, locate
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError, load_project
from metrics_book.report_catalog import report_catalog_json
from metrics_book.secret_catalog import secret_catalog_json
from metrics_book.secrets import load_manifest


@pytest.mark.parametrize("has_blocks", [False, True])
def test_project_layer_commands_keep_sync_inputs_and_custom_images(
    acme: Path, monkeypatch: pytest.MonkeyPatch, has_blocks: bool
) -> None:
    from metrics_book.dev.images import _project_layer_commands

    register_sync_adapter(monkeypatch, "fixture")
    stack = acme / "stack.yml"
    stack.write_text(stack.read_text().replace("provider: sops", "provider: env"))
    (acme / "syncs.yml").write_text("""version: 1
syncs:
  - name: contacts
    owner: '@test-operator'
    principal: sync_contacts
    model: model.acme.dim_contacts
    columns: {contact_id: id}
    primary_key: [contact_id]
    trigger: manual
    limits: {max_rows: 8}
    destination:
      adapter: fixture
      origin: https://recipient.example.com
      secret_names: [DESTINATION__CONTACTS__TOKEN]
""")
    if has_blocks:
        (acme / "blocks").mkdir()
        (acme / "blocks/contacts.js").write_text(
            "document.body.textContent = 'Contacts';"
        )
        (acme / "pages").mkdir(exist_ok=True)
        (acme / "pages/overview.yml").write_text(
            "page: Overview\nsections:\n  - blocks:\n"
            "      - custom: {script: contacts, datasets: []}\n"
        )
    workspace = locate(acme)
    images = replace(
        project_images("acme", COMMIT), api="packaging:api", jobs="packaging:jobs"
    )
    core = CoreImages("packaging:core-api", "packaging:adapter")
    commands = _project_layer_commands(
        workspace, COMMIT, core, base_images(acme / "compose.yml"), images=images
    )
    jobs, api = map(tuple, commands[:2])
    assert dockerfile_name(jobs) == "jobs.Dockerfile"
    assert dockerfile_name(api) == "api.Dockerfile"
    assert jobs[jobs.index("--tag") + 1] == images.jobs
    assert api[api.index("--tag") + 1] == images.api
    for command in (jobs, api):
        arguments = build_args(command)
        assert arguments["SYNC_ENABLED"] == "1"
        assert arguments["SYNC_DEFINITION_DIGEST"] == definition_digest(acme)
        assert arguments["GIT_SHA"] == COMMIT
        assert arguments["SECRETS_PROVIDER"] == "env"
    assert build_args(jobs)["BASE_IMAGE"] == core.jobs
    arguments = build_args(api)
    assert arguments["BASE_IMAGE"] == core.api
    assert arguments["JOBS_IMAGE"] == images.jobs
    assert "DATASET_CATALOG" not in arguments
    # Generated catalogs reach the image as files: a build argument is one
    # process argument, which Linux caps at 128 KiB.
    assert "REPORT_CATALOG" not in arguments and "PAGE_CATALOG" not in arguments
    contexts = dict(
        value.split("=", 1)
        for flag, value in pairwise(api)
        if flag == "--build-context"
    )
    assert set(contexts) == {"brand", "blocks", "dataset_catalog"}
    assert (Path(contexts["brand"]) / "brand.json").is_file()
    catalog = Path(contexts["dataset_catalog"]) / "datasets.json"
    assert catalog.read_text() == catalog_json(acme)
    assert (catalog.parent / "pages.json").read_text() == page_catalog_json(acme)
    assert (catalog.parent / "reports.json").read_text() == report_catalog_json(acme)
    assert (catalog.parent / "secrets.json").read_text() == secret_catalog_json(
        load_project(acme)
    )
    blocks = Path(contexts["blocks"])
    if has_blocks:
        assert blocks != acme / "blocks"
        assert [path.name for path in blocks.iterdir()] == ["contacts.js"]
    else:
        assert blocks.is_dir() and not list(blocks.iterdir())


def test_api_contexts_do_not_read_access_inputs(acme: Path) -> None:
    from metrics_book.dev.images import api_build_contexts

    pages, reports = page_catalog_json(acme), report_catalog_json(acme)
    accounts = acme / "access/service_accounts.yml"
    accounts.unlink()
    accounts.mkdir()
    contexts = api_build_contexts(
        acme, pages_catalog=pages, reports_catalog=reports, secrets_catalog="{}"
    )
    assert set(contexts) == {"brand", "blocks", "dataset_catalog"}
    datasets = Path(contexts["dataset_catalog"]) / "datasets.json"
    assert datasets.read_text() == catalog_json(acme)
    assert (Path(contexts["brand"]) / "brand.json").is_file()
    assert Path(contexts["blocks"]).is_dir()


def test_a_catalog_over_the_argument_limit_stays_out_of_every_build_command(
    acme: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.dev import images
    from metrics_book.dev.images import _project_layer_commands

    # Linux refuses one argument or environment string over 128 KiB.
    limit = 128 * 1024
    pages = json.dumps({"pages": [], "padding": "x" * (limit + 1)})
    reports = json.dumps({"reports": [], "padding": "y" * (limit + 1)})
    monkeypatch.setattr(images, "page_catalog_json", lambda root: pages)
    monkeypatch.setattr(images, "report_catalog_json", lambda root: reports)
    images_ = replace(
        project_images("acme", COMMIT), api="packaging:api", jobs="packaging:jobs"
    )

    commands = _project_layer_commands(
        locate(acme),
        COMMIT,
        CoreImages("packaging:core-api", "packaging:adapter"),
        base_images(acme / "compose.yml"),
        images=images_,
    )

    for command in commands:
        for argument in command:
            assert len(argument.encode()) < limit
            assert "xxxxxxxx" not in argument and "yyyyyyyy" not in argument
    api = next(c for c in commands if dockerfile_name(tuple(c)) == "api.Dockerfile")
    folder = Path(
        next(
            value.split("=", 1)[1]
            for flag, value in pairwise(api)
            if flag == "--build-context" and value.startswith("dataset_catalog=")
        )
    )
    assert (folder / "pages.json").read_text() == pages
    assert (folder / "reports.json").read_text() == reports


def test_api_contexts_need_a_readable_stack_file(acme: Path) -> None:
    from metrics_book.dev.images import api_build_contexts

    stack = acme / "stack.yml"
    stack.unlink()
    stack.mkdir()
    with pytest.raises(ProjectError):
        api_build_contexts(
            acme, pages_catalog="{}", reports_catalog="{}", secrets_catalog="{}"
        )


def dockerfile_name(argv: tuple[str, ...]) -> str:
    return Path(argv[argv.index("--file") + 1]).name


def build_args(argv: tuple[str, ...]) -> dict[str, str]:
    return dict(
        option.split("=", 1) for flag, option in pairwise(argv) if flag == "--build-arg"
    )


def test_an_image_is_tagged_with_the_project_service_and_commit() -> None:
    assert image_tag("acme", "api", COMMIT) == f"acme-api:{COMMIT}"
    assert project_images("acme", COMMIT).environment() == {
        "MB_API_IMAGE": f"acme-api:{COMMIT}",
        "MB_JOBS_IMAGE": f"acme-jobs:{COMMIT}",
        "MB_ANFRA_IMAGE": f"acme-anfra:{COMMIT}",
        "MB_CERBOS_IMAGE": f"acme-cerbos:{COMMIT}",
    }


def test_the_pinned_bases_are_read_from_the_compose_file_never_repeated(
    repo_root: Path,
) -> None:
    stack = yaml.safe_load((repo_root / "stack/compose.yml").read_text())

    assert base_images(repo_root / "stack/compose.yml") == {
        **stack["x-base-images"],
        "postgres": stack["services"]["postgres"]["image"],
    }
    for service in ("anfra", "cerbos"):
        dockerfile = (repo_root / f"stack/project/{service}.Dockerfile").read_text()
        assert "@sha256" not in dockerfile.partition("\n")[2]
        assert all(
            "@sha256" not in line
            for line in dockerfile.splitlines()
            if line.startswith("FROM ")
        )
        assert "ARG BASE_IMAGE\n" in dockerfile
        # anfra's named final stages inherit the pinned project base.
        assert "\nFROM ${BASE_IMAGE}" in dockerfile


def test_a_compose_file_without_a_pinned_base_is_refused(tmp_path: Path) -> None:
    (tmp_path / "compose.yml").write_text("x-base-images:\n  anfra: a@sha256:0\n")

    with pytest.raises(DevError, match=r"no x-base-images for cerbos"):
        base_images(tmp_path / "compose.yml")


@pytest.mark.parametrize(
    "document",
    [
        "x-base-images:\n  anfra: a@sha256:0\n  cerbos: c@sha256:0\nservices: {}\n",
        "x-base-images:\n  anfra: a@sha256:0\n  cerbos: c@sha256:0\n"
        "services:\n  postgres: {}\n",
        "x-base-images:\n  anfra: a@sha256:0\n  cerbos: c@sha256:0\n"
        "services:\n  postgres:\n    image: postgres:18\n",
    ],
)
def test_a_missing_or_unpinned_postgres_base_is_refused(
    tmp_path: Path, document: str
) -> None:
    compose = tmp_path / "compose.yml"
    compose.write_text(document)

    with pytest.raises(DevError, match=r"no pinned services\.postgres\.image"):
        base_images(compose)


def test_a_missing_compose_file_is_refused(tmp_path: Path) -> None:
    with pytest.raises(DevError, match=r"compose\.yml is missing"):
        base_images(tmp_path / "compose.yml")


def test_project_build_accepts_a_symlinked_root(tmp_path: Path) -> None:
    project = locate(testkit.project(tmp_path / "project", "build_fixture")).project
    linked = tmp_path / "linked"
    linked.symlink_to(project.root, target_is_directory=True)
    workspace = replace(locate(project.root), project=replace(project, root=linked))

    commands = project_build_commands(
        workspace, COMMIT, core_images(workspace), base_images(linked / "compose.yml")
    )

    assert [
        Path(command[command.index("--file") + 1]).name for command in commands
    ] == [f"{service}.Dockerfile" for service in ("jobs", "api", "anfra", "cerbos")]
    assert all(
        Path(command[-1]).resolve() == project.root.resolve() for command in commands
    )


def test_symlinked_root_does_not_allow_symlinked_policies(tmp_path: Path) -> None:
    project = locate(testkit.project(tmp_path / "project", "build_fixture")).project
    policies = project.root / "access/policies"
    target = tmp_path / "policies"
    policies.rename(target)
    policies.symlink_to(target, target_is_directory=True)
    linked = tmp_path / "linked"
    linked.symlink_to(project.root, target_is_directory=True)
    workspace = replace(locate(project.root), project=replace(project, root=linked))

    with pytest.raises(DevError, match="Require one default admin policy") as caught:
        project_build_commands(
            workspace,
            COMMIT,
            core_images(workspace),
            base_images(linked / "compose.yml"),
        )

    assert caught.value.field == "access/policies"


def test_a_project_builds_its_four_images_on_the_release_it_pins(
    acme: Path, executor: FakeExecutor
) -> None:
    workspace = locate(acme)
    images = build_images(workspace, executor)

    pinned = base_images(acme / "compose.yml")
    runs = [call.argv for call in executor.runs()]
    # The project's jobs image comes first: the api image builds on it.
    assert [dockerfile_name(argv) for argv in runs] == [
        "jobs.Dockerfile",
        "api.Dockerfile",
        "anfra.Dockerfile",
        "cerbos.Dockerfile",
    ]
    assert [argv[-1] for argv in runs] == [str(acme.resolve())] * 4
    assert [argv[argv.index("--tag") + 1] for argv in runs] == [
        f"acme-{service}:{COMMIT}" for service in ("jobs", "api", "anfra", "cerbos")
    ]
    # mb dev clean takes only an image that says it is this one.
    assert [argv[argv.index("--label") + 1] for argv in runs] == [
        f"org.metrics-book.built-image=acme-{service}"
        for service in ("jobs", "api", "anfra", "cerbos")
    ]
    assert Path(runs[1][runs[1].index("--file") + 1]).parent == SHIPPED / "project"
    manifest = load_manifest(acme).applying_to(workspace.project.stack)
    names = {
        service: build_args(runs[index]).pop("SECRET_NAMES").split()
        for service, index in (("api", 1), ("jobs", 0))
    }
    # What the manifest gives each container, which the infisical entrypoint
    # passes its command and nothing else from the folder.
    assert {"AUTH_SECRET", "DATABASE_URL"} <= set(names["api"])
    assert "AUTH_SECRET" not in names["jobs"]
    assert "DATABASE_URL" in names["jobs"]
    sops = {
        "SECRETS_PROVIDER": "sops",
        "INFISICAL_PROJECT_ID": "",
        "INFISICAL_ENV": "",
        "INFISICAL_DOMAIN": "",
    }
    assert build_args(runs[1]) == {
        **sops,
        "BASE_IMAGE": f"ghcr.io/enum-studio/metrics-book-api:{__version__}",
        "JOBS_IMAGE": f"acme-jobs:{COMMIT}",
        "GIT_SHA": COMMIT,
        "INFISICAL": "without",
        "SECRET_NAMES": " ".join(names["api"]),
        "ANONYMOUS_ACCESS": "",
        "SEARCH_PROVIDER": workspace.project.stack.search_provider,
        "SEARCH_MODEL": workspace.project.stack.search_model,
        "EXTERNAL_CHECK_URL": "",
    }
    assert build_args(runs[0]) == {
        **sops,
        "BASE_IMAGE": f"ghcr.io/enum-studio/metrics-book-jobs:{__version__}",
        "DBT_PACKAGES_IMAGE": f"ghcr.io/enum-studio/metrics-book-jobs:{__version__}",
        "GIT_SHA": COMMIT,
        "WAREHOUSE_TYPE": "duckdb",
        "ANONYMOUS_ACCESS": "",
        "INFISICAL": "without",
        "SECRET_NAMES": " ".join(names["jobs"]),
        "SERVE_INIT_SECRET_NAMES": " ".join(
            s.name for s in manifest.for_container("serve_init") if not s.held_by
        ),
        "SEARCH_PROVIDER": workspace.project.stack.search_provider,
        "SEARCH_MODEL": workspace.project.stack.search_model,
    }
    assert build_args(runs[2]) == {
        "SECRETS_PROVIDER": "sops",
        "BASE_IMAGE": pinned["anfra"],
        "ANFRA_ENV_NAMES": " ".join(
            s.name for s in manifest.for_container("anfra") if not s.held_by
        ),
        "JOBS_IMAGE": f"ghcr.io/enum-studio/metrics-book-jobs:{__version__}",
    }
    assert build_args(runs[3]) == {"BASE_IMAGE": pinned["cerbos"]}
    assert images == project_images("acme", COMMIT)


def test_the_api_image_gets_the_datasets_tags_and_the_jobs_image_does_not(
    acme: Path, executor: FakeExecutor
) -> None:
    folder = acme / "semantic/datasets"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "sales.dataset.aml").write_text(
        "@tag('domain:sales')\nDataset sales {\n  models: []\n"
        "metric sales { definition: @aql 1;; description: '''"
        + "**Why it matters:** "
        + "detail " * 25_000
        + "''' }\n}\n"
    )

    build_images(locate(acme), executor)

    commands = [call.argv for call in executor.runs()]
    context = next(
        option.split("=", 1)[1]
        for flag, option in pairwise(commands[1])
        if flag == "--build-context" and option.startswith("dataset_catalog=")
    )
    assert (Path(context) / "datasets.json").read_text() == catalog_json(acme)
    assert all("DATASET_CATALOG" not in build_args(command) for command in commands)
    assert all(
        not any(option.startswith("dataset_catalog=") for option in command)
        for command in commands[:1] + commands[2:]
    )


def test_api_and_jobs_images_get_search_settings_and_no_report_catalog_argument(
    acme: Path, executor: FakeExecutor
) -> None:
    workspace = locate(acme)

    build_images(workspace, executor)

    runs = [build_args(call.argv) for call in executor.runs()]
    search = {
        "SEARCH_PROVIDER": workspace.project.stack.search_provider,
        "SEARCH_MODEL": workspace.project.stack.search_model,
    }
    assert {key: runs[1][key] for key in search} == search
    assert {key: runs[0][key] for key in search} == search
    assert all("REPORT_CATALOG" not in arguments for arguments in runs)


def test_the_api_image_gets_the_external_check_url_and_jobs_does_not(
    acme: Path, executor: FakeExecutor
) -> None:
    url = "https://status.example.com/metrics-book"
    stack = acme / "stack.yml"
    stack.write_text(f"{stack.read_text()}monitoring:\n  external_check_url: {url}\n")

    build_images(locate(acme), executor)

    runs = [build_args(call.argv) for call in executor.runs()]
    assert runs[1]["EXTERNAL_CHECK_URL"] == url
    assert all(
        "EXTERNAL_CHECK_URL" not in arguments for arguments in runs[:1] + runs[2:]
    )


def test_a_dataset_file_that_cannot_be_read_stops_the_build(
    acme: Path, executor: FakeExecutor
) -> None:
    folder = acme / "semantic/datasets"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "broken.dataset.aml").write_text("Dataset {{{")

    with pytest.raises(DevError, match=r"dataset catalog cannot be built.*broken"):
        build_images(locate(acme), executor)

    assert executor.runs() == []


def test_every_command_runs_in_the_project_with_no_extra_environment(
    acme: Path, executor: FakeExecutor
) -> None:
    build_images(locate(acme), executor)

    assert {call.cwd for call in executor.runs()} == {acme.resolve()}
    assert {tuple(call.env) for call in executor.runs()} == {()}


def test_in_the_core_the_core_images_are_built_first_and_the_project_is_layered_on_them(
    core: Path, executor: FakeExecutor
) -> None:
    # Synthetic checkouts require explicit selection, like a different --core.
    workspace = locate(core, core)
    executor.commit_by_directory[core.resolve()] = OTHER_COMMIT

    build_images(workspace, executor)

    local = derive_dev_identity(core).project_name
    runs = [call.argv for call in executor.runs()]
    assert [argv[argv.index("--tag") + 1] for argv in runs[:2]] == [
        f"metrics-book-api:{local}",
        f"metrics-book-jobs:{local}",
    ]
    assert [Path(argv[argv.index("--file") + 1]) for argv in runs[:2]] == [
        core.resolve() / "apps/api/Dockerfile",
        core.resolve() / "stack/runner/Dockerfile",
    ]
    assert [argv[-1] for argv in runs[:2]] == [str(core.resolve())] * 2
    assert build_args(runs[0]) == {"GIT_SHA": OTHER_COMMIT}
    assert build_args(runs[2])["BASE_IMAGE"] == f"metrics-book-jobs:{local}"
    assert build_args(runs[3])["BASE_IMAGE"] == f"metrics-book-api:{local}"
    assert build_args(runs[3])["JOBS_IMAGE"] == f"ecommerce_example-jobs:{COMMIT}"
    assert build_args(runs[4])["JOBS_IMAGE"] == f"metrics-book-jobs:{local}"
    assert Path(runs[3][runs[3].index("--file") + 1]).parent == (
        core.resolve() / "stack/project"
    )
    assert runs[3][-1] == str((core / "examples/ecommerce").resolve())
    assert [argv[argv.index("--tag") + 1] for argv in runs[2:]] == [
        f"ecommerce_example-{service}:{COMMIT}"
        for service in ("jobs", "api", "anfra", "cerbos")
    ]


def test_two_core_checkouts_tag_their_own_core_images(
    tmp_path: Path, core: Path
) -> None:
    other = make_core(tmp_path / "other")

    project = core / "examples/ecommerce"
    assert core_images(locate(project, core)) != core_images(locate(project, other))


def test_a_project_without_a_commit_is_refused_before_anything_is_built(
    acme: Path, executor: FakeExecutor
) -> None:
    executor.default_commit = ""

    with pytest.raises(DevError, match=r"has no commit to tag its images with"):
        build_images(locate(acme), executor)

    assert executor.runs() == []


def test_a_failed_build_stops_the_rest(acme: Path, executor: FakeExecutor) -> None:
    executor.failing = {str(acme.resolve())}

    with pytest.raises(DevError):
        build_images(locate(acme), executor)

    assert len(executor.runs()) == 1


def test_only_an_infisical_project_has_the_cli_built_into_api_and_jobs(
    acme: Path, executor: FakeExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MB_INFISICAL_DOMAIN", "https://secrets.example.com")
    stack = (acme / "stack.yml").read_text()
    (acme / "stack.yml").write_text(
        stack.replace(
            "provider: sops",
            "provider: infisical\n"
            "  project_id: 5f4e3d2c-1b0a\n"
            "  environment: prod\n"
            "  domain: https://secrets.example.com",
        )
    )

    build_images(locate(acme), executor)

    by_file = {
        dockerfile_name(call.argv): build_args(call.argv) for call in executor.runs()
    }
    assert by_file["api.Dockerfile"]["INFISICAL"] == "with"
    assert by_file["jobs.Dockerfile"]["INFISICAL"] == "with"
    # Neither runs the CLI, so no argument offers it to them.
    assert "INFISICAL" not in by_file["anfra.Dockerfile"]
    assert "INFISICAL" not in by_file["cerbos.Dockerfile"]


def test_the_cli_is_pinned_by_sha256_per_architecture_in_the_two_images_that_take_it(
    repo_root: Path,
) -> None:
    pins = {
        "amd64": "4005a430258df60401ae5288ab0412371f2e56f224ed461758dd2ec83887d556",
        "arm64": "51d48b2cff6a14dce44090db8a7b16804e9ecea4b6252716009c44495021ca52",
    }
    release = "https://github.com/Infisical/cli/releases/download/v0.44.9"
    for service in ("api", "jobs"):
        dockerfile = (repo_root / f"stack/project/{service}.Dockerfile").read_text()
        for architecture, digest in pins.items():
            assert f"--checksum=sha256:{digest}" in dockerfile
            assert f"{release}/cli_0.44.9_linux_{architecture}.tar.gz" in dockerfile
    for service in ("anfra", "cerbos"):
        dockerfile = (repo_root / f"stack/project/{service}.Dockerfile").read_text()
        assert "infisical" not in dockerfile.lower()


def test_an_infisical_project_bakes_its_settings_and_never_lists_the_identity(
    acme: Path, executor: FakeExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MB_INFISICAL_DOMAIN", "https://secrets.example.com")
    stack = (acme / "stack.yml").read_text()
    (acme / "stack.yml").write_text(
        stack.replace(
            "provider: sops",
            "provider: infisical\n"
            "  project_id: 5f4e3d2c-1b0a\n"
            "  environment: prod\n"
            "  domain: https://secrets.example.com",
        )
    )

    build_images(locate(acme), executor)

    by_file = {
        dockerfile_name(call.argv): build_args(call.argv) for call in executor.runs()
    }
    for service in ("api", "jobs"):
        arguments = by_file[f"{service}.Dockerfile"]
        assert arguments["SECRETS_PROVIDER"] == "infisical"
        assert arguments["INFISICAL_PROJECT_ID"] == "5f4e3d2c-1b0a"
        assert arguments["INFISICAL_ENV"] == "prod"
        assert arguments["INFISICAL_DOMAIN"] == "https://secrets.example.com"
        # The host holds the identity as a file; no name file lists it.
        assert not [
            name
            for name in arguments["SECRET_NAMES"].split()
            if name.startswith("INFISICAL_")
        ]
    anfra = by_file["anfra.Dockerfile"]
    assert anfra["SECRETS_PROVIDER"] == "infisical"
    assert "INFISICAL_DOMAIN" not in anfra


def test_a_project_without_blocks_reuses_one_empty_stage_folder(
    acme: Path, executor: FakeExecutor
) -> None:
    def blocks_context() -> str:
        argv = executor.runs()[-3].argv
        return next(
            option.split("=", 1)[1]
            for flag, option in pairwise(argv)
            if flag == "--build-context" and option.startswith("blocks=")
        )

    build_images(locate(acme), executor)
    first = blocks_context()
    (Path(first) / "stale.txt").write_text("left over")
    build_images(locate(acme), executor)

    assert blocks_context() == first
    assert list(Path(first).iterdir()) == []
    assert [path.name for path in Path(first).parent.glob("blocks*")] == ["blocks"]


@pytest.mark.parametrize("through_helper", [False, True])
def test_block_context_stages_only_catalog_scripts(
    acme: Path, executor: FakeExecutor, through_helper: bool
) -> None:
    (acme / "blocks").mkdir(exist_ok=True)
    (acme / "blocks/step_chart.js").write_text("document.body.textContent = 'Chart';")
    (acme / "pages").mkdir(exist_ok=True)
    (acme / "pages/overview.yml").write_text(
        "page: Overview\nsections:\n  - blocks:\n"
        "      - custom: {script: step_chart, datasets: []}\n"
    )
    if through_helper:
        from metrics_book.dev.images import api_build_contexts

        folder = Path(
            api_build_contexts(
                acme,
                pages_catalog=page_catalog_json(acme),
                reports_catalog=report_catalog_json(acme),
                secrets_catalog="{}",
            )["blocks"]
        )
    else:
        build_images(locate(acme), executor)
        argv = executor.runs()[-3].argv
        folder = Path(
            next(
                option.split("=", 1)[1]
                for flag, option in pairwise(argv)
                if flag == "--build-context" and option.startswith("blocks=")
            )
        )
    assert folder != acme / "blocks"
    assert [p.name for p in folder.iterdir()] == ["step_chart.js"]
    assert (folder / "step_chart.js").read_text() == (
        acme / "blocks/step_chart.js"
    ).read_text()


def test_core_build_cache_reuses_images_across_groups(
    core: Path,
    executor: FakeExecutor,
    tmp_path: Path,
) -> None:
    workspace = locate(core, core)
    cache = tmp_path / "run"
    for _ in range(2):
        build_images(workspace, executor, core_cache=cache)
    files = [
        Path(call.argv[call.argv.index("--file") + 1]).relative_to(core)
        for call in executor.runs()
    ]
    assert files.count(Path("apps/api/Dockerfile")) == 1
    assert files.count(Path("stack/runner/Dockerfile")) == 1
    assert files.count(Path("stack/project/api.Dockerfile")) == 2


def test_product_build_ignores_ambient_test_cache(
    core: Path, executor: FakeExecutor, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = tmp_path / "ambient-cache"
    monkeypatch.setenv("MB_TEST_CORE_IMAGE_CACHE", str(cache))
    for _ in range(2):
        build_images(locate(core, core), executor)
    assert not cache.exists()
    assert [dockerfile_name(call.argv) for call in executor.runs()].count(
        "Dockerfile"
    ) == 4


def test_failed_docker_build_keeps_output_tail(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import sys

    from metrics_book.dev.process import SubprocessExecutor

    docker = tmp_path / "docker"
    docker.write_text(
        f"#!{sys.executable}\nimport sys\n"
        "print('\\n'.join(f'build line {i}' for i in range(80)))\n"
        "sys.exit(1)\n"
    )
    docker.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(DevError) as caught:
        SubprocessExecutor().run(["docker", "build", "."], tmp_path, {})
    assert caught.value.output.splitlines() == [
        f"build line {i}" for i in range(20, 80)
    ]


@pytest.mark.parametrize("tag_state", ["missing", "changed"])
def test_core_cache_rebuilds_when_tag_no_longer_matches(
    core: Path,
    executor: FakeExecutor,
    tmp_path: Path,
    tag_state: str,
) -> None:
    workspace = locate(core, core)
    cache = tmp_path / "cache"
    build_images(workspace, executor, core_cache=cache)
    if tag_state == "missing":
        executor.image_ids.clear()
    else:
        executor.image_ids = dict.fromkeys(executor.image_ids, "sha256:changed")
    build_images(workspace, executor, core_cache=cache)
    assert [dockerfile_name(call.argv) for call in executor.runs()].count(
        "Dockerfile"
    ) == 4


@pytest.mark.parametrize("sync", [False, True])
def test_project_build_validation_checks_locks_only_without_syncs(
    acme: Path,
    sync: bool,
) -> None:
    from metrics_book.dev.images import validate_project_build
    from metrics_book.project import ProjectError, load_project
    from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits

    project = load_project(acme)
    if sync:
        project = replace(
            project,
            syncs=(
                SyncDefinition(
                    "contacts",
                    "admin",
                    "exporter",
                    "contacts",
                    {"id": "id"},
                    ("id",),
                    SyncDestination("http", "https://recipient.test", ()),
                    "manual",
                    SyncLimits(),
                ),
            ),
        )
    (acme / "transform/packages.yml").write_text("packages: [invalid]\n")
    if sync:
        validate_project_build(project)
    else:
        with pytest.raises(ProjectError, match="Invalid dbt package declarations"):
            validate_project_build(project)


@pytest.mark.parametrize("sync", [False, True])
def test_a_dbt_path_outside_transform_is_refused_before_any_image(
    acme: Path, sync: bool
) -> None:
    """The jobs image's build refuses it too, but that runs at deploy."""
    from metrics_book.dev.images import validate_project_build
    from metrics_book.output.refusal import RefusalError
    from metrics_book.project import load_project

    project = load_project(acme)
    if sync:
        project = replace(project, syncs=(None,))  # type: ignore[arg-type]
    with (acme / "transform/dbt_project.yml").open("a") as file:
        file.write('\nmacro-paths: [macros, "../jobs/macros"]\n')

    with pytest.raises(RefusalError) as caught:
        validate_project_build(project)

    (refusal,) = caught.value.refusals
    assert refusal.code == "build.dbt_path_outside"
    assert refusal.field == "transform/dbt_project.yml:macro-paths"
    assert refusal.value == "../jobs/macros"
    assert "into transform/" in str(refusal.suggestion)


def layer(service: str) -> list[str]:
    """A command for a fake docker: it names a recipe and never builds one."""
    recipe = f"stack/{service}.Dockerfile"
    return ["docker", "build", "--file", recipe, "."]


def test_the_images_after_the_jobs_image_build_at_once(tmp_path: Path) -> None:
    """The api image reads the jobs image, so that one is done before any starts;
    the barrier holds each of the others until all three run."""
    together = threading.Barrier(3, timeout=30)
    done: list[str] = []

    class Building(FakeExecutor):
        def run(self, argv: Sequence[str], cwd: Path, env: Mapping[str, str]) -> None:
            service = dockerfile_name(tuple(argv)).removesuffix(".Dockerfile")
            if service != "jobs":
                assert done[:1] == ["jobs"]
                together.wait()
            done.append(service)

    build_layers(
        Building(),
        [layer(each) for each in ("jobs", "api", "anfra", "cerbos")],
        tmp_path,
    )

    assert sorted(done[1:]) == ["anfra", "api", "cerbos"]


@pytest.mark.parametrize("failing", ["jobs", "anfra"])
def test_a_failed_image_is_named_and_leaves_no_build_running(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    failing: str,
) -> None:
    import sys

    from metrics_book.dev.process import SubprocessExecutor

    docker = tmp_path / "docker"
    docker.write_text(
        f"#!{sys.executable}\nimport pathlib, sys, time\n"
        "name = pathlib.Path(sys.argv[sys.argv.index('--file') + 1]).stem\n"
        "pathlib.Path(name + '.started').touch()\n"
        f"if name == {failing!r}:\n"
        "    print(name + ' is broken')\n    sys.exit(3)\n"
        "for step in range(40):\n"
        "    print(name, step, flush=True)\n    time.sleep(0.01)\n"
        "pathlib.Path(name + '.finished').touch()\n"
    )
    docker.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setattr("metrics_book.dev.process.validate_lock", lambda _: None)
    services = ["jobs", "api", "anfra", "cerbos"]

    with pytest.raises(DevError) as caught:
        build_layers(SubprocessExecutor(), [layer(each) for each in services], tmp_path)

    assert str(caught.value).startswith(f"the {failing} image: docker build exited")
    assert caught.value.value == 3
    assert caught.value.output == f"{failing} is broken"
    started = {path.stem for path in tmp_path.glob("*.started")}
    finished = {path.stem for path in tmp_path.glob("*.finished")}
    # The jobs image stops the rest before they start; the others are waited for.
    assert started == ({"jobs"} if failing == "jobs" else set(services))
    assert finished == started - {failing}
    # Each image's output is in one piece, whatever ran beside it.
    lines = [line.split()[0] for line in capsys.readouterr().err.splitlines()]
    assert len(list(groupby(lines))) == len(started)


@pytest.mark.parametrize("sent", ["SIGINT", "SIGTERM"])
@pytest.mark.parametrize("waiting", [["jobs"], ["api", "anfra", "cerbos"]])
def test_a_signal_to_mb_alone_stops_every_running_build(
    tmp_path: Path, sent: str, waiting: list[str]
) -> None:
    """Ctrl-C in a terminal reaches docker itself. A supervisor's signal reaches
    only mb, so mb runs in a session of its own here and is the one signalled."""
    import os
    import signal
    import subprocess
    import sys
    import time

    docker = tmp_path / "docker"
    docker.write_text(
        f"#!{sys.executable}\nimport os, pathlib, sys, time\n"
        "name = pathlib.Path(sys.argv[sys.argv.index('--file') + 1]).stem\n"
        "pathlib.Path(name + '.writing').write_text(str(os.getpid()))\n"
        "os.rename(name + '.writing', name + '.pid')\n"
        f"if name in {waiting!r}:\n    time.sleep(120)\n"
    )
    docker.chmod(0o755)
    services = ["jobs", "api", "anfra", "cerbos"]
    script = (
        "import signal, pathlib\n"
        "from metrics_book.dev import images, process\n"
        # A parent that ignores the signal, as a test worker may, hands that on.
        "signal.signal(signal.SIGINT, signal.default_int_handler)\n"
        "process.validate_lock = lambda _: None\n"
        "images.build_layers(process.SubprocessExecutor(), "
        f"{[layer(each) for each in services]!r}, pathlib.Path('.'))\n"
    )
    mb = subprocess.Popen(
        [sys.executable, "-c", script],
        cwd=tmp_path,
        env={**os.environ, "PATH": str(tmp_path)},
        stdin=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        deadline = time.monotonic() + 90
        while not all((tmp_path / f"{each}.pid").exists() for each in waiting):
            assert mb.poll() is None and time.monotonic() < deadline
            time.sleep(0.05)
        os.kill(mb.pid, signal.Signals[sent])
        _, errors = mb.communicate(timeout=60)
    finally:
        left = []
        for each in tmp_path.glob("*.pid"):
            try:
                os.kill(int(each.read_text()), signal.SIGKILL)
                left.append(each.stem)
            except ProcessLookupError:
                pass
        mb.kill()
        mb.wait()

    assert left == []
    assert "KeyboardInterrupt" in errors
