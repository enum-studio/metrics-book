import type { CatalogAlertRule } from "../access/page-catalog.js";
import type { Authorizer } from "../access/authorize.js";
import { channelReader } from "../access/channel-reader.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { metricResources } from "./alert-source.js";
import type { AlertService } from "./alerts.js";
import { auditedRead } from "./audited-read.js";
import type { Queryable } from "./freshness.js";
import type { DatasetCatalog } from "./query.js";
import { notFound, ServiceError } from "./service-error.js";
import { authorizeInChunks } from "./visibility.js";

/**
 * Why a channel gets nothing of an alert, not even that it fired: that alone
 * tells that a limit was passed.
 */
export const CHANNEL_REFUSALS = [
  /** A dataset of the metric is not open to every viewer. */
  "dataset_closed",
  /** A dataset of the metric shows each reader their own rows. */
  "row_rule",
  /** The number or its breakdown carries a policy tag. */
  "policy_tag",
  /** The metric could not be read now; the next check tries again. */
  "unavailable",
] as const;
export type ChannelRefusal = (typeof CHANNEL_REFUSALS)[number];

type Answer = Awaited<ReturnType<AlertService["evaluate"]>>[number];
export type ChannelRead =
  | { refused: ChannelRefusal }
  | {
      refused: null;
      answer: Answer;
      catalogSyncId: string;
      sourceDigest: string;
    };

/**
 * Reads one project alert as a channel: only what every viewer may see,
 * otherwise nothing at all. Cerbos decides each dataset, no dataset may have a
 * row rule, and the answer may hold no tagged field, masked or in the clear.
 * Every decision and query is audited as the channel's own.
 */
export async function readForChannel(
  deps: {
    pool: Queryable;
    gitSha: string;
    datasets: DatasetCatalog;
    authorizer: Authorizer;
    audit: AuditLog;
    alerts: Pick<AlertService, "evaluate">;
  },
  rule: CatalogAlertRule,
  channel: string,
  requestId: string,
  asOf: Date,
  preview?: { actor: Principal; request_id: string },
): Promise<ChannelRead> {
  const reader = channelReader(channel, requestId, preview);
  const { resources, catalogSyncId, rowScoped, calculationDigest } =
    await metricResources(
      deps.pool,
      deps.datasets,
      `${rule.metric.dataset}.${rule.metric.metric}`,
      deps.gitSha,
    );
  if (resources.length === 0) return { refused: "unavailable" };
  try {
    await auditedRead(
      deps.audit,
      "alert_check_channel",
      reader,
      rule.name,
      async () => {
        for (const action of ["describe", "query"])
          if (
            !(
              await authorizeInChunks(
                deps.authorizer,
                reader,
                action,
                resources,
              )
            ).every(Boolean)
          )
            throw notFound("not_found");
        return { answer: true, rows: 0 };
      },
    );
  } catch (error) {
    if (error instanceof ServiceError && error.status === 404)
      return { refused: "dataset_closed" };
    throw error;
  }
  // Before any query: a channel's reader has no attribute a row rule could
  // match, and whether rows came back would already tell something.
  if (rowScoped) return { refused: "row_rule" };
  if (calculationDigest === null) return { refused: "unavailable" };
  const shown = new Set<string>();
  const [answer] = await deps.alerts.evaluate(
    reader,
    [rule.name],
    asOf,
    undefined,
    calculationDigest,
    shown,
  );
  if (answer === undefined) return { refused: "unavailable" };
  // `shown` holds the tags this reader saw in the clear: a project may let
  // viewer unmask a tag, but not decide that for people it does not know.
  if (shown.size > 0 || (answer.masked_fields?.length ?? 0) > 0)
    return { refused: "policy_tag" };
  return {
    refused: null,
    answer,
    catalogSyncId,
    sourceDigest: calculationDigest,
  };
}
