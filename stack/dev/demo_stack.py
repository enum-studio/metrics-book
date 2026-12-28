"""The public demo's stack, for stack/dev/demo.sh: build one, and check one as
an anonymous visitor.

    demo_stack.py build VERSION DIR PORT   the project, the stack and its first chain
    demo_stack.py apply DIR SERVICE...     the demo's settings again, on a built stack
    demo_stack.py check URL VERSION        the visitor checks on a stack's loopback port

It runs in the tools container with the Python of the wheel's own environment,
DIR/venv, so `build` uses that release's `mb` and its compose command, and
`mb dev run` starts the chain as mb dev does. Every check goes over HTTP as a
visitor with no credential. Prints one JSON line per stage.

A stack whose stack.env names app_origin also has the Orders app:

    demo_stack.py check URL VERSION APP_URL APP_ORIGIN [public]
                                           the same checks and the app's; public
                                           also asks at the app's own address
    demo_stack.py press APP_ORIGIN         one order as a guest, through the public
                                           addresses, until it says sent
"""

import base64
import json
import os
import re
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import yaml

from metrics_book.assets import ASSETS
from metrics_book.commands.dev import executor, workspace_here
from metrics_book.dev.monitoring import (
    PREVIEW_ENV_FILE,
    check_declarations,
    provision_monitoring,
)
from metrics_book.dev.stack import PROFILE_STATE, Stack, existing_stack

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
# Whose addresses the edge, and so the api, believes about a visitor.
RANGES = Path(__file__).with_name("cloudflare_ranges.txt")
# The app of metrics_book.demo_app, its action and the guest's cookie.
APP = "app_starter"
ACTION = f"{APP}_send_order"
GUEST_COOKIE = "__Host-mb_guest"
PRESS_SECONDS = 120
# With the app, the monitoring a sender asks for before it starts: where it
# writes its state, and no more. Nobody is told of the demo's alerts, so nothing
# judges them, and the exporters stay off.
MONITORS = ("victoriametrics", "gatus")
# The demo shares its server, so it keeps less history than the core's 31 days.
HISTORY = "3d"
# The password of the sender's login, beside the project. Compose reads it for
# the jobs service's URL; no service is given the file.
SENDER_ENV = "sender.env"
SENDER_PASSWORD = "DEMO_SENDER_PASSWORD"
SENDER_SECONDS = 180
# Run inside jobs, with the password that container holds: the gauge the action
# lane writes once its login is in and it holds the lane. It takes the time of
# the recreate and reads only samples written since, so the 0 of the worker
# that was replaced does not count.
WORKER_GAUGE = """
import base64, json, os, sys, urllib.parse, urllib.request
since = float(sys.argv[1])
query = 'metrics_book_action_lane_stopped{job="actions"}[2m]'
password = os.environ["VICTORIAMETRICS_PASSWORD"]
call = urllib.request.Request(
    os.environ["VICTORIAMETRICS_URL"] + "/api/v1/query?"
    + urllib.parse.urlencode({"query": query}),
    headers={"Authorization": "Basic "
             + base64.b64encode(f"metrics_book:{password}".encode()).decode()},
)
with urllib.request.urlopen(call, timeout=10) as answer:
    found = json.load(answer)["data"]["result"]
fresh = [(float(at), value) for series in found
         for at, value in series["values"] if float(at) > since]
print("running" if fresh and float(max(fresh)[1]) == 0 else "not running")
"""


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


def cloudflare_ranges() -> list[str]:
    lines = (line.strip() for line in RANGES.read_text().splitlines())
    return [line for line in lines if line and not line.startswith("#")]


def core_of(root: Path) -> Path | None:
    """The checkout a try from a commit builds the core's images from."""
    return root / "core" if "commit" in settings_of(root) else None


def stack_of(project: Path) -> Stack:
    return existing_stack(workspace_here(core_of(project.parent)), executor)


def settings_of(root: Path) -> dict[str, str]:
    """What demo.sh wrote of this stack in its stack.env."""
    path = root / "stack.env"
    if not path.is_file():
        return {}
    return dict(line.split("=", 1) for line in path.read_text().split())


def private_file(path: Path, text: str) -> None:
    """Writes a file that its owner alone can read, from its first byte on."""
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as file:
        os.fchmod(file.fileno(), 0o600)
        file.write(text)


def prepare(project: Path, app: bool = False) -> None:
    """mb init plus the ecommerce template, opened to anonymous viewers.

    The anonymous_access check permits exactly this: no search provider, no
    project secret declarations, viewer only, every template file as shipped.
    With app it also gets the Orders app of metrics_book.demo_app and a key of
    its own, for the stack in .env.local and for the app in app.key beside the
    project."""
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
    environment = "ALLOW_ANONYMOUS_ACCESS=1\n"
    if app:
        # Only a release with the app has this; a stack without it needs none.
        from metrics_book.demo_app import SIGNING_SECRET, add_demo_app

        add_demo_app(project)
        key = "whsec_" + base64.b64encode(secrets.token_bytes(32)).decode()
        private_file(project.parent / "app.key", key + "\n")
        private_file(project / ".env.local", f"{environment}{SIGNING_SECRET}={key}\n")
    else:
        (project / ".env.local").write_text(environment)
    run(["git", "add", "--all"], project)
    run(["git", "commit", "--quiet", "--message", "Open the sample demo"], project)


def start_monitoring(project: Path) -> None:
    """The stack's own monitoring credentials, made as mb dev up makes them. It
    needs the dev sign-in, so it runs before the demo's settings shut that."""
    from metrics_book.monitoring_config import monitoring_content
    from metrics_book.monitoring_paths import check_bind_directories
    from metrics_book.perf.format import format_rules

    check_declarations(project)
    monitoring_content(project, verify_rules=False)
    check_bind_directories(project, create_textfiles=True)
    # What makes every later compose command of this stack, mb dev reset among
    # them, reach the profile's containers.
    private_file(project / PROFILE_STATE, "restarts_only\n")
    os.chdir(project)
    provision_monitoring(stack_of(project), executor)
    format_rules(project, write=True)
    # Read again, now with the credentials' own env file.
    stack = stack_of(project)
    stores = ("victoriametrics", "gatus")
    compose(stack, project, "create", *stores)
    for service in stores:
        found = compose(stack, project, "ps", "--all", "--quiet", service)
        script = str(ASSETS / "stack/monitoring/prepare_store.py")
        run([sys.executable, "-I", script, found.strip(), service], project)


def short_history() -> list[str]:
    """The core's own command for VictoriaMetrics, keeping HISTORY."""
    core = yaml.safe_load((ASSETS / "compose.yml").read_text())
    command: list[str] = core["services"]["victoriametrics"]["command"]
    flag = "-retentionPeriod="
    if sum(each.startswith(flag) for each in command) != 1:
        raise SystemExit("the core's VictoriaMetrics names no one retentionPeriod")
    return [flag + HISTORY if each.startswith(flag) else each for each in command]


def compose(stack: Stack, project: Path, *arguments: str) -> str:
    return run(list(stack.compose(*arguments).argv), project, stack.environment())


def open_sender(stack: Stack, project: Path, override: Path) -> None:
    """Postgres takes the delivery role's connections, then a person's script
    opens its login: the operator who set DEMO_APP_ORIGIN is that person."""
    up = ("--file", str(override), "up", "--detach", "--wait", "--no-deps")
    compose(stack, project, *up, "postgres")
    container = compose(stack, project, "ps", "--quiet", "postgres").strip()
    lines = (override.parent / SENDER_ENV).read_text().split()
    password = dict(line.split("=", 1) for line in lines)[SENDER_PASSWORD]
    # --env takes the value from this process, so no command line holds it.
    name = "SYNC_GRANT_CONSUMER_PASSWORD"
    script = "/docker-entrypoint-initdb.d/activate_sender"
    argv = ["docker", "exec", "--user", "postgres", "--env", name]
    run([*argv, container, "bash", script], project, {name: password})
    status("sender_login_opened", role="sync_grant_consumer")


def check_sender(stack: Stack, project: Path, since: float) -> None:
    """Stops the build when jobs does not run the action worker, saying why."""
    inside = ("exec", "-T", "jobs", "python", "-I", "-c", WORKER_GAUGE, str(since))
    ask = list(stack.compose(*inside).argv)
    deadline = time.monotonic() + SENDER_SECONDS
    while True:
        # It fails while jobs restarts, so a failure is asked again.
        done = subprocess.run(
            ask,
            cwd=project,
            env={**os.environ, **stack.environment()},
            capture_output=True,
            text=True,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        if done.returncode == 0 and done.stdout.strip() == "running":
            status("sender", worker="running")
            return
        if time.monotonic() >= deadline:
            break
        time.sleep(3)
    log = compose(stack, project, "logs", "--no-color", "--tail", "200", "jobs")
    why = [
        line
        for line in log.splitlines()
        if re.search(r"sync_startup_refused|action_worker|sync\.[a-z_]+|mbr:", line)
    ]
    raise SystemExit(
        f"the sender is not up: jobs runs no action worker after {SENDER_SECONDS} s. "
        + (why[-1] if why else "Its log names no refusal; read the jobs service's log.")
    )


def recreate(project: Path, override: Path, services: list[str]) -> None:
    """Recreates services with the demo's settings over the dev overlay, through
    the same compose command mb dev uses."""
    os.chdir(project)
    stack = stack_of(project)
    # mb dev up wrote the preview key for jobs; keep handing it over.
    if (project / PREVIEW_ENV_FILE).is_file():
        stack = replace(stack, with_previews=True)
    # A stack built with the app has a sender; any other stays as it was.
    sender = override.parent / SENDER_ENV
    opened = sender.is_file()
    if opened:
        stack = replace(stack, env_files=(*stack.env_files, sender))
        services = [*services, *MONITORS]
    prefix = stack.environment()["MB_DEV_SUBNET_PREFIX"]
    public = origin()
    app = settings_of(override.parent).get("app_origin")
    apps = {"APP_ORIGINS": f"{APP}={app}"} if app else {}
    # The login's URL is jobs' alone. Compose fills in the password, so this
    # file holds only its name.
    login = (
        f"postgres://sync_grant_consumer:${{{SENDER_PASSWORD}:?}}"
        "@postgres:5432/metrics_book"
    )
    sending = {"SYNC_GRANT_DATABASE_URL": login} if opened else {}
    beside: dict[str, Any] = (
        {
            "postgres": {"environment": {"MB_DELIVERY_ROLES": "consumer"}},
            "victoriametrics": {"command": short_history()},
        }
        if opened
        else {}
    )
    override.write_text(
        json.dumps(
            {
                "services": {
                    **beside,
                    "api": {
                        "deploy": {"resources": {"limits": {"cpus": "2"}}},
                        "environment": {
                            # As the api image sets it: the dev sign-in and
                            # loopback identity providers stay shut, and
                            # TRUSTED_PROXIES is required.
                            "NODE_ENV": "production",
                            "ALLOW_DEV_SIGN_IN": "0",
                            "MB_ASSISTANT_WRITES": "ask",
                            "PUBLIC_BASE_URL": public,
                            # Caddy reaches the api through the published
                            # loopback port, so the api sees the edge
                            # network's gateway. Before it stands the
                            # address Caddy read from Cloudflare.
                            "TRUSTED_PROXIES": ",".join(
                                [f"{prefix}.1", *cloudflare_ranges()]
                            ),
                            "MB_DEMO_REQUESTS_PER_MINUTE": str(REQUESTS_PER_MINUTE),
                            "MB_DEMO_QUERIES_PER_MINUTE": str(QUERIES_PER_MINUTE),
                            "MB_DEMO_MIN_FREE_DISK_PERCENT": str(MIN_FREE_DISK_PERCENT),
                            **apps,
                        },
                    },
                    "anfra": {"deploy": {"resources": {"limits": {"cpus": "4"}}}},
                    "jobs": {
                        "environment": {"PUBLIC_BASE_URL": public, **apps, **sending}
                    },
                }
            },
            indent=2,
        )
    )
    if opened:
        open_sender(stack, project, override)
    # --no-deps: compose would otherwise also recreate a changed dependency.
    command = stack.compose(
        "--file", str(override), "up", "--detach", "--wait", "--no-deps", *services
    )
    run(list(command.argv), project, stack.environment())
    # --wait is back, so a jobs that was replaced is gone.
    since = time.time()
    status("recreated", services=services, project=stack.identity.project_name)
    if opened:
        check_sender(stack, project, since)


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
    prepare(project, app="app_origin" in settings_of(root))
    status("project", root=str(project))
    core = core_of(root)
    source = [] if core is None else ["--core", str(core)]
    up = json.loads(run([mb, "dev", "up", *source, "--json"], project))
    status("up", port=up.get("port"), previews=up.get("previews"))
    if "app_origin" in settings_of(root):
        start_monitoring(project)
        private_file(root / SENDER_ENV, f"{SENDER_PASSWORD}={secrets.token_hex(24)}\n")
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
    # Cloudflare refuses urllib's own name at the public address.
    agent = "metrics-book-demo-check"
    sent = {"Host": host, "Origin": origin(), "User-Agent": agent, **(headers or {})}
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


def as_json(body: bytes) -> dict[str, Any]:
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


def header(headers: dict[str, str], name: str) -> str:
    return next((v for k, v in headers.items() if k.lower() == name), "")


def to_app(app_origin: str) -> dict[str, str]:
    return {"Host": app_origin.removeprefix("https://"), "Origin": app_origin}


def guest_token(url: str, app_origin: str) -> tuple[int, str, str]:
    """The answer to a new visitor who asks for the app: the status, the token
    and the guest's cookie as a browser sends it back."""
    me = as_json(request(url, "/api/v1/me")[2])
    code, headers, body = request(
        url,
        f"/api/v1/apps/{APP}/token",
        method="POST",
        body={
            "person": me.get("id", "anonymous"),
            "origin": app_origin,
            "visit": str(uuid.uuid4()),
        },
    )
    found = re.search(rf"{GUEST_COOKIE}=[^;]+", header(headers, "set-cookie"))
    return code, str(as_json(body).get("token", "")), found[0] if found else ""


def check_app(
    url: str, app_url: str, app_origin: str, public: bool, expect: Callable[..., None]
) -> None:
    """What the app adds to a visit. It places no order."""
    at = [("app_health_loopback", app_url)]
    if public:
        at.append(("app_health_public", app_origin))
    for name, address in at:
        code, _, body = request(
            address, "/.well-known/metrics-book.json", headers=to_app(app_origin)
        )
        operations = as_json(body).get("operations") or []
        expect(name, code == 200 and "send_order" in operations, code=code)
    home, headers, _ = request(url, "/")
    policy = header(headers, "content-security-policy")
    code, _, body = request(url, "/api/v1/shell")
    expect(
        "home_names_app",
        home == code == 200 and app_origin in policy and APP.encode() in body,
        code=code,
    )
    code, token, cookie = guest_token(url, app_origin)
    expect("guest_token", code == 200 and bool(token and cookie), code=code)
    # The app reads the keys at the public address, so only the live stack's
    # token can pass.
    if public:
        code, _, body = request(
            app_origin,
            "/api/catalog",
            headers={**to_app(app_origin), "Authorization": f"Bearer {token}"},
        )
        taken = code == 200 and as_json(body).get("guest") is True
        expect("app_takes_guest", taken, code=code)
    code, _, _ = request(
        url,
        f"/api/v1/actions/{ACTION}",
        method="POST",
        body={},
        headers={
            "Origin": "https://elsewhere.example",
            "Sec-Fetch-Site": "cross-site",
            "Cookie": cookie,
        },
    )
    expect("press_from_elsewhere_refused", code == 403, code=code)


def press(app_origin: str) -> None:
    """One order as a guest, through both public addresses, until it says sent."""
    url = origin()
    code, token, cookie = guest_token(url, app_origin)
    if code != 200 or not token:
        raise SystemExit(f"press refused: no guest token, HTTP {code}")
    wanted = (datetime.now(UTC).date() + timedelta(days=14)).isoformat()
    code, _, body = request(
        app_origin,
        "/api/orders",
        method="POST",
        body={
            "supplier": "nordic_knit",
            "wanted": wanted,
            "note": "",
            "lines": [{"product": "havbris_crew_knit", "units": 1}],
        },
        headers={**to_app(app_origin), "Authorization": f"Bearer {token}"},
    )
    if code == 0:
        raise SystemExit(f"the app was not reached: nothing answers at {app_origin}")
    if code != 201:
        raise SystemExit(f"the app refused the draft: HTTP {code} {body[:300]!r}")
    order = as_json(body)["order"]
    guest = {"Cookie": cookie}
    code, _, body = request(
        url,
        f"/api/v1/actions/{ACTION}",
        method="POST",
        headers=guest,
        body={
            "entity_key": order["id"],
            "press_id": str(uuid.uuid4()),
            "fields": {
                "supplier": order["supplier"]["name"],
                "products": ", ".join(
                    f"{line['units']} {line['name']}" for line in order["lines"]
                ),
                "wanted_by": order["wanted"],
                "amount": float(order["total"]),
            },
        },
    )
    send = as_json(body).get("send_id")
    if code != 202 or not send:
        raise SystemExit(f"press refused: HTTP {code} {body[:300]!r}")
    status("pressed", order=order["id"], send_id=send)
    deadline = time.monotonic() + PRESS_SECONDS
    while True:
        # As the app's page asks: a guest is told of a send only for its app.
        code, _, body = request(
            url, f"/api/v1/actions/sends/{send}?app={APP}", headers=guest
        )
        seen = as_json(body)
        state, reason = seen.get("status"), seen.get("reason")
        if state == "done":
            status("sent", order=order["id"], send_id=send)
            return
        if state in ("failed", "unknown"):
            said = {
                "destination_unavailable": "the app was not reached",
                "destination_refused": "the app refused the call",
            }.get(str(reason), f"the send {state}")
            raise SystemExit(f"{said}: status {state}, reason {reason}")
        if time.monotonic() >= deadline:
            break
        time.sleep(2)
    raise SystemExit(
        f"waiting: after {PRESS_SECONDS} s the send is {state or f'HTTP {code}'}; "
        "read the jobs service's log for the sender"
    )


def check(url: str, version: str, app: tuple[str, str, bool] | None = None) -> None:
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
    # A release before the prepared questions answers 404.
    code, _, body = request(url, "/api/v1/ask-in-search/prepared")
    asked = as_json(body).get("questions") or [] if code == 200 else []
    expect("assistant", code == 404 or len(asked) == 5, code=code, questions=len(asked))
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
    if app:
        check_app(url, *app, expect)
    status("checked", failures=failures)
    if failures:
        raise SystemExit(1)


def main(argv: list[str]) -> None:
    match argv:
        case ["build", version, folder, port]:
            build(version, folder, port)
        case ["apply", folder, *services] if services:
            root = Path(folder)
            os.environ["MB_DEV_PORT"] = settings_of(root)["port"]
            recreate(root / "project", root / "demo.override.json", services)
        case ["check", url, version]:
            check(url, version)
        case ["check", url, version, app_url, app_origin, *public]:
            check(url, version, (app_url, app_origin, public == ["public"]))
        case ["press", app_origin]:
            press(app_origin)
        case _:
            sys.stderr.write(__doc__ or "")
            raise SystemExit(2)


if __name__ == "__main__":
    main(sys.argv[1:])
