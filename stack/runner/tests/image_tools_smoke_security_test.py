"""Exercise the shipped tools with a throwaway identity confined to the container."""

from collections.abc import Callable

from testkit.postgres import container_name


def test_shipped_secret_tools_encrypt_and_decrypt(
    runner_image: str, docker: Callable[..., str]
) -> None:
    output = docker(
        "run",
        "--rm",
        "--init",
        "--pids-limit=64",
        "--name=" + container_name() + "_tools",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--memory=256m",
        "--cpus=1",
        "--tmpfs=/tmp:rw,size=8m,uid=1000,gid=1000,mode=0700,noexec,nosuid,nodev",
        "--entrypoint=/bin/sh",
        runner_image,
        "-ec",
        """umask 077
        SOPS_DISABLE_VERSION_CHECK=1 sops --version
        age --version
        age-keygen --version
        supercronic -version
        age-keygen -o /tmp/identity 2>/dev/null
        age-keygen -y /tmp/identity > /tmp/recipient
        printf 'test: throwaway\\n' > /tmp/plain.yaml
        age -R /tmp/recipient -o /tmp/plain.age /tmp/plain.yaml
        age -d -i /tmp/identity -o /tmp/age.yaml /tmp/plain.age
        cmp /tmp/plain.yaml /tmp/age.yaml
        sops --encrypt --age "$(cat /tmp/recipient)" /tmp/plain.yaml > /tmp/enc.yaml
        SOPS_AGE_KEY_FILE=/tmp/identity sops --decrypt /tmp/enc.yaml > /tmp/sops.yaml
        cmp /tmp/plain.yaml /tmp/sops.yaml""",
    )
    assert "sops 3.13.3" in output
    assert output.count("v1.3.2") == 2
    assert "v0.2.51" in output
