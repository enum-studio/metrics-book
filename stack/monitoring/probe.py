"""Fail wave 0 unless the exact upstream monitoring and restore candidates work."""

from __future__ import annotations

import argparse
import hashlib
import io
import itertools
import json
import math
import os
import re
import subprocess
import tarfile
import time
import urllib.request
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import host_metrics
import yaml

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ARCHITECTURES = ("amd64", "arm64")
LAYOUTS = ("/docker/{id}", "/system.slice/docker-{id}.scope")
HARDENING = [
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--memory=256m",
    "--cpus=0.5",
    "--user=65534:65534",
]


class ProbeError(Exception):
    pass


def evaluate_scrape(status: int, scrape: str, sentinel: str) -> bool:
    metrics = (
        "container_cpu_usage_seconds_total",
        "container_memory_working_set_bytes",
        "container_start_time_seconds",
    )
    found = set()
    for line in scrape.splitlines():
        match = re.fullmatch(r"(\w+)\{([^}]*)\}\s+([^ ]+)(?:\s+\d+)?", line)
        if match and match[1] in metrics and f'id="{sentinel}"' in match[2].split(","):
            number = float(match[3])
            if math.isfinite(number) and number > 0:
                found.add(match[1])
    return status == 200 and found == set(metrics)


def select_mode(results: dict[str, list[bool]]) -> dict[str, Any]:
    for mode in ("docker_only", "raw"):
        if results[mode] == [True, True]:
            return {
                "mode": mode,
                "flags": [
                    f"--docker_only={'true' if mode == 'docker_only' else 'false'}",
                    "--housekeeping_interval=30s",
                ],
                "mounts": ["/sys:/sys:ro"],
            }
    return {"mode": "restarts_only", "flags": [], "mounts": []}


def check_round_trips(evidence: dict[str, Any]) -> None:
    for architecture in ARCHITECTURES:
        result = evidence.get(architecture)
        if not isinstance(result, dict) or result.get("round_trip") is not True:
            raise ProbeError(
                f"{architecture}: encrypted round-trip unmeasured or failed"
            )


def collection_selection(records: list[dict[str, Any]]) -> dict[str, Any]:
    positive = {
        (r["mode"], r["layout"], r["architecture"])
        for r in records
        if r["source"] == "host"
        and r.get("worker_architecture") == r["architecture"]
        and evaluate_scrape(r.get("http_status", 0), r.get("scrape", ""), r["sentinel"])
    }
    return select_mode(
        {
            mode: [
                all((mode, layout, arch) in positive for arch in ARCHITECTURES)
                for layout in LAYOUTS
            ]
            for mode in ("docker_only", "raw")
        }
    )


def age_tools(state: Path) -> dict[str, Any]:
    release = json.loads(
        fetch("https://api.github.com/repos/FiloSottile/age/releases/tags/v1.3.2")
    )
    result = {}
    for architecture in ARCHITECTURES:
        name = f"age-v1.3.2-linux-{architecture}.tar.gz"
        asset = next(item for item in release["assets"] if item["name"] == name)
        content = fetch(asset["browser_download_url"])
        digest = "sha256:" + hashlib.sha256(content).hexdigest()
        if asset["digest"] != digest:
            raise ProbeError(f"age {architecture}: upstream asset checksum mismatch")
        directory = state / architecture
        directory.mkdir()
        with tarfile.open(fileobj=io.BytesIO(content)) as archive:
            for binary in ("age", "age-keygen"):
                member = archive.extractfile("age/" + binary)
                if member is None:
                    raise ProbeError(f"age {architecture}: binary absent from archive")
                (directory / binary).write_bytes(member.read())
                (directory / binary).chmod(0o755)
        result[architecture] = {
            "url": asset["browser_download_url"],
            "checksum": digest,
            "published_at": release["published_at"],
            "binary": "/usr/local/bin/age",
            "keygen": "/usr/local/bin/age-keygen",
        }
    return result


def docker(*arguments: str, input_text: str | None = None) -> str:
    argv = ("docker", *arguments)
    result = subprocess.run(
        argv, input=input_text, capture_output=True, text=True, timeout=300, check=False
    )
    if result.returncode:
        # Probe children can hold throwaway credentials, so never echo their output.
        match = re.search(
            r"exec format error|permission denied|no matching manifest|"
            r"cannot allocate memory|read-only file system|no space left on device|"
            r'database "probe" does not exist',
            result.stderr,
            re.IGNORECASE,
        )
        reason = match[0] if match else "child output withheld"
        raise ProbeError(
            f"{argv[0]} {argv[1]} failed (exit {result.returncode}; {reason})"
        )
    return result.stdout


def execute(target: str, *arguments: str) -> str:
    return docker("exec", target, *arguments)


def fetch(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=30) as response:
        return response.read(64 * 1024 * 1024)


def resolve(image: str) -> dict[str, Any]:
    raw = docker("buildx", "imagetools", "inspect", image, "--raw")
    index = json.loads(raw)
    platforms = {}
    for item in index["manifests"]:
        platform = item["platform"]
        if platform["os"] == "linux" and platform["architecture"] in ARCHITECTURES:
            digest = item["digest"]
            reference = image.split(":")[0] + "@" + digest
            manifest = docker("buildx", "imagetools", "inspect", reference, "--raw")
            if "sha256:" + hashlib.sha256(manifest.encode()).hexdigest() != digest:
                raise ProbeError(f"{image}: platform manifest digest mismatch")
            platforms[platform["architecture"]] = digest
    return {
        "index": "sha256:" + hashlib.sha256(raw.encode()).hexdigest(),
        "platforms": platforms,
    }


@contextmanager
def container(
    project: str, image: str, *arguments: str, options: tuple[str, ...] = ()
) -> Iterator[str]:
    name = project + "-" + uuid.uuid4().hex[:8]
    tmpfs = (
        []
        if any(v.startswith("--tmpfs=/tmp:") for v in options)
        else ["--tmpfs=/tmp:rw,size=64m"]
    )
    docker(
        "create",
        f"--name={name}",
        f"--label=com.docker.compose.project={project}",
        "--label=com.docker.compose.service=sentinel",
        *HARDENING,
        *tmpfs,
        "--network",
        project,
        *options,
        image,
        *arguments,
    )
    try:
        docker("start", name)
        yield name
    finally:
        docker("rm", "--force", "--volumes", name)


def image_ref(pins: dict[str, Any], name: str, architecture: str) -> str:
    image = pins["images"][name]
    return image["candidate"].rsplit(":", 1)[0] + "@" + image["platforms"][architecture]


def configuration() -> dict[str, Any]:
    config = yaml.safe_load((HERE / "probe.yml").read_text())
    config["images"] = {
        name: fields.split() for name, fields in config["images"].items()
    }
    for fields in config["images"].values():
        fields[4] = int(fields[4])
    return config


def write_config(state: Path, name: str, value: object) -> None:
    path = state / name
    path.write_text(yaml.safe_dump(value) if not isinstance(value, str) else value)
    path.chmod(0o644)


@contextmanager
def worker(pins: dict[str, Any], state: Path, architecture: str) -> Iterator[Worker]:
    project = ROOT.name + "-" + uuid.uuid4().hex[:8]
    docker("network", "create", "--internal", project)
    try:
        with container(
            project,
            image_ref(pins, "node_exporter", architecture),
            options=(
                f"--platform=linux/{architecture}",
                "--cgroupns=host",
                "--mount=type=bind,src=/sys,dst=/host_sys,readonly",
                "--health-cmd=wget -q -O /dev/null http://127.0.0.1:9100/metrics",
            ),
        ) as observer:
            result = Worker(pins, state, architecture, project, observer)
            result.http(observer, 9100, "/metrics")
            yield result
    finally:
        docker("network", "rm", project)


@dataclass(frozen=True)
class Worker:
    pins: dict[str, Any]
    state: Path
    architecture: str
    project: str
    observer: str

    def restore(self) -> dict[str, Any]:
        directory = self.state / self.architecture
        write_config(directory, "Dockerfile", configuration()["restore_dockerfile"])
        image = self.project + "-restore"
        built = False
        try:
            docker(
                "build",
                "--platform=linux/" + self.architecture,
                "--build-arg",
                "POSTGRES_IMAGE=" + self.pins["postgres_image"],
                "-t",
                image,
                str(directory),
            )
            built = True
            with container(
                self.project,
                image,
                "-c",
                "while :; do sleep 60; done",
                options=("--health-cmd=test -x /usr/local/bin/pg_dump",),
            ) as tools:
                with self.postgres() as source, self.postgres() as target:
                    sql(
                        source,
                        """create table backup_probe(id integer primary key,
                        value text, amount numeric(18,4)); insert into backup_probe
                        values (1,'café',1.2345),(2,'β',9.8765);""",
                    )
                    before = sql(source, "select * from backup_probe order by id;")
                    script = configuration()["restore_script"]
                    arguments = ("/bin/sh", "-ec", script, "probe", source, target)
                    output = execute(tools, *arguments).splitlines()
                    versions, libraries = output[:4], output[7:]
                    hashes = [line.split()[0] for line in output[4:7]]
                    after = sql(target, "select * from backup_probe order by id;")
                return {
                    "round_trip": before == after
                    and hashes[0] == hashes[2]
                    and hashes[0] != hashes[1],
                    "versions": versions,
                    "libraries": [path.removeprefix("/out") for path in libraries],
                    "hashes": hashes,
                    "source_result": before,
                    "restored_result": after,
                    "isolated_servers": source != target,
                    "postgres_image": self.pins["postgres_image"],
                }
        finally:
            if built:
                docker("image", "rm", "--force", image)

    def inventory(self) -> str:
        os.environ["NODE_TEXTFILE_DIRECTORY"] = str(self.state)
        if not host_metrics.collect(self.state, self.project):
            raise ProbeError("bounded inventory failed on the synthetic sentinel")
        identifier = docker("inspect", "--format", "{{.Id}}", self.observer).strip()
        samples = (self.state / "metrics_book_host.prom").read_text()
        if f'container_id="{identifier}",service="sentinel"' not in samples:
            raise ProbeError("inventory did not see the running synthetic sentinel")
        return samples

    @contextmanager
    def profile(self) -> Iterator[dict[str, str]]:
        definitions = configuration()["images"]
        selected = set(definitions)
        mode = self.pins.get("cadvisor", {}).get("mode")
        if mode is None or mode == "restarts_only":
            selected.remove("cadvisor")
        jobs = []
        for name in selected:
            job, target = name, f"{name}:{definitions[name][4]}"
            if name == "gatus":
                job, target = "gatus_probe", "%{PROBE_TARGET}"
            jobs.append(
                {
                    "job_name": job,
                    "scrape_interval": "1s",
                    "static_configs": [{"targets": [target]}],
                }
            )
        write_config(self.state, "profile-scrape.yml", {"scrape_configs": jobs})
        with ExitStack() as stack:
            database = stack.enter_context(self.postgres())
            sql(
                database,
                "create role monitoring login; grant pg_monitor to monitoring;",
            )
            running = {}
            for name in selected:
                flags, extra = (), ()
                if name == "victoria_metrics":
                    flags = ("-promscrape.config=/probe/profile-scrape.yml",)
                    extra = ("--env=PROBE_TARGET=gatus:8080",)
                if name == "vmalert":
                    flags = (
                        "-datasource.url=http://victoria_metrics:8428",
                        "-rule=/probe/native-rules.yml",
                    )
                if name == "postgres_exporter":
                    extra = (
                        f"--env=DATA_SOURCE_NAME=postgresql://monitoring@{database}:5432/probe?sslmode=disable",
                    )
                if name == "cadvisor":
                    flags = tuple(self.pins["cadvisor"]["flags"])
                    extra = tuple(
                        "--volume=" + mount for mount in self.pins["cadvisor"]["mounts"]
                    )
                running[name] = stack.enter_context(
                    self.service(
                        name,
                        flags=flags,
                        extra=extra,
                        secret_files=name == "alertmanager",
                    )
                )
            yield running

    def memory(self) -> dict[str, Any]:
        definitions = configuration()["images"]
        with self.profile() as running:
            time.sleep(60)

            def sample(name: str, target: str) -> dict[str, Any]:
                self.http(target, definitions[name][4], definitions[name][5])
                path = self.cgroup_path(target)
                start, samples = time.monotonic(), []
                for interval in range(24):
                    time.sleep(max(0, start + interval * 5 - time.monotonic()))
                    total = int(execute(self.observer, "cat", path + "/memory.current"))
                    fields = execute(
                        self.observer, "cat", path + "/memory.stat"
                    ).splitlines()
                    counters = dict(line.split() for line in fields)
                    samples.append(
                        {
                            "offset_seconds": time.monotonic() - start,
                            "total_bytes": total,
                            "working_set_bytes": total - int(counters["inactive_file"]),
                        }
                    )
                time.sleep(max(0, start + 120 - time.monotonic()))
                print(f"memory {name}: 24 samples", flush=True)
                return {
                    "warmup_seconds": 60,
                    "duration_seconds": time.monotonic() - start,
                    "interval_seconds": 5,
                    "samples": samples,
                }

            # Each service keeps its own 24 samples over 120 s; sampling them
            # side by side keeps the probe inside the 30-minute command limit.
            with ThreadPoolExecutor(max_workers=len(running)) as pool:
                futures = {
                    name: pool.submit(sample, name, target)
                    for name, target in running.items()
                }
            measured = {name: future.result() for name, future in futures.items()}
            return {
                "services": measured,
                "profile": running,
                "excluded": ["observer", "postgres"],
                "total_working_set_bytes": sum(
                    max(sample["working_set_bytes"] for sample in result["samples"])
                    for result in measured.values()
                ),
                "total_cgroup_bytes": sum(
                    max(sample["total_bytes"] for sample in result["samples"])
                    for result in measured.values()
                ),
            }

    def cgroup_path(self, target: str) -> str:
        identifier = docker("inspect", "--format", "{{.Id}}", target).strip()
        host_metrics.canonical_id(identifier)
        paths = execute(
            self.observer,
            "find",
            "/host_sys/fs/cgroup",
            "-type",
            "d",
            "-name",
            "*" + identifier + "*",
        ).splitlines()
        if len(paths) != 1 or not re.fullmatch(
            r"/host_sys/fs/cgroup/[a-zA-Z0-9/_.-]+", paths[0]
        ):
            raise ProbeError(
                "the sentinel cgroup is unavailable through the read-only sys mount"
            )
        return paths[0]

    def cgroups(self) -> list[dict[str, Any]]:
        records = []
        with container(
            self.project,
            image_ref(self.pins, "node_exporter", self.architecture),
            "-c",
            "dd if=/dev/zero of=/tmp/memory bs=8M count=1; while :; do :; done",
            options=(
                f"--platform=linux/{self.architecture}",
                "--entrypoint=/bin/sh",
                "--health-cmd=test -f /tmp/memory",
            ),
        ) as sentinel:
            identifier = docker("inspect", "--format", "{{.Id}}", sentinel).strip()
            path = self.cgroup_path(sentinel)
            for mode in ("docker_only", "raw"):
                for layout in LAYOUTS:
                    relative = layout.format(id=identifier)
                    for source in ("host", "fixture"):
                        record = {
                            "mode": mode,
                            "layout": layout,
                            "source": source,
                            "architecture": self.architecture,
                            "worker_architecture": self.pins["worker_architecture"],
                            "sentinel": relative,
                        }
                        records.append(record)
                        if source == "host" and not path.endswith(relative):
                            record["reason"] = (
                                "layout is not present on this Linux worker"
                            )
                            continue
                        mounts = ["--mount=type=bind,src=/sys,dst=/sys,readonly"]
                        if source == "fixture":
                            fixture = self.state / uuid.uuid4().hex
                            (fixture / relative.lstrip("/")).mkdir(parents=True)
                            for field in (
                                "cgroup.controllers",
                                "cgroup.subtree_control",
                            ):
                                (fixture / field).write_text(
                                    execute(
                                        self.observer,
                                        "cat",
                                        "/host_sys/fs/cgroup/" + field,
                                    )
                                )
                            host_path = "/sys" + path.removeprefix("/host_sys")
                            mounts += [
                                f"--mount=type=bind,src={fixture},dst=/sys/fs/cgroup,readonly",
                                f"--mount=type=bind,src={host_path},"
                                f"dst=/sys/fs/cgroup{relative},readonly",
                            ]
                        try:
                            with self.service(
                                "cadvisor",
                                extra=tuple(mounts),
                                flags=(
                                    "--docker_only="
                                    + str(mode == "docker_only").lower(),
                                    "--housekeeping_interval=30s",
                                ),
                            ) as target:
                                time.sleep(35)
                                url = f"http://{target}:8080/metrics"
                                body = execute(self.observer, "wget", "-qO-", url)
                                record["scrape"] = "\n".join(
                                    line
                                    for line in body.splitlines()
                                    if identifier in line
                                    or line.startswith("cadvisor_version_info")
                                )
                                record["http_status"] = 200
                        except (ProbeError, OSError) as error:
                            record["reason"] = str(error)
        return records

    def http(self, target: str, port: int, path: str) -> str:
        for _ in range(30):
            try:
                return execute(
                    self.observer,
                    "wget",
                    "-qO-",
                    f"http://{target}:{port}{path}",
                )
            except ProbeError as error:
                last_error = error
            time.sleep(1)
        raise ProbeError(f"health request failed: {last_error}")

    @contextmanager
    def service(
        self,
        name: str,
        *,
        secret_files: bool = False,
        extra: tuple[str, ...] = (),
        flags: tuple[str, ...] = (),
    ) -> Iterator[str]:
        definition = configuration()["images"][name]
        port, health = definition[4:]
        options = [
            f"--platform=linux/{self.architecture}",
            f"--network-alias={name}",
            f"--mount=type=bind,src={self.state},dst=/probe,readonly",
            f"--entrypoint={definition[3]}",
        ]
        arguments = configuration()["arguments"].get(name, "").split()
        if name == "gatus":
            options += [
                "--env=GATUS_CONFIG_PATH=/probe/gatus.yml",
                "--env=PROBE_NAME=gatus_native",
            ]
        else:
            options += [
                f"--health-cmd=wget -q -O /dev/null http://127.0.0.1:{port}{health}"
            ]
        if secret_files:
            options += [
                "--entrypoint=/bin/sh",
                "--tmpfs=/run/private:rw,size=1m,uid=65534,gid=65534,mode=0700,noexec,nosuid,nodev",
            ]
            for variable, value in {
                "EMAIL": "probe-only",
                "TELEGRAM": "1:probe-only",
                "SLACK": "http://localhost:9093/",
                "WEBHOOK": "http://localhost:9093/",
            }.items():
                options += [f"--env=PROBE_{variable}={value}"]
            arguments = ["/probe/alertmanager-entrypoint.sh"]
        with container(
            self.project,
            image_ref(self.pins, name, self.architecture),
            *arguments,
            *flags,
            options=tuple(options) + extra,
        ) as target:
            yield target

    @contextmanager
    def postgres(self) -> Iterator[str]:
        with container(
            self.project,
            self.pins["postgres_image"],
            "postgres",
            "-c",
            "shared_buffers=32MB",
            options=(
                f"--platform=linux/{self.architecture}",
                "--user=999:999",
                "--tmpfs=/var/run/postgresql:rw,size=8m,uid=999,gid=999,mode=3775",
                "--tmpfs=/tmp:rw,size=192m,uid=999,gid=999",
                "--env=PGDATA=/tmp/data",
                "--env=POSTGRES_HOST_AUTH_METHOD=trust",
                "--env=POSTGRES_DB=probe",
                "--env=PGDATABASE=probe",
                "--env=PGUSER=postgres",
                "--env=PGHOST=/var/run/postgresql",
                "--health-cmd=pg_isready -h 127.0.0.1 -U postgres -d probe",
            ),
        ) as target:
            for _ in range(40):
                try:
                    sql(target, "select 1;")
                    break
                except ProbeError as error:
                    last_error = error
                time.sleep(1)
            else:
                raise ProbeError(f"isolated Postgres unavailable: {last_error}")
            yield target

    def runtime(self) -> dict[str, Any]:
        measured = {}
        for name, definition in configuration()["images"].items():
            try:
                with self.service(name) as target:
                    body = self.http(target, definition[4], definition[5])
                    try:
                        paths = execute(
                            target,
                            "/bin/sh",
                            "-c",
                            "command -v sh; command -v wget",
                        ).splitlines()
                    except ProbeError:
                        paths = []
                    tools = dict.fromkeys(("sh", "wget"))
                    tools.update((Path(item).name, item) for item in paths)
                    measured[name] = {
                        "health_status": 200,
                        "tools": tools,
                        "binary": definition[3],
                        "response_sha256": hashlib.sha256(body.encode()).hexdigest(),
                    }
            except (ProbeError, OSError, subprocess.TimeoutExpired) as error:
                measured[name] = {"health_status": None, "reason": str(error)}
            print(f"runtime {self.architecture} {name}: {measured[name]}", flush=True)
        return measured

    def grants(self) -> dict[str, Any]:
        with self.postgres() as database:
            sql(
                database,
                """create role monitoring login nosuperuser nocreatedb nocreaterole
                noreplication nobypassrls; grant pg_monitor to monitoring;""",
            )
            role = sql(
                database,
                """select rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
                rolreplication, rolbypassrls, (select string_agg(r.rolname, ',')
                from pg_auth_members m join pg_roles r on r.oid=m.roleid
                where m.member=p.oid) from pg_roles p where rolname='monitoring';""",
            )
            sql(database, "select 'probe_sensitive_sql_marker';")
            with self.service(
                "postgres_exporter",
                extra=(
                    f"--env=DATA_SOURCE_NAME=postgresql://monitoring@{database}:5432/probe?sslmode=disable",
                ),
            ) as target:
                body = self.http(target, 9187, "/metrics")
                forbidden = re.search(
                    r"query=|queryid=|pg_stat_statements|probe_sensitive_sql_marker",
                    body,
                )
                samples = [
                    line
                    for line in body.splitlines()
                    if line.startswith(
                        (
                            "pg_up ",
                            "pg_exporter_last_scrape_error ",
                            "pg_stat_database_",
                            "pg_database_size_bytes",
                        )
                    )
                ]
                return {
                    "role": role,
                    "samples": samples,
                    "query_text_found": forbidden is not None,
                    "custom_queries": False,
                }

    def file_secrets(self) -> dict[str, Any]:
        with self.service("alertmanager", secret_files=True) as target:
            self.http(target, 9093, "/-/healthy")
            metadata = execute(
                target,
                "/bin/sh",
                "-c",
                'test "$(cat /proc/1/comm)" = alertmanager && '
                'stat -c "%a %n" /run/private /run/private/*',
            ).splitlines()
            return {
                "metadata": metadata,
                "settings": re.findall(
                    r"\b(\w+_file):", configuration()["files"]["alertmanager.yml"]
                ),
                "stock_pid1": True,
            }

    def native(self) -> dict[str, Any]:
        with self.profile() as running:
            victoria = running["victoria_metrics"]
            self.http(running["vmalert"], 8880, "/health")
            for _ in range(50):
                result = json.loads(
                    self.http(victoria, 8428, "/api/v1/query?query=up")
                )["data"]["result"]
                up = any(
                    item["metric"].get("job") == "gatus_probe"
                    and item["value"][1] == "1"
                    for item in result
                )
                if up:
                    break
                time.sleep(1)
            names = self.http(running["gatus"], 8080, "/api/v1/endpoints/statuses")
            return {
                "up": result,
                "gatus_name_observed": "gatus_native" in names,
                "alert": "up{job='gatus_probe'} == 0",
            }


def sql(target: str, statement: str) -> str:
    arguments = ("exec", "-i", target, "psql", "-XAt", "-v", "ON_ERROR_STOP=1")
    return docker(*arguments, input_text=statement).strip()


def serialize(pins: dict[str, Any]) -> str:
    command = ["pnpm", "exec", "prettier", "--parser", "json"]
    payload = json.dumps(pins, sort_keys=True).encode()
    return subprocess.check_output(command, input=payload, cwd=ROOT).decode()


def render(pins: dict[str, Any]) -> str:
    return (
        "# Wave 0 exporter and restore evidence\n\n"
        "Generated by `probe.py`. Unknown measurements are null.\n\n"
        "Resolved manifests alone do not establish support.\n\n"
        "Boundary notes for issue 36: B8 release provenance, B9 Docker output, "
        "B10 host timer with Docker group host authority. "
        "Containers receive no socket. No production changes.\n\n"
        f"```json\n{serialize(pins)}```\n"
    )


def source_hashes() -> dict[str, str]:
    paths = [HERE / name for name in ("probe.py", "probe.yml", "host_metrics.py")]
    hashes = {
        str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in paths
    }
    compose = yaml.safe_load((ROOT / "stack/compose.yml").read_text())
    hashes["stack/compose.yml#services.postgres.image"] = hashlib.sha256(
        compose["services"]["postgres"]["image"].encode()
    ).hexdigest()
    return hashes


def digest(value: str) -> bool:
    return re.fullmatch(r"sha256:[a-f0-9]{64}", value) is not None


def demand(field: str, *conditions: object) -> None:
    if not all(conditions):
        raise ProbeError(f"{field}: missing or invalid measured evidence")


def validate_measurement(section: str, value: object) -> None:
    demand(section, isinstance(value, dict))
    if section == "age":
        demand(
            section,
            digest(value["checksum"]),
            value["url"].startswith(
                "https://github.com/FiloSottile/age/releases/download/v1.3.2/"
            ),
        )
    elif section == "runtime":
        tools = value["tools"]
        expected = {"sh": "/bin/sh", "wget": tools["wget"]}
        if value["binary"] == "/gatus":
            expected = dict.fromkeys(("sh", "wget"))
        demand(
            section,
            value["health_status"] == 200,
            tools == expected,
            value["binary"] == "/gatus"
            or tools["wget"] in {"/bin/wget", "/usr/bin/wget"},
        )
    elif section == "restore":
        hashes, versions = value["hashes"], value["versions"]
        demand(section, len(versions) == 4)
        demand(
            section,
            len(hashes) == 3,
            all(re.fullmatch(r"[a-f0-9]{64}", h) for h in hashes),
            hashes[0] == hashes[2] != hashes[1],
            value["isolated_servers"] is True,
            value["source_result"] == value["restored_result"] != "",
            {"/usr/local/bin/" + name for name in ("pg_dump", "pg_restore", "psql")}
            <= set(value["libraries"]),
            all(" 18." in v for v in versions[:3]),
            versions[2].startswith("psql "),
            versions[3].removeprefix("v") == "1.3.2",
        )
    elif section == "memory":
        demand(
            section,
            value["warmup_seconds"] == 60,
            value["duration_seconds"] >= 120,
            value["interval_seconds"] == 5,
            len(value["samples"]) == 24,
        )
        for index, sample in enumerate(value["samples"]):
            total, working = sample["total_bytes"], sample["working_set_bytes"]
            demand(
                section,
                type(total) is int,
                type(working) is int,
                total >= working > 0,
                abs(sample["offset_seconds"] - index * 5) < 2,
            )
    elif section == "cadvisor":
        records = value["records"]
        expected = set(
            itertools.product(
                ARCHITECTURES, ("raw", "docker_only"), LAYOUTS, ("host", "fixture")
            )
        )
        demand(
            section,
            {(r["architecture"], r["mode"], r["layout"], r["source"]) for r in records}
            == expected,
            len(records) == 16,
            {k: value[k] for k in ("mode", "flags", "mounts")}
            == collection_selection(records),
        )
        for r in records:
            pattern = re.escape(r["layout"]).replace(r"\{id\}", "[a-f0-9]{64}")
            measured = r.get("http_status") == 200 and isinstance(r.get("scrape"), str)
            demand(
                section,
                re.fullmatch(pattern, r["sentinel"]),
                measured or r.get("reason"),
            )


def check(pins: dict[str, Any]) -> None:
    definitions = configuration()["images"]
    demand("exact seven images", set(pins["images"]) == set(definitions))
    current = source_hashes()
    recorded = pins["source_hashes"]
    stale = sorted(
        name
        for name in current.keys() | recorded.keys()
        if current.get(name) != recorded.get(name)
    )
    if stale:
        raise ProbeError(
            f"stale inputs: {', '.join(stale)}; re-record on a quiet machine with "
            "uv run python stack/monitoring/probe.py"
        )
    demand("probe failures", not pins["failures"])
    compose = yaml.safe_load((ROOT / "stack/compose.yml").read_text())
    postgres = compose["services"]["postgres"]["image"]
    demand("postgres pin", pins["postgres_image"] == postgres)
    check_round_trips(pins["restore"])
    for name, fields in definitions.items():
        image = pins["images"][name]
        demand(
            name,
            image["candidate"] == f"{fields[0]}:{fields[1]}",
            image["release"]["tag_name"] == fields[1],
            image["binary"] == fields[3],
            all(image["release"][k] for k in ("html_url", "published_at")),
            set(image["platforms"]) == set(ARCHITECTURES),
            all(map(digest, [image["index"], *image["platforms"].values()])),
        )
        for arch in ARCHITECTURES:
            runtime = pins["runtime"][arch][name]
            demand(name, runtime["binary"] == fields[3])
            validate_measurement("runtime", runtime)
    for arch in ARCHITECTURES:
        demand(
            arch,
            pins["restore"][arch]["postgres_image"] == postgres,
            pins["age"][arch]["url"].endswith(f"/age-v1.3.2-linux-{arch}.tar.gz"),
        )
        for section in ("age", "restore"):
            validate_measurement(section, pins[section][arch])
    native = pins["worker_architecture"]
    grants, secrets, uptime = (
        pins[k][native] for k in ("grants", "file_secrets", "native")
    )
    demand(
        "pg_monitor",
        grants["role"] == "t|f|f|f|f|f|pg_monitor",
        grants["query_text_found"] is False,
        grants["custom_queries"] is False,
        {"pg_up 1", "pg_exporter_last_scrape_error 0"} <= set(grants["samples"]),
        any(s.startswith("pg_stat_database_") for s in grants["samples"]),
    )
    demand(
        "file secrets",
        secrets["stock_pid1"] is True,
        secrets["metadata"]
        == ["700 /run/private"]
        + ["600 /run/private/" + n for n in ("email", "slack", "telegram", "webhook")],
    )
    demand(
        "native substitutions and Gatus exemption",
        uptime["gatus_name_observed"] is True,
        any(
            i["metric"].get("job") == "gatus_probe" and i["value"][1] == "1"
            for i in uptime["up"]
        ),
        uptime["alert"] == "up{job='gatus_probe'} == 0",
    )
    validate_measurement("cadvisor", pins["cadvisor"])
    memory = pins["memory"][native]
    selected = set(definitions) - (
        {"cadvisor"} if pins["cadvisor"]["mode"] == "restarts_only" else set()
    )
    demand(
        "memory profile", set(memory["services"]) == set(memory["profile"]) == selected
    )
    for result in memory["services"].values():
        validate_measurement("memory", result)
    inventory = pins["inventory"][native]
    demand(
        "real host inventory",
        isinstance(inventory, str),
        "metrics_book_container_start_time_seconds" in inventory,
        "metrics_book_host_inventory_timestamp_seconds" in inventory,
    )


def run_probe() -> dict[str, Any]:
    state = ROOT / ".metrics_book/state/monitoring" / uuid.uuid4().hex
    state.mkdir(parents=True)
    for name, value in configuration()["files"].items():
        write_config(state, name, value)
    compose = yaml.safe_load((ROOT / "stack/compose.yml").read_text())
    native = docker("info", "--format", "{{.Architecture}}").strip()
    native = native.replace("aarch64", "arm64").replace("x86_64", "amd64")
    pins: dict[str, Any] = {
        "images": {},
        "failures": [],
        "source_hashes": source_hashes(),
        "postgres_image": compose["services"]["postgres"]["image"],
        "worker_architecture": native,
        "measured_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "memory_note": "Early idle estimate, not final 350-450 MB validation.",
    }
    for name, fields in configuration()["images"].items():
        try:
            candidate = f"{fields[0]}:{fields[1]}"
            url = f"https://api.github.com/repos/{fields[2]}/releases/tags/{fields[1]}"
            release = json.loads(fetch(url))
            pins["images"][name] = {
                "candidate": candidate,
                "binary": fields[3],
                **resolve(candidate),
                "release": {
                    key: release[key]
                    for key in ("html_url", "tag_name", "published_at")
                },
            }
        except (OSError, ValueError, KeyError, ProbeError) as error:
            pins["failures"].append(f"{name}: {error}")
    pins["age"] = age_tools(state)
    phases = "runtime grants file_secrets native cgroups memory restore inventory"
    for phase in phases.split():
        pins[phase] = {}
        for architecture in (
            ARCHITECTURES if phase in {"runtime", "cgroups", "restore"} else (native,)
        ):
            started = time.monotonic()
            try:
                with worker(pins, state, architecture) as profile:
                    pins[phase][architecture] = getattr(profile, phase)()
            except (
                OSError,
                ValueError,
                KeyError,
                ProbeError,
                subprocess.TimeoutExpired,
            ) as error:
                pins[phase][architecture] = {"passed": False, "reason": str(error)}
                pins["failures"].append(f"{phase} {architecture}: {error}")
            print(
                f"{phase} {architecture}: {time.monotonic() - started:.2f}s", flush=True
            )
        if phase == "cgroups":
            records = [
                record
                for values in pins[phase].values()
                if isinstance(values, list)
                for record in values
            ]
            pins["cadvisor"] = {**collection_selection(records), "records": records}
    return pins


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=HERE / "exporter-evidence.md")
    parser.add_argument("--pins", type=Path, default=HERE / "pins.json")
    parser.add_argument("--check", action="store_true")
    arguments = parser.parse_args()
    try:
        pins = (
            json.loads(arguments.pins.read_text()) if arguments.check else run_probe()
        )
        if arguments.check:
            if arguments.output.read_text() != render(pins):
                raise ProbeError("evidence differs from pins.json")
        else:
            arguments.pins.write_text(serialize(pins))
            arguments.output.write_text(render(pins))
        check(pins)
    except (OSError, ValueError, KeyError, TypeError, ProbeError) as error:
        print(error)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
