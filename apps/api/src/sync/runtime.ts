import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { ProjectAccess } from "../access/project-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Auth } from "../auth/auth.js";
import type { guardedFetch } from "../http/guarded-fetch.js";
import type { Logger } from "../log.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import type { OpsAction } from "../services/ops-contracts.js";
import { ServiceError, type DatasetCatalog } from "../services/query.js";
import { createSyncService, revalidateCaller } from "../services/sync.js";
import { createSyncRequests } from "../services/sync-requests.js";
import { loadSyncCatalog } from "../services/sync-project.js";
import type { ReviewDeployment } from "../services/sync-review.js";
import {
  createSyncReviewVerifier,
  readSyncReview,
} from "../services/sync-review-verifier.js";

type Environment = Record<string, string | undefined>;
const history = z
  .object({
    ownership_digest: z.string().regex(/^[0-9a-f]{64}$/),
    sync_owners: z.array(z.string().min(1)).min(1).max(100),
  })
  .strict();
function required(environment: Environment, name: string): string {
  const value = environment[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** The image supplies declarations; only the operator can vouch for history. */
export function loadSyncDeployment(
  root: string,
  gitSha: string,
  environment: Environment,
) {
  if (environment.MB_SYNC_ENABLED !== "1") {
    if (![undefined, "", "0"].includes(environment.MB_SYNC_ENABLED))
      throw new Error("MB_SYNC_ENABLED must be 0 or 1");
    return null;
  }
  const catalog = loadSyncCatalog(root);
  if (
    catalog.git_sha !== gitSha ||
    catalog.definition_digest !==
      required(environment, "SYNC_DEFINITION_DIGEST")
  )
    throw new Error("sync.definition_changed: image and catalog must agree");
  const metadata = history.parse(
    JSON.parse(
      readFileSync(join(root, "catalog/sync-deployment.json"), "utf8"),
    ),
  );
  const activation = required(environment, "SYNC_ACTIVATION_SHA");
  if (!/^[0-9a-f]{40}$/.test(activation) || activation === gitSha)
    throw new Error(
      "SYNC_ACTIVATION_SHA must name a first-parent ancestor, never the deployed tip",
    );
  const deployment: ReviewDeployment = {
    ...metadata,
    enabled: true,
    host: "github",
    git_sha: gitSha,
    definition_digest: catalog.definition_digest,
    repository: required(environment, "SYNC_REPOSITORY"),
    branch: required(environment, "SYNC_BRANCH"),
    activation_sha: activation,
  };
  return { catalog, deployment };
}

export function createSyncRuntime(deps: {
  projectRoot: string;
  gitSha: string;
  databaseUrl: string;
  environment: Environment;
  monitoring: boolean;
  auth: Auth;
  authorizer: Authorizer;
  access: ProjectAccess;
  datasets: DatasetCatalog;
  audit: AuditLog;
  act: OpsAction;
  logger: Logger;
  reviewTransport?: typeof guardedFetch;
}) {
  const configured = loadSyncDeployment(
    deps.projectRoot,
    deps.gitSha,
    deps.environment,
  );
  if (configured === null)
    return {
      review: {
        act: deps.act,
        read: () =>
          Promise.resolve({
            enabled: false,
            verified: true,
            git_sha: deps.gitSha,
          }),
      },
      requests: undefined,
      start: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
  if (!deps.monitoring)
    throw new Error("sync.unavailable: monitoring is required");
  const token = required(deps.environment, "GITHUB_REVIEW_TOKEN");
  // Review refresh cannot occupy the single admission connection or caller reads.
  const admission = deadlinedPool(deps.databaseUrl, 500, 750);
  const reviewPool = deadlinedPool(deps.databaseUrl);
  const requestsPool = deadlinedPool(deps.databaseUrl);
  for (const pool of [admission, reviewPool, requestsPool]) {
    pool.options.max = 1;
    pool.maxWaiting = 0;
    pool.on("error", () => {
      deps.logger.error("Sync database unavailable");
    });
  }
  const { catalog, deployment } = configured;
  const verifier = createSyncReviewVerifier({
    pool: reviewPool,
    deployment,
    token,
    transport: deps.reviewTransport,
  });
  const service = createSyncService({
    pool: admission,
    listener: () =>
      new pg.Client({
        connectionString: deps.databaseUrl,
        connectionTimeoutMillis: 2000,
        statement_timeout: 500,
        query_timeout: 750,
      }),
    authorizer: deps.authorizer,
    access: deps.access,
    datasets: deps.datasets,
    catalog,
    deployment,
    revalidate: revalidateCaller(deps.auth),
    logger: deps.logger,
  });
  let active = false;
  const syncAction: OpsAction = (context, action, resource, work, detail) =>
    deps.act(
      context,
      action,
      resource,
      async (recordDataset) => {
        if (!active || !(await readSyncReview(reviewPool, deployment)).verified)
          throw new ServiceError(
            503,
            "sync.review_unverified",
            "The deployment review is unverified.",
            undefined,
            {
              field: "sync_review",
              value: false,
              rule: "Sync admission requires current verified deployment evidence.",
              suggestion: "Verify the deployment review and restart the API.",
            },
          );
        return work(recordDataset);
      },
      detail,
    );
  return {
    review: {
      act: deps.act,
      read: async () => {
        const evidence = await readSyncReview(reviewPool, deployment);
        return { ...evidence, verified: active && evidence.verified };
      },
    },
    requests: createSyncRequests({
      ...deps,
      act: syncAction,
      pool: requestsPool,
      catalog,
    }),
    /** `patiently` may run the listening again; the review is asked once. */
    async start(
      patiently: (listen: () => Promise<void>) => Promise<void> = (listen) =>
        listen(),
    ) {
      active = false;
      try {
        await verifier.start(() => {
          active = false;
          deps.logger.error("sync.review_unverified");
          // Failed invalidation stops admission until an operator restart.
          void service.stop().catch(() => {
            deps.logger.error("Sync admission stop failed");
          });
        });
        if (!(await readSyncReview(reviewPool, deployment)).verified) {
          deps.logger.error("sync.review_unverified");
          return;
        }
      } catch {
        // The verifier invalidates evidence before returning a failed refresh.
        // An unavailable review must not take unrelated API services offline.
        deps.logger.error("sync.review_unverified");
        return;
      }
      await patiently(() => service.start());
      active = true;
    },
    async close() {
      active = false;
      await service.stop();
      await verifier.stop();
      await Promise.all([
        admission.end(),
        reviewPool.end(),
        requestsPool.end(),
      ]);
    },
  };
}
