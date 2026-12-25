"""Runs the pinned anfra on the template's semantic layer, over a dev build.

    uv run python templates/ecommerce/semantic/scripts/dev_anfra.py build [--state DIR]
    uv run python templates/ecommerce/semantic/scripts/dev_anfra.py anfra validate
    uv run python templates/ecommerce/semantic/scripts/dev_anfra.py anfra query \\
        --dataset ecommerce_sales 'explore { measures { total_net_sales_excl_vat } }'
    uv run python templates/ecommerce/semantic/scripts/dev_anfra.py serve [--port 7878]
    uv run python templates/ecommerce/semantic/scripts/dev_anfra.py database \\
        [--state DIR]
    uv run python templates/ecommerce/semantic/scripts/dev_anfra.py mounts [--state DIR]

`build` builds every model of the template with transform/scripts/dev_build.sh
(seed 42, scale 0.1, last day 2026-10-24: the rows docs/design/ecommerce_marts.md
reconciles against) and serves the marts the way the duckdb warehouse does: a
file of tables in the published generation, build/marts/<run>/.serve/serve.duckdb,
named by anfra_config/data_sources.yml. `anfra ARGS` runs `anfra ARGS` on a copy of
semantic/ with that build as its data source `serve`, with no network. `serve`
runs `anfra serve` on it at http://127.0.0.1:7878 until stopped, to open the
reports in a browser; `--port` serves it on another port, so checkouts side by
side do not collide. `database` prints the path of the file the manifest
names, for the check that proves the metric tree on the build. `mounts` prints each
folder anfra needs read-only, one per line: the one that holds the manifest and the
one that holds the marts. Anything that runs anfra on the build
mounts both, each at its own path. Everything lives under
.metrics_book/state/dev/semantic/. `build --state DIR` builds into another
folder under .metrics_book/state/ instead, and `database --state DIR` and
`mounts --state DIR` name that build's files, so a test's or a check's build
never replaces the marts a running `serve` reads.
"""

import json
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

import yaml

from metrics_book.anfra_check.check import stage
from metrics_book_runner.warehouses import DATA_SOURCES_FILE
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

SEMANTIC = Path(__file__).resolve().parents[1]
TEMPLATE = SEMANTIC.parent
CHECKOUT = TEMPLATE.parents[1]
STATE = CHECKOUT / ".metrics_book" / "state" / "dev" / "semantic"
BUILD = STATE / "build"
MARTS = BUILD / "marts"
ANFRA_CONFIG = STATE / "anfra_config"
# The warehouse names the file with this, which anfra needs on a read-only mount.
READ_ONLY = "?access_mode=read_only"
# anfra's port inside its container; --port picks the one on this machine.
SERVE_PORT = 7878


def main(arguments: list[str]) -> int:
    state: Path | None = None
    if (
        len(arguments) == 3
        and arguments[0] in ("build", "database", "mounts")
        and arguments[1] == "--state"
    ):
        state = Path(arguments[2]).resolve()
        # build empties its folder first, so it only ever owns one in state/.
        if not state.is_relative_to(STATE.parents[1]) or state == STATE.parents[1]:
            print(f"--state must be a folder under {STATE.parents[1]}", file=sys.stderr)
            return 2
        arguments = arguments[:1]
    if arguments == ["build"]:
        build(state)
        return 0
    if arguments == ["database"]:
        if not has_build(state):
            return 1
        print(served_file(state))
        return 0
    if arguments == ["mounts"]:
        if not has_build(state):
            return 1
        print(*mounts(state), sep="\n")
        return 0
    if arguments[:1] == ["anfra"] and len(arguments) > 1:
        return run_anfra(arguments[1:])
    if arguments == ["serve"] or (
        len(arguments) == 3 and arguments[1] == "--port" and arguments[2].isdigit()
    ):
        port = int(arguments[2]) if len(arguments) == 3 else SERVE_PORT
        anfra_serve = ["serve", "--addr", f"0.0.0.0:{SERVE_PORT}"]
        return run_anfra(anfra_serve, publish_port=port)
    print(__doc__, file=sys.stderr)
    return 2


def folders(state: Path | None) -> tuple[Path, Path, Path]:
    """The build, marts and anfra_config folders of a state folder; the dev ones
    when there is none."""
    if state is None:
        return BUILD, MARTS, ANFRA_CONFIG
    return state / "build", state / "build" / "marts", state / "anfra_config"


def data_sources(state: Path | None = None) -> Path:
    return folders(state)[2] / DATA_SOURCES_FILE


def has_build(state: Path | None = None) -> bool:
    built = data_sources(state).is_file()
    if not built:
        print("no dev build yet: run dev_anfra.py build first", file=sys.stderr)
    return built


def served_file(state: Path | None = None) -> Path:
    """The file the manifest names, as a path to open."""
    source = yaml.safe_load(data_sources(state).read_text())["data_sources"]["serve"]
    return Path(source["connection"]["path"].removesuffix(READ_ONLY))


def mounts(state: Path | None = None) -> list[Path]:
    """The folders anfra needs, each read-only at its own path: the config folder and
    the marts. The manifest names a file in one of them, and views name Parquet."""
    _, marts, anfra_config = folders(state)
    return [anfra_config, marts]


def build(state: Path | None = None) -> None:
    built, marts, anfra_config = folders(state)
    shutil.rmtree(STATE if state is None else state, ignore_errors=True)
    dev_build = TEMPLATE / "transform" / "scripts" / "dev_build.sh"
    subprocess.run(
        [str(dev_build), "--keep", str(built), "tag:template:ecommerce"], check=True
    )
    run_id = (built / "run_id").read_text().strip()
    # dbt builds marts into the lake now, so nothing else makes the served folder.
    marts.mkdir(parents=True, exist_ok=True)
    warehouse = DuckdbWarehouse(
        build_path=built / "build.duckdb", marts=marts, anfra_config=anfra_config
    )
    warehouse.publish(
        run_id,
        export_models=(),
        manifest=json.loads((built / "manifest.json").read_text()),
    )
    warehouse.prepare_serving(built / "manifest.json", anfra_config)
    print(f"served run {run_id} from {marts}")


def run_anfra(anfra_arguments: list[str], *, publish_port: int | None = None) -> int:
    if not has_build():
        return 1
    with tempfile.TemporaryDirectory(prefix="dev-anfra-") as repo:
        stage(SEMANTIC, Path(repo))
        shutil.copy(data_sources(), Path(repo) / ".anfra" / "data_sources.yml")
        # The manifest names the marts, or views that name them, by these paths, so
        # the container sees both folders there.
        if publish_port is None:
            network = ["--network", "none"]
        else:
            network = ["--publish", f"127.0.0.1:{publish_port}:{SERVE_PORT}"]
        # anfra unpacks its sidecars into ~/.anfra and runs them from there.
        sidecars = "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec"
        command = [
            *("docker", "run", "--rm", "--interactive", *network),
            *("--pids-limit", "512", "--init", "--env", "ANFRA_QUERY_CACHE_ENABLED=0"),
            *("--env", "ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust"),
            *("--env", "ANFRA_NODE_ENV_ANFRA_WORKERS=1"),
            *("--name", f"mb-{CHECKOUT.name}-dev-anfra-{uuid.uuid4().hex[:8]}"),
            *("--tmpfs", sidecars),
            *("--volume", f"{repo}:/repo:ro"),
            *(word for path in mounts() for word in ("--volume", f"{path}:{path}:ro")),
            *("--workdir", "/repo", anfra_image(), *anfra_arguments),
        ]
        return subprocess.run(command, check=False).returncode


def anfra_image() -> str:
    compose = yaml.safe_load((CHECKOUT / "stack" / "compose.yml").read_text())
    image = compose["x-base-images"]["anfra"]
    assert isinstance(image, str)
    return image


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
