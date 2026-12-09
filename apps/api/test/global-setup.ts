import { migrateDatabase } from "../src/db/migrate.js";
import { prepareAnfraFixture, removeWarmAnfra } from "./anfra-fixture.js";
import {
  prepareDatabase,
  refuseStaleMigrations,
  removeWorkerDatabases,
  roleUrl,
  startDatabase,
} from "./database.js";

/**
 * Runs once before the suite: every test file talks to a real, migrated
 * database. Teardown removes this run's warm anfra containers, drops its
 * databases and leaves the stack up for the other runs and suites that share
 * it.
 */
export default async function setup(): Promise<
  (() => Promise<void>) | undefined
> {
  // Web harnesses in a worker already have a migrated clone from setupFiles.
  if (process.env.MB_API_PARALLEL) return;
  const runId = process.env.MB_API_RUN_ID;
  try {
    startDatabase();
    await refuseStaleMigrations(roleUrl("migrator"));
    await migrateDatabase(roleUrl("migrator"));
    await prepareDatabase();
    delete process.env.MB_API_SEMANTIC_STATE;
    process.env.MB_API_SEMANTIC_STATE = prepareAnfraFixture();
  } catch (error) {
    // Vitest maps a global-setup error's stack through vite's module runner,
    // which fails with "code.charCodeAt is not a function" and prints that
    // instead. Print the real message first; reading .stack would fail too.
    process.stderr.write(`\nAPI test setup failed: ${describe(error)}\n\n`);
    throw error;
  }
  return runId
    ? async () => {
        try {
          removeWarmAnfra(runId);
        } finally {
          await removeWorkerDatabases(runId);
        }
      }
    : undefined;
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause === undefined
    ? error.message
    : `${error.message}\n  caused by: ${describe(error.cause)}`;
}
