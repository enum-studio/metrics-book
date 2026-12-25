# After a deploy

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you deploy, verify a deployment or hand over a first deploy.

### After a deploy

A first deploy is not finished until monitoring runs. The stack starts without
it, because a person installs its collector as root. Give that person the
commands of step 9 in `/docs/deploy/vm/`, then run `mb ops doctor` and
`mb verify --url URL --sha SHA --first-deploy`. Report every check that fails
or did not run, and never leave monitoring out of the handover because the
pages already work.

Before merging, run `mb verify-baseline --url URL`. It writes private numbers to
`.metrics_book/state/verify_baseline.json`, which git ignores.
After deploying, run `mb verify --url URL --sha SHA --baseline .metrics_book/state/verify_baseline.json --pr-body FILE`.
The reviewer checks the result's SHA and PR-body SHA-256 against the pull request.
Use `none` or `- metric_name: reason` under its single expected_changes heading.
Zero comparisons and unanswered metrics fail. Passing results report counts only.
In the project's checkout it also lists what the two commits change in `apps/`
(`app_permissions`): which roles gain or lose a permission, what a permission
covers and unmasks, and each other key of an app's file, such as `origin` or
`attributes`, before and after. Show the reviewer that list. For a pull request,
before the merge, `mb verify --permissions-from BASE_SHA --sha HEAD_SHA --json`
gives it with no deployment or credential. It evaluates no policy, so a change to
a policy alone shows as a changed file, and it fails nothing.
Supply the project's `agent_readonly` API key through your secret store as
`MB_API_KEY`, with its deployment in `MB_URL`. Read `mb help verify` for setup.
Report a failing check and the command a person runs to recover. Never roll back
or open a revert pull request to fix production yourself.
