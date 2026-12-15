"""The worker holds the process that reads a build: what it says is checked, and
it ends at the deadline whatever the host does. No test reaches the network."""

import json
import os
import socket
import sys
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import suppress
from datetime import date
from pathlib import Path

import pytest
from map_tiles_support import LISBON, OCEAN, Served, build_of, tiles_of

from metrics_book_runner.map_tiles import areas, child, fetch
from metrics_book_runner.refusals import StepRefusal

TODAY = date(2026, 12, 15)
DAY = "20261214"
RANGES = areas.tile_ranges(areas.areas_of((LISBON,)))
FIRST = RANGES[0][0]


def read(
    monkeypatch: pytest.MonkeyPatch,
    command: tuple[str, ...],
    ranges: list[tuple[int, int]] = RANGES,
    seconds: float = 30,
) -> tuple[dict[int, bytes], list[dict[str, object]]]:
    monkeypatch.setattr(fetch, "COMMAND", command)
    with fetch.reading(TODAY, ranges, time.monotonic() + seconds) as reader:
        assert reader.build() == DAY
        found = {
            tile_id: data
            for tile_ids, data in reader.tiles(reader.totals())
            for tile_id in tile_ids
        }
        return found, reader.names()


def refusal_of(call: Callable[[], object]) -> StepRefusal:
    with pytest.raises(StepRefusal) as caught:
        call()
    return caught.value


def speaking(tmp_path: Path, body: str) -> tuple[str, ...]:
    """A child that says what the test writes, with the real message format."""
    script = tmp_path / "said.py"
    script.write_text(
        "import os, sys, time\n"
        "from metrics_book_runner.map_tiles.child import *\n"
        "out = sys.stdout.buffer\n"
        f"FIRST, GZIP = {FIRST}, {OCEAN!r}\n"
        "def build(day='" + DAY + "'):\n"
        "    sys.stdin.buffer.readline()\n"
        "    send_json(out, BUILD, {'build': day}); sys.stdin.buffer.readline()\n"
        "def totals(tiles=1, size=None):\n"
        "    size = size or tiles * len(GZIP)\n"
        "    send_json(out, TOTALS, {'tiles': tiles, 'bytes': size,"
        " 'largest': len(GZIP), 'download': len(GZIP)})\n"
        "    sys.stdin.buffer.readline()\n"
        "def tile(first=FIRST, count=1, data=GZIP):\n"
        "    send(out, TILE, TILE_HEAD.pack(first, count), data)\n" + body
    )
    return (sys.executable, "-I", str(script))


GOOD = "build(); totals(); tile(); "


def test_a_child_reads_the_build_and_the_worker_checks_it(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    served = Served(tmp_path, build_of(tiles_of()), DAY)
    tiles, names = read(monkeypatch, served.command)
    assert tiles == tiles_of()
    assert [row["name"] for row in names] == ["Alfama"]


def test_no_tile_is_read_before_the_worker_agrees_to_the_totals(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    served = Served(tmp_path, build_of(tiles_of()), DAY)
    monkeypatch.setattr(fetch, "COMMAND", served.command)
    with fetch.reading(TODAY, RANGES, time.monotonic() + 30) as reader:
        reader.build()
        assert served.asked() == 1, "the header alone"
        reader.totals()
        directories = served.asked()
        time.sleep(0.2)
        assert served.asked() == directories


def test_the_child_is_given_no_secret(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql://jobs_rw:hidden@db/app")
    monkeypatch.setenv("AUTH_SECRET", "hidden")
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.example.com")
    told = tmp_path / "environment"
    script = (
        f"import json; open({str(told)!r}, 'w').write(json.dumps(dict(os.environ)))"
    )
    read(
        monkeypatch,
        speaking(tmp_path, f"{script}\n{GOOD}send_json(out, NAMES, [])"),
    )
    given = json.loads(told.read_text())
    # The platform adds its own two; launch passes PATH.
    assert given.keys() - {"LC_CTYPE", "__CF_USER_TEXT_ENCODING"} == {"PATH"}
    assert given["PATH"] == os.defpath


@pytest.fixture
def dripping() -> Iterator[int]:
    """A host that sends one byte of its headers at a time, without end."""
    server = socket.create_server(("127.0.0.1", 0))
    stopped = threading.Event()

    def serve() -> None:
        with suppress(OSError):
            connection, _ = server.accept()
            with connection:
                connection.sendall(b"HTTP/1.1 206 Partial Content\r\nX-Slow: ")
                while not stopped.wait(0.05):
                    connection.sendall(b"a")

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    yield server.getsockname()[1]
    stopped.set()
    server.close()


def test_headers_sent_a_byte_at_a_time_end_at_the_deadline(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, dripping: int
) -> None:
    script = tmp_path / "slow.py"
    script.write_text(
        "from metrics_book_runner.map_tiles import archive, child\n"
        f"archive.ORIGIN = 'http://127.0.0.1:{dripping}'\n"
        "child.main()\n"
    )
    start = time.monotonic()
    refusal = refusal_of(
        lambda: read(monkeypatch, (sys.executable, "-I", str(script)), seconds=3)
    )
    assert refusal.code == "map_tiles.fetch_refused"
    assert "deadline" in str(refusal)
    assert time.monotonic() - start < 8


def test_the_deadline_and_a_stop_kill_the_child_and_what_it_started(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    pids = tmp_path / "pids"
    command = speaking(
        tmp_path,
        "import subprocess\n"
        "other = subprocess.Popen(['/bin/sleep', '60'])\n"
        f"open({str(pids)!r}, 'w').write(f'{{os.getpid()}} {{other.pid}}')\n"
        "build(); time.sleep(60)",
    )

    def gone() -> bool:
        for pid in map(int, pids.read_text().split()):
            with suppress(ProcessLookupError):
                os.kill(pid, 0)
                return False
        return True

    def wait_gone() -> None:
        for _ in range(100):
            if gone():
                return
            time.sleep(0.05)
        raise AssertionError("a process of the child outlived it")

    refusal = refusal_of(lambda: read(monkeypatch, command, seconds=3))
    assert "deadline" in str(refusal)
    wait_gone()
    with (
        pytest.raises(KeyboardInterrupt),
        fetch.reading(TODAY, RANGES, time.monotonic() + 30) as reader,
    ):
        reader.build()
        raise KeyboardInterrupt
    wait_gone()


@pytest.mark.parametrize(
    "said",
    [
        "pass",
        "build(); sys.exit(3)",
        "build(); os.kill(os.getpid(), 9)",
        "build(); totals(); tile(); out.flush(); os._exit(0)",
        "build('20261215')",
        "build('../secret')",
        "sys.stdin.readline(); send(out, BUILD, b'x' * 65)",
        "sys.stdin.readline(); send(out, BUILD, b'{')",
        "sys.stdin.readline(); send(out, BUILD, b'[' * 60)",
        "sys.stdin.readline(); send(out, b'Z', b'{}')",
        "sys.stdin.readline(); send_json(out, NAMES, [])",
        "build(); totals(0)",
        "build(); totals(10**7)",
        "build(); totals(size=2**63)",
        "build(); send_json(out, TOTALS, {'tiles': True})",
        "build(); totals(); tile(FIRST - 1)",
        "build(); totals(); tile(2**63)",
        "build(); totals(); tile(count=0)",
        "build(); totals(); tile(count=2)",
        "build(); totals(); tile(data=b'<html>')",
        "build(); totals(); tile(data=b'')",
        "build(); totals(size=1); tile()",
        "build(); totals(size=10**6); tile(); send_json(out, NAMES, [])",
        "build(); totals(2); tile(); tile(); send_json(out, NAMES, [])",
        "build(); totals(); out.write(HEAD.pack(TILE, 2**32 - 1)); out.flush();"
        " time.sleep(60)",
        GOOD + "tile(FIRST + 1); send_json(out, NAMES, [])",
        GOOD + "send_json(out, NAMES, []); send_json(out, NAMES, [])",
        GOOD + "send_json(out, NAMES, []); out.flush(); sys.exit(1)",
        GOOD + "send_json(out, NAMES, {})",
        GOOD + "send(out, NAMES, b'[' * 100_000)",
        GOOD + "send_json(out, NAMES, [{'name': 'a', 'lon': 0, 'lat': 0}])",
        *(
            GOOD + f"send_json(out, NAMES, [dict({{'name': 'a', 'lon': 0, 'lat': 0,"
            f" 'rank': 1}}, **{bad})])"
            for bad in (
                "{'name': 'a\\x07'}",
                "{'name': 'x' * 81}",
                "{'name': 5}",
                "{'lon': 180.5}",
                "{'lat': float('nan')}",
                "{'lat': True}",
                "{'rank': 3}",
            )
        ),
        GOOD + "send_json(out, NAMES, [{'name': 'a', 'lon': 0, 'lat': 0,"
        " 'rank': 1}] * 3001)",
        "build(); send_json(out, REFUSED, {'code': 'other', 'value': 1, 'rule': 'a'})",
        "build(); send_json(out, REFUSED, {'code': 'map_tiles.fetch_refused',"
        " 'value': None, 'rule': 'a\\nb'})",
        "build(); send_json(out, REFUSED, {'code': 'map_tiles.fetch_refused',"
        " 'value': 'x' * 300, 'rule': 'a'})",
    ],
)
def test_a_child_that_dies_or_breaks_the_protocol_is_a_refusal(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, said: str
) -> None:
    refusal = refusal_of(lambda: read(monkeypatch, speaking(tmp_path, said)))
    assert refusal.code == "map_tiles.archive_invalid"
    assert "reader" in refusal.refused.rule


def test_the_childs_own_refusal_keeps_its_code_and_an_error_only_its_name(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    served = Served(tmp_path, build_of(tiles_of()), DAY)
    served.change("cut-off")
    refusal = refusal_of(lambda: read(monkeypatch, served.command))
    assert refusal.code == "map_tiles.fetch_refused"
    script = tmp_path / "crash.py"
    script.write_text(
        "from metrics_book_runner.map_tiles import archive, child\n"
        "def open_client():\n"
        "    raise MemoryError('what the host sent')\n"
        "archive.open_client = open_client\n"
        "child.main()\n"
    )
    refusal = refusal_of(lambda: read(monkeypatch, (sys.executable, "-I", str(script))))
    assert refusal.code == "map_tiles.archive_invalid"
    assert refusal.refused.value == "MemoryError"
    assert "what the host sent" not in str(refusal)


def test_the_child_limits_its_address_space(monkeypatch: pytest.MonkeyPatch) -> None:
    limits: list[tuple[int, tuple[int, int]]] = []
    hard = child.resource.RLIM_INFINITY
    monkeypatch.setattr(child.platform, "system", lambda: "Linux")
    monkeypatch.setattr(child.resource, "getrlimit", lambda kind: (hard, hard))
    monkeypatch.setattr(
        child.resource, "setrlimit", lambda kind, limit: limits.append((kind, limit))
    )
    child.limit_memory()
    hard = 1024**3
    child.limit_memory()
    space = child.resource.RLIMIT_AS
    assert limits == [(space, (2 * 1024**3,) * 2), (space, (1024**3,) * 2)]
