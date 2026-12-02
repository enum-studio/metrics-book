"""Stage the local development claim through the first-admin CLI command."""

from collections.abc import Mapping

from metrics_book.dev import DevError
from metrics_book.dev.process import Executor
from metrics_book.dev.stack import Stack, local_docker_environment
from metrics_book.output.refusal import RefusalError

# Retained for the unapproved legacy dev-guard security subjects only.
BOOTSTRAP = """
import pg from 'pg';
const operator = process.argv[1];
if (!operator) process.exit(1);
if (!['development','test'].includes(process.env.NODE_ENV) ||
    process.env.ALLOW_DEV_SIGN_IN !== '1') process.exit(1);
if (!process.env.MIGRATOR_DATABASE_URL) process.exit(1);
const pool = new pg.Pool({connectionString:process.env.MIGRATOR_DATABASE_URL});
try {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('select lock_access_state()');
    const existing = await client.query(`select 1 from access_assignment
      where email='dev@metrics-book.test' and provider='dev'
      and roles @> array['admin'] and (state='active' or
        (state='pending' and expires_at>clock_timestamp()))`);
    if (!existing.rowCount) {
      const state = await client.query('select initialized from access_state where id');
      if (state.rows[0]?.initialized !== false) throw new Error('Bootstrap refused');
      await client.query('select access_local_claim($1,$2,$3,$4)',
        ['dev@metrics-book.test','dev',operator,'bootstrap']);
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally { client.release(); }
} catch {
  console.error('Development access bootstrap refused. Check local access state.');
  process.exitCode = 1;
} finally { await pool.end(); }
"""


BOOTSTRAP_OVERLAY = (
    """services:
  jobs:
    cap_add: !reset []
    volumes: !reset []
    env_file: !reset []
    networks: !override [data]
    environment: !override
      NODE_ENV: development
      ALLOW_DEV_SIGN_IN: "1"
      PROJECT_ROOT: /project
      MIGRATOR_DATABASE_URL: """
    "postgres://migrator:${MIGRATOR_PASSWORD:?local dev password required}"
    "@postgres:5432/metrics_book\n"
)


def bootstrap_access(
    stack: Stack, executor: Executor, *, docker: Mapping[str, str] | None = None
) -> None:
    """Stage the dev admin claim on a local Docker engine.

    docker is the engine environment a caller already checked; without one, the
    engine is checked here and pinned for the run.
    """
    if docker is None:
        try:
            docker = local_docker_environment(stack.root, executor)
        except RefusalError as error:
            (refusal,) = error.refusals
            raise DevError(
                "access_bootstrap_local: use a local Docker daemon.",
                field=refusal.field,
                suggestion=refusal.suggestion,
            ) from None
    overlay = stack.root / ".metrics_book/state/dev/bootstrap.yml"
    overlay.parent.mkdir(parents=True, exist_ok=True)
    overlay.write_text(BOOTSTRAP_OVERLAY)
    executor.run(
        stack.compose(
            "--file",
            str(overlay),
            "run",
            "--rm",
            "--no-deps",
            "--user",
            "1000:1000",
            "--entrypoint",
            "mb",
            "jobs",
            "access",
            "bootstrap",
            "--email",
            "dev@metrics-book.test",
            "--provider",
            "dev",
            "--if-needed",
            "--json",
        ),
        stack.root,
        {**stack.environment(), **docker},
    )
