import { z } from "zod";
import type { DeadlinedPool } from "../services/deadlined-pool.js";
import {
  syncQuery,
  SYNC_SQL,
  type SyncBinding,
  type SyncOptions,
} from "./sync-grants.js";

export type SyncVerification = SyncBinding & {
  valid: boolean;
  lifetime_seconds: number;
};

/** A failed refresh is an audited write too; it revokes outstanding authority. */
export async function verifySync(
  pool: DeadlinedPool,
  input: SyncVerification,
  options: SyncOptions = {},
): Promise<string> {
  const [row] = await syncQuery(
    pool,
    SYNC_SQL.verify,
    [
      input.valid,
      input.repository,
      input.branch,
      input.git_sha,
      input.definition_digest,
      input.ownership_digest,
      input.lifetime_seconds,
    ],
    z.tuple([z.object({ id: z.string() })]),
    options,
  );
  return row.id;
}
