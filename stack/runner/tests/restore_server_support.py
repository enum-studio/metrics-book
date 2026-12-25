"""The sandbox server as stack/compose.yml defines it, for tests on two servers.

Compose's restore_sandbox service is started with `docker run`, so a change to its
caps or settings reaches these tests. The host reaches it through a small proxy on
the worker's own network, the one way in that compose allows.
"""

import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager

import psycopg
import yaml
from psycopg import sql
from runner_support import REPOSITORY, create_network
from testkit.postgres import (
    PASSWORDS,
    Database,
    container_name,
    docker,
    published_port,
    wait_for,
)

PROXY_PORT = 15432
PROXY = f"""
import select, socket, socketserver
class Proxy(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.create_connection(('restore_sandbox',5432),timeout=2) as upstream:
            peers = {{self.request:upstream,upstream:self.request}}
            while True:
                readable,_,_ = select.select(list(peers),[],[],30)
                if not readable: return
                for source in readable:
                    data = source.recv(65536)
                    if not data: return
                    peers[source].sendall(data)
socketserver.ThreadingTCPServer.allow_reuse_address = True
socketserver.ThreadingTCPServer.daemon_threads = True
socketserver.ThreadingTCPServer(('0.0.0.0',{PROXY_PORT}),Proxy).serve_forever()
"""


def worker_network(sandbox: Database) -> str:
    """The restore worker's non-internal network, which capped_sandbox creates."""
    return sandbox.container + "_net_worker"


def sandbox_admin_url(sandbox: Database) -> str:
    return sandbox.url("postgres").replace("/metrics_book", "/postgres")


def assert_sandbox_clean(sandbox: Database) -> None:
    from metrics_book_runner.restore import (
        OTHER_SESSIONS,
        SANDBOX_IS_CLEAN,
        TARGET_IS_SAFE,
        USER_OBJECTS,
    )

    with psycopg.connect(
        sandbox.url("restore_owner").replace("/metrics_book", "/restore_sandbox"),
        autocommit=True,
        options="-c statement_timeout=10000 -c lock_timeout=10000 "
        "-c search_path=pg_catalog,pg_temp",
    ) as connection:
        for _ in range(100):
            if connection.execute(OTHER_SESSIONS).fetchone() == (0,):
                break
            time.sleep(0.05)
        assert connection.execute(TARGET_IS_SAFE).fetchone() == (True,)
        assert connection.execute(SANDBOX_IS_CLEAN).fetchone() == (True,)
        assert connection.execute(USER_OBJECTS).fetchone() is None


def sandbox_state(sandbox: Database) -> object:
    with psycopg.connect(sandbox_admin_url(sandbox)) as admin:
        return admin.execute("""select
            (select jsonb_agg(to_jsonb(r)-'rolpassword' order by oid) from pg_roles r),
            (select jsonb_agg(to_jsonb(m) order by oid) from pg_auth_members m),
            (select jsonb_agg(to_jsonb(s) order by setdatabase,setrole)
                from pg_db_role_setting s),
            (select jsonb_agg(to_jsonb(g) order by name)
                from pg_settings g where source <> 'default')""").fetchone()


def worker_state(worker: str) -> tuple[str, str]:
    return (
        docker("top", worker, "-eo", "pid,comm"),
        docker(
            "exec",
            worker,
            "python",
            "-c",
            "from pathlib import Path; "
            "print(sorted(str(p) for p in Path('/tmp').rglob('*')))",
        ),
    )


# Each recovery server's database grants as init made them, read once before
# any archive could change them.
INIT_GRANTS: dict[str, list[tuple[str, str]]] = {}


@contextmanager
def recovery_database(server: Database) -> Iterator[Database]:
    # Archive SQL can change the whole database, so clone the untouched template.
    with psycopg.connect(
        server.url("postgres"), dbname="postgres", autocommit=True
    ) as admin:
        # A template copies no database grants. Keep the ones init gave, as a
        # runbook restore into the target's own database does.
        if server.container not in INIT_GRANTS:
            INIT_GRANTS[server.container] = admin.execute(
                "select pg_get_userbyid(grantee), privilege_type "
                "from pg_database, aclexplode(datacl) "
                "where datname = 'metrics_book' and grantee not in (0, datdba)"
            ).fetchall()
        grants = INIT_GRANTS[server.container]
        assert ("api_rw", "CONNECT") in grants, grants
        assert {privilege for _, privilege in grants} <= {
            "CONNECT",
            "CREATE",
            "TEMPORARY",
        }, grants
        admin.execute("alter role migrator reset all")
        admin.execute("drop database metrics_book with (force)")
        admin.execute(
            "create database metrics_book template restore_template owner migrator"
        )
        admin.execute("revoke all on database metrics_book from public")
        for role, privilege in grants:
            admin.execute(
                sql.SQL("grant {} on database metrics_book to {}").format(
                    sql.SQL(privilege), sql.Identifier(role)
                )
            )
    yield server


def sandbox_logs(sandbox: Database, *arguments: str) -> str:
    """Both streams: Postgres logs to stderr, which `docker` drops."""
    logs = subprocess.run(
        ["docker", "logs", *arguments, sandbox.container],
        capture_output=True,
        text=True,
        errors="replace",
        check=False,
    )
    return logs.stdout + logs.stderr


def sandbox_memory(sandbox: Database) -> dict[str, int]:
    """The cgroup's anon and shmem bytes, peak and OOM kills, read from inside."""
    read = docker(
        "exec",
        sandbox.container,
        "cat",
        "/sys/fs/cgroup/memory.stat",
        "/sys/fs/cgroup/memory.events",
        "/sys/fs/cgroup/memory.peak",
    ).splitlines()
    pairs = dict(line.split() for line in read[:-1])
    return {
        "anon": int(pairs["anon"]),
        "shmem": int(pairs["shmem"]),
        "oom_kill": int(pairs["oom_kill"]),
        "peak": int(read[-1]),
    }


def _run_flags(service: dict[str, object]) -> list[str]:
    deploy = service["deploy"]
    assert isinstance(deploy, dict)
    limits = deploy["resources"]["limits"]
    security_opt = service["security_opt"]
    cap_drop = service["cap_drop"]
    tmpfs = service["tmpfs"]
    assert isinstance(security_opt, list) and isinstance(cap_drop, list)
    assert isinstance(tmpfs, list)
    return [
        f"--memory={limits['memory']}",
        f"--cpus={limits['cpus']}",
        f"--pids-limit={service['pids_limit']}",
        f"--user={service['user']}",
        f"--restart={service['restart']}",
        *(["--read-only"] if service["read_only"] else []),
        *[f"--cap-drop={capability}" for capability in cap_drop],
        *[f"--security-opt={option}" for option in security_opt],
        *[f"--tmpfs={mount}" for mount in tmpfs],
        "--mount=type=volume,target=/var/lib/postgresql",
        f"--volume={REPOSITORY / 'stack/postgres/sandbox'}:"
        "/docker-entrypoint-initdb.d:ro",
    ]


@contextmanager
def capped_sandbox(image: str) -> Iterator[Database]:
    name = container_name() + "_sandbox"
    network = name + "_net"
    compose = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())
    service = compose["services"]["restore_sandbox"]
    assert compose["networks"]["restore_sandbox"]["internal"] is True
    entrypoint, *script = service["entrypoint"]
    create_network(network, internal=True)
    try:
        create_network(network + "_worker")
    except BaseException:
        docker("network", "rm", network)
        raise
    try:
        docker(
            "run",
            "--detach",
            "--name=" + name,
            "--network=" + network,
            "--network-alias=restore_sandbox",
            *_run_flags(service),
            "--env=POSTGRES_PASSWORD=" + PASSWORDS["postgres"],
            "--env=RESTORE_OWNER_PASSWORD=" + PASSWORDS["restore_owner"],
            "--env=POSTGRES_INITDB_ARGS="
            + service["environment"]["POSTGRES_INITDB_ARGS"],
            "--entrypoint=" + entrypoint,
            service["image"],
            *[part.replace("$$", "$") for part in script],
            *service["command"],
        )
        # The worker image's own Python: this proxy stands in for the worker's
        # second network, and is the one way the host reaches the sandbox.
        docker(
            "run",
            "--detach",
            "--name=" + name + "_probe",
            "--network=" + network + "_worker",
            "--network=" + network,
            f"--publish=127.0.0.1::{PROXY_PORT}",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user=1001:1000",
            "--memory=64m",
            "--entrypoint=python",
            image,
            "-c",
            PROXY,
        )
        sandbox = Database(name, published_port(name + "_probe", f"{PROXY_PORT}/tcp"))
        wait_for(sandbox)
        # The direct server ping does not prove the separate proxy is listening.
        # Authenticate over the same host route that every sandbox test uses.
        deadline = time.monotonic() + 60
        while True:
            try:
                admin = psycopg.connect(
                    sandbox_admin_url(sandbox), autocommit=True, connect_timeout=2
                )
                break
            except psycopg.OperationalError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.2)
        # Inert roles let existing privilege tests exercise forbidden cross-role grants.
        with admin:
            for statement in (
                "create role jobs_rw login",
                "create role migrator login",
                "create database second_database owner migrator",
                "revoke all on database second_database from public",
            ):
                admin.execute(statement)
            with psycopg.ClientCursor(admin) as cursor:
                cursor.execute(
                    "alter role jobs_rw password %s", (PASSWORDS["jobs_rw"],)
                )
                cursor.execute(
                    "alter role migrator password %s", (PASSWORDS["migrator"],)
                )
        yield sandbox
    finally:
        # The harness owns these containers and their anonymous volumes.
        subprocess.run(
            ["docker", "rm", "--force", name + "_probe"],
            capture_output=True,
            check=False,
        )
        subprocess.run(
            ["docker", "rm", "--force", "--volumes", name],
            capture_output=True,
            check=False,
        )
        docker("network", "rm", network + "_worker")
        docker("network", "rm", network)
