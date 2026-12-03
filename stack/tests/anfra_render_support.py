import os
import shutil
import signal
import subprocess
from collections.abc import Generator
from contextlib import suppress
from pathlib import Path
from typing import Literal, overload
from uuid import uuid4

import yaml
from apps.cli.tests.cli_support import resource_prefix
from docker_test_support import record_resource

from metrics_book.dev.test_resources import owned_arguments

# A TLS attempt proves Snowflake parsed the key. Waiting for that event avoids
# spending a load-dependent deadline on startup or the driver's offline retries.
QUERY_PROBE = """use strict;
use IO::Socket::INET;
use IO::Select;
my $server = IO::Socket::INET->new(
    LocalAddr => '127.0.0.1', LocalPort => 8443, Listen => 1, ReuseAddr => 1
) or die "probe listener failed";
pipe(my $done, my $notify) or die "probe pipe failed";
my $child = fork();
defined($child) or die "probe fork failed";
if (!$child) {
    close($server); close($done);
    setpgrp(0, 0) or die "probe process group failed";
    system(@ARGV);
    exit($? == -1 ? 127 : ($? & 127 ? 128 + ($? & 127) : $? >> 8));
}
close($notify);
my @ready = IO::Select->new($done, $server)->can_read();
if (grep { $_ == $server } @ready) {
    my $client = $server->accept() or die "probe accept failed";
    my $header = '';
    while (length($header) < 6) {
        my $count = sysread($client, my $bytes, 6 - length($header));
        defined($count) && $count > 0 or die "probe TLS header missing";
        $header .= $bytes;
    }
    kill('TERM', -$child);
    waitpid($child, 0);
    substr($header, 0, 2) eq "\\x16\\x03" && substr($header, 5, 1) eq "\\x01"
        or die "probe expected TLS ClientHello";
    print "snowflake_tls_client_hello\\n";
    exit 124;
}
waitpid($child, 0);
exit($? == -1 ? 127 : ($? & 127 ? 128 + ($? & 127) : $? >> 8));
"""


@overload
def run_process_group(
    arguments: list[str],
    *,
    timeout: int,
    text: Literal[True],
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]: ...


@overload
def run_process_group(
    arguments: list[str],
    *,
    timeout: int,
    text: Literal[False] = False,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[bytes]: ...


def run_process_group(
    arguments: list[str],
    *,
    timeout: int,
    text: bool = False,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str] | subprocess.CompletedProcess[bytes]:
    process = subprocess.Popen(
        arguments,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=text,
        start_new_session=True,
    )
    try:
        stdout, stderr = process.communicate(timeout=timeout)
        return subprocess.CompletedProcess(
            arguments, process.returncode, stdout, stderr
        )
    finally:
        try:
            if process.returncode is None:
                try:
                    # macOS can refuse signaling a group containing only zombies.
                    with suppress(ProcessLookupError, PermissionError):
                        os.killpg(process.pid, signal.SIGKILL)
                finally:
                    # Escaped descendants can keep pipes open after the group dies.
                    process.wait(timeout=30)
        finally:
            for pipe in (process.stdout, process.stderr):
                if pipe is not None:
                    pipe.close()


def build_anfra_image(context: Path, root: Path) -> Generator[str]:
    base = yaml.safe_load((root / "stack/compose.yml").read_text())["x-base-images"][
        "anfra"
    ]
    for name in ("with_secrets.sh", "anfra_render.sh"):
        shutil.copyfile(root / "stack/secrets" / name, context / name)
    (context / "query_probe.pl").write_text(QUERY_PROBE)
    (context / "Dockerfile").write_text(
        f"FROM {base}\n"
        "USER 0\n"
        "RUN mkdir -p /run/anfra_credentials && "
        "chown 1000:1000 /run/anfra_credentials && chmod 0700 /run/anfra_credentials\n"
        "USER 1000:1000\n"
        "COPY --chmod=755 with_secrets.sh anfra_render.sh /usr/local/bin/\n"
        "COPY query_probe.pl /usr/local/bin/\n"
        'ENTRYPOINT ["with_secrets.sh", "anfra", "--", "anfra_render.sh", '
        '"/usr/bin/tini", "--"]\n'
        "WORKDIR /repo\n"
    )
    image = f"{resource_prefix()}-anfra-render:{uuid4().hex}"
    record_resource("image", image)
    process = run_process_group(
        ["docker", "build", "--network=none", "-q", "-t", image, str(context)],
        timeout=900,
    )
    if process.returncode:
        raise subprocess.CalledProcessError(
            process.returncode, process.args, process.stdout, process.stderr
        )
    try:
        yield image
    finally:
        subprocess.run(
            ["docker", "image", "rm", image],
            capture_output=True,
            check=True,
            timeout=90,
        )


def run_anfra(
    image: str,
    config: Path,
    repo: Path,
    values: dict[str, str],
    command: list[str],
    provider: str = "env",
    render: bool = True,
    credential_tmpfs: bool = True,
) -> subprocess.CompletedProcess[str]:
    name = f"{resource_prefix()}-anfra-render-{uuid4().hex}"
    record_resource("container", name)
    arguments = [
        "docker",
        "run",
        *owned_arguments(("run",))[1:],
        "--rm",
        "--pids-limit=512",
        "--init",
        "--name",
        name,
        "--network=none",
        "--add-host=test.snowflakecomputing.com:127.0.0.1",
        "--memory=1536m",
        "--cpus=1",
        "--read-only",
        "--user=1000:1000",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--tmpfs=/tmp:size=64m",
        "--tmpfs=/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec",
        "-v",
        f"{config}:/data/anfra_config:ro",
        "-v",
        f"{repo}:/repo:ro",
        "--env",
        f"MB_SECRETS_PROVIDER={provider}",
    ]
    for variable in values:
        arguments += ["--env", variable]
    if credential_tmpfs:
        arguments += [
            "--tmpfs=/run/anfra_credentials:size=1m,uid=1000,gid=1000,mode=0700"
        ]
    if not render:
        arguments += ["--entrypoint=/usr/bin/tini"]
    try:
        return subprocess.run(
            [
                *arguments,
                image,
                *([] if render else ["--"]),
                *(
                    ["perl", "/usr/local/bin/query_probe.pl", "anfra"]
                    if command[0] == "query" and "--lang" in command
                    else ["anfra"]
                ),
                *command,
            ],
            env={"PATH": os.environ["PATH"], "HOME": os.environ["HOME"], **values},
            capture_output=True,
            text=True,
            check=False,
            # Completion and TLS are the proof; this ceiling only refuses a hang.
            timeout=300,
        )
    finally:
        removed = subprocess.run(
            ["docker", "rm", "--force", name],
            capture_output=True,
            text=True,
            check=False,
            timeout=90,
        )
        if removed.returncode and "No such container" not in removed.stderr:
            raise RuntimeError(removed.stderr)
