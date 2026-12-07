# The full suite runs in a merge queue, on the test VM

Decided 7 December 2026.

**A pull request lands through GitHub's merge queue. The queue's commit runs
the full suite, `mb check --all --e2e`, on the test VM before `main` moves.**
The light gate stays on Actions and stays under a minute, because Actions
minutes cost money (`docs/decisions/release.md`). `main` went red twice in one
day from failures only the full suite sees, so the full suite has to run before
a merge, not after it.

- `.github/workflows/ci.yml` and `sign-off.yml` also run on `merge_group`.
- The required check `Full suite` is a commit status, never a workflow. A
  GitHub App that only the VM holds posts it, and the ruleset pins the required
  check to that app. No workflow has a job or step of that name or the
  `statuses: write` permission (`apps/cli/tests/release/test_ci_workflows.py`).
  A workflow could not be trusted to post it: `merge_group` workflows run from
  the queue commit, so a pull request could change one to pass, and a required
  check with no source app is satisfied by any poster.
- `stack/dev/merge-queue.sh` runs on the VM as a systemd service, as the
  `mb` user that runs proofs, which can use Docker's socket and so is
  root-equivalent. Each cycle it reads the open pull request heads, then the
  queue refs and GitHub's GraphQL API for the live merge queue entries, in
  queue order, and then posts `success` ("Runs on the test VM in the merge
  queue") on open heads of pull requests from this repository only, so a pull
  request can enter the queue. It never posts that on a fork's head, on a
  commit under a queue ref, on a live entry's head commit or on a finished one.
  It runs `test-vm.sh full <sha>` one commit at a time, only when the commit is
  a live entry's head commit. If any live entry is from a fork, it posts one
  `failure` on each such entry and runs nothing that cycle, since the groups
  behind it contain the fork's code. Any API error runs nothing. A run's result
  is stored, then posted, then the commit counts as finished; a failed post is
  retried without a rerun.
- The app has Commit statuses read and write, Pull requests read, Merge queues
  read and Metadata read, installed on this one repository. Its private key is
  a file with mode 600 that a person writes; the script signs a ten-minute JWT
  with it and exchanges that for an hour-long installation token, in memory.

**Why not a self-hosted runner.** On a public repository a fork's pull request
can retarget a self-hosted runner to run its code, and this VM also hosts the
public demo.

**What the poller does run, plainly.** It runs commits from this repository's
own branches, queued by a writer, as root-equivalent code on the test VM: the
test container is privileged, the `mb` user can use Docker's socket, and the
checkouts are mounted read-write, so a queue commit can also rewrite the
poller. The service unit limits accidents; it does not contain a hostile queue
commit or a compromised poller. The same VM serves the public demo. Writers
are trusted and can queue a fork's pull request, but forks never run: a fork's
pull request never gets `Full suite` on its head, so it cannot enter the
queue, and a fork's entry that is live anyway is refused, with everything
queued behind it, from GitHub's own answer, not from a ref name. The poller does not accept a ref
because of its name: anyone with write access can push a ref of that shape.
It trusts GitHub's API for which entries are live and whether they are forks.
`docs/security/threat_model.md` (The test VM and the merge queue) has the
boundary.

**What it costs.** The queue waits about 20 minutes per pull request, one at a
time. The app's key is a credential on the VM that can set statuses on this
repository; a person writes it and no agent reads it (rule 12 of `AGENTS.md`).
The outbound calls to `api.github.com` are development tooling on the VM, not
product code, and the stack's own outbound rules do not apply to them.

**The pull request template.** It now names "the person steering" instead of
"I have read the diff". Martin chose this on 7 December 2026: agents write the
code, people set taste and design, and machines prove the code, which is what
the merge queue does. A reviewer's reading of every line is no longer the
claim. This stops being right when the machine proof misses a class of
failure that only a person reading the diff would catch, such as a security
review finding that tests did not, or the queue passing a change that broke
`main`.

**When this stops being right.**
- The queue's wait becomes the bottleneck: pull requests arrive faster than
  the VM can pass them. Then batch queue groups, or shorten the
  suite.
- GitHub offers required checks per event, so a check can run on `merge_group`
  without a skipped job counting as a pass and without an app to pin.
- The VM stops being the place the suite runs.
- GitHub makes a queue head equal to an existing pull request head. The poller
  assumes queue commits are always new commits, so the pass-through on open
  heads never lands on a queue commit.
- The `main` ruleset's bypass list gains an actor for the merge queue's
  required check, or `Full suite` stops being pinned to the app's integration
  id. Either lets something other than this VM turn the check green.
- A person outside the trusted writers can queue. Then the poller must stop
  running queue commits as root-equivalent code on a VM that serves the demo.
