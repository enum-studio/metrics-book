"""stack/dev/demo.sh with stand-ins for docker, curl, caddy, git and ss: what it
writes and runs with and without the Orders app, and that no key is printed."""

import hashlib
import json
import os
import re
import shutil
import subprocess
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pytest
import yaml

SCRIPTS = Path(__file__).resolve().parents[4] / "stack/dev"
DEMO_SH = SCRIPTS / "demo.sh"
APP = "https://orders.example.com"
KEY = "whsec_c3RhbmQtaW4ta2V5"

# Logs every call and does what the script needs of it: the files the tools
# container and the edge's own image would write.
DOCKER = r"""#!/usr/bin/env python3
import os, re, shutil, subprocess, sys
from pathlib import Path

args = sys.argv[1:]
with open(os.environ["CALLS"], "a") as log:
    log.write("docker " + " ".join(args).replace("\n", " ") + "\n")
failing = Path(os.environ["STUBS"], "fail")
if failing.exists() and failing.read_text() in " ".join(args):
    sys.exit("stand-in: docker failed")
if args[0] == "build" and Path(os.environ["STUBS"], "takes").exists():
    # Another takes a port while the stack is built.
    shutil.copy(Path(os.environ["STUBS"], "takes"), Path(os.environ["STUBS"], "taken"))
if args[:2] == ["image", "ls"]:
    print("sha256:tools")
elif args[:2] == ["network", "ls"]:
    print("c0ffee")
elif args[0] == "ps" and Path(os.environ["STUBS"], "other").exists() and (
    named := re.search(r"publish=(\d+) --filter name=\^(\S+)", " ".join(args))
):
    # Who listens on a port: "<port> <container>" lines.
    listens = Path(os.environ["STUBS"], "other").read_text().split("\n")
    if any(re.match(rf"{named[1]} {named[2]}", line) for line in listens):
        print("c0ffee")
elif args[0] == "ps" and Path(os.environ["STUBS"], "no-edge").exists():
    print("mb_0001e240" if any("publish=" in a for a in args) else "", end="")
elif args[0] == "ps":
    print("mb_0001e240" if any("publish=" in a for a in args) else "caddy:2")
elif args[0] == "build":
    sys.stdin.buffer.read()
elif args[0] == "run" and "--detach" not in args:
    mounts = dict(
        reversed(args[i + 1].split(":")[:2])
        for i, a in enumerate(args)
        if a == "--volume"
    )
    if "/edge" in mounts:
        script = args[-1].replace("caddy validate", "true")
        script = script.replace("/edge/", mounts["/edge"] + "/")
        if "/new" in mounts:
            script = script.replace("/new", mounts["/new"])
        sys.exit(subprocess.run(["sh", "-c", script]).returncode)
    if "/new" in mounts:
        sys.exit("broken" in Path(mounts["/new"]).read_text())
    if args[-2:-1] == ["-rf"]:
        shutil.rmtree(args[-1])
    built = re.search(r"demo_stack\.py build \S+ (\S+) ", args[-1])
    if built and Path(os.environ["STUBS"], "no-sender").exists():
        sys.exit("the sender is not up: jobs runs no action worker after 180 s.")
    if built and "app_origin=" in Path(built[1], "stack.env").read_text():
        Path(built[1], "app.key").write_text(os.environ["STAND_IN_KEY"] + "\n")
"""
CURL = r"""#!/bin/sh
for last; do :; done
echo "curl $*" >> "$CALLS"
case $last in
  *cloudflare.com/ips-v4) cat "$STUBS/ips-v4" ;;
  *cloudflare.com/ips-v6) cat "$STUBS/ips-v6" ;;
  *) echo '{"version":"0.5.40"}' ;;
esac
"""
GIT = r"""#!/bin/sh
echo "git $*" >> "$CALLS"
case "$*" in
  *--show-toplevel*) [ -f "$STUBS/no-top" ] && exit 128; echo / ;;
  *" show "*) echo '__version__ = "0.5.40"' ;;
esac
"""
NOTHING = "#!/bin/sh\nexit 0\n"
# A port named in $STUBS/taken is listened on.
SS = r"""#!/bin/sh
for port in $(cat "$STUBS/taken" 2>/dev/null); do
  case "$*" in *":$port "*) echo LISTEN ;; esac
done
"""
# Half the disk is free, whatever the machine's own has.
DF = "#!/bin/sh\nprintf 'h\\nfs 100 50 50 50%% /\\n'\n"


def date_the_list(scripts: Path, day: date) -> None:
    listed = scripts / "cloudflare_ranges.txt"
    text, found = re.subn(r"(?m)^# read: \S+$", f"# read: {day}", listed.read_text())
    assert found == 1
    listed.write_text(text)


class Demo:
    def __init__(self, tmp: Path) -> None:
        self.tmp = tmp
        self.scripts = tmp / "checkout"
        shutil.copytree(
            SCRIPTS, self.scripts, ignore=shutil.ignore_patterns("__pycache__")
        )
        # The checkout's list goes stale 180 days after it was read.
        date_the_list(self.scripts, datetime.now(UTC).date())
        self.stubs = tmp / "stubs"
        self.stubs.mkdir()
        for name, text in (
            ("docker", DOCKER),
            ("curl", CURL),
            ("git", GIT),
            ("caddy", NOTHING),
            ("ss", SS),
            ("df", DF),
        ):
            (self.stubs / name).write_text(text)
            (self.stubs / name).chmod(0o755)
        self.root = (tmp / "demo").resolve()
        self.root.mkdir()
        self.caddyfile = tmp / "edge/Caddyfile"
        self.caddyfile.parent.mkdir()
        self.caddyfile.write_text("old\n")
        self.calls = tmp / "calls"
        self.calls.write_text("")

    def run(
        self, *args: str, app: str | None = None, port: str | None = None
    ) -> subprocess.CompletedProcess[str]:
        env = {
            **os.environ,
            "PATH": f"{self.stubs}:{os.environ['PATH']}",
            "CALLS": str(self.calls),
            "STUBS": str(self.stubs),
            "STAND_IN_KEY": KEY,
            "DEMO_ROOT": str(self.root),
            "DEMO_CADDYFILE": str(self.caddyfile),
        }
        env.pop("DEMO_APP_ORIGIN", None)
        env.pop("DEMO_PORT", None)
        env.pop("DEMO_ORIGIN", None)
        if app is not None:
            env["DEMO_APP_ORIGIN"] = app
        if port is not None:
            env["DEMO_PORT"] = port
        return subprocess.run(
            # Straight, as the runbook writes it, so the file must be executable.
            [str(self.scripts / "demo.sh"), *args],
            env=env,
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )

    def deploy(self, app: str | None = None) -> Path:
        done = self.run("deploy", "0.5.40", app=app)
        assert done.returncode == 0, done.stderr
        return Path((self.root / "live").read_text().strip())


@pytest.fixture
def demo(tmp_path: Path) -> Demo:
    return Demo(tmp_path)


def ranges() -> list[str]:
    text = (SCRIPTS / "cloudflare_ranges.txt").read_text()
    return [line for line in text.splitlines() if line and not line.startswith("#")]


def caddyfile(*sites: tuple[str, int]) -> str:
    text = (
        "{\n\tadmin off\n\tservers {\n"
        f"\t\ttrusted_proxies static {' '.join(ranges())}\n"
        "\t\tclient_ip_headers Cf-Connecting-Ip\n\t}\n}\n"
    )
    for host, port in sites:
        text += (
            f"\n{host} {{\n\ttls internal\n\treverse_proxy 127.0.0.1:{port} {{\n"
            "\t\theader_up X-Forwarded-For {client_ip}\n"
            "\t\theader_up X-Forwarded-Host {host}\n\t}\n}\n"
        )
    return text


def test_without_the_setting_there_is_no_app(demo: Demo) -> None:
    stack = demo.deploy()

    calls = demo.calls.read_text()
    assert "docker build" not in calls and "demo-orders" not in calls
    assert "git " not in calls
    assert (stack / "stack.env").read_text() == "version=0.5.40\nport=18790\n"
    assert demo.caddyfile.read_text() == caddyfile(("demo.metricsbook.io", 18790))
    assert re.search(r"check http://127\.0\.0\.1:18790 0\.5\.40\s*$", calls, flags=re.M)


def test_with_the_setting_one_hardened_app_and_two_hosts(demo: Demo) -> None:
    stack = demo.deploy(app=APP)

    assert demo.caddyfile.read_text() == caddyfile(
        ("demo.metricsbook.io", 18790), ("orders.example.com", 18791)
    )
    calls = demo.calls.read_text().splitlines()
    (run,) = [c for c in calls if c.startswith("docker run --detach")]
    for flag in (
        "--read-only",
        "--cap-drop ALL",
        "--security-opt no-new-privileges",
        "--memory 256m",
        "--cpu-shares 1024",
        "--cpus 1 ",
        "--ulimit core=1",
        "--pids-limit 128",
        "--restart unless-stopped",
        "--publish 127.0.0.1:18791:5174",
        "--label com.docker.compose.project=mb_0001e240",
        f"--env METRICS_BOOK_URL=https://demo.metricsbook.io --env APP_ORIGIN={APP}",
        f"--volume {stack}/app.key:/run/secrets/signing_key:ro",
    ):
        assert flag in run
    name = f"metrics-book-demo-orders-{stack.name}"
    assert f"--name {name} " in run and f"--network {name} " in run
    # 0x0001e240 % 65536 is 57920: the stack's 10.226.64, its fourteenth /28.
    (network,) = [c for c in calls if c.startswith("docker network create")]
    assert network == (
        "docker network create --driver bridge "
        "--opt com.docker.network.bridge.enable_icc=false --subnet 10.226.64.208/28 "
        f"--label com.docker.compose.project=mb_0001e240 {name}"
    )
    assert "--internal" not in network
    assert calls.index(network) < calls.index(run)
    (chown,) = [c for c in calls if "--entrypoint chown" in c]
    assert "--cap-drop ALL --cap-add CHOWN" in chown
    assert f"--volume {stack}/app.key:/app.key " in chown
    assert chown.count("--volume") == 1
    (build,) = [c for c in calls if c.startswith("docker build")]
    assert "--file stack/dev/demo_orders.Dockerfile" in build
    assert any(
        c.startswith("git ") and "archive" in c and "v0.5.40" in c for c in calls
    )


def test_the_operator_is_told_the_setting_opens_the_sender(demo: Demo) -> None:
    told = "it can send to the Orders app and to nothing else"

    assert told not in demo.run("deploy", "0.5.40").stderr
    assert told in demo.run("deploy", "0.5.40", app=APP).stderr


def test_a_stack_whose_sender_is_not_up_says_why_and_is_not_switched_to(
    demo: Demo,
) -> None:
    (demo.stubs / "no-sender").write_text("")

    done = demo.run("deploy", "0.5.40", app=APP)

    assert done.returncode == 1
    assert "demo: the stack in" in done.stderr
    assert "the sender is not up: jobs runs no action worker" in done.stderr
    assert demo.caddyfile.read_text() == "old\n"
    assert not (demo.root / "live").exists()


def test_a_switch_keeps_the_edges_other_sites_and_drops_a_broken_one(
    demo: Demo,
) -> None:
    sites = demo.caddyfile.parent / "sites"
    sites.mkdir()
    good = "counts.example.com {\n\treverse_proxy 127.0.0.1:18999\n}\n"
    (sites / "a.caddy").write_text("broken {\n")
    (sites / "b.caddy").write_text(good)
    (sites / "c.txt").write_text("notes\n")
    (sites / "d.caddy").symlink_to(sites / "gone")
    (sites / "e.caddy").mkdir()

    done = demo.run("deploy", "0.5.40", app=APP)

    assert done.returncode == 0, done.stderr
    served = caddyfile(("demo.metricsbook.io", 18790), ("orders.example.com", 18791))
    assert demo.caddyfile.read_text() == f"{served}\n{good}"
    assert f"WARNING: {sites}/a.caddy does not validate" in done.stderr
    assert f"WARNING: {sites}/d.caddy does not validate" in done.stderr
    assert f"WARNING: {sites}/e.caddy does not validate" in done.stderr
    assert "b.caddy" not in done.stderr
    stack = (demo.root / "live").read_text().strip()
    assert not list(Path(stack).glob("Caddyfile.*"))

    # The live stack again takes up a changed site, and is not offered for removal.
    (sites / "b.caddy").write_text(good.replace("counts", "count"))
    again = demo.run("switch", stack)
    assert again.returncode == 0, again.stderr
    assert "\ncount.example.com {" in demo.caddyfile.read_text()
    assert "previous stack" not in again.stderr


def test_a_try_is_checked_and_never_live(demo: Demo) -> None:
    # A host with no edge will do.
    demo.caddyfile.unlink()
    (demo.stubs / "no-edge").write_text("")

    done = demo.run("try", "0.5.40", app=APP)

    assert done.returncode == 0, done.stderr
    [stack] = demo.root.iterdir()
    assert f"{stack} passed its checks and is not live" in done.stderr
    calls = demo.calls.read_text()
    assert f"check http://127.0.0.1:18790 0.5.40 http://127.0.0.1:18791 {APP}" in calls
    assert "docker restart" not in calls and "/new" not in calls
    assert not demo.caddyfile.exists()

    # An edge whose file is gone may still serve the stack.
    (demo.stubs / "no-edge").unlink()
    assert demo.run("retire", str(stack)).returncode == 1
    assert stack.exists()
    (demo.stubs / "no-edge").write_text("")
    gone = demo.run("retire", str(stack))
    assert gone.returncode == 0, gone.stderr
    assert not stack.exists()


def test_a_commit_can_be_tried_and_never_goes_live(demo: Demo) -> None:
    commit = "0123456789abcdef0123456789abcdef01234567"
    refused = demo.run("deploy", commit, app=APP)
    assert refused.returncode == 2
    assert "VERSION is a release" in refused.stderr
    assert demo.run("try", commit[:12], app=APP).returncode == 2
    assert not list(demo.root.iterdir())

    done = demo.run("try", commit, app=APP)

    assert done.returncode == 0, done.stderr
    [stack] = demo.root.iterdir()
    assert f"\ncommit={commit}\n" in (stack / "stack.env").read_text()
    calls = demo.calls.read_text()
    # mb, the core's images and the app are all of the commit, none of a release.
    assert re.search(rf"fetch .* {commit}$", calls, flags=re.M)
    assert f"python {stack}/core/apps/cli && " in calls
    assert f"archive --format=tar {commit} --" in calls
    assert "metrics-book==" not in calls and "v0.5.40" not in calls

    kept = (stack / "stack.env").read_text()
    for line in (f"commit={commit}", "commit="):
        (stack / "stack.env").write_text(kept.replace(f"commit={commit}", line))
        switched = demo.run("switch", str(stack))
        assert switched.returncode == 1
        assert "never goes live" in switched.stderr
    assert demo.caddyfile.read_text() == "old\n"
    assert not (demo.root / "live").exists()

    assert demo.run("retire", str(stack)).returncode == 0
    tag = hashlib.sha256(f"{stack}/core".encode()).hexdigest()[:8]
    calls = demo.calls.read_text()
    for image in ("api", "jobs"):
        assert f"docker image rm metrics-book-{image}:mb_{tag}" in calls


@pytest.mark.parametrize(
    "fails",
    ["network create", "--entrypoint chown", "run --detach", "{{.Label"],
)
def test_an_app_that_cannot_be_started_stops_the_deploy(demo: Demo, fails: str) -> None:
    (demo.stubs / "fail").write_text(fails)

    done = demo.run("deploy", "0.5.40", app=APP)

    assert done.returncode == 1 and "the app of" in done.stderr
    assert demo.caddyfile.read_text() == "old\n"
    assert not (demo.root / "live").exists()
    # What it left goes with a retire.
    (demo.stubs / "fail").unlink()
    retires(demo)


def retires(demo: Demo) -> None:
    [stack] = demo.root.iterdir()
    before = len(demo.calls.read_text())
    gone = demo.run("retire", str(stack))
    assert gone.returncode == 0, gone.stderr
    calls = demo.calls.read_text()[before:]
    name = f"metrics-book-demo-orders-{stack.name}"
    for removed in (
        f"docker rm --force {name}",
        f"docker network rm {name}",
        f"docker image rm {name.lower()}",
    ):
        assert removed in calls
    assert not stack.exists()


def test_the_apps_subnet_is_none_of_the_stacks_own() -> None:
    overlay = yaml.safe_load((SCRIPTS / "compose.dev.yml").read_text())
    taken = {
        config["subnet"].rsplit("}", 1)[1]
        for network in overlay["networks"].values()
        for config in network["ipam"]["config"]
    }
    assert len(taken) == len(overlay["networks"]) > 0
    [last] = re.findall(r"subnet=10\..*(\.\d+/28)$", DEMO_SH.read_text(), flags=re.M)
    assert last not in taken


def test_a_checkout_whose_top_is_unknown_stops_the_deploy(demo: Demo) -> None:
    (demo.stubs / "no-top").write_text("")

    done = demo.run("deploy", "0.5.40", app=APP)

    assert done.returncode == 1 and "did not build" in done.stderr
    assert demo.caddyfile.read_text() == "old\n"
    retires(demo)


@pytest.mark.parametrize("key", [None, "", KEY])
def test_the_app_starts_only_with_the_key_its_file_holds(
    tmp_path: Path, key: str | None
) -> None:
    dockerfile = (SCRIPTS / "demo_orders.Dockerfile").read_text()
    command = json.loads(re.findall(r"(?m)^CMD (\[.*\])$", dockerfile)[-1])
    node = tmp_path / "node"
    # A node that runs with any key, or none, and says which it got.
    node.write_text(
        f'#!/bin/sh\n[ "$METRICS_BOOK_SIGNING_KEY" = {KEY} ] '
        "&& echo keyed || echo bare\n"
    )
    node.chmod(0o755)
    held = tmp_path / "signing_key"
    if key is not None:
        held.write_text(key)

    done = subprocess.run(
        command,
        env={
            "PATH": f"{tmp_path}:{os.environ['PATH']}",
            "METRICS_BOOK_SIGNING_KEY_FILE": str(held),
        },
        capture_output=True,
        text=True,
        check=False,
    )

    assert done.stdout == ("keyed\n" if key else "")
    assert (done.returncode == 0) is bool(key)
    assert KEY not in done.stderr


@pytest.mark.parametrize("held_by", ["the edge", "its stack"])
def test_a_try_never_takes_the_ports_of_a_stack_that_is_down(
    demo: Demo, held_by: str
) -> None:
    # The edge would serve whatever listens there. Nothing does: the stack is down.
    live = demo.deploy(app=APP)
    old = live.with_name("0.5.39-20200101T000000Z")
    live.rename(old)
    (demo.root / "live").write_text(f"{old}\n")
    assert "reverse_proxy 127.0.0.1:18790" in demo.caddyfile.read_text()
    if held_by == "the edge":
        (old / "stack.env").write_text("version=0.5.39\n")
    else:
        demo.caddyfile.write_text("old\n")

    done = demo.run("try", "0123456789abcdef0123456789abcdef01234567", app=APP)

    assert done.returncode == 0, done.stderr
    [tried] = [each for each in demo.root.glob("0.5.40-*")]
    ports = re.findall(r"port=(\d+)", (tried / "stack.env").read_text())
    assert ports == ["18792", "18793"]


@pytest.mark.parametrize(
    "upstream",
    [
        "reverse_proxy @app 127.0.0.1:18790",
        "reverse_proxy  localhost:3000 localhost:18790",
        "to http://[::1]:18790",
    ],
)
def test_a_port_the_edge_names_is_held_however_it_is_written(
    demo: Demo, upstream: str
) -> None:
    demo.caddyfile.write_text(f"demo.example.com {{\n\t{upstream}\n}}\n")

    assert demo.run("try", "0.5.40").returncode == 0

    [tried] = demo.root.iterdir()
    assert "\nport=18791\n" in (tried / "stack.env").read_text()


@pytest.mark.parametrize("unreadable", ["the edge's file", "a stack's file"])
def test_no_stack_is_built_when_a_port_may_be_held_unseen(
    demo: Demo, unreadable: str
) -> None:
    # A folder in the file's place: root cannot read it either.
    if unreadable == "the edge's file":
        demo.caddyfile.unlink()
        demo.caddyfile.mkdir()
    else:
        (demo.root / "0.5.39-20200101T000000Z/stack.env").mkdir(parents=True)
    before = sorted(demo.root.iterdir())

    done = demo.run("try", "0123456789abcdef0123456789abcdef01234567")

    assert done.returncode == 1
    assert "is unreadable, so" in done.stderr and "building" not in done.stderr
    assert sorted(demo.root.iterdir()) == before


def test_no_stack_is_built_beside_an_edge_whose_file_is_out_of_reach(
    demo: Demo,
) -> None:
    demo.caddyfile.unlink()

    done = demo.run("try", "0.5.40")

    assert done.returncode == 1
    assert "missing or out of reach" in done.stderr
    assert not list(demo.root.iterdir())


def test_a_port_nobody_can_ask_about_is_not_taken_for_free(demo: Demo) -> None:
    (demo.stubs / "ss").write_text("#!/bin/sh\nexit 1\n")

    done = demo.run("try", "0.5.40")

    assert done.returncode == 1
    assert "ss does not say who listens" in done.stderr
    assert not list(demo.root.iterdir())


def test_a_switch_wants_the_stacks_own_containers_on_its_ports(demo: Demo) -> None:
    stack = demo.deploy(app=APP)
    (stack / "project").mkdir(exist_ok=True)
    live = demo.caddyfile.read_text()
    own = hashlib.sha256(f"{stack}/project".encode()).hexdigest()[:8]
    api, app = f"18790 mb_{own}-api-1", f"18791 metrics-book-demo-orders-{stack.name}"
    for listens, status in (
        (f"18790 mb_0001e240-api-1\n{app}", 1),
        (f"{api}\n18791 metrics-book-demo-orders-another", 1),
        (f"{api}\n{app}", 0),
    ):
        (demo.stubs / "other").write_text(listens)
        done = demo.run("switch", str(stack))
        assert done.returncode == status, done.stderr
        assert ("not up on its own ports" in done.stderr) == bool(status)
        assert demo.caddyfile.read_text() == live


def test_a_port_that_is_held_cannot_be_asked_for(demo: Demo) -> None:
    demo.deploy()

    done = demo.run("try", "0.5.40", port="18790")

    assert done.returncode == 1
    assert "set DEMO_PORT to a free one" in done.stderr
    assert len([each for each in demo.root.iterdir() if each.is_dir()]) == 1


def test_the_apps_port_is_picked_when_the_app_starts(demo: Demo) -> None:
    (demo.stubs / "takes").write_text("18791\n")

    stack = demo.deploy(app=APP)

    assert "app_port=18792\n" in (stack / "stack.env").read_text()
    assert "--publish 127.0.0.1:18792:5174" in demo.calls.read_text()


def test_a_retire_that_finds_no_edge_beside_a_live_stack_is_refused(
    demo: Demo,
) -> None:
    stack = demo.deploy()
    other = stack.with_name("0.5.39-20200101T000000Z")
    shutil.copytree(stack, other)
    demo.caddyfile.unlink()
    (demo.stubs / "no-edge").write_text("")

    done = demo.run("retire", str(other))

    assert done.returncode == 1 and "no container demo-edge" in done.stderr
    assert other.exists()


def test_no_key_is_printed_or_logged(demo: Demo) -> None:
    done = demo.run("deploy", "0.5.40", app=APP)

    assert done.returncode == 0, done.stderr
    (log,) = demo.root.glob("*/deploy.log")
    seen = done.stdout + done.stderr + demo.calls.read_text() + log.read_text()
    assert KEY not in seen
    assert KEY not in demo.caddyfile.read_text()


@pytest.mark.parametrize(
    "origin",
    [
        "http://orders.example.com",
        "https://orders.example.com/",
        "https://orders.example.com/orders",
        "https://orders.example.com:8443",
        "https://user@orders.example.com",
        "https://Orders.example.com",
        "https://192.0.2.7",
        "https://orders.example.com {",
        "https://demo.metricsbook.io",
    ],
)
def test_a_bad_app_origin_is_refused_at_once(demo: Demo, origin: str) -> None:
    done = demo.run("deploy", "0.5.40", app=origin)

    assert done.returncode == 1 and "DEMO_APP_ORIGIN" in done.stderr
    assert demo.calls.read_text() == ""
    assert demo.caddyfile.read_text() == "old\n"


def test_a_list_of_ranges_over_180_days_old_is_refused(demo: Demo) -> None:
    date_the_list(demo.scripts, date(2020, 1, 1))

    done = demo.run("deploy", "0.5.40")

    assert done.returncode == 1 and "180 days" in done.stderr
    assert "docker run" not in demo.calls.read_text()
    assert demo.caddyfile.read_text() == "old\n"


def test_a_list_read_in_the_future_is_refused(demo: Demo) -> None:
    date_the_list(demo.scripts, datetime.now(UTC).date() + timedelta(days=2))

    done = demo.run("deploy", "0.5.40")

    assert done.returncode == 1 and "has not come yet" in done.stderr
    assert demo.caddyfile.read_text() == "old\n"


def test_an_old_list_stops_an_apply_and_lets_a_rollback_through(demo: Demo) -> None:
    stack = demo.deploy()
    date_the_list(demo.scripts, date(2020, 1, 1))
    demo.calls.write_text("")

    applied = demo.run("apply")
    assert applied.returncode == 1 and "180 days" in applied.stderr
    assert demo.calls.read_text() == ""

    back = demo.run("switch", str(stack))
    assert back.returncode == 0, back.stderr
    assert "180 days" in back.stderr


@pytest.mark.parametrize("command", ["apply", "switch"])
def test_a_malformed_list_stops_an_apply_and_a_rollback(
    demo: Demo, command: str
) -> None:
    stack = demo.deploy()
    listed = demo.scripts / "cloudflare_ranges.txt"
    listed.write_text(listed.read_text() + "0.0.0.0/1\n")
    served = demo.caddyfile.read_text()
    demo.calls.write_text("")

    done = demo.run(command, str(stack))

    assert done.returncode == 1 and "0.0.0.0/1" in done.stderr
    assert demo.calls.read_text() == ""
    assert demo.caddyfile.read_text() == served


@pytest.mark.parametrize(
    "bad",
    [
        "0.0.0.0/0",
        "::/0",
        "tls internal",
        "0.0.0.0/1",
        "128.0.0.0/1",
        "10.0.0.0/7",
        "999.1.1.1/8",
        "192.0.2.256/24",
        "2000::/3",
        "2001:db8::/18",
    ],
)
def test_a_list_that_would_trust_everyone_is_refused(demo: Demo, bad: str) -> None:
    listed = demo.scripts / "cloudflare_ranges.txt"
    listed.write_text(listed.read_text() + bad + "\n")

    done = demo.run("deploy", "0.5.40")

    assert done.returncode == 1 and bad in done.stderr
    assert demo.caddyfile.read_text() == "old\n"


def test_ranges_prints_what_changed(demo: Demo) -> None:
    now = ranges()
    (demo.stubs / "ips-v4").write_text("\n".join(r for r in now if "." in r))
    (demo.stubs / "ips-v6").write_text("\n".join(r for r in now if ":" in r))
    same = demo.run("ranges")
    assert same.returncode == 0 and "added" not in same.stdout

    (demo.stubs / "ips-v4").write_text(
        "\n".join([*(r for r in now[1:] if "." in r), "192.0.2.0/24"])
    )
    changed = demo.run("ranges")

    assert changed.returncode == 1
    assert changed.stdout.splitlines() == ["added 192.0.2.0/24", f"removed {now[0]}"]


def test_a_rollback_moves_both_hosts_and_a_retire_takes_the_app(demo: Demo) -> None:
    without = demo.deploy()
    # A second stack in the same second would share its folder.
    older = without.with_name("0.5.39-20200101T000000Z")
    without.rename(older)
    (demo.root / "live").write_text(f"{older}\n")
    (demo.stubs / "taken").write_text("18790\n")
    with_app = demo.deploy(app=APP)

    assert demo.run("switch", str(older)).returncode == 0
    assert "orders.example.com" not in demo.caddyfile.read_text()
    # The setting of the shell plays no part: the stack's own file says it.
    assert demo.run("switch", str(with_app)).returncode == 0
    assert "orders.example.com" in demo.caddyfile.read_text()
    assert demo.run("retire", str(with_app)).returncode == 1
    assert demo.run("switch", str(older)).returncode == 0

    done = demo.run("retire", str(with_app))

    assert done.returncode == 0, done.stderr
    name = f"metrics-book-demo-orders-{with_app.name}"
    assert f"docker rm --force {name}" in demo.calls.read_text()
    assert f"docker network rm {name}" in demo.calls.read_text()
    assert not with_app.exists()


def test_only_a_live_stack_is_asked_at_its_public_app_address(demo: Demo) -> None:
    stack = demo.deploy(app=APP)
    asked = f"check http://127.0.0.1:18790 0.5.40 http://127.0.0.1:18791 {APP}"
    assert f"{asked} public" not in demo.calls.read_text()

    assert demo.run("check").returncode == 0
    assert f"{asked} public" in demo.calls.read_text()

    assert demo.run("press").returncode == 0
    assert f"demo_stack.py press {APP}" in demo.calls.read_text()
    assert stack.exists()


def test_press_is_refused_where_the_live_stack_has_no_app(demo: Demo) -> None:
    demo.deploy()

    done = demo.run("press")

    assert done.returncode == 1 and "no app" in done.stderr
