# Verify export review through read-only GitHub metadata

Issue 08 exposes `ReviewDeployment`, `inspectSyncReview`, `definitionDigest`,
`createSyncReviewVerifier` and `readSyncReview`. There is no migration beyond 0039. Issue 09 consumes the same binding as `verifySync` and `decideSync`.

Issue 14 mounts `verifyRoutes(authenticate, apiResource, {act, read})` at
`/api/v1/verify`. `act` is the existing audited Cerbos ops action. `read` calls
`readSyncReview` with trusted deployment configuration. The GET adapter accepts
no selectors, writes no verification evidence and never queues work. The OpenAPI
generator registers its schema until 14 owns registration in `app.ts`.

Issue 16 supplies an immutable deployment loaded from deployed project files,
never request input. `enabled` comes from the project's loaded sync declarations.
Bind repository, branch, SHA, all declared sync owners and both digests before
starting the verifier. The verifier requires every sync owner to be among the
owners of `syncs.yml` in the protected base.
`ownership_digest` is SHA-256 of the first existing CODEOWNERS file's bytes,
matching issue 01. `definitionDigest` hashes compact JSON of sorted
`[path, git_blob_sha]` pairs for syncs.yml, secrets.yml, stack.yml and files under access/,
transform/, semantic/, jobs/ and pipelines/. Sorting uses JavaScript string
ordering, without a locale. The deployment must independently compute this
inventory from its built files. Do not copy an asserted digest from a caller.
Generated `transform/target/`, `transform/dbt_packages/`, `transform/logs/`
and `semantic/.anfra/` stay out of the hash. Components named `__pycache__`,
`.git` or `.DS_Store`, starting with `.env` or ending with `.key` are excluded
before files are read. Review refuses tracked entries under these paths within
the covered inventory with `sync.review_unverified`.

Syncs with declared dbt packages require a tracked `transform/package-lock.yml`.
`mb check` and `mb build` refuse `sync.package_lock_untracked` otherwise.
Run `mb packages lock --dry-run --json`, then `mb packages lock --json` and
commit the lock. Review unknown package pins manually first. Stale, ignored,
nonregular and uncommitted locks refuse before build. For a sync image built
through `mb build`, every installed dbt package is a Git commit named by a full
SHA-1 in a lock covered by the reviewed digest. Changing package files needs a
lock change and fresh review. Known package versions also match the core table.
Known packages at versions outside the table use their known repository and a
full locked revision reviewed by a person.
A SHA does not prove that a commit is safe. For unknown packages, it does not
prove membership in that repository's history. Those packages stay a human review.
Generated locks refuse comments and extra fields before previews.
The host validates package files before building images. Docker failures retain
their process exit reason. Docker output cannot create a host refusal or advice.
The build refuses if dbt rewrites the lock or installed folders, project names
or HEADs differ from it. Git metadata is removed only after those checks.
The observer packaging test starts its inspector before the observer. Inside the
container it measures from a marker immediately before the alarm is armed to
observer exit, requiring at least eight seconds and less than ten. The upper
bound allows scheduling slack. Container startup is outside that interval.
It also checks lock release and child cleanup after the completed refusal.

Start the trusted verifier before admitting exports with `await start(onFailure)`.
It refreshes on startup and every 60 seconds, coalesces concurrent refreshes,
and writes audited evidence with a 300-second lifetime through issue 05.
Failed inspection invalidates evidence and outstanding grants through the same
operation. Database failure propagates to startup or `onFailure`; that callback
must alert and prevent admission until invalidation succeeds. `stop()` awaits
in-flight work. Host refresh and token rotation stay outside batch admission.

Issue 16 declares and injects a fine-grained personal access token only for
api. Scope it to this one repository with Administration: read, Contents: read
and Pull requests: read. The token has no write permissions and is never sent
to jobs. Token renewal is outside this adapter; restart it with the replacement
credential. Missing permissions return sync.review_unverified and never
authorize an export.

The adapter supports GitHub.com classic protection that requires up-to-date
heads (`required_status_checks.strict`), a deployment at the branch tip, and a
two-parent PR merge commit whose tree equals the reviewed head's. It verifies current owner write permission,
head-bound owner approvals, the first-parent ownership gate, all three ownership
locations and both deployed digests. It requires every trusted individual owner
to approve and refuses an approval by the PR author. Pattern matching follows
issue 01. All trees must be complete and contain regular files or directories.

Unsupported hosts, rulesets, team membership, squash/rebase merges, paginated or
oversized metadata, links or submodules on covered paths, unavailable protection
and lost host permissions fail closed. Team membership requires additional
organization visibility beyond the approved repository credential. A project
without sync declarations makes no review request and needs no host credential
or project-format change. This metadata client accepts responses up to 8 MiB;
the shared guarded fetcher's default remains 64 KiB. Existing Phase 10 baseline,
roles, PR-body, doctor, budget and closed-period checks remain in place.

Host endpoints are fixed GETs under https://api.github.com/repos/OWNER/REPO:
branches/BRANCH, branches/BRANCH/protection, rules/branches/BRANCH,
git/commits/SHA, commits/SHA/pulls, pulls/NUMBER, pulls/NUMBER/reviews,
contents/LOCATION, collaborators/LOGIN/permission and git/trees/TREE_SHA.
The guarded fetcher refuses redirects and private addresses. Caller input never
chooses a host or credential. No host mutation endpoint is implemented.

Round 1's code and security reviews record the review findings
and required corrections. Verification writes reuse issue 05; the HTTP adapter
receives a read closure. The issue's security tests cover actual HTTPS traffic,
API keys, Cerbos and Postgres.

The proof walks first parents from the deployed SHA to the operator-recorded
`activation_sha`, at most six merges. Each merge passes the per-merge proof with
byte-identical effective CODEOWNERS (docs/decisions/reverse_etl.md, 'The review
proof is anchored in history').

Any new merge changes the deployed SHA and pauses exports until issue 16's
startup verifier establishes fresh evidence for that deployment. A slow GitHub
can pause exports too: a cold refresh waits on up to 54 requests in turn, each
allowed 5 seconds plus its address lookup, which can outlast the 300-second
evidence. This fails closed. Live smoke
checks remain open for Martin: confirm the selected GitHub API version is
accepted, confirm the empty bypass-allowance response shape, confirm that
approval dismissal is reflected after the base branch is retargeted,
confirm fine-grained PAT responses omit `x-oauth-scopes`, and confirm GitHub
accepts `required_status_checks.strict` with an empty list of required checks.
