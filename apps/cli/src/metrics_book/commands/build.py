"""mb build: the project's images, tagged with its commit."""

from dataclasses import asdict
from typing import Annotated, Literal

import typer

from metrics_book.brand.assets import project_files
from metrics_book.brand.icons import icon_warnings
from metrics_book.commands import JsonOption
from metrics_book.commands.dev import (
    DEV_CODES,
    CoreOption,
    stack_refused,
    workspace_here,
)
from metrics_book.dev import DevError
from metrics_book.dev.images import build_images, validate_project_build
from metrics_book.dev.process import Executor, SubprocessExecutor
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing, sentence
from metrics_book.project import ProjectError, as_refusal
from metrics_book.project.warehouse_traits import warehouse_gateway
from metrics_book.secrets import SecretsError

executor: Executor = SubprocessExecutor()


@refusing(
    "build",
    (
        *DEV_CODES,
        *codes.BRAND,
        *codes.STYLES,
        *codes.LAYOUTS,
        codes.ANONYMOUS_ROLE_NOT_VIEWER,
        codes.ANONYMOUS_NEEDS_SAMPLE_DATA,
        codes.ANONYMOUS_PAID_KEY,
        codes.ANONYMOUS_NOT_SAMPLE_PROJECT,
        codes.ANONYMOUS_SCHEMA,
        codes.SECRETS_CHECK,
        codes.SECRETS_REFUSED,
        *codes.CODEOWNERS_PARSE,
        codes.SYNC_ADAPTER_UNREGISTERED,
        codes.BUILD_TARGET_REQUIRES_POSTGRES,
        codes.BUILD_TARGET_REQUIRES_ENV,
        codes.BUILD_DBT_PATH_OUTSIDE,
        codes.BUILD_UNCOMMITTED_FILES,
        *(code for code in codes.SYNC_DELIVERY_REFUSALS if code not in codes.BRAND),
        codes.SYNC_REVIEW_REQUIRED,
        codes.SYNC_REVIEW_UNVERIFIED,
        codes.SYNC_PACKAGE_LOCK_UNTRACKED,
        codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
    ),
)
def command(
    core: CoreOption = None,
    target: Annotated[
        Literal["compose", "railway"], typer.Option(help="Deployment target.")
    ] = "compose",
    platform: Annotated[str | None, typer.Option(help="Docker build platform.")] = None,
    json_output: JsonOption = False,
) -> None:
    """Build the project's four images, api, jobs, anfra and cerbos, with Docker.

    Each is the core's image (or, for anfra and Cerbos, the pinned upstream one)
    with this project's files added, tagged <name>-<service>:<git commit>, so
    every container of a deployment runs the same commit. Commit first: a project
    file that goes into an image and is not as that commit has it is refused. In the
    core's checkout it builds the core's api and jobs images first and builds
    examples/ecommerce. Prints the four MB_*_IMAGE values compose reads. A warehouse
    needing outbound queries also prints
    COMPOSE_FILE=compose.yml:compose.warehouse_gateway.yml for deployment.
    The api image also carries the brand: brand.json,
    palette.css, the logo, the mark and every icon made from the mark. A brand
    that fails its checks stops the build before any image is made.

    --target railway requires warehouse.type: postgres and secrets.provider: env.
    It adds a fifth image, postgres, with the role init scripts, and bakes anfra's
    password-free data source and Cerbos's config into their images. No serve_init
    service is needed. Jobs and postgres need RAILWAY_RUN_UID=0; jobs needs
    BUILD_ARTIFACTS_URI under /tmp. --platform passes through to every Docker build.

    build.core_version_mismatch means stack.core differs from this mb's version.
    build.core_image_unavailable means a core image is neither local nor in the
    registry. Use --core <path> to build from a core checkout.

    build.dbt_path_outside means a path in transform/dbt_project.yml could lead dbt
    out of transform/. mb check refuses it too.

    build.uncommitted_files names each changed, deleted, new or git-ignored file that
    an image would hold and the commit does not. The core checkout of --core is not
    compared. mb dev up builds the files as they are, for a local stack.

    When access/anonymous.yml exists, the required sample check runs before
    any image build. Only checked anonymous configuration is baked into the api
    image. The runtime still needs ALLOW_ANONYMOUS_ACCESS=1.

    Enabled syncs require offline definition and ownership checks before building.
    Jobs is built first; the API catalog comes from that image's parsed manifest
    and checked definitions. Both images carry the same SHA and definition digest.
    Runtime requires protected review, an operator history anchor, monitoring and
    provisioned isolated reader roles. See docs/build/sync_activation.md in the
    core for the operator deployment steps.

    Example: mb build --json
    """
    workspace = workspace_here(core)
    try:
        validate_project_build(workspace.project)
        images = build_images(
            workspace, executor, target=target, platform=platform, committed=True
        )
    except ProjectError as error:
        raise as_refusal(error, exit_code=1) from error
    except SecretsError as error:
        raise refuse(
            codes.SECRETS_REFUSED,
            str(error),
            field="secrets.yml",
            value="non-file"
            if not (workspace.project.root / "secrets.yml").is_file()
            else "invalid",
            suggestion="Restore secrets.yml as a regular manifest of names, "
            "then run mb build --json",
        ) from error
    except DevError as error:
        raise stack_refused(error) from error
    environment = images.environment()
    details: dict[str, object] = {"images": dict(environment)}
    # The brand already passed its checks; what is left is advice, such as
    # icons drawn from a logo too wide to read at 16px.
    refusals = [
        check.refusal()
        for check in icon_warnings(project_files(workspace.project.root))
    ]
    if refusals:
        details["warnings"] = [asdict(refusal) for refusal in refusals]
        if not json_output:
            for refusal in refusals:
                typer.echo(f"warning: {sentence(refusal)}", err=True)
    if warehouse_gateway(workspace.project.stack.warehouse.type):
        environment["COMPOSE_FILE"] = "compose.yml:compose.warehouse_gateway.yml"
        details["compose_file"] = environment["COMPOSE_FILE"]
    if target == "railway":
        details["railway"] = [
            "No serve_init service is needed.",
            "jobs and postgres need RAILWAY_RUN_UID=0 for root-owned Railway volumes.",
            "jobs needs BUILD_ARTIFACTS_URI under /tmp, for example file:///tmp/build/artifacts.",
            "jobs needs LOAD_SCRATCH_URI on a writable disk volume, not /tmp:"
            " dlt's files there count against memory.",
        ]
    emit(
        "build",
        Result(details=details),
        json_output=json_output,
        text="\n".join(
            f"{variable}={image}" for variable, image in environment.items()
        ),
    )
