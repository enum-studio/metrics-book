# Release, deploy and retire

These are the Phase 10 release decisions. The release workflow and packaging are implemented; the first public release has not shipped.

Before tagging the merge commit, six things pass on that commit. Only the targeted VM runs of 3 and the browser tests of 5 may have passed on another commit with exactly the same files, made before it (Naming what did not run, below):

1. `uv run python apps/cli/scripts/release.py verify <version>`, which checks that every version source names the version.
2. `release_dry_run.py --version <version>`, which builds the release and starts its api image, with `--native-only` on a test server (A light dry run, below).
3. The targeted VM runs, through `stack/dev/test-vm.sh proof`: every `*_security_test` file of the areas the release changed since the previous tag (`git diff --name-only v<previous>..HEAD`), with pytest or Vitest as the file is, and `stack/runner/tests/jobs/incremental_chain_security_test.py` (The incremental sequence before each release, below).
4. `release.py checks-run <version>`, a step you run before tagging (nothing in `release.yml` calls it): it fails unless the newest `release-checks` run on this commit has finished green (Run the release checks before the tag, below). Start that run by hand when the merge lands; it needs no test server.
5. The web's browser tests, on a test server: `stack/dev/test-vm.sh proof --minutes 60 <sha> -- pnpm --dir apps/web test:browser --maxWorkers 4` (The web's unit tests in two halves, below).
6. A run of the release workflow by hand, started last: `gh workflow run release.yml --ref main -f ref=<full sha>` (Build and scan as the release does, below).

Every release ends with the public demo on it. Once the release workflow has published the wheel and the images, the demo moves with `stack/dev/demo.sh deploy <version>` on the demo host, and someone uses it as a visitor ([Use it as a visitor](../operations/public-demo.md#use-it-as-a-visitor)). No release needs a question of its own for this: a maintainer decided on 29 December 2026 that the demo always moves with a new release. The release is not done before the visit is. Then the older stacks go: the one the demo just left stays as the way back, and every stack before it is removed without asking.

No full suite runs at a release. `release.py verify --heavy` runs one when a maintainer asks for it: `uv run --frozen mb check --all --json`, then `uv run --frozen pytest stack/e2e -q -n 4 --dist loadgroup`, stopping at a failure.
Both use `release_proof_environment()` with `MB_TEST_ROTATION=all`,
`MB_WARNING_SWEEP=full` and `MB_E2E_UPGRADES=full`. Runner, CLI, monitoring,
stack, api, web and e2e suites inherit that environment. JSON reports
`full_test_rotation: true`.
`release_proof_environment` has one caller, `release.py`'s `verify_heavy_proofs`.
GitHub Actions runs the release check set first (`release-checks.yml`: ruff, mypy and the fast suite for Python, then ESLint, the type checks, the API unit tests and the web's unit tests that open no browser), then `check-tag`, builds and publishes. Every job that builds or publishes needs it, so a red check set publishes nothing. A maintainer can run it by hand before tagging. The full suite stays on the test VM. Pull requests and pushes to main get only the light gate in `ci.yml`, which finishes in under a minute because the owner pays for Actions minutes.
E2e runs outside `mb check` because the full release proof can exceed its deliberate 1,800 second deadline. The ordinary check deadline stays unchanged.

## Run the release checks before the tag

**`release.py checks-run <version>` passes on the commit to be tagged before the tag is pushed.** It asks GitHub (`gh run list --repo enum-studio/metrics-book --workflow release-checks.yml --commit <HEAD>`), keeps the runs whose `headSha` is HEAD, and passes only when the newest of them has finished with conclusion `success`; an older green run does not save a newer red or unfinished one. Otherwise it fails with `release.checks_not_green`, naming the runs it found, or the reason when `gh` answered with something it cannot read. The `--repo` flag keeps a fork's run, picked up through `GH_REPO`, from counting. Start the run by hand when the merge lands (Actions, release-checks, Run workflow on `main` while HEAD is its tip, or `gh workflow run release-checks.yml`). It takes 3 to 4 minutes on GitHub's runners and uses no test slot.

The check set also runs as the first job of `release.yml`, but after the tag, where a red result can no longer save it: a published tag is never moved or deleted, so a lint or type error found there costs the version. Of the eight tags from 0.5.20 to 0.5.27, 0.5.22 (lint) and 0.5.27 (mypy) were lost this way. `check-tag` stays as it is, because the workflow runs it after its own check job, with a token that cannot list runs. A run counts only for the commit it ran on, so a merge to `main` after the run needs a new one. A hand run of the workflow takes no `ref` input, only the call from `release.yml` does: with a `ref`, a run could check one commit while GitHub filed it under the tip of the branch it was started on, and count as green for a commit it never checked. Nothing in the security runs or the release rule is loosened: this adds a requirement.

Stops being right when `main` gets the whole check set before every merge.

## The names app.css promises

**`check-tag` refuses a release that drops a name `packages/kit/promise.yml` had at the last tag, unless the version is a breaking one.** The test on a branch holds the stylesheet to the file, but a change can edit both. An app of an organisation's own cannot be read, so the last release is what to compare with. A release without the file promised nothing. `mb check` asks no git history for this. Stops being right when apps declare which names they use and `mb check` can read them.

## Build and scan as the release does, before the tag

**The release workflow runs once by hand on the exact commit, right before the tag, and finishes green.** `gh workflow run release.yml --ref main -f ref=<full sha>` builds both images for amd64 and arm64, each on a machine of that kind, and scans all four with the newest vulnerability list. A run by hand publishes nothing. It took 9 minutes on 23 December 2026 and uses no test server.

That day the release of 0.5.35 stopped at this scan, after the tag. An advisory for the sign-in library had come out 12 hours before. A dry run on an earlier commit of the release had passed 4 hours before, with a list on the test server that did not have the advisory yet. A dry run on a test server also scans amd64 only. A published tag is never moved, so the version was lost.

An advisory can still come out between this run and the tag, which is why it runs last. The dry run stays: it proves the signatures, the start of the api image and the installed wheel, which this run does not.

Stops being right when the workflow scans the images before a tag exists.

## A light dry run

**`release_dry_run.py` builds and checks the release and runs no test suite.** It proves the registry, the builder, both images with their attestations and signatures, that the api image starts, the wheel and sdist with `mb check` in a new project, both npm packages and the docs archive. Its `--heavy` flag first runs `verify_heavy_proofs`, as `release.py verify --heavy` does. On 17 December 2026 the 0.5.19 dry run spent over 40 minutes in `mb check --all` and the end-to-end suite before building anything, and Martin ruled full suites out of a release: a release gets the targeted VM runs named at the top of this file, and the build-only dry run took under 8 minutes on the test VM.

**The dry run starts the native api image with no network and no environment.** It runs `node dist/db/migrate.js` and `node dist/main.js`, as the image's CMD does, each in a container of its own name, and passes only when each gets as far as refusing its first missing setting (`Error: <NAME> is not set`). It fails with `dry_run.api_image_start` on `ERR_MODULE_NOT_FOUND`, `ERR_PACKAGE_PATH_NOT_EXPORTED` or `SyntaxError`, matched on the output rather than the exit code, and names a failed pull, a container Docker could not start and an entry past 300 seconds apart from those. 0.5.19 shipped an api image that crashed at its first import (#751): no step a tag required started the image. The check proves what the api imports at start; a module it loads later, on a request, is not covered.

**The dry run scans with a vulnerability list it fetches itself.** The image scan elsewhere keeps its list in `~/.cache/mb/trivy` and uses it for up to a day. The dry run gives the scan an empty folder of its own, so it gets the newest list, and removes the folder at the end. Its result says when the list was built (`vulnerability_list`). A refusal names each finding that stops the release.

**On the test servers the proof is `--native-only`.** They are amd64, where the arm64 images build under emulation: on 19 December 2026 a two-platform dry run did not finish within a proof's 60 minutes, and the same commit passed with `--native-only` in 4 minutes. The release workflow still builds both platforms, each on a native runner.

**One dry run at a time on a Docker host.** Its registry and builder have fixed names, so a second run refuses with `dry_run.already_running` before it makes anything, and a run removes only a registry or builder its own create made. On 17 December 2026 a second run's cleanup removed the registry of a 0.5.20 dry run in progress.

**The builder's cache outlives the dry run, up to 20 GB.** Its state volume `buildx_buildkit_mb_p10_05_builder0_state` stays so the next dry run on that server starts warm. `mb dev clean` does not remove it, since it carries no test label. BuildKit's own limit is a share of the disk, and by 22 December 2026 the volume held 63 GB on one test server, so the dry run gives its builder a limit of 20 GB. A volume that is already larger shrinks at the next dry run on that server.

Stops being right when a full suite runs before every tag.

## The web's unit tests in two halves

**The web's unit tests that open no browser run in `release-checks.yml`; the files that open one run on a test server before each release.** `pnpm --dir apps/web test:unit` runs the first half and `test:browser` the second. `apps/web/scripts/unit-files.ts` sorts a file by whether it imports `@playwright/test`, so a new test lands in one half by itself, and a test holds the two halves together to every file Vitest finds. GitHub's runner has no browser installed: a file sorted wrongly fails there, it is not skipped.

Until 0.5.32 no workflow ran the web's unit tests, and three files were red on `main` at that release. `look_tokens.test.ts` and `kit-specimen.test.tsx` read files and take about 5 seconds, so they also run on every pull request, in the preview bundle's job. `link-card-browser.test.tsx` opens a browser, so only the server run finds one like it.

Measured on 22 December 2026: the job on GitHub took 203 seconds, 158 of them tests, beside a TypeScript job of 208 seconds, so the check set takes no longer than before. The 43 browser files took 395 seconds with 4 workers on a test server under load. That run found two tests that failed only on a busy machine, `link-card-browser` and `open_security_test`; both got an extra wait, which has not been proven under load yet. A browser test that fails there is a bug in the test or the app, not a reason to run it again until it passes.

Stops being right when the browser half fits the release checks' time.

## The incremental sequence before each release

**Run `uv run pytest stack/runner/tests/jobs/incremental_chain_security_test.py` on the test VM before each release, on the commit to be tagged or an earlier one with exactly the same files.** It takes one project with incremental models through real chains, from a first build to a rebuild of everything, and after each one reads the mart as two people through the api, Cerbos and anfra. One test does it with a pipeline in the raw lake beside one in the build file. On 15 December 2026 a release passed every test and locked a live project's columns on the second run of its incremental models: only a person's query showed it, and no test made one after a second chain. It is named because the release's changed areas may not include the chain, and `release.py verify --heavy`, which runs it with every security test, runs only on request. Its short test, three chains, also runs in `mb check` for a change to the chain, transform, the lineage step or its rules, publish, the DuckDB warehouse or the dbt macros `mb init` writes (`INCREMENTAL_SOURCES` in `apps/cli/src/metrics_book/checks/light.py`).

Stops being right when a full suite runs before every tag.

## Naming what did not run

**`release.py security-runs <version>` passes on the commit to be tagged before the tag is pushed.** Give it each targeted run's result folder, copied from the server: `--results <folder>`, once per run, holding `summary.json` and `log.txt`. It names every `*_security_test` file that did not run, and exits 1 while one the release needs has not run whole and green: every file of an area changed since the previous tag, `stack/e2e` and `stack/tests` when anything in the stack changed, and the incremental chain test. A version bump alone changes no area, and a changed file that belongs to no area, such as a lockfile, a workflow or `stack/compose.yml`, needs every file. So does a change under `stack/` outside `runner`, `monitoring`, `e2e` and `tests`, since other areas' tests guard it. On 19 December 2026, 0.5.25 was tagged with three of these sets never run.

A pytest file counts as run when every test that `pytest --collect-only` finds in it at this commit passed in one of the folders, so `-k`, `-m`, an end to end group, a crashed worker or a time limit leaves it partly run until the rest passes. Run with `-v -n 2` or more, which puts each result on its own line. A Vitest file counts when the default reporter marks it passed with nothing skipped. A failure or a skip in any folder given keeps the file failed. A folder counts when it ran this commit, or a commit with exactly the same files that was not made after it: git gives both the same tree id, and the repository holds both commits with their whole history. A later commit does not count, because `stack/runner/tests/warehouses/anfra_serving_security_test.py` makes fewer switches when `main` already holds the change to its inputs, and its test names do not say so. An older commit of `main` with the same files, as after an exact revert, and the tip of a branch joined by a real merge commit can make fewer switches too, and the check does not see it: run that test again on the commit to be tagged. So a version tested before its merge need not be tested again when the merge changes no file. A single changed file, a changelog line included, makes it another version. Two files have to run again even then, and take minutes. The test names of `apps/cli/tests/agent_evals/captured_sql_security_test.py` hold the number of commits behind the tested one, which a squash merge of several commits changes. Those of `stack/tests/step_identity_security_test.py` hold the path of the checkout's Python, which on a test server has the commit in it. `security-runs` names them as partly run. For the second file, run `security-runs` itself in a checkout at the same path as that test's run. GitHub Actions cannot see the server's results, so `check-tag` does not ask: the person or agent who tags does.

**`release.py pytest-runs <version>` does the same comparison for every Python test file, and refuses nothing.** It takes the same `--results` folders. A few tests outside the security files read the history as well as the files, so their pass on another commit is evidence, not proof. Its list comes from `pytest --collect-only`, one area at a time, not from a file name pattern: on 23 December 2026 a hand-made list held only `test_*.py` and left out `rollback_test.py`. It names the files that failed, ran in part or did not run, and the files that define a test and that pytest cannot collect, such as a site test before the site is built. A release does not need them all green, so the result goes into the release's evidence. It does not cover Vitest files.

**`release_parts.py` splits those files into server runs.** Lists made by hand put files that share a started stack into different runs, and each run then started the stack and ran its chain again; a list also left files out. `uv run --frozen python apps/cli/scripts/release_parts.py <version> --timings <folder>` prints one `test-vm.sh proof` command for each part, the longest first, from the times in earlier result folders. Its files are the Python ones `security-runs` asks for, or with `--every` all that pytest names but the two tests that spend money on a real account, which only a maintainer runs. It prints what it leaves out, with why. The commands run the tests as a branch's proof does, not with the full case lists of `verify --heavy`. The Vitest files are not in it. It runs nothing and decides nothing: `security-runs` still says what ran.

Stops being right when the release workflow runs the security tests itself.

## No merge queue

**Pull requests merge after the light gate; the full suite does not run before each merge.** A merge queue that ran `mb check --all --e2e` on the test VM for every pull request was built and then removed on 7 December 2026: the time and upkeep of a VM run per merge cost more than fixing `main` when the full suite finds something. The full suite runs on the VM when a maintainer asks; a release gets the targeted VM runs named at the top of this file.

Stops being right when a red `main` costs more than a VM run per merge.

## Changelog before the tag

**Write the changelog before the tag.** `apps/cli/scripts/release.py prepare` writes the entry in a pull request. A tag's workflow cannot amend the tagged commit, and the wheel must carry the same text for `mb upgrade`. The workflow refuses a tag without the entry.

Stops being right when the wheel no longer carries the changelog.

## The PyPI page is the README

**The wheel's readme is `apps/cli/PYPI.md`, the repository README rendered for PyPI.** PyPI shows the page with no repository around it, so `apps/cli/scripts/sync_pypi_readme.py` points every relative image and link at GitHub, pinned to the release tag, and turns each `<picture>` into its light image, which PyPI keeps. `prepare` runs it after it sets the version, and a fast-suite test refuses a stale copy. The page shows the product, as the README does; `mb --help` and the docs carry the command reference.

Stops being right when PyPI resolves repository paths itself, or the README and the PyPI page need different text.

## Versioned docs

**Ship versioned docs as a release asset and a manifest.** `apps/site/docs-versions.json` holds a SHA-256 for each archive. Dokploy builds metricsbook.io from `main`, so the release workflow cannot write to the site's disk.

Stops being right when the release builds and deploys the site itself.

## Pages that go live on a later day

**One image of metricsbook.io holds the site of every scheduled day, and nginx picks one by the clock.** A post or a glossary word names its day in `published`. The build makes today's site, then the site of each later day on which a page goes live, and keeps only the files that differ: an edition. nginx serves an edition's files from 06:00 UTC on its day, and today's files for the rest. `apps/site/AGENTS.md` says how to schedule a page.

We left out a rebuild on a timer. It needs a secret that can start a deploy, and a machine or a workflow that is up at that hour, so a missed run is a page that never comes. The image build would also reuse its cached layer, because no file has changed, and publish nothing. With editions, all that can fail does so when the site is built, before anything is deployed: a dead link, a missing `related` page or a day too far ahead. GitHub's checks do not build the site, so whoever schedules a page builds it before the merge.

What it costs: each scheduled day builds the site once more, which takes one to two seconds, three at a time. Each edition holds every page that came before it, so the image grows with the square of the days. 32 days with one post each added 17 seconds and 45 MB, so a page may be scheduled at most 90 days ahead (`MAX_DAYS_AHEAD`). The pages that are due are in the image and in the public repository before their day. The server answers 404 for them, which keeps them out of search results and does not make them secret.

A file of an edition has the edition's own hour as its modified time. nginx makes `ETag` and `Last-Modified` from the time and the size, and pages and lists carry `Cache-Control: no-cache`, so a browser that holds yesterday's list asks and gets the new one, also when both are equally long.

Stops being right when the site is no longer static files behind our own nginx, when a page must stay secret until its day, or when one build of the site takes minutes.

## Publishing to PyPI

**What decides what is trusted travels as a job output of the job that made it.** Any job of a run can replace another job's artifact, also one that runs third-party code, such as the docs build; only a job sets its own outputs. So `images` names each digest it pushed as an output per image and platform, and `manifests` signs those, after comparing them with the digest artifacts. `wheel` gives the sha256 of the wheel and the sdist as built, and `pypi` and `github-release` compare the downloaded files with them before they publish. A mismatch stops the release. Stops being right when artifacts can no longer be replaced by another job of the run.

**Publish through `pypa/gh-action-pypi-publish` in the GitHub environment `pypi`, after the images and docs.** Images and docs must succeed first, because a PyPI version number cannot be reused. Only npm comes later (Publishing to npm).

Stops being right when the images move to a second registry.

## Publishing to npm

**Publish `@metrics-book/app`, `@metrics-book/client` and `@enum-studio/tokens` to npm at each release, at the release's version, by npm trusted publishing from the GitHub environment `npm`, after PyPI.** Martin decided it on 10 December 2026 (headless spec, D10). No npm token is stored anywhere: npm exchanges the job's OIDC token for a short publish credential when the token names this repository, `release.yml` and the `npm` environment. npm does not check the ref, so anyone with write access could push a branch with an edited `release.yml` and run it in that environment; the trusted publisher alone does not stop that. The tokens keep the `enum-studio` scope because another Enum Studio product shares them.

Two jobs do it, the way `wheel` and `pypi` split. `npm-packages` holds no credential (`contents: read`): it checks the client's types against `openapi.json`, runs the tests of the client and the app package, which pack the tarball and import it outside the workspace, packs every package with `pnpm pack` and proves each tarball with `npm publish --dry-run`. It runs on a manual run too, so the whole path short of the upload runs before any tag. `npm` runs on a tag push only, and only while the repository variable `NPM_PUBLISH` is `true`, with `contents: read` and `id-token: write`, and publishes those same tarballs with `npm publish --provenance --access public`. `pnpm pack` writes the published manifest: it swaps the `exports` of the client and the app package for `publishConfig.exports`, which point at `dist/`, so the web app and the starter import their source from the workspace with no build step and npm gets compiled JavaScript and declarations. The job refuses an npm older than 11.5.1, the first with trusted publishing; Node 24's bundled npm is newer, so nothing is installed.

**After PyPI, not before.** An npm version can never be reused either, so npm waits for the images, their signed manifests and the docs, like PyPI. Between the two, the CLI is the release: `mb upgrade` and every deployment read PyPI and the images, while the npm packages serve custom frontends. A failure in the new, least proven step must not hold back the CLI. If `npm` fails, PyPI and the images are already out; rerunning the job publishes what is missing and skips a package whose published tarball has the same SHA-512, and refuses one that differs. `github-release` waits for `npm` and runs when it published or was skipped, never when it failed or was cancelled, so the release page appears once everything it names is published.

**Off until the maintainer's setup is done.** A trusted publisher can be added only to a package that exists, and a new one lapses unless it publishes within 2 days, so the first releases come before npm is ready. While `NPM_PUBLISH` is not `true` the `npm` job is skipped: the images, PyPI, the docs and the GitHub release go out as before, and `npm-packages` still builds, tests, packs and dry-runs every package on every release, so they stay proven.

**`@metrics-book/app` has a switch of its own, `NPM_PUBLISH_APP`.** It joined on 23 December 2026, and nobody has published it yet. One switch for all three would stop the release of the other two, or fail the job on a package npm does not know. While `NPM_PUBLISH_APP` is not `true` the `npm` job checks the tarball's digest as it does the others', says that it leaves the package out and goes on, so no release fails or waits for it. The maintainer does steps 1 and 2 below for it, then sets the variable. Until its first publish, no text and no copied `package.json` asks npm for the name: `mb apps new --starter` writes the dependency as a tarball packed from this repository. With the first publish, `starter.py` writes the version again and the README of the starter loses that step.

**The protection is the `npm` environment and npm's own package settings, set by a maintainer.** These are settings, not files, so no test here proves them. The maintainer sets npm up in this order, for each of `@metrics-book/app` and `@metrics-book/client` (npm org `metrics-book`) and `@enum-studio/tokens` (npm org `enum-studio`):

1. Publish the package once by hand from a maintainer's own npm login, at a version that is released already: check out its tag, `pnpm --dir packages/<name> pack`, then `npm publish ./<tarball> --access public --provenance=false`, since provenance exists only in CI. A trusted publisher is a setting of an existing package, so it cannot be added before then.
2. Within 2 days before the tag that first publishes through it, add the trusted publisher: GitHub Actions, owner `enum-studio`, repository `metrics-book`, workflow `release.yml`, environment `npm`, and allow direct `npm publish`. npm marks the environment optional; leave it blank and the `npm` environment's tag rule and reviewer protect nothing, so it is required here. Publishers created after 3 September 2026 allow only `npm stage publish` by default, and the job runs `npm publish`. A new trusted publisher expires unless it completes a successful publish within 2 days. If it lapses, delete it, create it again and publish through it within 2 days.
3. Limit the GitHub environment `npm` to tags matching `v*.*.*`, as `pypi` is, so a branch run cannot get its OIDC token, and give it a required reviewer, so a tag run waits for a maintainer before it publishes.
4. Set the repository variable `NPM_PUBLISH` to `true`. The next tag publishes the packages. For `@metrics-book/app` it is `NPM_PUBLISH_APP`, which counts only while `NPM_PUBLISH` is on.
5. After the first publish from CI, set each package's publishing access to "Require two-factor authentication and disallow tokens", so only the trusted publisher can publish it.

The release job also checks that the downloaded tarballs are byte for byte the ones `npm-packages` packed, by the SHA-512 that job recorded, and publishes no package but these three.

Unproven until the first release with `NPM_PUBLISH` on: the maintainer's setup above, the trusted publisher on each package, provenance shown on npm for each version, and `npm publish --dry-run` on the runner. `release_dry_run.py` packs every package locally and checks each tarball's files, version and manifest, which is what can be proved without npm.

Stops being right when the client or the app package needs releases of its own between stack releases, or npm trusted publishing gains an approval of its own that replaces the environment.

## Native image builds

**Build images on native amd64 and arm64 runners and merge by digest.** This avoids building under QEMU.

Stops being right when `ubuntu-24.04-arm` runners are not available to the repository.

## Format migrations

**0.1.0 ships zero real format migrations.** The package lock requirement changes
the unreleased format in place. On 18 November 2026 the repository has no release
tags, `apps/site/docs-versions.json` is empty, and the CLI area still records that
it is unpublished. No released project needs a migration. Existing development
projects run `mb packages lock` and review unknown pins before upgrading.

Synthetic migrations through the engine's public interface and a frozen format 1 fixture prove the engine.

Stops being right at format 2, when the first real migration brings its own test.

## Installed upgrade version

**`mb upgrade` requires the installed `mb` to equal the target version.** The wheel holds exactly one core's managed files.

Stops being right when one wheel can hold several cores.

## Failed upgrade checks

**A failed `mb check --all` after an upgrade leaves the changed files in place for the pull request.** The check's findings are what the agent fixes next. To undo, run the commands in the result's top-level `undo` list. They restore tracked files and remove the exact paths the upgrade added, including ignored files. `git checkout .` alone leaves new files behind.

Stops being right if upgrades ever run without git.

## Managed agent configs

**Track generated agent configs in `.metrics_book/managed.lock.yml` with hashes.** `mb upgrade` rewrites only what nobody changed. A project made before the lock keeps its files and reports them.

Stops being right when those configs move under `.metrics_book/`.

## Verification baseline

**`mb verify` compares every metric against a baseline file captured before the merge.** A file needs no migration, new route or write path. A dbt change moves metrics no pull request lists, so comparing only named metrics would miss changes covered by rule 15.

Stops being right when production keeps its own number history.

## Read-only service account

**Declare `agent_readonly` in the project that wants it, never in the `mb init` default.** `apps/cli/tests/secrets/monitoring_secrets_security_test.py` asserts the default holds only `monitoring`, and rule 13 forbids loosening that.

Stops being right when that test's reason changes.

## Host unit evidence

**Prove the host unit on a real Linux host and retain the evidence.** Nested systemd in a container proves little about a real VM's seccomp, Yama and Docker accounting.

`mb host-metrics install` ships the collector and both proof scripts in root-owned
paths outside projects. Martin's installation checklist and proof run remain owed;
their evidence belongs at `docs/decisions/evidence/host_unit_linux.md`.

Stops being right when CI has a disposable Linux VM.

## Public demo

**Remake the demo on fresh volumes from each released wheel, and switch the edge only after it passes as a visitor.** The anonymous check refuses a project with secret files. The byte check refuses anything but what the template ships, so an upgraded project would fail it whenever the sample changes.

`stack/dev/demo.sh deploy <version>` installs `metrics-book==<version>` from PyPI, makes the project with `mb init` and the ecommerce template, and starts it with `mb dev up` on the released core images, with the demo's settings layered over the dev overlay. Before 20 December 2026 the demo was started by hand from a core checkout inside the test container and was never upgraded: it served 0.4.1 for six weeks, and with no chain after its first one its freshness chip read "11 inputs are behind". A script run at every release, with a daily chain, keeps both current.

`stack/e2e/test_demo_project.py` still builds the demo from a wheel of the checkout with `mb build --core`; it proves the package's project files and images, not a published release. Restore waits until the API migration creates `job_request` before it reports ready.

Stops being right when the demo holds state worth keeping, or moves to a host of its own with the hardened edge in the runbook.

## Environment wiring

**Keep a project's environment wiring for `env` in a compose override file outside the project.** `mb check` refuses a compose override beside `compose.yml`, and Dokploy clears the checkout on each deploy.

`mb secrets provision` writes plaintext role passwords only to the external host
file or provider, with names-only output. It keeps existing values. For env it
also generates a missing backup age pair, keeps complete pairs and refuses
incomplete pairs before writing. Only restore receives the private identity.

Provisioning rewrites its generated override. Operator-added mappings go in
the second names-only `/etc/metrics-book/<project>.local.override.yml`, loaded
last and never rewritten by provisioning. Dokploy keeps both in persistent
File Mounts under `../files/`. The seven bootstrap password names declared for
`postgres` reach that service alone; clients receive only their own logins and
declared secrets. A host file supplies interpolation, never a shared service
`env_file`.

Stops being right when compose.yml itself declares every provider's wiring.

## Core image references

**The released wheel carries the digests of the api and jobs images it was released with.** `metrics_book/assets/core_images.json` is `{"api": "...", "jobs": "..."}`, each value `ghcr.io/enum-studio/metrics-book-<name>:<version>@sha256:<digest>`. The digest is the one of the signed multi-arch index, so Docker still picks amd64 or arm64 from it. A warehouse variant of the jobs image (`metrics-book-jobs-<warehouse>`) is not built by the workflow and gets no digest. The file is not in git: a checkout, a manual run and the dry run build a wheel without it.

The release has two steps for this. `manifests` signs each index, then hands its reference on as a job output and as the artifact `core-image-<name>`. On a tag, `wheel` waits for both and writes the file before `uv build`. A broken wheel build therefore shows only after the images are pushed, which is still before PyPI.

**`pypi` publishes nothing before it has compared.** Rerunning `manifests` makes a new index, and nobody should have to remember to rebuild the wheel. A shell step before the publish action refuses unless the file in the wheel and in the sdist is, as text, exactly this run's two `core-image-<name>` artifacts, and each artifact equals the output of `manifests`. The output is there because any job of a run can replace an artifact, and only `manifests` can write its outputs. The step reads the packages with `unzip -p`, `tar` and `jq` and executes nothing from them. If it refuses, rerun `manifests` with the jobs that depend on it. The artifacts `core-image-<name>` and `dist` are uploaded with `overwrite: true`, so a rerun can replace them.

**`mb build` does not verify signatures.** The guide documents `cosign verify` instead, because verification needs cosign on every machine.

Stops being right when the workflow builds a warehouse variant of the jobs image, which then needs its own entry, or when a supply-chain report calls for verification in `mb build`.

## Existing Postgres volumes

**Do not automate role provisioning for existing Postgres volumes at 0.1.0.** Every deployment starts from a fresh volume, and the first release has no earlier production to move.

Stops being right at the first release with a new role.

## Off-VM backups

**Run off-VM backups as a host timer running rclone on encrypted files.** The stack never holds storage credentials, and runner code does not perform the transfer.

Stops being right when a project needs restore from inside the stack.

## Job timeouts and one release at a time

**Every release job has `timeout-minutes`, and the workflow queues runs per ref and never cancels a running release.** A hung job otherwise runs to GitHub's 6 hour default on the repository's bill. Limits: `check` 10, `wheel` 10, `manifests` 10, `pypi` 10, `npm` 10, `npm-packages` 15 (a pnpm install, the client's tests and two packs), `github-release` 10, `docs` 20 (a pnpm install and the docs build), `images` 60 (the native arm64 build is the slowest step and its runner time is unproven until the first release). The `concurrency` group is the workflow and the ref, with `cancel-in-progress: false`, because cancelling a run after the registry push or the PyPI upload would leave a half-published release that cannot be reused.

Stops being right when a first real release shows an image build needing more than 60 minutes, or when two tags must build at once.
