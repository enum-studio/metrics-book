"""The public demo's stack, for stack/dev/demo.sh: build one, and check one as
an anonymous visitor.

    demo_stack.py build VERSION DIR PORT   the project, the stack and its first chain
    demo_stack.py apply DIR SERVICE...     the demo's settings again, on a built stack
    demo_stack.py check URL VERSION        the visitor checks on a stack's loopback port

It runs in the tools container with the Python of the wheel's own environment,
DIR/venv, so `build` uses that release's `mb` and its compose command, and
`mb dev run` starts the chain as mb dev does. Every check goes over HTTP as a
visitor with no credential. Prints one JSON line per stage.
"""

import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import replace
from pathlib import Path

from metrics_book.commands.dev import executor, workspace_here
from metrics_book.dev.monitoring import PREVIEW_ENV_FILE
from metrics_book.dev.stack import existing_stack

DATASET = "ecommerce_sales"
ORDERS = "explore { measures { number_of_orders } }"
RECORDS = "raw_table:raw_records."
PAGE = "/api/v1/pages/management/overview"
# The sample reaches yesterday in UTC on every load; the chain runs shortly after.
CHAIN_CRON = "30 0 * * *"
# What a visitor may do in a minute (docs/operations/public-demo.md, Size the
# browsing allowance): one Goals load takes 43 queries.
REQUESTS_PER_MINUTE = 360
QUERIES_PER_MINUTE = 180
CHAIN_TIMEOUT_SECONDS = 2400
# The demo shares a large disk with test runs, whose Docker swings by tens of
# GB; the default 15% floor shut the demo with 70 GB still free. 8% of the
# test host's 503 GB leaves 40 GB. A release before 0.5.27 ignores it.
MIN_FREE_DISK_PERCENT = 8


def status(stage: str, **details: object) -> None:
    print(json.dumps({"stage": stage, **details}), flush=True)


def origin() -> str:
    return os.environ.get("DEMO_ORIGIN", "https://demo.metricsbook.io")


def run(argv: list[str], cwd: Path, env: dict[str, str] | None = None) -> str:
    done = subprocess.run(
        argv,
        cwd=cwd,
        env={**os.environ, **(env or {})},
        capture_output=True,
        text=True,
        check=False,
        stdin=subprocess.DEVNULL,
    )
    if done.returncode != 0:
        sys.stderr.write(done.stdout[-4000:] + done.stderr[-4000:])
        raise SystemExit(f"{' '.join(argv[:3])} exited {done.returncode}")
    return done.stdout


def prepare(project: Path) -> None:
    """mb init plus the ecommerce template, opened to anonymous viewers.

    The anonymous_access check permits exactly this: no search provider, no
    project secret declarations, viewer only, every template file as shipped."""
    stack = project / "stack.yml"
    search = re.compile(r"^search:\n(?:[ \t].*(?:\n|$))*", flags=re.M)
    text, found = search.subn("", stack.read_text())
    if found != 1:
        raise SystemExit("stack.yml has no search mapping as mb init writes it")
    hourly = '  - job: chain\n    cron: "0 * * * *"\n'
    if text.count(hourly) != 1:
        raise SystemExit("stack.yml does not schedule the chain as mb init writes it")
    stack.write_text(
        text.replace(hourly, f'  - job: chain\n    cron: "{CHAIN_CRON}"\n')
    )
    (project / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    # Read by api's compose interpolation; gitignored, as mb init writes it.
    (project / ".env.local").write_text("ALLOW_ANONYMOUS_ACCESS=1\n")
    run(["git", "add", "--all"], project)
    run(["git", "commit", "--quiet", "--message", "Open the sample demo"], project)


def recreate(project: Path, override: Path, services: list[str]) -> None:
    """Recreates services with the demo's settings over the dev overlay, through
    the same compose command mb dev uses."""
    os.chdir(project)
    stack = existing_stack(workspace_here(), executor)
    # mb dev up wrote the preview key for jobs; keep handing it over.
    if (project / PREVIEW_ENV_FILE).is_file():
        stack = replace(stack, with_previews=True)
    prefix = stack.environment()["MB_DEV_SUBNET_PREFIX"]
    public = origin()
    override.write_text(
        json.dumps(
            {
                "services": {
                    "api": {
                        "deploy": {"resources": {"limits": {"cpus": "2"}}},
                        "environment": {
                            # As the api image sets it: the dev sign-in and
                            # loopback identity providers stay shut, and
                            # TRUSTED_PROXIES is required.
                            "NODE_ENV": "production",
                            "ALLOW_DEV_SIGN_IN": "0",
                            "PUBLIC_BASE_URL": public,
                            # Caddy reaches the api through the published
                            # loopback port, so the api sees the edge
                            # network's gateway.
                            "TRUSTED_PROXIES": f"{prefix}.1",
                            "MB_DEMO_REQUESTS_PER_MINUTE": str(REQUESTS_PER_MINUTE),
                            "MB_DEMO_QUERIES_PER_MINUTE": str(QUERIES_PER_MINUTE),
                            "MB_DEMO_MIN_FREE_DISK_PERCENT": str(MIN_FREE_DISK_PERCENT),
                        },
                    },
                    "anfra": {"deploy": {"resources": {"limits": {"cpus": "4"}}}},
                    "jobs": {"environment": {"PUBLIC_BASE_URL": public}},
                }
            },
            indent=2,
        )
    )
    # --no-deps: compose would otherwise also recreate a changed dependency.
    command = stack.compose(
        "--file", str(override), "up", "--detach", "--wait", "--no-deps", *services
    )
    run(list(command.argv), project, stack.environment())
    status("recreated", services=services, project=stack.identity.project_name)


def build(version: str, folder: str, port: str) -> None:
    root = Path(folder)
    # mb dev derives the api's port from this; the recreate below reads it too.
    os.environ["MB_DEV_PORT"] = port
    mb = str(root / "venv/bin/mb")
    status("wheel", version=json.loads(run([mb, "--version", "--json"], root)))
    project = root / "project"
    owner = os.environ.get("DEMO_CODE_OWNER", "@mbrummerstedt")
    init = [mb, "init", str(project), "--name", "metrics_book_demo"]
    run([*init, "--code-owner", owner, "--json"], root)
    run([mb, "templates", "install", "ecommerce", "--json"], project)
    prepare(project)
    status("project", root=str(project))
    up = json.loads(run([mb, "dev", "up", "--json"], project))
    status("up", port=up.get("port"), previews=up.get("previews"))
    # This stops the chain mb dev up asked for, seconds into its load; the
    # chain below runs with the demo's settings from its start.
    recreate(project, root / "demo.override.json", ["api", "anfra", "jobs"])
    chain(mb, project)


def chain(mb: str, project: Path) -> None:
    """One chain to its end, through mb dev run, waiting while the stopped one
    is still counted as running."""
    deadline = time.monotonic() + CHAIN_TIMEOUT_SECONDS
    while (left := int(deadline - time.monotonic())) > 0:
        done = subprocess.run(
            [
                mb,
                "dev",
                "run",
                "chain",
                "--wait",
                "--timeout",
                str(left),
                "--json",
            ],
            cwd=project,
            capture_output=True,
            text=True,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        try:
            result = json.loads(done.stdout)
        except ValueError:
            result = {}
        codes = [r.get("code", "") for r in result.get("refusals", [])]
        if done.returncode == 0 and result.get("outcome") == "passed":
            status(
                "sample_chain",
                run_id=result.get("run_id"),
                rows=result.get("rows"),
                duration_ms=result.get("duration_ms"),
            )
            return
        if any("running" in c or "pending" in c for c in codes):
            time.sleep(20)
            continue
        sys.stderr.write(done.stdout[-4000:] + done.stderr[-4000:])
        raise SystemExit(
            f"the sample chain did not pass: {codes or result.get('outcome')}"
        )
    raise SystemExit(f"no passed sample chain after {CHAIN_TIMEOUT_SECONDS} s")


def request(
    url: str,
    path: str,
    *,
    method: str = "GET",
    body: object = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    host = origin().removeprefix("https://").split("/")[0]
    sent = {"Host": host, "Origin": origin(), **(headers or {})}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        sent["Content-Type"] = "application/json"
    call = urllib.request.Request(url + path, data=data, method=method, headers=sent)
    try:
        with urllib.request.urlopen(call, timeout=60) as answer:
            return answer.status, dict(answer.headers), answer.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()
    except (urllib.error.URLError, TimeoutError, ConnectionError):
        return 0, {}, b""


def as_json(body: bytes) -> dict:
    """A response body as JSON, or empty when it is not, so a check reports
    it rather than stopping."""
    try:
        value = json.loads(body or b"{}")
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def order_count(url: str) -> int:
    code, _, body = request(
        url, "/api/v1/query", method="POST", body={"dataset": DATASET, "aql": ORDERS}
    )
    if code != 200:
        return 0
    try:
        return int(float(json.loads(body)["result"]["records"][0][0]))
    except (KeyError, IndexError, TypeError, ValueError):
        return 0


def check(url: str, version: str) -> None:
    failures: list[str] = []

    def expect(name: str, ok: bool, **seen: object) -> None:
        status("check", name=name, ok=ok, **seen)
        if not ok:
            failures.append(name)

    code, _, body = request(url, "/health")
    health = as_json(body)
    expect(
        "health",
        code == 200 and health.get("version") == version,
        code=code,
        version=health.get("version"),
        git_sha=health.get("git_sha"),
    )
    code, _, body = request(url, "/api/v1/me")
    me = as_json(body)
    expect(
        "me_anonymous",
        code == 200 and me.get("kind") == "anonymous" and me.get("may_admin") is False,
        code=code,
        kind=me.get("kind"),
        may_admin=me.get("may_admin"),
    )
    code, headers, body = request(url, "/")
    expect("home", code == 200 and b"<html" in body.lower(), code=code)
    code, _, body = request(url, "/api/v1/shell")
    expect("shell", code == 200, code=code)
    code, _, body = request(url, PAGE)
    page = as_json(body) if code == 200 else {}
    inputs = (page.get("data_freshness") or {}).get("inputs") or []
    # The sample holds no records, and a records type nobody wrote to has no
    # load time, so the page counts it as behind. It is named, not refused.
    empty = [
        i.get("label")
        for i in inputs
        if i.get("loaded_at") is None and str(i.get("node_id", "")).startswith(RECORDS)
    ]
    behind = [
        i.get("label")
        for i in inputs
        if i.get("behind") and i.get("label") not in empty
    ]
    loaded = sorted(i["loaded_at"] for i in inputs if i.get("loaded_at"))
    expect(
        "page_fresh",
        code == 200 and len(inputs) > len(empty) and not behind,
        code=code,
        inputs=len(inputs),
        behind=behind,
        records_without_rows=empty,
        oldest_load=loaded[0] if loaded else None,
    )
    orders = order_count(url)
    expect("query", orders > 0, orders=orders)
    code, headers, body = request(url, f"{PAGE}/preview?theme=dark")
    expect(
        "preview_png",
        code == 200 and body.startswith(b"\x89PNG"),
        code=code,
        type=headers.get("Content-Type"),
    )
    for method, path in (
        ("GET", "/api/v1/admin/people"),
        ("GET", "/api/v1/ops/metrics"),
        ("POST", "/api/v1/admin/access/changes"),
    ):
        code, _, _ = request(
            url, path, method=method, body={} if method == "POST" else None
        )
        expect(f"refused {method} {path}", code in (401, 403), code=code)
    code, _, _ = request(
        url, "/api/v1/me", headers={"Authorization": "Bearer not-a-token"}
    )
    expect("bad_bearer_refused", code == 401, code=code)
    code, _, _ = request(url, "/api/auth/oauth2/register", method="POST", body={})
    expect("no_client_registration", code == 404, code=code)
    code, _, _ = request(
        url,
        "/api/auth/dev/sign-in",
        method="POST",
        body={"email": "dev@metrics-book.test"},
    )
    expect("no_dev_sign_in", code in (401, 403, 404), code=code)
    status("checked", failures=failures)
    if failures:
        raise SystemExit(1)


def main(argv: list[str]) -> None:
    match argv:
        case ["build", version, folder, port]:
            build(version, folder, port)
        case ["apply", folder, *services] if services:
            root = Path(folder)
            settings = dict(
                line.split("=", 1) for line in (root / "stack.env").read_text().split()
            )
            os.environ["MB_DEV_PORT"] = settings["port"]
            recreate(root / "project", root / "demo.override.json", services)
        case ["check", url, version]:
            check(url, version)
        case _:
            sys.stderr.write(__doc__ or "")
            raise SystemExit(2)


if __name__ == "__main__":
    main(sys.argv[1:])
