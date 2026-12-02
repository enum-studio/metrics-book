"""Exercise the installed render path under the jobs image's real uid boundary."""

import json
import subprocess
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from pathlib import Path
from uuid import uuid4

import pytest
from docker_test_support import record_resource
from runner_support import REPOSITORY
from testkit.host import gateway_address
from testkit.postgres import container_name
from uid_boundary_security_test import WORKER_OPTIONS, uid_image

__all__ = ["uid_image"]
SHARED_VECTORS = {
    "identity",
    "network",
    "service_worker",
    "redirect",
    "superseded",
    "diagnostic",
    "host_diagnostic",
    "methods",
    "post",
    "other_methods",
    "fail_closed",
}


@contextmanager
def marts_volume(container: str) -> Iterator[str]:
    """A named marts store, as production mounts one. Startup takes control of
    the marts root with chown and access lists, which a tmpfs here refuses."""
    volume = container + "-marts"
    record_resource("volume", volume)
    subprocess.run(
        ["docker", "volume", "create", volume], check=True, capture_output=True
    )
    try:
        yield volume
    except BaseException as failure:
        try:
            remove_render_container(container)
        # The test's own failure is the one to report; a cleanup error, a missing
        # docker binary or a second Ctrl-C rides along as a note.
        except BaseException as cleanup_error:
            failure.add_note(f"Render cleanup failed: {cleanup_error!r}")
        raise
    else:
        remove_render_container(container)


def remove_render_container(name: str) -> None:
    # --rm may already have removed the container before teardown.
    try:
        subprocess.run(
            ["docker", "rm", "--force", name],
            check=False,
            capture_output=True,
            timeout=30,
        )
    finally:
        subprocess.run(
            ["docker", "volume", "rm", "--force", name + "-marts"],
            check=True,
            capture_output=True,
            timeout=30,
        )


@pytest.fixture(scope="module")
def render_containers() -> Iterator[dict[str, str]]:
    containers: dict[str, str] = {}
    try:
        yield containers
    finally:
        with ExitStack() as cleanup:
            for name in containers.values():
                cleanup.callback(remove_render_container, name)


SOURCE = REPOSITORY / "stack/runner/src/metrics_book_runner/jobs/report_previews.py"


@pytest.mark.parametrize("failed", [False, True])
def test_render_cleanup_distinguishes_a_handled_exception(
    uid_image: str, failed: bool
) -> None:
    name = container_name() + "-cleanup-" + uuid4().hex[:8]
    holder = name + "-holder"
    record_resource("container", holder)
    with ExitStack() as cleanup:
        cleanup.callback(remove_render_container, name)
        cleanup.callback(
            subprocess.run,
            ["docker", "rm", "--force", holder],
            check=False,
            capture_output=True,
        )
        try:
            raise ValueError("unrelated handled exception")
        except ValueError:
            with (
                pytest.raises(
                    KeyboardInterrupt if failed else subprocess.CalledProcessError
                ) as caught,
                marts_volume(name) as volume,
            ):
                subprocess.run(
                    [
                        "docker",
                        "run",
                        "--detach",
                        "--name=" + holder,
                        "--network=none",
                        "--ulimit=core=1",
                        "--pids-limit=512",
                        "--init",
                        f"--volume={volume}:/data/marts",
                        "--entrypoint=/app/.venv/bin/python3",
                        uid_image,
                        "-c",
                        "import time; time.sleep(900)",
                    ],
                    check=True,
                    capture_output=True,
                )
                if failed:
                    raise KeyboardInterrupt("render failed") from None
            if failed:
                assert "Render cleanup failed:" in caught.value.__notes__[0]


def test_failed_shared_render_start_is_not_reused(uid_image: str) -> None:
    containers: dict[str, str] = {}
    with pytest.raises(subprocess.CalledProcessError) as caught:
        test_render_child_in_hardened_image(
            uid_image + " invalid", "identity", containers
        )
    command = caught.value.cmd
    assert "run" in command
    name = next(
        arg.removeprefix("--name=") for arg in command if arg.startswith("--name=")
    )
    try:
        assert "shared" not in containers
    finally:
        remove_render_container(name)


def test_interrupted_render_removes_its_container_and_volume(uid_image: str) -> None:
    name = container_name() + "-interrupted-preview-" + uuid4().hex[:8]
    record_resource("container", name)
    with pytest.raises(KeyboardInterrupt), marts_volume(name) as volume:
        subprocess.run(
            [
                "docker",
                "run",
                "--detach",
                "--name=" + name,
                *WORKER_OPTIONS,
                "--ulimit=core=1",
                "--pids-limit=512",
                "--init",
                "--network=none",
                "--memory=128m",
                "--cpus=1",
                f"--volume={volume}:/data/marts",
                "--entrypoint=/app/.venv/bin/python3",
                uid_image,
                "-c",
                "import time; time.sleep(60)",
            ],
            check=True,
            capture_output=True,
        )
        raise KeyboardInterrupt
    for kind, resource in (("container", name), ("volume", name + "-marts")):
        result = subprocess.run(
            ["docker", kind, "inspect", resource], check=False, capture_output=True
        )
        assert result.returncode != 0


@pytest.mark.xdist_group("render_vectors")
@pytest.mark.parametrize(
    "vector",
    [
        "identity",
        "cleanup_permissions",
        "network",
        "service_worker",
        "redirect",
        "superseded",
        "diagnostic",
        "child_diagnostic",
        "host_diagnostic",
        "oversized_host_diagnostic",
        "checksum",
        "post_shot",
        "png_parent",
        "methods",
        "post",
        "other_methods",
        "fail_closed",
        "lifecycle",
        "deadline",
        "stdin_deadline",
        "stdout_cap",
        "batch_truncated_header",
        "batch_truncated_payload",
        "batch_extra_frame",
        "batch_ack_stall",
        "batch_malformed_after_first",
    ],
)
def test_render_child_in_hardened_image(
    uid_image: str, vector: str, render_containers: dict[str, str]
) -> None:
    folder = (
        REPOSITORY
        / ".metrics_book/state/i-6diz/remediation/image-tests"
        / container_name()
        / uuid4().hex
    )
    folder.mkdir(parents=True)
    probe = Path(__file__).with_name("preview_image_probe.py")
    injection = Path(__file__).with_name("preview_compromise_probe.txt").read_text()
    shared = vector in SHARED_VECTORS
    payload = injection.replace(
        "PROBE_VECTOR",
        'Path("/tmp/probe-vector").read_text()' if shared else repr(vector),
    )
    if vector in {"deadline", "stdin_deadline", "stdout_cap"}:
        # Arm the hostile payload before renderer imports consume its one-second
        # deadline. The real parent still starts, bounds and kills the child.
        source = payload + "\n" + SOURCE.read_text()
    else:
        source = SOURCE.read_text().replace(
            'if __name__ == "__main__":', payload + '\nif __name__ == "__main__":'
        )
    (folder / "report_previews.py").write_text(source)
    policy = (
        (REPOSITORY / "apps/api/src/spa/report-frame.ts")
        .read_text()
        .split('export const REPORT_FRAME_POLICY =\n  "', 1)[1]
        .split('";', 1)[0]
    )
    (folder / "policy.json").write_text(json.dumps(policy))
    name = (
        container_name()
        + "-preview-"
        + vector.replace("_", "-")
        + "-"
        + uuid4().hex[:8]
    )
    command = [
        "docker",
        "run",
        "--rm",
        "--name=" + name,
        *WORKER_OPTIONS,
        "--ulimit=core=1",
        "--read-only",
        "--tmpfs=/tmp:size=512m,mode=1777",
        "--memory=2560m",
        "--cpus=2",
        "--pids-limit=2048",
        "--network=bridge",
        "--dns=127.0.0.1",
        f"--volume={name}-marts:/data/marts",
        "--tmpfs=/data/build:uid=1000,gid=1000,mode=2775",
        "--tmpfs=/data/backups:uid=1001,gid=1000,mode=0700",
        f"--volume={probe}:/probe.py:ro",
        f"--volume={folder}/policy.json:/policy.json:ro",
        f"--volume={folder}/report_previews.py:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/report_previews.py:ro",
        "--env=SOURCES__SHOP__API_KEY=synthetic-step-credential",
        "--entrypoint=/app/.venv/bin/python3",
        uid_image,
        "-I",
        "-m",
        "metrics_book_runner.identity",
        "/app/.venv/bin/python3",
        "-I",
        "/probe.py",
        vector,
    ]
    if shared:
        if "shared" not in render_containers:
            record_resource("container", name)
            record_resource("volume", name + "-marts")
            subprocess.run(
                ["docker", "volume", "create", name + "-marts"],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                [
                    *command[:2],
                    "--detach",
                    *command[2 : command.index(uid_image) + 1],
                    "-c",
                    "import time; time.sleep(900)",
                ],
                check=True,
                capture_output=True,
            )
            render_containers["shared"] = name
        command = [
            "docker",
            "exec",
            render_containers["shared"],
            "/app/.venv/bin/python3",
            "-I",
            "-m",
            "metrics_book_runner.identity",
            "/app/.venv/bin/python3",
            "-I",
            "/probe.py",
            vector,
        ]
        result = subprocess.run(command, capture_output=True, text=True, check=False)
    else:
        with marts_volume(name):
            result = subprocess.run(
                command, capture_output=True, text=True, check=False
            )
    (folder / "result.log").write_text(result.stdout + result.stderr)
    assert result.returncode == 0, result.stdout + result.stderr
    results = [
        json.loads(line) for line in result.stdout.splitlines() if line.startswith("{")
    ]
    assert any(row["passed"] and row["vector"] == vector for row in results), results


def test_real_report_preview_containment_and_unchanged_pixels(
    uid_image: str,
    preview_stack: dict[str, object],
) -> None:
    import io

    from PIL import Image, ImageChops

    from metrics_book.remote.key_material import SigningKey
    from metrics_book_runner.jobs.report_previews import token_for

    origin = str(preview_stack["origin"])
    key = preview_stack["key"]
    assert isinstance(key, SigningKey)
    token = token_for(origin, origin, key, "viewer")
    report_path = "fixtures/ecommerce/site/funnel.html"
    report = Path(str(preview_stack["project"])) / "semantic/apps" / report_path
    original = report.read_text()
    folder = (
        REPOSITORY
        / ".metrics_book/state/i-6diz/remediation/real-report"
        / container_name()
        / uuid4().hex
    )
    folder.mkdir(parents=True)
    control = SOURCE.read_text()
    for flag in (
        "--proxy-server=http://127.0.0.1:9",
        "--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND",
    ):
        line = '                "' + flag + '",\n'
        control = control.replace(line, "")
    (folder / "before.py").write_text(control)
    attack = """<script>
const originalRaf = requestAnimationFrame; window.requestAnimationFrame = () => 0;
for (const url of ['turn:127.0.0.1:3479?transport=tcp',
 'turn:127.0.0.1:5432?transport=tcp', 'turn:127.0.0.1:8428?transport=tcp',
 'stun:127.0.0.1:3478', 'turn:private-row.report.invalid:3479?transport=tcp']) {
 const pc = new RTCPeerConnection({iceServers:[{urls:url,
  username:btoa('synthetic-row'), credential:'x'}],iceTransportPolicy:'relay'});
 pc.createDataChannel('x'); pc.createOffer().then(o=>pc.setLocalDescription(o));
}
for (const host of ['127.0.0.1', 'private-row.report.invalid']) {
 try { new WebSocket('ws://' + host + ':3479/ws'); } catch (_) {}
 const link = document.createElement('link'); link.rel='preconnect';
 link.href='http://' + host + ':3479/'; document.head.appendChild(link);
}
setTimeout(()=>{window.requestAnimationFrame=originalRaf;
 window.dispatchEvent(new Event('load'));},3000);
</script>"""
    payload = json.dumps(
        {
            # By address, not name. On Linux the name's hosts entry is IPv4
            # only, so a lookup of it asks the container's DNS server, the
            # probe's listener, for an IPv6 address. Playwright's driver makes
            # that lookup for route.fetch in every render, the production one
            # included; the listeners are for the browser's own requests.
            "api": origin.replace("127.0.0.1", gateway_address()),
            "token": token,
            "path": report_path,
        }
    ).encode()
    images = []
    metrics = []
    try:
        for label in ("before", "after", "hostile"):
            if label == "hostile":
                report.write_text(original.replace("</head>", attack + "</head>"))
            name = container_name() + "-report-" + label + "-" + uuid4().hex[:8]
            mounts = [
                f"--volume={Path(__file__).with_name('preview_real_stack_probe.py')}:/probe.py:ro"
            ]
            if label == "before":
                mounts.append(
                    f"--volume={folder}/before.py:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/report_previews.py:ro"
                )
            command = [
                "docker",
                "run",
                "--rm",
                "--interactive",
                "--name=" + name,
                *WORKER_OPTIONS,
                "--ulimit=core=1",
                "--read-only",
                "--tmpfs=/tmp:size=512m,mode=1777",
                "--memory=2560m",
                "--cpus=2",
                "--pids-limit=2048",
                "--network=bridge",
                "--dns=127.0.0.1",
                "--add-host=host.docker.internal:host-gateway",
                f"--volume={name}-marts:/data/marts",
                *mounts,
                "--entrypoint=/app/.venv/bin/python3",
                uid_image,
                "-I",
                "-m",
                "metrics_book_runner.identity",
                "/app/.venv/bin/python3",
                "-I",
                "/probe.py",
            ]
            with marts_volume(name):
                result = subprocess.run(
                    command,
                    input=payload,
                    capture_output=True,
                    check=False,
                    timeout=120,
                )
            (folder / (label + ".png")).write_bytes(result.stdout)
            (folder / (label + ".log")).write_bytes(result.stderr)
            assert result.returncode == 0, result.stderr.decode(errors="replace")
            assert token.encode() not in result.stderr
            with Image.open(io.BytesIO(result.stdout)) as png:
                pixels = png.convert("RGB")
                assert pixels.size == (1280, 800)
                assert any(low != high for low, high in pixels.getextrema())
                images.append(pixels.copy())
            measured = json.loads(result.stderr)
            assert measured["listener_hits"] == 0
            metrics.append({"label": label, **measured})
    finally:
        report.write_text(original)
    assert "--proxy-server=http://127.0.0.1:9" not in control
    assert control != SOURCE.read_text()
    difference = ImageChops.difference(images[0], images[1])
    changed = sum(pixel != (0, 0, 0) for pixel in difference.get_flattened_data())
    (folder / "comparison.json").write_text(
        json.dumps(
            {"changed_pixels": changed, "pixels": 1280 * 800, "renders": metrics},
            indent=2,
        )
    )
    assert changed == 0
