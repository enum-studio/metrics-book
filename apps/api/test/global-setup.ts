import { migrateDatabase } from "../src/db/migrate.js";
import { prepareAnfraFixture, removeWarmAnfra } from "./anfra-fixture.js";
import {
  prepareDatabase,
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
  startDatabase();
  await migrateDatabase(roleUrl("migrator"));
  await prepareDatabase();
  delete process.env.MB_API_SEMANTIC_STATE;
  process.env.MB_API_SEMANTIC_STATE = prepareAnfraFixture();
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
