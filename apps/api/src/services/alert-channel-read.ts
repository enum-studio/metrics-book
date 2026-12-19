import type { CatalogAlertRule } from "../access/page-catalog.js";
import type { Authorizer } from "../access/authorize.js";
import { channelReader } from "../access/channel-reader.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { metricResources } from "./alert-source.js";
import { TooManyGroups, type AlertService } from "./alerts.js";
import { auditedRead } from "./audited-read.js";
import type { Queryable } from "./freshness.js";
import type { DatasetCatalog } from "./query.js";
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
  /** A policy tag hides the number or its breakdown from some viewer. */
  "policy_tag",
  /** The alert has more groups than one answer holds. */
  "too_many_groups",
  /** The metric could not be read now; the check tries again. */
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
 * Reads one project alert as a channel: only what the role `viewer` sees,
 * otherwise nothing at all. Cerbos decides each dataset, no dataset may have a
 * row rule, and the channel unmasks no policy tag, so an answer that would hold
 * a masked field is refused whole. Every query is audited as the channel's own,
 * and so is the outcome, with its reason.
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
  const read = async (): Promise<ChannelRead> => {
    const { resources, catalogSyncId, rowScoped, calculationDigest } =
      await metricResources(
        deps.pool,
        deps.datasets,
        `${rule.metric.dataset}.${rule.metric.metric}`,
        deps.gitSha,
      );
    if (resources.length === 0) return { refused: "unavailable" };
    for (const action of ["describe", "query"]) {
      const allowed = await authorizeInChunks(
        deps.authorizer,
        reader,
        action,
        resources,
      );
      if (!allowed.every(Boolean)) return { refused: "dataset_closed" };
    }
    // Before any query: a channel's reader has no attribute a row rule could
    // match, and whether rows came back would already tell something.
    if (rowScoped) return { refused: "row_rule" };
    if (calculationDigest === null) return { refused: "unavailable" };
    const answers = await deps.alerts
      .evaluate(reader, [rule.name], asOf, undefined, calculationDigest)
      .catch((error: unknown) => {
        if (error instanceof TooManyGroups) return null;
        throw error;
      });
    if (answers === null) return { refused: "too_many_groups" };
    const [answer] = answers;
    if (answer === undefined) return { refused: "unavailable" };
    // A total or count the tag shows to everyone is no masked field.
    if ((answer.masked_fields?.length ?? 0) > 0)
      return { refused: "policy_tag" };
    return {
      refused: null,
      answer,
      catalogSyncId,
      sourceDigest: calculationDigest,
    };
  };
  return auditedRead(
    deps.audit,
    "alert_check_channel",
    reader,
    rule.name,
    async () => {
      const answer = await read();
      return {
        answer,
        rows: answer.refused === null ? answer.answer.groups.length : 0,
        refused: answer.refused,
      };
    },
  );
}
