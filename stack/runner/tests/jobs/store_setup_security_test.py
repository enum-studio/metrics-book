"""The store root is supervisor metadata: a step cannot create, rename, unlink or
link in it."""

import json

import pytest
from testkit.postgres import container_name, docker
from uid_boundary_security_test import WORKER_OPTIONS, uid_image

__all__ = ["uid_image"]


ROOT_ATTACKS = """
import errno, os
from pathlib import Path
p = Path('/data/marts')
assert (p.stat().st_uid, p.stat().st_gid, p.stat().st_mode & 0o7777) == (
    1001, 1000, 0o2750)
# Group 1000 reads and traverses the root and changes nothing in it. A link
# needs write on the folder, so none can be made whatever
# fs.protected_hardlinks says. The source is on the same filesystem, so a
# refusal is the folder's and not a cross-device one.
source = Path('/tmp/link-source')
source.write_text('x')
for attack in (
    lambda: (p / 'step').mkdir(),
    lambda: (p / 'step').touch(),
    lambda: os.link(source, p / 'hard'),
    lambda: os.symlink(source, p / 'soft'),
    lambda: os.rename(source, p / 'moved'),
):
    try:
        attack()
    except OSError as error:
        assert error.errno in (errno.EACCES, errno.EPERM), error
    else:
        raise AssertionError('a step changed the marts root')
assert list(p.iterdir()) == []
"""


def test_marts_root_is_supervisor_owned_and_a_step_cannot_write_or_link_in_it(
    uid_image,
):
    docker(
        "run",
        "--rm",
        "--name=" + container_name() + "_root_owner",
        "--user=1000:1000",
        "--cap-drop=ALL",
        "--entrypoint=python",
        uid_image,
        "-c",
        ROOT_ATTACKS,
    )


@pytest.mark.parametrize("full_acl", (False, True))
def test_existing_named_volume_upgrades_without_step_root_authority(
    uid_image, full_acl, project
):
    name = container_name() + "_root_upgrade"
    volume = docker("volume", "create", "--name=" + name).strip()
    mount = "--volume=" + volume + ":/data/marts"
    config = docker("volume", "create", "--name=" + name + "_config").strip()
    config_mount = "--volume=" + config + ":/data/anfra_config"
    manifest = project.root / "transform/target/manifest.json"
    manifest.parent.mkdir(parents=True, exist_ok=True)
    manifest.write_text(
        json.dumps({"metadata": {"project_name": "project"}, "nodes": {}})
    )
    try:
        docker(
            "run",
            "--rm",
            "--init",
            "--pids-limit=256",
            "--name=" + name + "_old",
            *WORKER_OPTIONS,
            "--cap-add=CHOWN",
            mount,
            "--entrypoint=python",
            uid_image,
            "-c",
            "import os, errno, struct; from pathlib import Path; "
            "p=Path('/data/marts'); "
            "os.chown(p,1000,1000); os.setgid(1000); os.setuid(1000); "
            "(p/'old').mkdir(); (p/'old/file').touch(); "
            "acl=struct.pack('<I',2)+b''.join(struct.pack('<HHI',*e) for e in "
            "[(1,7,0xffffffff),(2,0,1001),(4,0,0xffffffff),"
            "(16,7,0xffffffff),(32,0,0xffffffff)]); "
            "os.setxattr(p,'system.posix_acl_access',acl); "
            "os.setxattr(p,'system.posix_acl_default',acl)\n"
            "def fill(count):\n"
            " entries=[(1,7,0xffffffff),(2,0,1001),"
            "*[(2,0,5000+i) for i in range(count)],"
            "(4,0,0xffffffff),(16,7,0xffffffff),(32,0,0xffffffff)]\n"
            " try: os.setxattr(p,'system.posix_acl_access',struct.pack('<I',2)+"
            "b''.join(struct.pack('<HHI',*e) for e in entries)); return True\n"
            " except OSError as error:\n"
            "  assert error.errno in (errno.ENOSPC,errno.E2BIG,errno.ERANGE); "
            "return False\n"
            "high=1\n"
            "while fill(high): high*=2\n"
            "low=high//2\n"
            "while high-low>1:\n"
            " middle=(high+low)//2\n"
            " if fill(middle): low=middle\n"
            " else: high=middle\n"
            "assert low and fill(low)\n"
            f"if not {full_acl!r}: os.removexattr(p,'system.posix_acl_access')\n"
            "for size in (1024,64,1):\n"
            " for n in range(10000):\n"
            "  try: os.setxattr(p,'user.fill'+str(size)+'_'+str(n),b'x'*size)\n"
            "  except OSError as error:\n"
            "   assert error.errno in (errno.ENOSPC,errno.E2BIG); break\n"
            " else: raise AssertionError('root xattrs were not filled')\n"
            "p.chmod(0)",
        )
        probe = r"""
import errno, os, struct, subprocess, sys
from pathlib import Path
from metrics_book_runner.identity import child_command, lane_command
from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import prepare_sync_inputs
def install_published_input_acl(p):
    prepare_sync_inputs(WarehouseConfig(type="duckdb",settings={}))
p = Path('/data/marts')
assert os.geteuid() == 1001
if os.environ['ROOT_RESTART']=='again':
    assert any(n.startswith('user.fill') for n in os.listxattr(p))
assert (p.stat().st_uid,p.stat().st_gid,p.stat().st_mode & 0o7777)==(1001,1000,0o2750)
# The step's own folder from the old root is gone, not handed back.
assert not os.path.lexists(p/'old')
for line in Path('/proc/self/status').read_text().splitlines():
    if line.startswith('Cap'): assert int(line.split()[1],16)&1 == 0
install_published_input_acl(p)
attacks = r'''
import errno, os, struct
from pathlib import Path
p=Path('/data/marts')
undefined=0xffffffff
acl=struct.pack('<I',2)+b''.join(struct.pack('<HHI',*e) for e in
    [(1,7,undefined),(2,0,1001),(2,5,1003),(4,0,undefined),
     (16,7,undefined),(32,0,undefined)])
for attack in (lambda:p.chmod(0),
               lambda:os.setxattr(p,'system.posix_acl_access',acl),
               lambda:os.removexattr(p,'system.posix_acl_access'),
               lambda:os.removexattr(p,'system.posix_acl_default')):
    try: attack()
    except PermissionError: pass
    else: raise AssertionError('step changed store controls')
# The root, without group write, refuses user attributes from anyone but
# its owner.
try: os.setxattr(p,'user.fill',b'x')
except PermissionError as error: assert error.errno in (errno.EPERM,errno.EACCES)
else: raise AssertionError('step wrote a root attribute')
try: (p/'new').mkdir()
except PermissionError: pass
else: raise AssertionError('step created in the marts root')
'''
subprocess.run(child_command([sys.executable,'-c',attacks]),check=True)
# A restart must still pass with the root's attribute space exhausted.
for n in range(10000):
    try: os.setxattr(p,'user.fill'+str(n),b'x'*1024)
    except OSError as error:
        assert error.errno in (errno.ENOSPC,errno.E2BIG); break
else: raise AssertionError('xattr fill never reached capacity')
install_published_input_acl(p)
for uid in (1000,1002,1003):
    code="from pathlib import Path; " \
         "assert all(int(l.split()[1],16)==0 for l in " \
         "Path('/proc/self/status').read_text().splitlines() if l.startswith('Cap'))"
    subprocess.run(lane_command(uid,[sys.executable,'-c',code]),check=True)
print('upgraded and attacks denied')
"""
        docker(
            "run",
            "--rm",
            "--init",
            "--pids-limit=256",
            "--name=" + name + "_serve_init",
            *[option for option in WORKER_OPTIONS if option != "--cap-add=KILL"],
            mount,
            config_mount,
            "--volume=" + str(project.root) + ":/project:ro",
            "--env=MB_SECRETS_PROVIDER=env",
            "--entrypoint=/app/.venv/bin/python3",
            uid_image,
            "-I",
            "-m",
            "metrics_book_runner.identity",
            "--unprivileged",
            "/usr/local/bin/with_secrets.sh",
            "serve_init",
            "--",
            "python",
            "-c",
            "import os, struct, subprocess; from pathlib import Path; "
            "assert os.geteuid()==1001; "
            "assert Path('/data/marts').stat().st_mode & 0o7777==0o2750; "
            "assert all(int(l.split()[1],16)==0 for l in "
            "Path('/proc/self/status').read_text().splitlines() "
            "if l.startswith('Cap')); "
            "expected={(1,7,0xffffffff),(2,0,1003),(4,5,0xffffffff),"
            "(16,5,0xffffffff),(32,0,0xffffffff)}; "
            "assert all(set(struct.iter_unpack('<HHI',"
            "os.getxattr('/data/marts',n)[4:]))==expected "
            "for n in ('system.posix_acl_access','system.posix_acl_default')); "
            "subprocess.run(['mbr','prepare-serving'],check=True); "
            "assert Path('/data/anfra_config/data_sources.yml').is_file()",
        )
        for suffix in ("first", "again"):
            assert "upgraded and attacks denied" in docker(
                "run",
                "--rm",
                "--init",
                "--pids-limit=256",
                "--name=" + name + "_" + suffix,
                *WORKER_OPTIONS,
                "--cap-add=CHOWN",
                mount,
                config_mount,
                "--env=MB_SECRETS_PROVIDER=env",
                "--env=ROOT_RESTART=" + suffix,
                uid_image,
                "python",
                "-c",
                probe,
            )
    finally:
        docker("volume", "rm", volume, config)


LEGACY_STEP_ENTRIES = r"""
import os, subprocess, sys
from pathlib import Path
from metrics_book_runner.identity import secure_shared_stores
p = Path('/data/marts')
def as_uid(uid, code):
    subprocess.run(['/usr/bin/setpriv', f'--reuid={uid}', '--regid=1000',
        '--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', '--',
        sys.executable, '-I', '-c', code], check=True)
# The root as the old runner left it: the supervisor's, mode 3770, one sealed
# generation in it.
os.chown(p, 1001, 1000)
as_uid(1001, '''
from pathlib import Path
p = Path('/data/marts')
p.chmod(0o3770)
g = p / 'generation'
g.mkdir()
(g / '0.parquet').write_text('sealed')
(g / '0.parquet').chmod(0o640)
g.chmod(0o2750)
''')
# What a step could make there: a run folder it locked itself out of, with links
# to the generation, and loose entries of every kind.
as_uid(1000, '''
import os
from pathlib import Path
p = Path('/data/marts')
s = p / 'step_run'
(s / 'read_only/inner').mkdir(parents=True)
(s / 'read_only/inner/file').write_text('x')
(s / 'read_only').chmod(0o500)
(s / 'locked/inner').mkdir(parents=True)
(s / 'locked/inner/file').write_text('x')
(s / 'locked').chmod(0)
(s / 'to_generation').symlink_to(p / 'generation')
(s / 'to_file').symlink_to(p / 'generation/0.parquet')
s.chmod(0o1500)
(p / 'loose').write_text('x')
(p / 'link_to_generation').symlink_to(p / 'generation')
os.mkfifo(p / 'fifo')
(p / 'locked_run/inner').mkdir(parents=True)
(p / 'locked_run').chmod(0)
''')
os.environ['MARTS_URI'] = p.as_uri()
for restart in (1, 2):
    secure_shared_stores()
as_uid(1001, '''
import os
from pathlib import Path
p = Path('/data/marts')
assert sorted(os.listdir(p)) == ['generation'], os.listdir(p)
root = p.stat()
assert (root.st_uid, root.st_gid, root.st_mode & 0o7777) == (1001, 1000, 0o2750)
g = (p / 'generation').stat()
assert (g.st_uid, g.st_mode & 0o7777) == (1001, 0o2750)
f = p / 'generation/0.parquet'
assert f.read_text() == 'sealed'
assert (f.stat().st_uid, f.stat().st_mode & 0o7777, f.stat().st_nlink) == (
    1001, 0o640, 1)
print('legacy step entries removed')
''')
"""


def test_bootstrap_removes_a_steps_entries_from_an_old_root(uid_image):
    """A volume from before the root lost group write holds what a step made
    there. Bootstrap removes it with no capability: the step identity empties its
    own folders, the root's owner removes the rest. No link is followed, the
    sealed generation keeps its bytes, and a restart changes nothing."""
    name = container_name() + "_legacy_entries"
    volume = docker("volume", "create", "--name=" + name).strip()
    try:
        output = docker(
            "run",
            "--rm",
            "--init",
            "--pids-limit=256",
            "--network=none",
            "--name=" + name,
            *[option for option in WORKER_OPTIONS if option != "--cap-add=KILL"],
            "--volume=" + volume + ":/data/marts",
            "--entrypoint=python",
            uid_image,
            "-I",
            "-c",
            LEGACY_STEP_ENTRIES,
        )
        assert "legacy step entries removed" in output
    finally:
        docker("volume", "rm", volume)


def test_bootstrap_refuses_a_symlink_store_root(uid_image):
    docker(
        "run",
        "--rm",
        "--name=" + container_name() + "_root_link",
        *WORKER_OPTIONS,
        "--entrypoint=python",
        uid_image,
        "-c",
        "import os; from pathlib import Path; "
        "from metrics_book_runner.identity import secure_shared_stores; "
        "p=Path('/tmp/marts-link'); p.symlink_to('/data/build'); "
        "os.environ['MARTS_URI']=p.as_uri()\n"
        "try: secure_shared_stores()\n"
        "except OSError: pass\n"
        "else: raise AssertionError('symlink root accepted')\n"
        "assert Path('/data/build').stat().st_uid==1000",
    )


def test_bootstrap_closes_untrusted_store_before_acl_refusal(uid_image, tmp_path):
    profile = tmp_path / "no-acl.json"
    profile.write_text(
        '{"defaultAction":"SCMP_ACT_ALLOW","syscalls":[{"names":["getxattr"],'
        '"action":"SCMP_ACT_ERRNO","errnoRet":95}]}'
    )
    docker(
        "run",
        "--rm",
        "--name=" + container_name() + "_no_acl",
        *WORKER_OPTIONS,
        "--security-opt=seccomp=" + str(profile),
        "--entrypoint=python",
        uid_image,
        "-c",
        "import os, subprocess; from pathlib import Path; "
        "p=Path('/tmp/no-acl'); p.mkdir(); p.chmod(0o777); os.chown(p,1000,1000); "
        "os.environ['MARTS_URI']=p.as_uri(); "
        "result=subprocess.run(['python','-c','from metrics_book_runner.identity "
        "import secure_shared_stores; secure_shared_stores()'],capture_output=True); "
        "assert result.returncode!=0 and b'Operation not supported' in result.stderr; "
        "assert (p.stat().st_uid,p.stat().st_gid)==(1001,1000); "
        "assert p.stat().st_mode & 0o7777 == 0o700",
    )
