"""The images mb build makes, and the docker commands that make them."""

import fcntl
import hashlib
import json
import re
import shutil
import tomllib
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import asdict, dataclass
from pathlib import Path

import yaml

from metrics_book import __version__
from metrics_book.assets import ASSETS
from metrics_book.brand.assets import safe_write
from metrics_book.checks.access import check_admin_guard, require_sample_project
from metrics_book.checks.syncs import check_build_root as check_syncs
from metrics_book.dataset_catalog import catalog_json
from metrics_book.dbt_packages import validate_lock
from metrics_book.dbt_paths import check_dbt_paths
from metrics_book.definition_digest import definition_digest
from metrics_book.dev import DevError
from metrics_book.dev.answers import answered_questions
from metrics_book.dev.brand_image import checked_brand, stage_brand
from metrics_book.dev.build_inputs import refuse_uncommitted, uncommitted_inputs
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.process import Executor, stop_builds, terminate_interrupts
from metrics_book.dev.workspace import SOURCE_ROOTS, Workspace, is_core_checkout
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import Project
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.project.notification_operations import has_notifications
from metrics_book.project.warehouse_traits import warehouse_railway_target
from metrics_book.report_catalog import report_catalog_json
from metrics_book.secret_catalog import secret_catalog_json
from metrics_book.secrets import load_manifest
from metrics_book.secrets.providers import infisical_provider
from metrics_book.secrets.stored import check_review_owner, check_stored_names
from metrics_book.semantic_rules.aml import AmlReadError

COMPOSE_FILE = "compose.yml"
REGISTRY = "ghcr.io/enum-studio"


class CoreImageError(DevError):
    def __init__(self, refusal: RefusalError) -> None:
        self.refusal = refusal
        super().__init__(str(refusal))


def require_core_images(workspace: Workspace, executor: Executor) -> None:
    """Refuse when the project's pinned core version or images cannot be used."""
    if workspace.core_root is not None:
        return
    core = workspace.project.stack.core
    if core != __version__:
        raise CoreImageError(
            refuse(
                codes.BUILD_CORE_VERSION_MISMATCH,
                f"this mb builds core {__version__}; the project pins {core}",
                field="core",
                value=core,
                suggestion=(
                    f"Install the mb the project pins, or run mb upgrade {__version__}"
                ),
            )
        )
    checked_brand(workspace.project.root)
    images = core_images(workspace)
    for image in (images.api, images.jobs):
        try:
            executor.capture(
                ["docker", "image", "inspect", image], workspace.project.root
            )
        except DevError:
            argv = ["docker", "buildx", "imagetools", "inspect", image]
            try:
                executor.capture(argv, workspace.project.root)
            except DevError as error:
                refusal = refuse(
                    codes.BUILD_CORE_IMAGE_UNAVAILABLE,
                    "the core image cannot be pulled or found locally",
                    field="image",
                    value=image,
                    suggestion="Run this from a core checkout with --core <path>",
                )
                docker = str(error).removeprefix(f"{' '.join(argv)} failed: ")
                refusal.details["details"] = {"docker": docker[:200]}
                raise CoreImageError(refusal) from error


@dataclass(frozen=True)
class Images:
    """Project images, including Postgres for Railway, named by MB_*_IMAGE."""

    api: str
    jobs: str
    anfra: str
    cerbos: str
    postgres: str | None = None

    def environment(self) -> dict[str, str]:
        images = {
            "MB_API_IMAGE": self.api,
            "MB_JOBS_IMAGE": self.jobs,
            "MB_ANFRA_IMAGE": self.anfra,
            "MB_CERBOS_IMAGE": self.cerbos,
        }
        if self.postgres is not None:
            images["MB_POSTGRES_IMAGE"] = self.postgres
        return images


@dataclass(frozen=True)
class CoreImages:
    """The core's images a project's api and jobs images are layered onto.

    A project's api and anfra images copy the secrets entrypoint from the jobs one.
    """

    api: str
    jobs: str
    jobs_extra: str = ""


def secrets_arguments(project: Project) -> dict[str, str]:
    """What stack.yml says about secrets, as build arguments the images bake in.

    Images carry these public settings as ENV. The login domain must also match
    a literal host setting outside the checkout before it can enter a build.
    """
    provider = project.stack.secrets_provider
    settings = {"INFISICAL_PROJECT_ID": "", "INFISICAL_ENV": "", "INFISICAL_DOMAIN": ""}
    if provider == "infisical":
        infisical = infisical_provider(project)
        infisical.check_domain()
        settings = {
            "INFISICAL_PROJECT_ID": infisical.project_id,
            "INFISICAL_ENV": infisical.environment,
            "INFISICAL_DOMAIN": infisical.domain,
        }
    return {"SECRETS_PROVIDER": provider, **settings}


# On every image mb build and mb dev up make: its own repository name. An image built
# on top of one inherits the label with the wrong name, so mb dev clean leaves it.
BUILT_IMAGE = "org.metrics-book.built-image"


def _tagged(tag: str) -> list[str]:
    repository = tag.rpartition(":")[0]
    return ["--label", f"{BUILT_IMAGE}={repository}", "--tag", tag]


def image_tag(name: str, service: str, commit: str) -> str:
    return f"{name}-{service}:{commit}"


def project_images(name: str, commit: str, *, target: str = "compose") -> Images:
    return Images(
        api=image_tag(name, "api", commit),
        jobs=image_tag(name, "jobs", commit),
        anfra=image_tag(name, "anfra", commit),
        cerbos=image_tag(name, "cerbos", commit),
        postgres=image_tag(name, "postgres", commit) if target == "railway" else None,
    )


def runner_extras(manifest: Path) -> frozenset[str]:
    metadata = tomllib.loads(manifest.read_text())["project"]
    return frozenset(metadata.get("optional-dependencies", {}))


def core_images(workspace: Workspace) -> CoreImages:
    """The release at the version stack.yml pins, or the checkout's own build.

    A checkout's images are tagged with the name of its stack, so two checkouts
    building at once each layer a project onto their own.
    """
    manifest = Path(__file__).with_name("runner_pyproject.toml")
    if workspace.core_root is not None:
        manifest = workspace.core_root / "stack/runner/pyproject.toml"
    elif not manifest.is_file():
        for root in SOURCE_ROOTS:
            if is_core_checkout(root):
                manifest = root / "stack/runner/pyproject.toml"
    extras = runner_extras(manifest)
    warehouse = workspace.project.stack.warehouse.type
    extra = warehouse if isinstance(warehouse, str) and warehouse in extras else ""
    suffix = f"-{extra}" if extra else ""
    if workspace.core_root is None:
        core = workspace.project.stack.core
        return CoreImages(
            f"{REGISTRY}/metrics-book-api:{core}",
            f"{REGISTRY}/metrics-book-jobs{suffix}:{core}",
            extra,
        )
    # Core images belong to the checkout and are shared with the e2e suite.
    tag = derive_dev_identity(workspace.core_root, namespace="").project_name
    return CoreImages(
        f"metrics-book-api:{tag}", f"metrics-book-jobs:{tag}{suffix}", extra
    )


@dataclass(frozen=True)
class ProofImage:
    """One of the core's images as mb check may run it, or why it may not."""

    reference: str | None
    # Why nothing can be proven with it, and what helps. Empty where it can.
    why: str = ""
    # A checkout's own build, which no release signed.
    own_build: bool = False

    def pull(self) -> str:
        """What puts it on this machine. The check itself never pulls."""
        if self.own_build:
            return "Run mb build in this checkout, which builds it."
        return f"Run docker pull {self.reference}."


# Written into a released wheel by .github/workflows/release.yml, after both images are
# signed (docs/decisions/release.md, "Core image references").
RELEASED_IMAGES = ASSETS / "core_images.json"


def proof_images(workspace: Workspace) -> dict[str, ProofImage]:
    """The core's api and jobs images for a check that runs a project's tests in them.

    A released core names them by digest, so a tag that was moved proves nothing. A
    checkout runs its own build, for this repository and a core nobody released."""
    core = core_images(workspace)
    if workspace.core_root is not None:
        return {
            "api": ProofImage(core.api, own_build=True),
            "jobs": ProofImage(core.jobs, own_build=True),
        }
    version = workspace.project.stack.core
    if version != __version__:
        why = (
            f"The project pins core {version}, and this mb is {__version__}. Install "
            f"the mb the project pins, or run mb upgrade {__version__}."
        )
        return {name: ProofImage(None, why) for name in ("api", "jobs")}
    try:
        written = json.loads(RELEASED_IMAGES.read_text())
    except (OSError, ValueError):
        written = {}
    found = {}
    for name in ("api", "jobs"):
        reference = written.get(name) if isinstance(written, dict) else None
        named = re.escape(f"{REGISTRY}/metrics-book-{name}:{version}")
        if not isinstance(reference, str) or not re.fullmatch(
            rf"{named}@sha256:[0-9a-f]{{64}}", reference
        ):
            found[name] = ProofImage(
                None,
                f"This mb names no digest for the core's {name} image. Install a "
                "released metrics-book.",
            )
        elif name == "jobs" and core.jobs_extra:
            found[name] = ProofImage(
                None,
                f"No release has a jobs image for {core.jobs_extra}, so none is pinned "
                "by digest.",
            )
        else:
            found[name] = ProofImage(reference)
    return found


def git_commit(executor: Executor, root: Path) -> str:
    try:
        return executor.capture(["git", "rev-parse", "HEAD"], root).strip()
    except DevError as error:
        raise DevError(
            f"{root} has no commit to tag its images with; commit it first"
        ) from error


def base_images(compose: Path) -> dict[str, str]:
    """The anfra, Cerbos and Postgres images that compose.yml pins, by service.

    They are read from the compose file so the digests are written once.
    """
    if not compose.is_file():
        raise DevError(
            f"{compose} is missing; mb init writes it and mb upgrade writes it again"
        )
    document = yaml.safe_load(compose.read_text())
    pinned = document.get("x-base-images", {})
    missing = [service for service in ("anfra", "cerbos") if service not in pinned]
    if missing:
        raise DevError(
            f"{compose} has no x-base-images for {' and '.join(missing)}; "
            "mb upgrade writes it again"
        )
    services = document.get("services", {})
    postgres = services.get("postgres", {}) if isinstance(services, dict) else {}
    postgres_image = postgres.get("image") if isinstance(postgres, dict) else None
    if not isinstance(postgres_image, str) or not re.fullmatch(
        r".+@sha256:[0-9a-f]{64}", postgres_image
    ):
        raise DevError(
            f"{compose} has no pinned services.postgres.image; "
            "mb upgrade writes it again"
        )
    return {
        **{service: pinned[service] for service in ("anfra", "cerbos")},
        "postgres": postgres_image,
    }


def core_build_commands(
    core_root: Path, commit: str, images: CoreImages
) -> list[list[str]]:
    """Builds of the core's api and jobs images from a checkout, from its root."""
    return [
        [
            "docker",
            "build",
            "--file",
            str(core_root / dockerfile),
            "--build-arg",
            f"GIT_SHA={commit}",
            *(
                ["--build-arg", f"WAREHOUSE_EXTRA={images.jobs_extra}"]
                if dockerfile == "stack/runner/Dockerfile" and images.jobs_extra
                else []
            ),
            *_tagged(tag),
            str(core_root),
        ]
        for dockerfile, tag in (
            ("apps/api/Dockerfile", images.api),
            ("stack/runner/Dockerfile", images.jobs),
        )
    ]


def project_build_commands(
    workspace: Workspace,
    commit: str,
    core: CoreImages,
    pinned: dict[str, str],
    *,
    target: str = "compose",
    answered: Sequence[str] = (),
) -> list[list[str]]:
    """Builds of the project's images, with the project as the context.

    The brand is checked and staged here, for the api image's `brand` context: a
    bad one raises BrandError, and every command is made before any is run, so no
    image is built."""
    project = workspace.project
    guard = check_admin_guard(project.root.resolve())
    if guard:
        finding = guard[0]
        raise DevError(
            str(finding["rule"]),
            field=str(finding["field"]),
            value=len(guard),
            suggestion=str(finding["suggestion"]),
        )
    anonymous = require_sample_project(project.root)
    check_stored_names(project)
    check_review_owner(project.root)
    if project.syncs:
        findings = check_syncs(project.root)
        if findings:
            first = findings[0]
            assert isinstance(first["value"], str | float | int | type(None))
            raise refuse(
                str(first["code"]),
                str(first["rule"]),
                field=str(first["field"]),
                value=first["value"],
                suggestion=str(first["suggestion"]),
            )
    return _project_layer_commands(
        workspace,
        commit,
        core,
        pinned,
        target=target,
        anonymous=anonymous,
        answered=answered,
    )


def api_build_contexts(
    root: Path,
    catalog: str | None = None,
    *,
    pages_catalog: str,
    reports_catalog: str,
    secrets_catalog: str,
) -> dict[str, str]:
    """Stage the API image's brand, blocks and generated catalog contexts.

    Staging the brand reads stack.yml. The dataset catalog is the one the
    caller built, or built here. The page, report and secret catalogs are the
    caller's too; the page catalog carries the checked scripts for the blocks
    context. The catalogs are files of one folder, as a build argument holds at
    most 128 KiB on Linux.
    """
    brand = stage_brand(root)
    # The catalog checks references, file types and links before any source is copied.
    pages = json.loads(pages_catalog)
    blocks = brand.parent / "blocks"
    if blocks.exists():
        shutil.rmtree(blocks)
    blocks.mkdir()
    for page in pages["pages"]:
        for section in page["sections"]:
            for block in section["blocks"]:
                inputs = next(iter(block.values()))
                script = inputs.get("draw", inputs.get("script"))
                if script is not None:
                    (blocks / f"{script}.js").write_text(inputs["code"]["text"])
    datasets = brand.parent / "dataset-catalog"
    content = catalog_json(root) if catalog is None else catalog
    safe_write(root, datasets / "datasets.json", content.encode())
    safe_write(root, datasets / "pages.json", pages_catalog.encode())
    safe_write(root, datasets / "reports.json", reports_catalog.encode())
    safe_write(root, datasets / "secrets.json", secrets_catalog.encode())
    return {
        "brand": str(brand),
        "blocks": str(blocks),
        "dataset_catalog": str(datasets),
    }


def _project_layer_commands(
    workspace: Workspace,
    commit: str,
    core: CoreImages,
    pinned: dict[str, str],
    *,
    target: str = "compose",
    anonymous: str = "",
    images: Images | None = None,
    answered: Sequence[str] = (),
) -> list[list[str]]:
    """Assemble project layers with shared catalogs and named contexts.

    Deployment callers use project_build_commands to validate inputs first.
    Packaging probes can supply their own base images and output tags.
    """
    project = workspace.project
    if images is None:
        images = project_images(project.stack.name, commit, target=target)
    # The Infisical CLI goes into the images that run it, and only for a project
    # that names the provider.
    infisical = "with" if project.stack.secrets_provider == "infisical" else "without"
    manifest = load_manifest(project.root).applying_to(project.stack)
    try:
        catalog = catalog_json(project.root, anonymous=bool(anonymous))
    except AmlReadError as error:
        raise DevError(f"the dataset catalog cannot be built: {error}") from error
    try:
        reports = report_catalog_json(project.root)
    except AmlReadError as error:
        raise refuse(
            codes.DEV_REFUSED,
            f"the report catalog cannot be built: {error}",
            field="semantic/apps",
            suggestion=(
                "List every report in its nearest _meta.yaml and fix its literal "
                "query declarations; run mb check, then mb build again."
            ),
        ) from error
    secrets = secrets_arguments(project)

    def names(container: str) -> str:
        return " ".join(manifest.environment_names(container))

    pages_catalog = page_catalog_json(project.root)
    arguments = {
        "api": {
            "BASE_IMAGE": core.api,
            # The project's jobs image, built first: its build stage parses dbt
            # and writes catalog/model_domains.json, which the api image bakes.
            "JOBS_IMAGE": images.jobs,
            "GIT_SHA": commit,
            "INFISICAL": infisical,
            "SECRET_NAMES": names("api"),
            "ANONYMOUS_ACCESS": anonymous,
            "SEARCH_PROVIDER": project.stack.search_provider,
            "SEARCH_MODEL": project.stack.search_model,
            "EXTERNAL_CHECK_URL": project.stack.monitoring.get(
                "external_check_url", ""
            ),
            **secrets,
        },
        "jobs": {
            "BASE_IMAGE": core.jobs,
            "DBT_PACKAGES_IMAGE": core.jobs,
            "GIT_SHA": commit,
            "WAREHOUSE_TYPE": project.stack.warehouse.type,
            "INFISICAL": infisical,
            "SECRET_NAMES": names("jobs"),
            "SERVE_INIT_SECRET_NAMES": names("serve_init"),
            "ANONYMOUS_ACCESS": anonymous,
            "SEARCH_PROVIDER": project.stack.search_provider,
            "SEARCH_MODEL": project.stack.search_model,
            **secrets,
        },
        "anfra": {
            "BASE_IMAGE": pinned["anfra"],
            "ANFRA_ENV_NAMES": names("anfra"),
            "JOBS_IMAGE": core.jobs,
            "SECRETS_PROVIDER": secrets["SECRETS_PROVIDER"],
        },
        "cerbos": {"BASE_IMAGE": pinned["cerbos"]},
    }
    if target == "railway":
        arguments["postgres"] = {"BASE_IMAGE": pinned["postgres"]}
    if (
        project.syncs
        or has_connection_actions(project.root)
        or has_notifications(project.root)
    ):
        # API sync activation requires reviewed reverse-ETL history. Actions and
        # notifications use only the jobs sender and their own API authorization.
        for service in ("api", "jobs") if project.syncs else ("jobs",):
            arguments[service].update(
                SYNC_ENABLED="1", SYNC_DEFINITION_DIGEST=definition_digest(project.root)
            )
    if answered:
        # Question ids from the commit's Answers-question trailers; the runner
        # closes their docs gaps once this commit is published.
        arguments["jobs"]["ANSWERS_QUESTIONS"] = " ".join(answered)
    arguments = {"jobs": arguments.pop("jobs"), **arguments}
    tags = asdict(images)
    # A named context, so the project's own files and its .dockerignore are untouched.
    contexts = {
        "api": api_build_contexts(
            project.root,
            catalog,
            pages_catalog=pages_catalog,
            reports_catalog=reports,
            secrets_catalog=secret_catalog_json(project),
        )
    }
    return [
        [
            "docker",
            "build",
            *(["--target", target] if service == "anfra" else []),
            # The Railway data-source build runs the protected jobs CLI.
            *(
                ["--ulimit=core=1:1"]
                if service == "anfra" and target == "railway"
                else []
            ),
            "--file",
            str(workspace.stack_files / "project" / f"{service}.Dockerfile"),
            *(
                option
                for name, value in build_arguments.items()
                for option in ("--build-arg", f"{name}={value}")
            ),
            *(
                option
                for name, path in contexts.get(service, {}).items()
                for option in ("--build-context", f"{name}={path}")
            ),
            *_tagged(tags[service]),
            str(project.root),
        ]
        for service, build_arguments in arguments.items()
    ]


def validate_project_build(project: Project) -> None:
    if (project.root / "access/anonymous.yml").exists():
        require_sample_project(project.root)
    check_dbt_paths(project.root)
    if not project.syncs:
        validate_lock(project.root)


def _build_layer(executor: Executor, argv: Sequence[str], root: Path) -> None:
    """One project image. Its failure names it: the images after the first build at
    once, so "the output above" alone would not say which one failed."""
    try:
        executor.run(argv, root, {})
    except DevError as error:
        dockerfile = Path(argv[argv.index("--file") + 1])
        error.args = (f"the {dockerfile.stem} image: {error}",)
        raise


@terminate_interrupts()
def build_layers(
    executor: Executor, commands: Sequence[Sequence[str]], root: Path
) -> None:
    """The project's images: the jobs image first, as the api image reads it, then
    the others side by side, as none of them reads another. When one fails the
    others are waited for, so nothing is left running, and the first failure in the
    images' order is raised.

    Ctrl-C in a terminal reaches the docker processes too, but an interrupt or a
    SIGTERM sent to mb alone does not, so mb stops them itself before it leaves."""
    first, *others = commands
    _build_layer(executor, first, root)
    with ThreadPoolExecutor(max_workers=len(others)) as pool:
        builds = []
        try:
            for argv in others:
                builds.append(pool.submit(_build_layer, executor, argv, root))
            wait(builds)
        except KeyboardInterrupt:
            # Again until all have ended: one may not have started docker yet.
            while wait(builds, timeout=0.2).not_done:
                stop_builds()
            raise
    for build in builds:
        build.result()


@terminate_interrupts()
def build_images(
    workspace: Workspace,
    executor: Executor,
    *,
    target: str = "compose",
    platform: str | None = None,
    core_cache: Path | None = None,
    committed: bool = False,
) -> Images:
    """Build the checkout's core images, then the project's deployment images.

    committed refuses a project whose files differ from the commit the images are
    stamped with. mb dev up leaves it out: it runs the files as they are."""
    project = workspace.project
    if target == "railway":
        if not warehouse_railway_target(project.stack.warehouse.type):
            raise refuse(
                codes.BUILD_TARGET_REQUIRES_POSTGRES,
                "Railway requires warehouse.type: postgres",
                field="warehouse.type",
                value=project.stack.warehouse.type,
                suggestion="Set warehouse.type: postgres; the DuckDB hand-off needs "
                "a volume Railway cannot share",
            )
        if project.stack.secrets_provider != "env":
            raise refuse(
                codes.BUILD_TARGET_REQUIRES_ENV,
                "Railway requires secrets.provider: env",
                field="secrets.provider",
                value=project.stack.secrets_provider,
                suggestion="Set secrets.provider: env and supply Railway variables",
            )
    check_review_owner(project.root)
    require_sample_project(workspace.project.root)
    require_core_images(workspace, executor)
    commit = git_commit(executor, project.root)
    core = core_images(workspace)
    pinned = base_images(project.root / COMPOSE_FILE)
    commands = []
    if workspace.core_root is not None:
        core_commit = git_commit(executor, workspace.core_root)
        commands += core_build_commands(workspace.core_root, core_commit, core)
    project_commands = project_build_commands(
        workspace,
        commit,
        core,
        pinned,
        target=target,
        answered=answered_questions(executor, project.root),
    )
    if committed:
        dockerfiles = [argv[argv.index("--file") + 1] for argv in project_commands]
        changed = uncommitted_inputs(
            executor,
            project.root,
            commit,
            [Path(f"{dockerfile}.dockerignore") for dockerfile in dockerfiles],
        )
        if changed:
            raise refuse_uncommitted(changed, commit)
    for argv in commands:
        if platform is not None:
            argv[2:2] = ["--platform", platform]
        if core_cache is None:
            executor.run(argv, project.root, {})
        else:
            core_cache.mkdir(parents=True, exist_ok=True)
            marker = (
                core_cache / hashlib.sha256(repr((argv, platform)).encode()).hexdigest()
            )
            with (core_cache / "build.lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                inspect = [
                    "docker",
                    "image",
                    "inspect",
                    "--format={{.Id}}",
                    argv[argv.index("--tag") + 1],
                ]
                try:
                    current = executor.capture(inspect, project.root).strip()
                except DevError:
                    current = ""
                if not current or not marker.exists() or marker.read_text() != current:
                    executor.run(argv, project.root, {})
                    marker.write_text(executor.capture(inspect, project.root).strip())
    for argv in project_commands:
        if platform is not None:
            argv[2:2] = ["--platform", platform]
    build_layers(executor, project_commands, project.root)
    return project_images(project.stack.name, commit, target=target)
