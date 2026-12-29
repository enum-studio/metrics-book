# stack/testkit

The shared test setup layer, so the tests stay DRY. Python tests in every area get their expensive setup from here:
apps/cli/tests, stack/runner/tests, stack/e2e, stack/tests and
stack/monitoring/tests. TypeScript tests use `apps/api/test/`.

It is test code only: not a uv workspace member, never built into an image
or a wheel. pytest imports it through the root `pythonpath`.
Child Python processes that import test helpers also need `stack/testkit/src`
on their import path. pytest's `pythonpath` setting does not set their
`PYTHONPATH` environment variable.

## Rules here

- `tests/test_setup_guard.py` refuses setup outside this layer unless the "Setup outside the shared layer" table in `docs/build/test-cuts.md` gives a reason.
- A test never builds its own project, dbt build, image, stack, anfra or
  wheel. It calls the function here, and a missing kind is added here, not
  in the test's own folder.
- Each thing is built once per content key, under a lock, and kept in
  `.metrics_book/state/test/<kind>/<key>/` across workers and runs
  (`MB_TEST_CACHE` moves it). The key covers every input the build reads, so
  a changed input builds again and nothing is ever stale.
- A test gets a copy. Nothing it does can change another test's input.
- Every Docker object made here carries `org.metrics-book.test-checkout`:
  `testkit.postgres.docker` adds it with the run and owner labels, and a
  compose file derived here sets them on its services. Name every volume,
  and remove a container with `--volumes`, so nothing is left anonymous.
  The session hook removes a run's objects; `mb dev clean`
  (`apps/cli/src/metrics_book/dev/clean.py`) removes what a stopped run
  left. Build no second cleanup.
- A test whose subject is the setup itself keeps calling the product code:
  the `mb init` tests call `init_project`, the template install tests call
  `mb templates install`.

## What is here

- `testkit.semantic()`: the shared read-only template semantic state, built once
  per Git-visible content key under `.metrics_book/state`.
- `testkit.wheel(source=cache.CHECKOUT)`: shared wheel and installed `mb`; callers must not write there.
- `testkit.image(dockerfile, ...)` and `testkit.core_image(kind)`: shared
  content-addressed derived images and the checkout's core images. Pass
  `base=` for the image the recipe builds `FROM`, so its id is in the key.
  The recipe goes to Docker on stdin, so a `<Dockerfile>.dockerignore` beside
  a product Dockerfile is not applied; a caller that depends on one keeps its
  own build. Derived images last until `mb check` prepares images again,
  which keeps only the newest one per checkout, so today they are shared
  within a run, not across runs.
- A test keeps its own `docker build` when the build is its subject: the
  build's output or failure, an image unique to the call, its cleanup, or
  the product's `mb build`. List it in `docs/build/test-cuts.md` with the
  reason.
- `testkit.planted.planted(name)` and `traces(value)`: a made-up secret value, and
  every piece of it to look for where it must not appear.
- `testkit.providers`: an encrypted sops file, or a stand-in Infisical CLI and its
  folder, for a container that starts through `with_secrets.sh`.
- `testkit.postgres.planted_database(name)`: a server of its own whose passwords
  are planted values.
- `testkit.project(destination, name="acme", *, template=None,
  code_owner="@test-operator")`: a copy of the project `mb init` makes,
  optionally with a template installed and left uncommitted.
- `testkit.projects.parse_project(root)`: a real dbt parse cached by reviewed
  definitions and core inputs, copied to the project's ignored manifest path.
  It runs dbt and belongs to the heavy track.
- `testkit.full_check.check_without_dbt(mb, project)`: the arguments that run every
  check `mb check --all` plans for a project but the six that run dbt, for a test
  whose project has the `transform/` another test checks in full.
- `testkit.dbt.run_dbt(*arguments, ...)`: local dbt with private downloads under
  `.cache/dbt-downloads/`, removed on exit, including failure. Direct test dbt
  processes use this helper; harness runs manage their own download context.
- `testkit.example(destination)`: a copy of the files Git tracks or would
  track in `examples/ecommerce`, without a repository. Not cached: copying
  is cheap.
- `testkit.anfra.tool(image, mounts, prefix)`: an idle anfra container with
  no network to `docker exec` into; yields its name. `testkit.anfra.server(
  image, repo, mounts, name)`: `anfra serve` answering `core.status`; yields
  its URL. Both remove the container on exit. Tests never `docker run` anfra.
- `testkit.api.server(project, database, cerbos_url=, anfra_url=, git_sha=)`:
  the api from this checkout's source, for a Python test that asks what a person
  reads without a whole stack. `testkit.api.bake(project, destination)` makes the
  project it serves, with the catalogs `mb build` writes. `add_person(email,
  roles)` and `client(email)` add and sign in a person through the api itself.
  People stay in the database, so give it a server of the test's own. It needs
  `pnpm install`.
- `testkit.postgres.Database.url(role)`: the selected test role's connection
  URL, with the local socket relay used for operator access when supplied.
- `Database.container_url(role)`: the URL a container uses instead, by the
  server's short `network_alias`. A Linux engine cannot route a container to the
  host's 127.0.0.1, so tests never use `host.docker.internal` for Postgres.
  The container joins the `testkit_postgres_network` fixture's network
  (the worker's shared server), or `testkit.postgres.joined(network, *servers)`
  connects a test's own servers to a network the container already uses.
  `Database.container_url(role, dbname)` reaches another database on the server,
  and `Database.in_container(url)` rewrites any `url()` of the server the same way.
- `testkit.host.listen_address()`, or the `testkit_host_address` fixture: where a
  host listener binds so a container started with `testkit.host.ADD_HOST`
  reaches it as `host.docker.internal`. That is the bridge gateway on a Linux
  engine and 127.0.0.1 under Docker Desktop, never 0.0.0.0.
- `testkit.host.gateway_address()`: the IPv4 address `host.docker.internal`
  names in such a container. A client that must reach this host with no DNS
  lookup uses it instead of the name: `ADD_HOST` writes only an IPv4 hosts
  entry, so a resolver such as Playwright's driver asks the container's DNS
  server for the IPv6 one.
- `testkit.mounts.reclaim(root)`: at teardown, remove every folder under a
  bind-mounted root that a container wrote as another uid (Gatus's and
  VictoriaMetrics's nobody, mode 0700). A container as that uid, with no
  network or capabilities, empties it, then reclaim removes the empty folder,
  so the test's own cleanup can remove root. Nothing to do under Docker
  Desktop, which shows the host user as owner.
- `testkit.runner.runner(image, share, *, name, network, environment,
  host_names, sync_state=False)`: one jobs container with production's user, capabilities and
  limits, for a test of a real `mbr` console. On Linux the runner's identity
  path starts as root in the image and drops to uid 1001, which no host user
  can take, so such a test runs the console here on every machine. `load()`
  copies a project to `/project`, `folder()` gives a path the host and every
  lane uid share, `console(*arguments)` starts the image's own entrypoint with
  `docker exec`, and the returned `Console` answers like `Popen` (`pid`,
  `send_signal`, `kill`, `wait`, `communicate`, `poll`, `children`, `session`).
  Process checks and signals go through the container. `identity(*argv, input,
  timeout)` runs argv as uid 1001 through the image's identity entry with stdin,
  for code production runs as the worker, such as the preview renderer. The
  runner tests' `jobs_runner` fixture starts one per module, and
  `image_render_child` (jobs/preview_support.py) one per module for a preview
  or page export job test that runs the job in-process. `sync_state=True` adds a private
  uid-1003 tmpfs at `/data/sync`, outside the step-writable build volume.
- `testkit.postgres.postgres_image()`: the Postgres image pinned by the stack.
- `testkit.postgres.container_name()`: the existing runner namespace for one
  checkout, test run and worker, shared by the Python service fixtures.
- `testkit.postgres.docker(*arguments)`: Docker with ownership recording and
  separate command and build deadlines. anfra and Cerbos use this helper too.
  A `run` that times out removes its container by `--name` before it raises,
  so name every run: the container would otherwise hold its volumes.
- `testkit.postgres.published_port(container, port="5432/tcp", timeout=300)`:
  wait for a published port, reporting a stopped container's state and logs.
- `testkit.postgres.start_database(*, name=None, pids_limit=None, init=False,
  memory=None)`: start Postgres with the stack's roles and API migrations.
  Tests about their own server can retain its name and hardening settings.
- `testkit.postgres.wait_for(database, timeout_seconds=60)`: wait until the
  initialized server accepts TCP connections.
- `testkit.postgres.migrate(database)`: apply the API migrations as migrator.
- `testkit.cerbos.start_cerbos(base)`: own one API compose Cerbos service,
  running as the caller, with a localhost HTTP port and the pytest base temp
  folder mounted read only at the same path.
- `testkit.cerbos.Cerbos.compile(folder)`: compile a folder under that base
  temp with `docker exec`, returning the real compiler's result.
- `testkit.fixtures.testkit_postgres`: one initialized Postgres per worker,
  with generated throwaway maintenance credentials and teardown ownership.
- `testkit.fixtures.testkit_cerbos`: one Cerbos per worker for HTTP decisions
  and compilation. Both session fixtures request `docker_engine`; the root
  `conftest.py` registers their plugin for every Python suite.
- `testkit.names.checkout_id(root, separator="_")` and
  `testkit.names.label(*parts, separator="_", limit=63)`: the one rule for
  naming a checkout in container, network and namespace names. The test VM
  names each checkout by its full 40-character commit, so a name built from
  the whole folder name passes a DNS label; build every such name here.

Live services last for one worker session rather than the content cache.
Runner-specific environment and database cleanup stay in the runner fixtures.

## Check

```bash
uv run pytest stack/testkit/tests -q
uv run mypy --strict --cache-dir stack/testkit/.mypy_cache stack/testkit/src
```
