"""stack/dev/merge-queue.sh: the poller for the merge queue's full suite."""

import base64
import json
import os
import stat
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[4] / "stack/dev/merge-queue.sh"
INSTALLATION_TOKEN = "ghs_installation_token_0123456789"
PR_REF = "refs/heads/gh-readonly-queue/main/pr-{n}-{sha}"
FORK_DESCRIPTION = "Fork pull requests do not run on the test VM"

# A fake GitHub: answers by URL from config.json and records every call.
FAKE_CURL = r"""#!/usr/bin/env python3
import json, sys
root = "__ROOT__"
argv = sys.argv[1:]
with open(root + "/curl.log", "a") as log:
    log.write(" ".join(argv) + "\n")
with open(root + "/curl.stdin", "a") as record:
    record.write(sys.stdin.read() + "---\n")
config = json.load(open(root + "/config.json"))
url = argv[-1]
data = argv[argv.index("--data") + 1] if "--data" in argv else ""
def answer(body, ok=True):
    print(json.dumps(body))
    sys.exit(0 if ok else 22)
if url.endswith("/installation"):
    answer({"id": 99})
if url.endswith("/access_tokens"):
    answer({"token": "__TOKEN__", "expires_at": config["expires_at"]})
if url.endswith("/graphql"):
    key = "queue" if "mergeQueue" in data else "open"
    error = config[key + "_error"]
    if error:
        answer({"errors": [{"message": "boom"}]}, ok=error != "http")
    answer(config[key])
if "/statuses/" in url:
    if config["post_fails"]:
        answer({"message": "boom"}, ok=False)
    answer({})
sys.exit(3)
"""


def git(*arguments: str, cwd: Path | None = None) -> str:
    return subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *arguments],
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def executable(path: Path, text: str) -> Path:
    path.write_text(text)
    path.chmod(0o755)
    return path


class Rig:
    """A bare 'public' repository, a source repository, and fake VM tools."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.public = root / "public.git"
        self.source = root / "source.git"
        self.bin = root / "bin"
        self.bin.mkdir()
        self.state = root / "state"
        self.curl_log = root / "curl.log"
        self.curl_stdin = root / "curl.stdin"
        self.openssl_log = root / "openssl.log"
        self.vm_log = root / "vm.log"
        git("init", "--bare", "--quiet", str(self.public))
        git("init", "--bare", "--quiet", str(self.source))
        self.work = root / "work"
        git("init", "--quiet", str(self.work))
        self.key_file = root / "app.pem"
        self.key_file.write_text("-----BEGIN FAKE KEY-----\n")
        self.key_file.chmod(0o600)
        self.vm_exit = 0
        self.container = "metrics-book-test"
        self.entries: list[dict] = []
        self.open_heads: list[str] = []
        self.fork_heads: list[str] = []
        self.post_fails = False
        self.queue_error: str | bool = False
        self.open_error: str | bool = False
        self.expires_at = "2099-01-01T00:00:00Z"
        # False: GitHub's answer gives every entry a null position.
        self.positions = True
        self.extra_env: dict[str, str] = {}

    def write_fakes(self) -> None:
        executable(
            self.bin / "curl",
            FAKE_CURL.replace("__ROOT__", str(self.root)).replace(
                "__TOKEN__", INSTALLATION_TOKEN
            ),
        )
        executable(
            self.bin / "openssl",
            "#!/usr/bin/env bash\n"
            f'echo "$*" >> "{self.openssl_log}"\n'
            f'cat >> "{self.root}/openssl.stdin"\n'
            "printf fakesignature\n",
        )
        executable(
            self.root / "test-vm.sh",
            f'#!/usr/bin/env bash\necho "$*" >> "{self.vm_log}"\nexit {self.vm_exit}\n',
        )
        nodes = [
            {
                "position": entry.get("position", index + 1)
                if self.positions
                else None,
                "headCommit": None
                if entry.get("null_commit")
                else {"oid": entry["sha"]},
                "pullRequest": None
                if entry.get("null_pr")
                else {
                    "number": entry["number"],
                    "isCrossRepository": entry["fork"],
                },
            }
            for index, entry in enumerate(self.entries)
        ]
        pulls = [
            {"headRefOid": sha, "isCrossRepository": False} for sha in self.open_heads
        ] + [{"headRefOid": sha, "isCrossRepository": True} for sha in self.fork_heads]
        (self.root / "config.json").write_text(
            json.dumps(
                {
                    "expires_at": self.expires_at,
                    "queue": {
                        "data": {
                            "repository": {"mergeQueue": {"entries": {"nodes": nodes}}}
                        }
                    },
                    "queue_error": self.queue_error,
                    "open": {
                        "data": {"repository": {"pullRequests": {"nodes": pulls}}}
                    },
                    "open_error": self.open_error,
                    "post_fails": self.post_fails,
                }
            )
        )

    def queue(
        self,
        number: int,
        *,
        live: bool = True,
        fork: bool = False,
        position: int | None = None,
        null_commit: bool = False,
        null_pr: bool = False,
    ) -> str:
        """Push a queue ref; GitHub's side lists it as an entry only when live."""
        (self.work / "file").write_text(str(number))
        git("add", "file", cwd=self.work)
        git("commit", "--quiet", "-m", f"pr {number}", cwd=self.work)
        sha = git("rev-parse", "HEAD", cwd=self.work)
        ref = PR_REF.format(n=number, sha=sha)
        git("push", "--quiet", str(self.public), f"HEAD:{ref}", cwd=self.work)
        if live:
            entry = {"sha": sha, "number": number, "fork": fork}
            if position is not None:
                entry["position"] = position
            entry["null_commit"] = null_commit
            entry["null_pr"] = null_pr
            self.entries.append(entry)
        return sha

    def run(
        self, *arguments: str, key_mode: int = 0o600
    ) -> subprocess.CompletedProcess[str]:
        self.write_fakes()
        return self.run_keeping_fakes(*arguments, key_mode=key_mode)

    def run_keeping_fakes(
        self, *arguments: str, key_mode: int = 0o600
    ) -> subprocess.CompletedProcess[str]:
        if self.key_file.exists() and not self.key_file.is_symlink():
            self.key_file.chmod(key_mode)
        environment = {
            **os.environ,
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "MB_QUEUE_REMOTE": str(self.public),
            "MB_QUEUE_STATE": str(self.state),
            "MB_QUEUE_APP_ID": "12345",
            "MB_QUEUE_APP_KEY_FILE": str(self.key_file),
            "MB_QUEUE_TEST_VM": str(self.root / "test-vm.sh"),
            "MB_TEST_SOURCE": str(self.source),
            "MB_TEST_CHECKOUTS": str(self.root / "checkouts"),
            "MB_QUEUE_WATCH": "1",
            **self.extra_env,
        }
        return subprocess.run(
            [str(SCRIPT), *arguments],
            env=environment,
            check=False,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def calls(self) -> list[str]:
        if not self.curl_log.exists():
            return []
        return self.curl_log.read_text().splitlines()

    def posts(self) -> list[str]:
        return [line for line in self.calls() if "/statuses/" in line]

    def vm_runs(self) -> list[str]:
        return self.vm_log.read_text().splitlines() if self.vm_log.exists() else []


@pytest.fixture
def rig(tmp_path: Path) -> Rig:
    return Rig(tmp_path)


def states(posts: list[str]) -> list[str]:
    return [line.split('"state":"')[1].split('"')[0] for line in posts]


def test_it_runs_the_queued_commit_and_posts_pending_then_success(rig: Rig):
    sha = rig.queue(7)
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    assert rig.vm_runs() == [f"full {sha}"]
    posts = rig.posts()
    assert states(posts) == ["pending", "success"]
    assert all(f"/statuses/{sha}" in line for line in posts)
    assert all('"context":"Full suite"' in line for line in posts)
    assert "passed in" in posts[1]
    assert (rig.state / sha).read_text().strip() == "success"
    # The commit reached the source repository the VM clones from.
    git("--git-dir", str(rig.source), "cat-file", "-e", f"{sha}^{{commit}}")


def test_it_posts_failure_when_the_run_fails(rig: Rig):
    sha = rig.queue(8)
    rig.vm_exit = 1
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    posts = rig.posts()
    assert states(posts) == ["pending", "failure"]
    assert f"results/{sha}" in posts[1]
    description = posts[1].split('"description":"')[1].split('"')[0]
    assert len(description) <= 140
    assert "target_url" not in posts[1]


def test_it_skips_a_finished_commit_and_takes_the_next_oldest(rig: Rig):
    first = rig.queue(3)
    second = rig.queue(9)
    for _ in range(3):
        assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == [f"full {first}", f"full {second}"]


def test_it_does_nothing_when_the_queue_is_empty(rig: Rig):
    assert rig.run("--once").returncode == 0
    assert rig.posts() == []
    assert rig.vm_runs() == []


def test_a_ref_with_no_matching_queue_entry_is_not_run(rig: Rig):
    # Anyone with write access can push a ref of this shape; GitHub's list of
    # live entries decides, not the ref.
    sha = rig.queue(12, live=False)
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    assert rig.vm_runs() == []
    assert rig.posts() == []
    assert not (rig.state / sha).exists()
    # Not even fetched into the source repository.
    absent = subprocess.run(
        ["git", "--git-dir", str(rig.source), "cat-file", "-e", f"{sha}^{{commit}}"],
        check=False,
        capture_output=True,
    )
    assert absent.returncode != 0


def test_a_live_entry_is_run_even_after_a_dead_ref_with_an_older_number(rig: Rig):
    rig.queue(2, live=False)
    sha = rig.queue(5)
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == [f"full {sha}"]


def test_a_fork_entry_gets_failure_once_and_is_not_run(rig: Rig):
    sha = rig.queue(13, fork=True)
    for _ in range(2):
        result = rig.run("--once")
        assert result.returncode == 0, result.stderr
    assert rig.vm_runs() == []
    posts = rig.posts()
    assert states(posts) == ["failure"]
    assert f"/statuses/{sha}" in posts[0]
    assert FORK_DESCRIPTION in posts[0]
    assert "land the change on a branch of this repository" in posts[0]
    absent = subprocess.run(
        ["git", "--git-dir", str(rig.source), "cat-file", "-e", f"{sha}^{{commit}}"],
        check=False,
        capture_output=True,
    )
    assert absent.returncode != 0


def test_nothing_runs_while_a_fork_entry_is_live(rig: Rig):
    # GitHub builds the later group on top of the fork's commit, so it holds the
    # fork's code: a same-repository entry behind a fork runs nothing either.
    fork = rig.queue(200, fork=True)
    later = rig.queue(150)
    for _ in range(2):
        result = rig.run("--once")
        assert result.returncode == 0, result.stderr
    assert rig.vm_runs() == []
    assert states(rig.posts()) == ["failure"]
    assert f"/statuses/{fork}" in rig.posts()[0]
    assert f"/statuses/{later}" not in "\n".join(rig.posts())
    # The commit behind the fork holds the fork's code: it is remembered, and
    # never runs even if a later answer still lists it once the fork has left.
    assert (rig.state / later).read_text().strip() == "behind-fork"
    rig.entries = [entry for entry in rig.entries if entry["sha"] == later]
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == []
    # A rebuilt group has a new SHA and runs.
    rebuilt = rig.queue(151)
    rig.entries = [entry for entry in rig.entries if entry["sha"] == rebuilt]
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == [f"full {rebuilt}"]


def test_an_entry_ahead_of_a_fork_is_not_marked_behind_it(rig: Rig):
    ahead = rig.queue(1)
    rig.queue(2, fork=True)
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == []
    assert not (rig.state / ahead).exists()


@pytest.mark.parametrize("flag", ["null_commit", "null_pr"])
def test_a_fork_entry_with_a_null_field_ahead_of_a_same_repository_entry_runs_nothing(
    rig: Rig, flag: str
):
    rig.queue(1, fork=True, **{flag: True})
    same = rig.queue(2)
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    assert rig.vm_runs() == []
    # A null pull request is refused outright; a null head commit still blocks.
    if flag == "null_pr":
        assert not (rig.state / same).exists()
        assert "no pull request" in result.stderr
    else:
        assert (rig.state / same).read_text().strip() == "behind-fork"


def test_a_fork_entry_with_no_head_commit_still_blocks_and_marks_those_behind(
    rig: Rig,
):
    rig.queue(1, fork=True, null_commit=True)
    same = rig.queue(2)
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == []
    assert rig.posts() == []
    assert (rig.state / same).read_text().strip() == "behind-fork"


def test_a_non_bool_fork_flag_runs_nothing(rig: Rig):
    rig.queue(1)
    rig.write_fakes()
    config = json.loads((rig.root / "config.json").read_text())
    node = config["queue"]["data"]["repository"]["mergeQueue"]["entries"]["nodes"][0]
    node["pullRequest"]["isCrossRepository"] = None
    (rig.root / "config.json").write_text(json.dumps(config))
    assert rig.run_keeping_fakes("--once").returncode == 0
    assert rig.vm_runs() == []


def test_a_full_queue_answer_runs_nothing_and_says_why(rig: Rig):
    for number in range(50):
        rig.queue(number + 1)
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    assert rig.vm_runs() == []
    assert "full (50 entries)" in result.stderr


def test_positions_that_are_not_one_to_n_run_nothing_and_say_why(rig: Rig):
    rig.queue(1, position=1)
    rig.queue(2, position=3)
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    assert rig.vm_runs() == []
    assert "not exactly 1 to 2" in result.stderr


def test_a_stored_result_with_a_name_that_is_not_a_sha_is_ignored(rig: Rig):
    rig.write_fakes()
    (rig.state / "result").mkdir(parents=True)
    stored = rig.state / "result" / "zz?x=1"
    stored.write_text("success\nok\n")
    assert rig.run_keeping_fakes("--once").returncode == 0
    assert rig.posts() == []
    assert stored.exists()


def test_a_stored_description_is_posted_as_a_json_value(rig: Rig):
    sha = "a" * 40
    rig.write_fakes()
    (rig.state / "result").mkdir(parents=True)
    (rig.state / "result" / sha).write_text('success\nsay "hi" \\ done\n')
    assert rig.run_keeping_fakes("--once").returncode == 0
    assert len(rig.posts()) == 1
    body = rig.posts()[0].split("--data ")[1]
    value, _ = json.JSONDecoder().raw_decode(body)
    assert value["description"] == 'say "hi" \\ done'


def test_an_open_head_with_a_stored_result_gets_no_pass_through(rig: Rig):
    sha = "b" * 40
    rig.open_heads = [sha]
    rig.write_fakes()
    (rig.state / "result").mkdir(parents=True)
    (rig.state / "result" / sha).write_text("bogus\nx\n")
    assert rig.run_keeping_fakes("--once").returncode == 0
    assert states(rig.posts()) == []


def test_a_fork_entry_behind_a_same_repository_entry_still_runs_nothing(rig: Rig):
    rig.queue(1)
    fork = rig.queue(2, fork=True)
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == []
    assert states(rig.posts()) == ["failure"]
    assert f"/statuses/{fork}" in rig.posts()[0]


def test_entries_run_in_queue_order_not_in_ref_number_order(rig: Rig):
    # Pull request 9 is first in the queue although its number is higher.
    second = rig.queue(3, position=2)
    first = rig.queue(9, position=1)
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == [f"full {first}"]
    assert second not in "".join(rig.vm_runs())


def test_entries_without_a_position_run_in_the_order_of_the_nodes(rig: Rig):
    rig.positions = False
    first = rig.queue(9)
    rig.queue(3)
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == [f"full {first}"]


def test_a_fork_among_entries_without_a_position_marks_every_entry(rig: Rig):
    # With no positions nothing says which entries sit ahead of the fork, so
    # every same-repository entry is remembered as behind it and never runs.
    rig.positions = False
    ahead = rig.queue(1)
    fork = rig.queue(2, fork=True)
    behind = rig.queue(3)
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == []
    assert states(rig.posts()) == ["failure"]
    assert f"/statuses/{fork}" in rig.posts()[0]
    for sha in (ahead, behind):
        assert (rig.state / sha).read_text().strip() == "behind-fork"
    rig.entries = [entry for entry in rig.entries if not entry["fork"]]
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == []


@pytest.mark.parametrize("error", [True, "http"])
def test_a_graphql_error_runs_nothing(rig: Rig, error: str | bool):
    rig.queue(14)
    rig.queue_error = error
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    assert rig.vm_runs() == []
    assert rig.posts() == []
    assert "running nothing" in result.stderr
    # Retried next cycle, once GitHub answers.
    rig.queue_error = False
    assert rig.run("--once").returncode == 0
    assert len(rig.vm_runs()) == 1


def test_an_unlisted_pull_request_answer_runs_nothing(rig: Rig):
    rig.queue(15)
    rig.write_fakes()
    config = json.loads((rig.root / "config.json").read_text())
    config["queue"] = {"data": {"repository": {"mergeQueue": None}}}
    (rig.root / "config.json").write_text(json.dumps(config))
    assert rig.run_keeping_fakes("--once").returncode == 0
    assert rig.vm_runs() == []


def test_open_pull_request_heads_get_the_pass_through_status_exactly_once(rig: Rig):
    heads = ["a" * 40, "b" * 40]
    rig.open_heads = heads
    for _ in range(3):
        result = rig.run("--once")
        assert result.returncode == 0, result.stderr
    posts = rig.posts()
    assert states(posts) == ["success", "success"]
    for sha, line in zip(heads, posts, strict=True):
        assert f"/statuses/{sha}" in line
    assert all("Runs on the test VM in the merge queue" in line for line in posts)
    assert all('"context":"Full suite"' in line for line in posts)
    assert rig.vm_runs() == []
    # A new head is posted on its own, the old ones are not posted again.
    rig.open_heads = [*heads, "c" * 40]
    assert rig.run("--once").returncode == 0
    assert len(rig.posts()) == 3


def test_a_failed_open_head_post_is_retried_and_a_pr_list_error_posts_nothing(rig: Rig):
    rig.open_heads = ["d" * 40]
    rig.open_error = True
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    assert rig.posts() == []
    rig.open_error = False
    assert rig.run("--once").returncode == 0
    assert states(rig.posts()) == ["success"]


def test_a_pull_request_whose_head_is_a_queue_commit_gets_no_pass_through(rig: Rig):
    # Anyone can fetch a public queue ref and open a pull request from it; the
    # real result must decide that commit, never the pass-through.
    sha = rig.queue(7)
    rig.open_heads = [sha]
    rig.vm_exit = 1
    assert rig.run("--once").returncode == 0
    assert states(rig.posts()) == ["pending", "failure"]
    assert "Runs on the test VM" not in "\n".join(rig.posts())


def test_a_head_under_a_queue_ref_with_no_live_entry_gets_no_pass_through(rig: Rig):
    sha = rig.queue(7, live=False)
    rig.open_heads = [sha]
    assert rig.run("--once").returncode == 0
    assert rig.posts() == []


def test_a_head_with_a_state_file_gets_no_pass_through(rig: Rig):
    sha = "f" * 40
    rig.state.mkdir()
    (rig.state / sha).write_text("success\n")
    rig.open_heads = [sha]
    assert rig.run("--once").returncode == 0
    assert rig.posts() == []


def test_a_fork_pull_request_head_gets_no_pass_through(rig: Rig):
    rig.fork_heads = ["a" * 40]
    rig.open_heads = ["b" * 40]
    for _ in range(2):
        assert rig.run("--once").returncode == 0
    posts = rig.posts()
    assert len(posts) == 1
    assert f"/statuses/{'b' * 40}" in posts[0]
    assert "a" * 40 not in "\n".join(posts)


def test_a_failed_queue_read_posts_no_pass_through(rig: Rig):
    rig.open_heads = ["c" * 40]
    rig.queue_error = True
    assert rig.run("--once").returncode == 0
    assert rig.posts() == []
    rig.queue_error = False
    assert rig.run("--once").returncode == 0
    assert states(rig.posts()) == ["success"]


def test_a_full_answer_logs_a_warning(rig: Rig):
    rig.fork_heads = [f"{index:040x}" for index in range(100)]
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    assert "WARNING: GitHub listed 100 open pull requests" in result.stderr
    assert rig.posts() == []
    rig.fork_heads = []
    assert "WARNING" not in rig.run("--once").stderr


def test_it_refuses_a_key_folder_others_can_write(rig: Rig):
    rig.root.chmod(0o770)
    result = rig.run("--once")
    assert result.returncode == 1
    assert "writable by group or others" in result.stderr
    assert rig.calls() == []


def test_the_key_checks_repeat_before_each_signing(rig: Rig):
    # The key turns readable after the first signing: the second is refused.
    rig.queue(5)
    rig.expires_at = "2001-01-01T00:00:00Z"
    rig.write_fakes()
    executable(
        rig.bin / "openssl",
        "#!/usr/bin/env bash\n"
        f'echo "$*" >> "{rig.openssl_log}"\n'
        "cat > /dev/null\n"
        f'chmod 644 "{rig.key_file}"\n'
        "printf fakesignature\n",
    )
    result = rig.run_keeping_fakes("--once")
    assert "readable by group or others" in result.stderr
    assert len(rig.openssl_log.read_text().splitlines()) == 1
    assert rig.vm_runs() == []


def test_it_refuses_a_state_folder_it_cannot_write(rig: Rig):
    blocker = rig.root / "blocker"
    blocker.write_text("a file, not a folder")
    rig.extra_env["MB_QUEUE_STATE"] = str(blocker / "state")
    rig.queue(5)
    result = rig.run("--once")
    assert result.returncode == 1
    assert "cannot create and write the state folder" in result.stderr
    assert rig.calls() == []
    assert rig.vm_runs() == []


def test_a_failed_final_post_is_retried_without_running_again(rig: Rig):
    sha = rig.queue(5)
    rig.write_fakes()
    # The pending post works; the final one fails: the VM script flips the fake.
    config_path = rig.root / "config.json"
    executable(
        rig.root / "test-vm.sh",
        "#!/usr/bin/env bash\n"
        f'echo "$*" >> "{rig.vm_log}"\n'
        f'sed -i.bak \'s/"post_fails": false/"post_fails": true/\' "{config_path}"\n',
    )
    assert rig.run_keeping_fakes("--once").returncode == 0
    assert states(rig.posts()) == ["pending", "success"]
    assert not (rig.state / sha).exists()
    assert (rig.state / "result" / sha).exists()
    # Posting works again: the stored result goes out, the suite does not rerun.
    rig.post_fails = False
    assert rig.run("--once").returncode == 0
    assert rig.vm_runs() == [f"full {sha}"]
    assert states(rig.posts()) == ["pending", "success", "success"]
    assert (rig.state / sha).read_text().strip() == "success"
    assert not (rig.state / "result" / sha).exists()
    assert rig.run("--once").returncode == 0
    assert len(rig.posts()) == 3


def test_it_refuses_a_key_file_others_can_read(rig: Rig):
    rig.queue(4)
    result = rig.run("--once", key_mode=0o644)
    assert result.returncode == 1
    assert "readable by group or others" in result.stderr
    assert rig.calls() == []
    assert rig.vm_runs() == []


def test_it_refuses_a_missing_key_file(rig: Rig):
    rig.key_file.unlink()
    result = rig.run("--once")
    assert result.returncode == 1
    assert "does not exist" in result.stderr
    assert rig.calls() == []


def test_it_refuses_a_key_file_that_is_a_symlink(rig: Rig):
    real = rig.root / "real.pem"
    real.write_text("-----BEGIN FAKE KEY-----\n")
    real.chmod(0o600)
    rig.key_file.unlink()
    rig.key_file.symlink_to(real)
    result = rig.run("--once")
    assert result.returncode == 1
    assert "is a symlink" in result.stderr
    assert rig.calls() == []


def test_it_refuses_a_key_file_another_user_owns(rig: Rig):
    # Cannot chown without root, so the script's `id -u` answers another user.
    executable(rig.bin / "id", "#!/usr/bin/env bash\necho 4242424\n")
    result = rig.run("--once")
    assert result.returncode == 1
    assert "not owned by the user running this script" in result.stderr
    assert rig.calls() == []


def test_it_refuses_to_start_without_an_app_id(rig: Rig):
    rig.extra_env["MB_QUEUE_APP_ID"] = ""
    result = rig.run("--once")
    assert result.returncode == 1
    assert "MB_QUEUE_APP_ID" in result.stderr


def test_the_jwt_and_token_go_to_curl_on_stdin_never_in_argv_or_output(rig: Rig):
    rig.queue(5)
    rig.open_heads = ["e" * 40]
    result = rig.run("--once")
    assert result.returncode == 0, result.stderr
    assert rig.posts()
    stdin = rig.curl_stdin.read_text()
    bearers = [
        line.removeprefix("Authorization: Bearer ")
        for line in stdin.splitlines()
        if line.startswith("Authorization: Bearer ")
    ]
    jwt = bearers[0]
    assert jwt.count(".") == 2
    assert INSTALLATION_TOKEN in bearers
    # The JWT and the token sit in no argv and in no output.
    argv = "\n".join(rig.calls()) + (rig.openssl_log.read_text())
    everything = argv + result.stdout + result.stderr
    for secret in (jwt, INSTALLATION_TOKEN, jwt.split(".")[2]):
        assert secret not in everything
    assert "--header @-" in argv
    assert "Bearer" not in argv
    # The signing input went to openssl on stdin, not on a command line.
    header, payload, _ = jwt.split(".")
    assert f"{header}.{payload}" in (rig.root / "openssl.stdin").read_text()
    assert f"{header}.{payload}" not in argv
    assert "dgst -sha256 -sign" in rig.openssl_log.read_text()


def test_the_jwt_claims_are_the_app_id_and_ten_minutes(rig: Rig):
    rig.queue(5)
    assert rig.run("--once").returncode == 0
    stdin = rig.curl_stdin.read_text()
    jwt = next(
        line.removeprefix("Authorization: Bearer ")
        for line in stdin.splitlines()
        if line.startswith("Authorization: Bearer ")
    )
    header, payload, signature = jwt.split(".")
    assert "=" not in jwt and "+" not in jwt and "/" not in jwt

    def decode(part: str) -> dict:
        return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))

    assert decode(header) == {"alg": "RS256", "typ": "JWT"}
    claims = decode(payload)
    assert claims["iss"] == 12345
    assert claims["exp"] - claims["iat"] == 600
    assert base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4)) == (
        b"fakesignature"
    )


def test_the_installation_token_is_reused_until_five_minutes_remain(rig: Rig):
    rig.queue(5)
    assert rig.run("--once").returncode == 0
    minted = [c for c in rig.calls() if c.endswith("/access_tokens")]
    assert len(minted) == 1
    assert len([c for c in rig.calls() if c.endswith("/installation")]) == 1


def test_the_installation_token_is_renewed_when_under_five_minutes_remain(rig: Rig):
    rig.queue(5)
    rig.expires_at = "2001-01-01T00:00:00Z"
    assert rig.run("--once").returncode == 0
    minted = [c for c in rig.calls() if c.endswith("/access_tokens")]
    assert len(minted) > 1


def test_dry_run_posts_and_runs_nothing_and_prints_json_lines(rig: Rig):
    sha = rig.queue(6)
    result = rig.run("--once", "--dry-run")
    assert result.returncode == 0, result.stderr
    lines = [json.loads(line) for line in result.stdout.splitlines()]
    assert [line["event"] for line in lines] == ["fetch", "post", "run"]
    assert lines[1]["state"] == "pending"
    assert lines[2]["sha"] == sha
    assert rig.posts() == []
    assert rig.vm_runs() == []
    assert not rig.state.exists()


def test_a_dropped_group_stops_the_run_and_posts_nothing_more(rig: Rig):
    sha = rig.queue(11)
    ref = PR_REF.format(n=11, sha=sha)
    docker_log = rig.root / "docker.log"
    executable(
        rig.bin / "docker",
        "#!/usr/bin/env bash\n"
        f'echo "$*" >> "{docker_log}"\n'
        '[ "$3" = pgrep ] || exit 0\n'
        "echo 4242\n",
    )
    rig.vm_exit = 0
    rig.write_fakes()
    executable(
        rig.root / "test-vm.sh",
        "#!/usr/bin/env bash\n"
        f'echo "$*" >> "{rig.vm_log}"\n'
        "trap 'exit 143' TERM\n"
        "sleep 30 &\nwait\n",
    )
    dropper = subprocess.Popen(
        ["bash", "-c", f"sleep 2; git --git-dir '{rig.public}' update-ref -d '{ref}'"]
    )
    try:
        result = rig.run_keeping_fakes("--once")
    finally:
        dropper.wait()
    assert result.returncode == 0, result.stderr
    assert states(rig.posts()) == ["pending"]
    log = docker_log.read_text()
    assert f"exec {rig.container} pgrep -f {sha}" in log
    assert f"exec {rig.container} kill -TERM 4242" in log
    assert (rig.state / sha).read_text().strip() == "dropped"


def test_the_script_is_executable():
    assert SCRIPT.stat().st_mode & stat.S_IXUSR


def test_the_state_folder_defaults_under_home_not_the_checkouts():
    text = SCRIPT.read_text()
    assert "$HOME/.local/state/metrics-book/merge-queue" in text
    assert "$checkouts/queue" not in text


def test_the_service_limits_accidents_but_keeps_the_docker_socket():
    unit = SCRIPT.with_name("merge-queue.service").read_text()
    for line in (
        "PrivateTmp=yes",
        "ProtectSystem=strict",
        "ProtectHome=read-only",
        "NoNewPrivileges=yes",
        "ReadWritePaths=/srv/mb.git /srv/checkouts",
    ):
        assert line in unit.splitlines()
    # /run stays visible, so test-vm.sh reaches Docker's socket.
    assert "InaccessiblePaths" not in unit
    assert "PrivateDevices" not in unit
