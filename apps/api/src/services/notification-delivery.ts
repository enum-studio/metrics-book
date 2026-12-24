import {
  DEFAULT_NUMBER_BRAND,
  sentence,
  type NumberBrand,
} from "@metrics-book/charts";
import type pg from "pg";
import type { Authorizer } from "../access/authorize.js";
import { channelReader } from "../access/channel-reader.js";
import { databaseRolesForUser } from "../access/database-access.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { metricResources } from "./alert-source.js";
import { maskedNow } from "./alert-checks.js";
import {
  alertGroups,
  alertMessageState,
  renderAlertMessage,
} from "./alert-message-render.js";
import type { DatasetCatalog } from "./query.js";
import { readableValueNames } from "./value-names.js";
import { authorizeInChunks } from "./visibility.js";

/** One alert a person may be sent: what the delivery decision reads of it. */
type AlertItem = {
  id: string;
  metric: string;
  withheld: boolean;
  /** A personal rule's item is sent only while its owner may describe the metric. */
  personal: boolean;
  /** Decided although it shows no detail, or its metric has row rules. */
  evenWithheld: boolean;
  catalog_sync_id: string | null;
  semantic_source_digest: string | null;
  unmasked_tags: readonly string[];
};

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
  /** Of these pieces of an app's work, the ones the principal may see now (app-work.ts). */
  workVisibleTo?: (
    principal: Principal,
    ids: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  /** The names a message reads stored values by, as the pages do. */
  pages?: Pick<PageCatalog, "value_names">;
  /** How a message writes its numbers, as the pages do. */
  brand?: NumberBrand;
  onFailure: () => void;
}) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  /** A person decided afresh now, as the request their audit rows are filed under. */
  async function recipient(userId: string, requestId: string) {
    const grant = await databaseRolesForUser(deps.pool, userId);
    const principal: Principal = {
      kind: "person",
      id: userId,
      roles: grant?.roles ?? [],
      attributes: grant?.attributes ?? {},
      via: "alert_check",
      client_id: requestId,
      nobody_calls: true,
    };
    return principal;
  }
  /**
   * Which of one person's alert items they may be sent in full now, the
   * datasets that decision let them query, and the items evaluated on a
   * catalog generation or source that is no longer current. Every decision is
   * audited before this answers, and one that cannot be made throws.
   */
  async function decide(
    principal: Principal,
    requestId: string,
    items: readonly AlertItem[],
  ) {
    const allowed = new Set<string>();
    const queryable = new Set<string>();
    const stale = new Set<string>();
    for (const metric of new Set(
      items
        .filter((item) => !item.withheld || item.evenWithheld)
        .map((item) => item.metric),
    )) {
      const { resources, catalogSyncId, sourceDigest, rowScoped } =
        await metricResources(deps.pool, deps.datasets, metric, deps.gitSha);
      const eligible = items.filter(
        (item) =>
          (!item.withheld || item.evenWithheld) &&
          item.metric === metric &&
          catalogSyncId !== null &&
          item.catalog_sync_id === catalogSyncId &&
          sourceDigest !== null &&
          item.semantic_source_digest === sourceDigest,
      );
      for (const item of items)
        if (item.metric === metric && !eligible.includes(item))
          stale.add(item.id);
      const reviewable = eligible.filter(
        (item) => item.evenWithheld || !rowScoped,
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
          requestId,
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
          status: policyError ? "unavailable" : permitted ? "ok" : "forbidden",
        });
      }
      if (policyError)
        throw new Error("Notification dataset decision unavailable");
      if (
        requested.length &&
        decisions.length === requested.length &&
        decisions.every(Boolean)
      ) {
        const primary = requested.find(({ id }) => id === metric.split(".")[0]);
        const personal = reviewable.some((item) => item.personal);
        let describe = false;
        if (primary && personal) {
          // A channel must be let describe every dataset, as when it was read.
          const described =
            principal.kind === "channel" ? requested : [primary];
          const answers = await deps.authorizer.authorize(
            principal,
            "describe",
            described,
          );
          describe = described.every((_, i) => answers[i] === true);
          for (const [i, resource] of described.entries())
            await deps.audit.record({
              principal,
              requestId,
              action: "notification_delivery_describe",
              resource,
              dataset: resource.id,
              decision: answers[i] === true ? "allow" : "deny",
              status: answers[i] === true ? "ok" : "forbidden",
            });
        }
        for (const { id } of requested) queryable.add(id);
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
        requestId,
        action: "notification_delivery_unmask",
        resource: { kind: "notification", id: requestId },
        decision: masked.size > 0 ? "deny" : "allow",
        status: masked.size > 0 ? "forbidden" : "ok",
        masking: {
          unmasked: [...new Set(shown.flatMap((item) => item.unmasked_tags))]
            .filter((tag) => !masked.has(tag))
            .sort(),
          masked: [...masked].sort(),
        },
      });
    return { allowed, queryable, stale };
  }
  async function reviewDeliveries(): Promise<void> {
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
      const principal = await recipient(
        claim.recipient_user_id,
        claim.batch_id,
      );
      const { rows: batch } = await deps.pool.query<{
        id: string;
        kind: "alert" | "question" | "work";
        question_id: string | null;
        work_id: string | null;
        metric: string;
        withheld: boolean;
        personal: boolean;
        catalog_sync_id: string | null;
        semantic_source_digest: string | null;
        unmasked_tags: string[];
      }>(
        `select n.id,n.kind,n.question_id,n.work_id,n.metric,n.withheld,n.catalog_sync_id,n.semantic_source_digest,n.unmasked_tags,
                n.personal_rule_id is not null as personal
           from (
           -- As notification_delivery_release orders them: an app's work after the rest.
           select o.notification_id from notification_delivery o join notification m on m.id=o.notification_id
           where o.batch_id=$1 and o.status='sending' order by m.kind='work',o.notification_id limit 16
         ) d join notification n on n.id=d.notification_id`,
        [claim.batch_id],
      );
      const items = batch
        .filter((item) => item.kind === "alert")
        .map((item) => ({ ...item, evenWithheld: item.personal }));
      const allowed = new Set<string>();
      // A question event is sent only while its recipient may still see the
      // question's resource, decided as the questions service decides a read.
      // A piece of an app's work likewise, as their own list of it decides.
      for (const { kind, resource, of, visibleTo } of [
        {
          kind: "question",
          resource: "question",
          of: (item: (typeof batch)[number]) => item.question_id,
          visibleTo: deps.questionsVisibleTo,
        },
        {
          kind: "work",
          resource: "app_work",
          of: (item: (typeof batch)[number]) => item.work_id,
          visibleTo: deps.workVisibleTo,
        },
      ] as const) {
        const events = batch.filter((item) => item.kind === kind);
        if (events.length === 0) continue;
        const ids = [...new Set(events.flatMap((item) => of(item) ?? []))];
        let visible: ReadonlySet<string> = new Set();
        let failed = false;
        if (principal.roles.length && visibleTo)
          try {
            visible = await visibleTo(principal, ids);
          } catch {
            failed = true;
          }
        for (const id of ids)
          await deps.audit.record({
            principal,
            requestId: claim.batch_id,
            action: `notification_delivery_${kind}`,
            resource: { kind: resource, id },
            decision: visible.has(id) ? "allow" : "deny",
            status: failed
              ? "unavailable"
              : visible.has(id)
                ? "ok"
                : "forbidden",
          });
        if (failed)
          throw new Error(`Notification ${kind} decision unavailable`);
        for (const item of events) {
          const id = of(item);
          if (id !== null && visible.has(id)) allowed.add(item.id);
        }
      }
      const decided = await decide(principal, claim.batch_id, items);
      for (const id of decided.allowed) allowed.add(id);
      await approve([...allowed]);
    } catch (error) {
      await approve(null);
      throw error;
    }
  }
  type MessageClaim = {
    handle: string;
    recipient_user_id: string;
    channel: "email" | "slack";
    kind: "fired" | "changed";
    period: string;
    label: string | null;
    state: unknown;
    told: unknown;
  };
  /**
   * One claimed alert message, decided afresh: what its person may see in
   * full is rendered, a project rule's first message may say only that it
   * fired, and everything else is refused. A personal or team rule never
   * tells a person who was refused that it fired
   * (docs/decisions/team_alerts.md).
   */
  async function reviewMessage(claim: MessageClaim): Promise<void> {
    const approve = (outcome: string | null, payload: object | null = null) =>
      deps.pool.query("select public.alert_message_approve($1,$2,$3)", [
        claim.handle,
        outcome,
        payload === null ? null : JSON.stringify(payload),
      ]);
    try {
      const state = alertMessageState.parse(claim.state);
      const told = alertGroups.parse(claim.told);
      const owned =
        state.personal_rule_id !== null || state.team_rule_id !== null;
      const first = claim.kind === "fired";
      // The check withheld it already: there is no detail to decide, as today.
      if (state.withheld && !owned) {
        await approve(first ? "withheld" : "refuse");
        return;
      }
      const principal = await recipient(claim.recipient_user_id, claim.handle);
      const { allowed, queryable, stale } = await decide(
        principal,
        claim.handle,
        [
          {
            ...state,
            id: claim.handle,
            // Its label is private to its owner or team: they must still be
            // allowed to know the metric, as the inbox decides.
            personal: owned,
            evenWithheld: owned && state.withheld,
          },
        ],
      );
      if (!allowed.has(claim.handle)) {
        // A refused change closes the message for the rest of its period. An
        // older catalog is no loss of access: the next check sends the change.
        if (!first && stale.has(claim.handle)) await approve(null);
        else await approve(first && !owned ? "withheld" : "refuse");
        return;
      }
      if (state.withheld) {
        await approve(first ? "withheld" : "refuse");
        return;
      }
      // Without a label the rule was changed or deleted since the claim, and
      // without a payload a change has nothing new to say: neither is sent.
      const payload =
        claim.label === null
          ? null
          : renderAlertMessage({
              channel: claim.channel,
              kind: claim.kind,
              state,
              told,
              // A project rule has a name and no label of its own.
              label: owned ? claim.label : sentence(claim.label),
              period: claim.period,
              valueNames: readableValueNames(
                deps.pages ?? {},
                deps.datasets,
                queryable,
              ),
              brand: deps.brand ?? DEFAULT_NUMBER_BRAND,
            });
      await approve(payload === null ? null : "send", payload);
    } catch (error) {
      await approve(null);
      throw error;
    }
  }
  /** Every claimed alert message, each on its own: one that fails stops no other. */
  async function reviewMessages(): Promise<void> {
    const { rows } = await deps.pool.query<MessageClaim>(
      `select e.handle,e.recipient_user_id,e.channel,e.kind,to_char(m.period::timestamp,'YYYY-MM-DD') as period,
          case when e.state->>'personal_rule_id' is not null then (
              select p.label from personal_alert_rule p where p.id::text=e.state->>'personal_rule_id'
                and p.user_id=e.recipient_user_id and p.revision::text=e.state->>'rule_revision')
            when e.state->>'team_rule_id' is not null then (
              select t.label from team_alert_rule t where t.id::text=e.state->>'team_rule_id'
                and t.revision::text=e.state->>'rule_revision')
            else e.rule end as label,
          e.state,coalesce((select jsonb_agg(distinct t.g) from (
              select v->'group' as g from alert_message_event r
                cross join lateral jsonb_array_elements(r.state->'over') v
                where r.message_id=e.message_id and r.released_at is not null and r.outcome='send'
                  and r.state->'metric'=e.state->'metric' and r.state->'severity'=e.state->'severity'
              union all
              select n."group" from notification n join notification_delivery d on d.notification_id=n.id
                where n.recipient_user_id=e.recipient_user_id and n.rule=e.rule and n.period=m.period and not n.withheld
                  and n.metric=e.state->>'metric' and n.severity=e.state->>'severity'
                  and d.channel=e.channel and d.status in ('pending','sending','done')) t),'[]'::jsonb) as told
        from alert_message_event e join alert_message m on m.id=e.message_id
        where e.review_pending and e.status='sending' and e.kind in ('fired','changed')
          and e.attempted_at>clock_timestamp()-interval '10 seconds'
        order by e.attempted_at limit 16`,
    );
    await settled(rows.map(reviewMessage));
  }
  type ChannelClaim = {
    handle: string;
    channel: string;
    kind: "fired" | "changed";
    rule: string;
    period: string;
    state: unknown;
    told: unknown;
  };
  /**
   * One claimed message to a Slack channel, decided afresh for the channel's
   * own reader: sent in full, or not at all. A policy that closed since the
   * check refuses it, and the database tells the admins.
   */
  async function reviewChannel(claim: ChannelClaim): Promise<void> {
    const approve = (
      decision: "send" | "refused" | "nothing" | "failed",
      payload: object | null = null,
    ) =>
      deps.pool.query("select public.alert_channel_approve($1,$2,$3)", [
        claim.handle,
        decision,
        payload === null ? null : JSON.stringify(payload),
      ]);
    try {
      const state = alertMessageState.parse(claim.state);
      const { allowed, queryable, stale } = await decide(
        channelReader(claim.channel, claim.handle),
        claim.handle,
        [{ ...state, id: claim.handle, personal: true, evenWithheld: false }],
      );
      if (!allowed.has(claim.handle)) {
        // Read on an older catalog, it cannot be decided: that is no refusal.
        await approve(stale.has(claim.handle) ? "failed" : "refused");
        return;
      }
      const payload = renderAlertMessage({
        channel: "slack",
        kind: claim.kind,
        state,
        told: alertGroups.parse(claim.told),
        label: sentence(claim.rule),
        period: claim.period,
        valueNames: readableValueNames(
          deps.pages ?? {},
          deps.datasets,
          queryable,
        ),
        brand: deps.brand ?? DEFAULT_NUMBER_BRAND,
      });
      // Nothing to say when every value left over the limit was said before.
      await approve(payload === null ? "nothing" : "send", payload);
    } catch (error) {
      await approve("failed");
      throw error;
    }
  }
  async function reviewChannels(): Promise<void> {
    const { rows } = await deps.pool.query<ChannelClaim>(
      `select e.handle,e.channel,e.kind,e.rule,to_char(e.period::timestamp,'YYYY-MM-DD') as period,e.state,
          alert_channel_told(e.channel,e.rule,e.period,e.state) as told
        from alert_channel_event e
        where e.review_pending and e.status='sending' and e.attempted_at>clock_timestamp()-interval '10 seconds'
        order by e.attempted_at limit 16`,
    );
    await settled(rows.map(reviewChannel));
  }
  /** Waits for all of them, then fails with the first failure. */
  async function settled(work: readonly Promise<void>[]): Promise<void> {
    for (const result of await Promise.allSettled(work))
      if (result.status === "rejected") throw result.reason;
  }
  const review = () =>
    settled([reviewDeliveries(), reviewMessages(), reviewChannels()]);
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
