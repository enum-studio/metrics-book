"""Faults in disposable images prove that the Linux probes detect open doors."""

import json
from uuid import uuid4

import testkit
from runner_support import REPOSITORY
from testkit.postgres import container_name

STEP_UID = ("identity.py", 'else ["--reuid=1000",', 'else ["--reuid=1001",')
INHERITANCE = ("identity.py", '        "--inh-caps=-all",\n', "")
AMBIENT = ("identity.py", '        "--ambient-caps=-all",\n', "")
# A lane stop's descendant walk, reaper and survivor limits, 2 s each, raised to 60 s.
PATIENT_LANE_STOP = [
    (
        "descendants.py",
        "descendant_ids(set(), time.monotonic() + 2)",
        "descendant_ids(set(), time.monotonic() + 60)",
    ),
    ("descendants.py", "                timeout=2,\n", "                timeout=60,\n"),
    (
        "descendants.py",
        "    deadline = time.monotonic() + 2\n",
        "    deadline = time.monotonic() + 60\n",
    ),
]
FAULTS = {
    "worker_reads": [
        (
            "artifacts.py",
            "with directory(path.parent.absolute()) as descriptor:\n"
            "        return read_bytes(descriptor, path.name)",
            "return path.read_bytes()",
        )
    ],
    "sops_bytes": [
        (
            "/usr/local/bin/with_secrets.sh",
            'if [ "$(LC_ALL=C',
            'if false && [ "$(LC_ALL=C',
        )
    ],
    "sops_names": [
        (
            "/usr/local/bin/with_secrets.sh",
            '      case "$allowed" in\n        *" $name "*) ;;\n'
            '        *) say "name outside container manifest: $name; ask a person'
            ' to run mb secrets remove $name --container $container"; exit 1 ;;\n'
            "      esac\n",
            "",
        )
    ],
    "step_uid": [STEP_UID],
    "process_controls": [
        STEP_UID,
        INHERITANCE,
        AMBIENT,
        (
            "entry.py",
            "import protect_process",
            "import enable_subreaper as protect_process",
        ),
        (
            "context.py",
            "        enable_subreaper()\n",
            "        __import__('ctypes').CDLL(None).prctl(4, 1, 0, 0, 0)\n"
            "        enable_subreaper()\n",
        ),
    ],
    "maintenance_caps": [INHERITANCE, AMBIENT],
    "kill": [
        (
            "identity.py",
            "--inh-caps=-all,+setuid,+setgid,+kill",
            "--inh-caps=-all,+setuid,+setgid",
        ),
        (
            "identity.py",
            "--ambient-caps=-all,+setuid,+setgid,+kill",
            "--ambient-caps=-all,+setuid,+setgid",
        ),
    ],
    "bounding": [("identity.py", '        "--bounding-set=-all",\n', "")],
    "provider": [
        ("/usr/local/bin/with_secrets.sh", "if [[ -n $credential ]] &&", "if false &&")
    ],
    "shared_directory": [("identity.py", "path.chmod(0o2770)", "path.chmod(0o700)")],
    "umask": [("entry.py", "os.umask(0o002)", "os.umask(0o022)")],
    "generation_unsealed": [
        ("warehouses/duckdb.py", "os.fchmod(parent, GENERATION_MODE)", "pass")
    ],
    "marts_group_writable": [
        ("store_permissions.py", "MARTS_ROOT_MODE = 0o2750", "MARTS_ROOT_MODE = 0o2770")
    ],
    "live_builders_ignored": [
        (
            "warehouses/duckdb.py",
            'alive = sum(process_uid(pid) == 1000 for pid in lane_processes("build"))',
            "alive = 0",
        )
    ],
    "grant_any_inode": [
        ("warehouses/duckdb.py", "or inode(info) != installed.get(name)", "or False")
    ],
    "marker_any_owner": [
        (
            "warehouses/duckdb.py",
            "or info.st_uid != published_owner()\n"
            "            or stat.S_IMODE(info.st_mode) != MARKER_MODE",
            "or stat.S_IMODE(info.st_mode) != MARKER_MODE",
        )
    ],
    "republish_any_owner": [
        (
            "warehouses/publish_copy.py",
            "if republish and info.st_uid != os.geteuid():",
            "if False:",
        )
    ],
    "staging_any_owner": [
        (
            "warehouses/duckdb.py",
            "and entry.stat(follow_symlinks=False).st_uid\n"
            "                    == identity.current_uid()",
            "",
        )
    ],
    "stores": [],
    "backup_owner": [],
    "backup_mode": [],
    "home": [],
    "artifacts": [("artifacts.py", "os.fchmod(child, 0o700)", "pass")],
    "init_umask": [("entry.py", "in (1000, 1001)", "== 1001")],
    "benchmark_private": [
        ("warehouses/diagnostics.py", "(root / name).chmod(0o700)", "pass")
    ],
    # Not open doors: they fix which path a lane stop takes, whatever the load.
    "patient_lane_stop": PATIENT_LANE_STOP,
    "first_lane_stop_unproven": [
        *PATIENT_LANE_STOP,
        (
            "cli.py",
            "            cleanup = stop_other_processes()\n",
            "            cleanup = __import__('metrics_book_runner.descendants')"
            ".descendants.LaneCleanup('build', False, (), 'lane_reaper_failed')\n",
        ),
        # The parked lane's retry waits for the test, which can look in between.
        (
            "cli.py",
            "        alert_lane(lane)\n"
            "        if stop_other_processes(lane=lane).quiescent:\n",
            "        alert_lane(lane)\n"
            "        while not os.path.exists('/control/release_park'):\n"
            "            time.sleep(0.05)\n"
            "        if stop_other_processes(lane=lane).quiescent:\n",
        ),
    ],
}


def fault_image(base: str, name: str) -> str:
    changes = FAULTS[name]
    variant = uuid4().hex
    root = (
        REPOSITORY
        / ".metrics_book/state/i-wtcj/mutations"
        / container_name()
        / name
        / variant
    )
    root.mkdir(parents=True, exist_ok=True)
    script = """\
import importlib.util, json
from pathlib import Path
package = Path(importlib.util.find_spec('metrics_book_runner').origin).parent
for relative, old, new in json.loads(Path('/tmp/changes.json').read_text()):
    path = Path(relative) if relative.startswith('/') else package / relative
    text = path.read_text()
    assert text.count(old) == 1, (relative, old)
    path.write_text(text.replace(old, new))
"""
    (root / "fault.py").write_text(script)
    (root / "changes.json").write_text(json.dumps(changes))
    (root / "Dockerfile").write_text(
        f"FROM {base}\nUSER 0:0\n"
        "COPY fault.py changes.json /tmp/\nRUN python3 -I /tmp/fault.py\n"
        + {
            "stores": "RUN chmod 0755 /data/build /data/marts\n",
            "backup_owner": "RUN chown 1000:1000 /data/backups\n",
            "backup_mode": "RUN chmod 0755 /data/backups\n",
            "home": "ENV HOME=/root\n",
        }.get(name, "")
        + "USER 1000:1000\n"
    )
    return testkit.image((root / "Dockerfile").read_text(), context=root, base=base)
