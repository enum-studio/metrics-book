import { z } from "zod";
import type { DeadlinedPool } from "./deadlined-pool.js";
import { verifySync } from "../db/sync-verification.js";
import { guardedFetch } from "../http/guarded-fetch.js";
import {
  createReviewObjectCache,
  inspectSyncReview,
  type ReviewDeployment,
} from "./sync-review.js";

export const REVIEW_REFRESH_SECONDS = 60;
export const REVIEW_LIFETIME_SECONDS = 300;
export const reviewReport = z.object({
  enabled: z.boolean(),
  verified: z.boolean(),
  git_sha: z.string(),
  repository: z.string().optional(),
  branch: z.string().optional(),
  definition_digest: z.string().optional(),
  ownership_digest: z.string().optional(),
  expires_at: z.string().optional(),
  code: z.literal("sync.review_unverified").optional(),
});
export type ReviewReport = z.infer<typeof reviewReport>;

/** Read-only: this module's trusted writer must never be passed to an HTTP adapter. */
export async function readSyncReview(
  pool: DeadlinedPool,
  deployment: ReviewDeployment,
): Promise<ReviewReport> {
  const missing: ReviewReport = {
    enabled: deployment.enabled,
    verified: false,
    git_sha: deployment.git_sha,
    code: "sync.review_unverified",
  };
  if (!deployment.enabled)
    return { enabled: false, verified: true, git_sha: deployment.git_sha };
  if (deployment.host !== "github") return missing;
  try {
    const result = await pool.query(
      `select expires_at from sync_verification where is_current
        and repository=$1 and branch=$2 and git_sha=$3
        and definition_digest=$4 and ownership_digest=$5
        and verified_at<=statement_timestamp() and expires_at>statement_timestamp()`,
      [
        deployment.repository,
        deployment.branch,
        deployment.git_sha,
        deployment.definition_digest,
        deployment.ownership_digest,
      ],
    );
    const rows = z
      .array(z.object({ expires_at: z.date() }))
      .max(1)
      .parse(result.rows);
    const row = rows[0];
    if (!row) return missing;
    return {
      enabled: true,
      verified: true,
      git_sha: deployment.git_sha,
      repository: deployment.repository,
      branch: deployment.branch,
      definition_digest: deployment.definition_digest,
      ownership_digest: deployment.ownership_digest,
      expires_at: row.expires_at.toISOString(),
    };
  } catch (error) {
    if (error instanceof z.ZodError) return missing;
    throw error;
  }
}

export function createSyncReviewVerifier(deps: {
  pool: DeadlinedPool;
  deployment: ReviewDeployment;
  token: string | undefined;
  transport?: typeof guardedFetch;
}) {
  const deployment = Object.freeze({ ...deps.deployment });
  const objects = createReviewObjectCache();
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const write = (valid: boolean) =>
    verifySync(deps.pool, {
      ...deployment,
      valid,
      lifetime_seconds: REVIEW_LIFETIME_SECONDS,
    });
  async function verify() {
    try {
      const result = await inspectSyncReview(
        deployment,
        deps.token,
        deps.transport,
        objects,
      );
      await write(result.verified);
    } catch {
      // A failed or uncertain successful refresh must not preserve outstanding authority.
      // Once that invalidation is recorded the database refuses every grant, so the
      // next refresh may restore evidence; only a failed invalidation throws.
      await write(false);
    }
  }
  const refresh = (): Promise<void> => {
    running ??= verify().finally(() => {
      running = undefined;
    });
    return running;
  };
  return {
    refresh,
    async start(onFailure: (error: unknown) => void) {
      if (!deployment.enabled || timer) return;
      await refresh();
      timer = setInterval(() => {
        void refresh().catch(onFailure);
      }, REVIEW_REFRESH_SECONDS * 1000);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
