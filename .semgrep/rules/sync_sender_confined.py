# Stands in for reviewed sync_adapters/format.py. Semgrep test ignores paths.
# These deliberately invalid examples must retain the operations Semgrep tests.
# ruff: noqa: B009, B010, E401, E402, E501, E702, F401, F403, F405, F704, F811, F821, I001, PLE1142, SIM115

# ruleid: sync-adapter-confined, runner-network-confined
import requests as client

# ruleid: sync-adapter-confined, runner-network-confined
from httpx import AsyncClient

# ruleid: sync-adapter-confined, runner-network-confined
import socket

# ruleid: sync-adapter-confined, runner-network-confined
from urllib.request import urlopen

# ruleid: sync-adapter-confined, runner-network-confined
from subprocess import run

# ruleid: sync-adapter-confined
import importlib

# ruleid: sync-adapter-confined
from pathlib import Path

# ruleid: sync-adapter-confined, runner-dynamic-import-confined
network = __import__("socket")

# ruleid: sync-adapter-confined
exec(source)

# ruleid: sync-adapter-confined
eval(source)

# ruleid: sync-adapter-confined
getattr(client, "request")

# ruleid: sync-adapter-confined, sync-sender-test-seams
setattr(sender, "_host", "private.test")

# ruleid: sync-adapter-confined
open("payload")

# ruleid: sync-adapter-confined
namespace = globals()

# ruleid: sync-adapter-confined
namespace = callback.__globals__

# ruleid: sync-adapter-confined
namespace = sender.__dict__

# ruleid: sync-sender-test-seams
from metrics_book_runner.sync_sender import _connect

# ruleid: sync-sender-test-seams, sync-adapter-confined
import metrics_book_runner.sync_sender as sender

# ruleid: sync-sender-test-seams, sync-adapter-confined
from metrics_book_runner import sync_sender

# ruleid: sync-sender-test-seams
sender._tls_context()

# ruleid: sync-sender-test-seams
sender._host = "private.test"

# ruleid: sync-sender-test-seams
sender._resolve("private.test")

# ok: sync-adapter-confined, sync-sender-test-seams
from metrics_book_runner.sync_sender import SyncSender, SendResult

# ok: sync-adapter-confined, sync-sender-test-seams
# ruleid: feed-reader-confined
from metrics_book_runner.sync_sender import FeedReader

# ok: sync-adapter-confined, sync-sender-test-seams
from decimal import Decimal

# ok: sync-adapter-confined, sync-sender-test-seams
from metrics_book.project.sync_adapters import AdapterDescriptor

# ok: sync-adapter-confined, sync-sender-test-seams
import json

# ok: sync-adapter-confined, sync-sender-test-seams
payload = json.dumps({"amount": str(Decimal("1.20"))})

# ok: sync-adapter-confined, sync-sender-test-seams
result = await sender.send("stable-key", payload.encode(), credential)

# ruleid: sync-adapter-confined, runner-network-confined
import aiohttp

# ruleid: sync-adapter-confined, runner-network-confined
from http.client import HTTPSConnection

# ruleid: sync-sender-test-seams, sync-adapter-confined
from metrics_book_runner.sync_sender import *

# ruleid: sync-sender-test-seams
from metrics_book_runner.sync_sender import _thread_call as work

# ok: sync-adapter-confined, sync-sender-test-seams
from metrics_book.project import ProjectError

# ok: sync-adapter-confined, sync-sender-test-seams
from metrics_book.output import codes

# ok: sync-adapter-confined, sync-sender-test-seams
from metrics_book.output.refusal import refuse

# ruleid: sync-adapter-confined
from metrics_book.output import result

# ruleid: sync-adapter-confined
from metrics_book.output.publish_contract import PublishContract

# ruleid: sync-adapter-confined
import metrics_book.output

# ruleid: sync-sender-test-seams, sync-adapter-confined
import decimal, metrics_book_runner.sync_sender as sender

# ruleid: sync-sender-test-seams, sync-adapter-confined
from metrics_book_runner import context, sync_sender as sender

# ruleid: sync-sender-test-seams, sync-adapter-confined
from metrics_book_runner import (
    context,
    sync_sender as sender,
)

# ruleid: sync-adapter-confined, sync-sender-test-seams
setattr(sender, "_connect", fake)

# ruleid: sync-adapter-confined, sync-sender-test-seams
getattr(sender, "_tls_context")

# ruleid: sync-adapter-confined
namespace = __builtins__
# ok: sync-adapter-confined
namespace = builtins_label

# ruleid: sync-adapter-confined
namespace = callback.__subclasses__()
# ok: sync-adapter-confined
namespace = callback.subclasses()

# ruleid: sync-adapter-confined
namespace = callback.__mro__
# ok: sync-adapter-confined
namespace = callback.mro_label

# ruleid: sync-adapter-confined
namespace = callback.__code__
# ok: sync-adapter-confined
namespace = callback.code_label

# ruleid: sync-adapter-confined
breakpoint()
# ok: sync-adapter-confined
checkpoint()

# ruleid: sync-adapter-confined
object.__setattr__(sender, "host", value)
# ok: sync-adapter-confined
record.set_attribute("host", value)

# ruleid: sync-adapter-confined, runner-network-confined
import ssl

# ruleid: sync-adapter-confined, runner-network-confined
import h11

# ruleid: runner-network-confined
httpx.get(url)
# ok: runner-network-confined
httpx_payload()

# ruleid: runner-network-confined
requests.get(url)
# ok: runner-network-confined
requests_payload()

# ruleid: runner-network-confined
urllib.request.urlopen(url)
# ok: runner-network-confined
urllib_payload()

# ruleid: runner-network-confined
http.client.HTTPSConnection(host)
# ok: runner-network-confined
http_payload()

# ruleid: runner-network-confined
aiohttp.ClientSession()
# ok: runner-network-confined
aiohttp_payload()

# ruleid: runner-network-confined
socket.socket()
# ok: runner-network-confined
socket_payload()

# ruleid: runner-network-confined
ssl.create_default_context()
# ok: runner-network-confined
ssl_payload()

# ruleid: runner-network-confined
h11.Connection(role)
# ok: runner-network-confined
h11_payload()

# ruleid: runner-network-confined
asyncio.open_connection(host, 443)
# ok: runner-network-confined
asyncio_payload()

# ruleid: runner-network-confined
subprocess.run(argv)
# ok: runner-network-confined
subprocess_payload()

# ruleid: sync-adapter-confined, runner-network-confined
from asyncio import open_connection

# ruleid: sync-adapter-confined
namespace = callback.__builtins__
# ok: sync-adapter-confined
namespace = callback.builtins_label
# ruleid: sync-adapter-confined
from asyncio import create_subprocess_exec

# ruleid: runner-network-confined
create_subprocess_exec("curl", url)
# ok: runner-network-confined
asyncio_payload()
# ruleid: sync-adapter-confined
from asyncio import create_subprocess_shell

# ruleid: runner-network-confined
create_subprocess_shell(command)
# ok: runner-network-confined
subprocess_payload()
# ruleid: runner-network-confined
loop.create_connection(protocol, host, 443)
# ok: runner-network-confined
loop.connection_summary()

# ruleid: sync-adapter-confined, runner-network-confined
from urllib import request as outbound

# ruleid: sync-adapter-confined, runner-network-confined
from http import client as http_client

# Keep each annotation attached to all operations on its line.
# fmt: off
# ruleid: sync-adapter-confined, runner-dynamic-import-confined
importlib.import_module(name); importlib.__import__(name); __import__(name)
# ok: runner-dynamic-import-confined
from json import loads

# ruleid: sync-adapter-confined, runner-network-confined
os.system(command); os.popen(command); os.execv(path, args); os.spawnv(mode, path, args); os.posix_spawn(path, args, env); os.fork(); import pty; import multiprocessing as mp
# ok: runner-network-confined
os.path.join(root, name)
# fmt: on

# ruleid: runner-child-launch-confined, sync-adapter-confined
from metrics_book_runner.identity import start_child

# ruleid: runner-child-launch-confined, sync-adapter-confined
from metrics_book_runner.identity import CHILD_LOCK, run_child

# ruleid: sync-adapter-confined
from metrics_book_runner.identity import child_command, PIPE

# ruleid: runner-child-launch-confined
process = metrics_book_runner.identity.launch_child(argv, {}, stdin=0)

# ruleid: runner-child-launch-confined, sync-adapter-confined
launcher = getattr(metrics_book_runner.identity, name)

# ruleid: sync-adapter-confined
from metrics_book_runner import identity

# ruleid: runner-child-launch-confined
started = identity.start_child(argv, environment={})

# ruleid: runner-child-launch-confined, sync-adapter-confined
launchers = vars(identity)

# ruleid: runner-child-launch-confined, sync-adapter-confined
names = identity.__dict__

# ruleid: runner-child-launch-confined, sync-adapter-confined
from .identity import start_child

# ruleid: runner-child-launch-confined, sync-adapter-confined
from . import identity

# ruleid: runner-child-launch-confined, sync-adapter-confined
from . import duckdb, identity

# ruleid: runner-child-launch-confined, sync-adapter-confined
from .. import (
    duckdb,
    identity,
)

# ruleid: sync-adapter-confined
from . import duckdb

# Python allows these spellings; keep them as written.
# fmt: off
# ruleid: runner-child-launch-confined, sync-adapter-confined
from .import identity

# ruleid: runner-child-launch-confined, sync-adapter-confined
from.identity import start_child

# ruleid: runner-child-launch-confined, sync-adapter-confined
from . identity import start_child
# fmt: on

# ruleid: runner-child-launch-confined, sync-adapter-confined
from metrics_book_runner.identity import *

# ruleid: runner-child-launch-confined
launcher = sys.modules["metrics_book_runner.identity"]

# ruleid: runner-child-launch-confined
launcher = sys.modules.get("metrics_book_runner.identity")

# fmt: off
# ruleid: runner-child-launch-confined
launcher = sys.modules.pop('metrics_book_runner.identity', None)
# fmt: on

# ruleid: runner-child-launch-confined
launcher = sys.modules.get(
    "metrics_book_runner.identity",
)

# ruleid: runner-child-launch-confined
loaded = sys.modules

# ruleid: runner-child-launch-confined, sync-adapter-confined
from sys import modules
