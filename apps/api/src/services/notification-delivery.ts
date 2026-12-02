import type pg from "pg";
import type { Authorizer } from "../access/authorize.js";
import { databaseRolesForUser } from "../access/database-access.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { metricResources } from "./alert-source.js";
import { maskedNow } from "./alert-checks.js";
import type { DatasetCatalog } from "./query.js";
import { authorizeInChunks } from "./visibility.js";

export function createNotificationDelivery(deps: {
  pool: pg.Pool;
  gitSha: string;
  datasets: DatasetCatalog;
  authorizer: Authorizer;
  audit: AuditLog;
  /** Of these questions, the ones the principal may see now (the questions service). */
  questionsVisibleTo?: (
    principal: Principal,
    ids: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  onFailure: () => void;
}) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  async function review(): Promise<void> {
    const {
      rows: [claim],
    } = await deps.pool.query<{ batch_id: string; recipient_user_id: string }>(
      `select d.batch_id,n.recipient_user_id from notification_delivery d
        join notification n on n.id=d.notification_id
        where d.review_pending and d.status='sending'
          and d.attempted_at>clock_timestamp()-interval '10 seconds'
        order by d.attempted_at limit 1`,
    );
    if (!claim) return;
    const approve = (ids: string[] | null) =>
      deps.pool.query("select public.notification_delivery_approve($1,$2)", [
        claim.batch_id,
        ids,
      ]);
    try {
      const grant = await databaseRolesForUser(
        deps.pool,
        claim.recipient_user_id,
      );
      const principal: Principal = {
        kind: "person",
        id: claim.recipient_user_id,
        roles: grant?.roles ?? [],
        attributes: grant?.attributes ?? {},
        via: "alert_check",
        client_id: claim.batch_id,
      };
      const { rows: batch } = await deps.pool.query<{
        id: string;
        kind: "alert" | "question";
        question_id: string | null;
        metric: string;
        withheld: boolean;
        personal: boolean;
        catalog_sync_id: string | null;
        semantic_source_digest: string | null;
        unmasked_tags: string[];
      }>(
        `select n.id,n.kind,n.question_id,n.metric,n.withheld,n.catalog_sync_id,n.semantic_source_digest,n.unmasked_tags,
                n.personal_rule_id is not null as personal
           from (
           select notification_id from notification_delivery where batch_id=$1 and status='sending'
           order by notification_id limit 16
         ) d join notification n on n.id=d.notification_id`,
        [claim.batch_id],
      );
      const items = batch.filter((item) => item.kind === "alert");
      const allowed = new Set<string>();
      // A question event is sent only while its recipient may still see the
      // question's resource, decided as the questions service decides a read.
      const questions = batch.filter((item) => item.kind === "question");
      if (questions.length) {
        const ids = [
          ...new Set(questions.flatMap(({ question_id: id }) => id ?? [])),
        ];
        let visible: ReadonlySet<string> = new Set();
        let questionError = false;
        if (principal.roles.length && deps.questionsVisibleTo)
          try {
            visible = await deps.questionsVisibleTo(principal, ids);
          } catch {
            questionError = true;
          }
        for (const id of ids)
          await deps.audit.record({
            principal,
            requestId: claim.batch_id,
            action: "notification_delivery_question",
            resource: { kind: "question", id },
            decision: visible.has(id) ? "allow" : "deny",
            status: questionError
              ? "unavailable"
              : visible.has(id)
                ? "ok"
                : "forbidden",
          });
        if (questionError)
          throw new Error("Notification question decision unavailable");
        for (const item of questions)
          if (item.question_id !== null && visible.has(item.question_id))
            allowed.add(item.id);
      }
      for (const metric of new Set(
        items
          .filter((item) => !item.withheld || item.personal)
          .map((item) => item.metric),
      )) {
        const { resources, catalogSyncId, sourceDigest, rowScoped } =
          await metricResources(deps.pool, deps.datasets, metric, deps.gitSha);
        const eligible = items.filter(
          (item) =>
            (!item.withheld || item.personal) &&
            item.metric === metric &&
            catalogSyncId !== null &&
            item.catalog_sync_id === catalogSyncId &&
            sourceDigest !== null &&
            item.semantic_source_digest === sourceDigest,
        );
        const reviewable = eligible.filter(
          (item) => item.personal || !rowScoped,
        );
        const requested = reviewable.length ? resources : [];
        let decisions: boolean[] = [];
        let policyError = false;
        if (principal.roles.length && requested.length) {
          try {
            decisions = await authorizeInChunks(
              deps.authorizer,
              principal,
              "query",
              requested,
            );
            if (decisions.length !== requested.length) policyError = true;
          } catch {
            policyError = true;
          }
        }
        for (const [i, resource] of (requested.length
          ? requested
          : [{ kind: "metric", id: metric }]
        ).entries()) {
          const permitted = !policyError && decisions[i] === true;
          await deps.audit.record({
            principal,
            requestId: claim.batch_id,
            action: "notification_delivery_query",
            resource,
            ...(resource.kind === "dataset" ? { dataset: resource.id } : {}),
            // The alert's metric, on its own dataset's row, so the usage
            // rollup counts the email as a read of the metric too.
            ...(resource.kind === "dataset" &&
            metric.startsWith(`${resource.id}.`)
              ? { metrics: [metric.slice(resource.id.length + 1)] }
              : {}),
            decision: permitted ? "allow" : "deny",
            status: policyError
              ? "unavailable"
              : permitted
                ? "ok"
                : "forbidden",
          });
        }
        if (policyError)
          throw new Error("Notification dataset decision unavailable");
        if (
          requested.length &&
          decisions.length === requested.length &&
          decisions.every(Boolean)
        ) {
          const primary = requested.find(
            ({ id }) => id === metric.split(".")[0],
          );
          const personal = reviewable.some((item) => item.personal);
          let describe = false;
          if (primary && personal) {
            describe =
              (
                await deps.authorizer.authorize(principal, "describe", [
                  primary,
                ])
              )[0] === true;
            await deps.audit.record({
              principal,
              requestId: claim.batch_id,
              action: "notification_delivery_describe",
              resource: primary,
              dataset: primary.id,
              decision: describe ? "allow" : "deny",
              status: describe ? "ok" : "forbidden",
            });
          }
          for (const item of reviewable)
            if (!item.personal || describe) allowed.add(item.id);
        }
      }
      // A notification is sent only while every policy tag it shows in the
      // clear may still be unmasked by its recipient.
      const shown = items.filter((item) => allowed.has(item.id));
      const masked = await maskedNow(deps.authorizer, principal, shown);
      for (const item of shown)
        if (item.unmasked_tags.some((tag) => masked.has(tag)))
          allowed.delete(item.id);
      if (shown.some((item) => item.unmasked_tags.length > 0))
        await deps.audit.record({
          principal,
          requestId: claim.batch_id,
          action: "notification_delivery_unmask",
          resource: { kind: "notification", id: claim.batch_id },
          decision: masked.size > 0 ? "deny" : "allow",
          status: masked.size > 0 ? "forbidden" : "ok",
          masking: {
            unmasked: [...new Set(shown.flatMap((item) => item.unmasked_tags))]
              .filter((tag) => !masked.has(tag))
              .sort(),
            masked: [...masked].sort(),
          },
        });
      await approve([...allowed]);
    } catch (error) {
      await approve(null);
      throw error;
    }
  }
  return {
    review,
    start() {
      timer = setInterval(() => {
        running ??= review()
          .catch(deps.onFailure)
          .finally(() => {
            running = undefined;
          });
      }, 500);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
