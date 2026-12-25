import { hiddenFromAssistant } from "./assistant-alerts.js";
import type pg from "pg";
import type { ResultWriterSlots } from "./page-read-lanes.js";
import { CURRENT_CATALOG, authorizedAlertSource } from "./alert-source.js";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { AuditLog } from "../audit/audit-log.js";
import { auditedRead } from "./audited-read.js";
import { invalidName } from "./audit-name.js";
import { numeric } from "./metric-values.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { CatalogService } from "./catalog.js";
import {
  alertGroups,
  alertPeriod,
  comparisonPeriod,
  validExpectedRange,
  type AlertPeriod,
  type AlertValue,
} from "./alerts-arithmetic.js";
import {
  notFound,
  ServiceError,
  type QueryService,
  type DatasetCatalog,
} from "./query.js";
import { unstoredQuery } from "./query-unstored.js";
import type { Mask } from "./masking.js";
import type { EvaluatedAlertRule } from "./alert-rule.js";
import { filterClauses } from "./alert-fields.js";
import { alertFieldTypes, maskedAlertFields } from "./alert-field-access.js";

export type AlertWindow = { rule: string; metric: string; period: string };

/**
 * A page read an alerts block is answered in: its decisions and value
 * queries are filed under the read's request, and its queries take the
 * block's place among the read's. Given the read's own `query` (a browser
 * session's read, whose one token pays all its batches), the value queries
 * run through it and pay on the read; otherwise each pays its own
 * rate-limit token, as it does through GET /api/v1/alerts.
 */
export type AlertRead = {
  requestId: string;
  /** A page read's place for the block; an alert preview has none. */
  place?: { rank: number; read: string };
  query?: NonNullable<QueryService["queryPageDataset"]>;
  /** The read's result writer slots, which its value queries share. */
  resultWriters?: ResultWriterSlots;
};

/**
 * A field of an alert that a policy tag masks for the principal it was
 * evaluated for: the metric (`dataset.metric`) or a breakdown dimension, the
 * tag, and the mask the values carry. A masked metric evaluates to null, so
 * the alert never triggers on a stand-in or a hash. `mask` is absent when
 * the query was refused because of the tag.
 */
export type AlertMaskedField = { field: string; tag: string; mask?: Mask };

/** How many of a request's alert rules are checked or read at once. */
const RULES_AT_ONCE = 4;

/**
 * Runs `work` for each item, RULES_AT_ONCE at a time, and answers in the
 * items' order. The first failure aborts `stop`, starts no further item and
 * fails the whole call, as a loop over them would.
 */
async function byRule<T, R>(
  items: readonly T[],
  stop: AbortController,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const lane = async () => {
    while (next < items.length && !stop.signal.aborted) {
      const index = next++;
      try {
        results[index] = await work(items[index] as T);
      } catch (error) {
        stop.abort();
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(RULES_AT_ONCE, items.length) }, lane),
  );
  return results;
}

/** The rule's breakdown does not fit one answer: no later try can read it. */
export class TooManyGroups extends ServiceError {
  constructor() {
    super(
      400,
      "invalid_query",
      "The rule has too many groups. Narrow its breakdown.",
    );
  }
}

const MASKING_REFUSALS: ReadonlySet<string> = new Set([
  "masked_field_denied",
  "masked_field_filter",
  "masked_field_use",
]);

export function createAlertService({
  rules,
  pool,
  gitSha,
  queries,
  catalog,
  datasets,
  authorizer,
  audit,
  now = () => new Date(),
}: {
  rules: readonly CatalogAlertRule[];
  pool: Pick<pg.Pool, "query" | "connect">;
  gitSha: string;
  queries: QueryService;
  catalog: Pick<CatalogService, "getMetric">;
  datasets: DatasetCatalog;
  authorizer: Authorizer;
  audit: AuditLog;
  now?: () => Date;
}) {
  const byName = new Map(rules.map((rule) => [rule.name, rule]));
  async function values(
    principal: Principal,
    rule: EvaluatedAlertRule,
    date: string,
    period: AlertPeriod,
    sourceDigest: string,
    masked: Map<string, AlertMaskedField>,
    shown: Set<string> | undefined,
    responseSignal?: AbortSignal,
    read?: AlertRead,
  ): Promise<AlertValue[]> {
    const dimensions = rule.by ?? [];
    const sourceCheck = `mb_source_${sourceDigest}`;
    const source = `, source_check: ${sourceCheck}`;
    const metric = `${rule.metric.dataset}.${rule.metric.metric}`;
    // A personal or team rule's filters, each value as its field's catalog
    // type takes it, by the same writer that accepted the rule.
    const ruleFilters = rule.filters ?? [];
    const filters = [
      `${date} >= @${period.start}`,
      `${date} < @${period.end}`,
      ...filterClauses(
        ruleFilters,
        await alertFieldTypes(
          pool,
          ruleFilters.map((filter) => filter.field),
        ),
      ),
    ].join(", ");
    const note = (entry: AlertMaskedField) =>
      masked.set(`${entry.field}\u0000${entry.tag}`, entry);
    let answer: Awaited<
      ReturnType<NonNullable<QueryService["queryPageDataset"]>>
    >;
    try {
      answer = await (read?.query ?? unstoredQuery(queries))(
        principal,
        {
          dataset: rule.metric.dataset,
          aql: `explore { ${dimensions.length === 0 ? "" : `dimensions { ${dimensions.map((dimension, index) => `group_${String(index)}: ${dimension}`).join(", ")} } `}measures { value: ${rule.metric.metric}${source} } filters { ${filters} } }`,
          page_size: 1000,
        },
        {
          responseSignal,
          ...(read !== undefined && {
            requestId: read.requestId,
            ...(read.place !== undefined && { place: read.place }),
            ...(read.resultWriters !== undefined && {
              resultWriters: read.resultWriters,
            }),
          }),
          // Only this exact source check carries no tag.
          sourceCheck,
          // A page export reads an alert under its pinned source receipt and
          // reference date, not the page's pinned periods.
          boundByExport: "alert_receipt",
          // The tags the answer shows in the clear, kept with a notification.
          onMasking: (decision) => {
            for (const tag of decision?.unmasked ?? []) shown?.add(tag);
          },
        },
      );
    } catch (error) {
      // A tag masked for this principal that the alert's query cannot use
      // makes the alert evaluate to null, naming the field and its tag.
      if (
        !(error instanceof ServiceError) ||
        !MASKING_REFUSALS.has(error.code) ||
        typeof error.value !== "string"
      )
        throw error;
      // A rule with filters gives no value and no group at all on any
      // masking refusal: whether a notice arrives must not tell a masked
      // recipient anything about a value they may not see. The refusal's
      // field is named from the compiled plan (masked-plan.ts), a column
      // rather than the filter's dimension, so it cannot say which part of
      // the query was refused; the filters alone decide this branch.
      if (ruleFilters.length > 0) {
        note({ field: metric, tag: error.value });
        return [];
      }
      note({
        field: dimensions.includes(error.field ?? "")
          ? (error.field ?? metric)
          : metric,
        tag: error.value,
      });
      return dimensions.length === 0 ? [{ by: {}, value: null }] : [];
    }
    // The rule's filter fields are read for this recipient by the same rule
    // that accepted them, whatever the query answered: a field they may not
    // read in the clear gives no value and no group.
    if (
      ruleFilters.length > 0 &&
      (
        await maskedAlertFields(
          { pool, authorizer },
          principal,
          ruleFilters.map((filter) => filter.field),
        )
      ).size > 0
    )
      return [];
    // A masked metric is null: an alert never compares a stand-in or a hash.
    // A masked breakdown keeps its masked values, which are all it shows.
    let valueMasked = false;
    for (const entry of answer.masked_fields ?? []) {
      const group = /^group_(\d+)$/.exec(entry.field);
      const dimension = group ? dimensions[Number(group[1])] : undefined;
      if (entry.field === "value") valueMasked = true;
      note({
        field: dimension ?? (entry.field === "value" ? metric : entry.field),
        tag: entry.tag,
        mask: entry.mask,
      });
    }
    // An incomplete breakdown must not silently claim that its remaining groups are quiet.
    if (answer.has_more || answer.next_cursor !== null)
      throw new TooManyGroups();
    const valueIndex = answer.result.fields.indexOf("value");
    if (valueIndex < 0)
      throw new Error("Alert query did not answer its value column");
    const marker = answer.result.fields.indexOf("source_check");
    if (marker < 0 || answer.result.records.some((row) => row[marker] !== "1"))
      throw new Error("Alert query source could not be verified");
    return answer.result.records.map((row) => {
      const value = valueMasked ? null : numeric(row[valueIndex]);
      const by: AlertValue["by"] = {};
      dimensions.forEach((dimension, index) => {
        const cell =
          row[answer.result.fields.indexOf(`group_${String(index)}`)];
        if (
          typeof cell !== "string" &&
          typeof cell !== "boolean" &&
          cell !== null
        )
          throw new Error("Alert query did not answer a scalar group");
        by[dimension] = cell;
      });
      return { by, value };
    });
  }
  const service = {
    currentWindows(metrics: readonly string[], asOf: Date): AlertWindow[] {
      const wanted = new Set(metrics);
      return rules.flatMap((rule) => {
        const metric = `${rule.metric.dataset}.${rule.metric.metric}`;
        return wanted.has(metric)
          ? [
              {
                rule: rule.name,
                metric,
                period: alertPeriod(rule.grain, queries.weekStarts, asOf).start,
              },
            ]
          : [];
      });
    },
    async evaluate(
      principal: Principal,
      ruleNames: readonly string[],
      asOf = now(),
      responseSignal?: AbortSignal,
      sourceDigest?: string,
      personalRule?: EvaluatedAlertRule,
      shown?: Set<string>,
      read?: AlertRead,
      previewScope?: (rowScoped: boolean) => void,
    ) {
      // Rules are checked, then read, a few at a time; answers keep the
      // order the rules were named in. A rule that fails with anything but
      // "not found" fails the request and stops the rules still running.
      const stop = new AbortController();
      const ruleSignal = responseSignal
        ? AbortSignal.any([responseSignal, stop.signal])
        : stop.signal;
      const checked = await byRule(ruleNames, stop, async (name) => {
        const declared = personalRule ?? byName.get(name);
        try {
          // A missing name takes the same lookup, decisions and audit path as a hidden rule.
          const rule = await auditedRead(
            audit,
            "alert_rule",
            principal,
            declared?.name ?? invalidName(name),
            async () => {
              const dataset =
                declared?.metric.dataset ?? "__alert_rule_unavailable__";
              const attr = await datasets.attributes(dataset);
              const resource: AccessResource = {
                kind: "dataset",
                id: dataset,
                attr: attr ?? {},
              };
              const decisions = await Promise.all(
                ["describe", "query"].map((action) =>
                  authorizer.authorize(principal, action, [resource]),
                ),
              );
              if (
                declared === undefined ||
                attr === null ||
                (principal.page_export !== undefined &&
                  principal.page_export.alert_sources[name] !== dataset) ||
                !decisions.every(([allowed]) => allowed === true)
              )
                throw notFound("not_found");
              const source = await authorizedAlertSource(
                pool,
                datasets,
                gitSha,
                declared,
                authorizer,
                principal,
              );
              if (
                !source ||
                (sourceDigest !== undefined &&
                  sourceDigest !== source.digest) ||
                (principal.page_export &&
                  principal.page_export.alert_receipts?.[name] !==
                    source.receipt) ||
                (principal.observePreviewCatalog && source.rowScoped)
              )
                throw notFound("not_found");
              if (
                "outside" in declared.when &&
                !validExpectedRange(declared.expected)
              )
                throw new ServiceError(
                  409,
                  "values_unavailable",
                  "The metric has no declared expected range.",
                  undefined,
                  {
                    field: "when.outside",
                    value: "expected",
                    rule: "The metric must declare an expected range in semantic/metric_values.yml",
                    suggestion: "use above or below with a threshold",
                  },
                );
              return {
                answer: {
                  rule: declared,
                  digest: source.digest,
                  generation: source.generation,
                  receipt: source.receipt,
                  rowScoped: source.rowScoped,
                },
                rows: 0,
              };
            },
            // Inside a page read, the rule's decision is filed under the read.
            read?.requestId,
          );
          return rule;
        } catch (error) {
          if (error instanceof ServiceError && error.status === 404)
            return undefined;
          throw error;
        }
      });
      const admitted = checked.filter((rule) => rule !== undefined);
      const metricOf = ({ rule }: (typeof admitted)[number]) =>
        `${rule.metric.dataset}.${rule.metric.metric}`;
      // Whether one fires says what its value is, so an assistant is told of
      // none it may not see.
      const withheld = await hiddenFromAssistant(
        { pool, authorizer, datasets, queries },
        principal,
        admitted.map(metricOf),
      );
      const available = admitted.filter(
        (each) => !withheld.has(metricOf(each)),
      );
      // A refused rule must fail the request before any other rule reads data.
      const evaluated = await byRule(
        available,
        stop,
        async ({ rule, digest, generation, receipt, rowScoped }) => {
          try {
            const metric = await catalog.getMetric(principal, {
              name: `${rule.metric.dataset}.${rule.metric.metric}`,
            });
            const date = metric.values?.date;
            if (date === undefined || date === null)
              throw notFound("not_found");
            const effectiveDate = principal.page_export
              ? new Date(`${principal.page_export.reference_date}T00:00:00Z`)
              : asOf;
            const period = alertPeriod(
              rule.grain,
              queries.weekStarts,
              effectiveDate,
            );
            const masked = new Map<string, AlertMaskedField>();
            // The period and its comparison read side by side; one that fails
            // stops the other, and fails the rule as it did one after another.
            const sibling = new AbortController();
            const periodSignal = AbortSignal.any([ruleSignal, sibling.signal]);
            const periodValues = (over: AlertPeriod) =>
              values(
                principal,
                rule,
                date,
                over,
                digest,
                masked,
                shown,
                periodSignal,
                read,
              ).catch((error: unknown) => {
                sibling.abort();
                throw error;
              });
            const [current, previous] = await Promise.all([
              periodValues(period),
              "change" in rule.when
                ? periodValues(
                    comparisonPeriod(period, rule.grain, rule.when.against),
                  )
                : Promise.resolve([]),
            ]);
            return {
              generation,
              receipt,
              rowScoped,
              answer: {
                rule: rule.name,
                when: rule.when,
                ...("outside" in rule.when ? { expected: rule.expected } : {}),
                format: metric.format,
                severity: rule.severity,
                ...(rule.labels === undefined ? {} : { labels: rule.labels }),
                metric: rule.metric,
                period,
                groups: alertGroups(
                  rule.when,
                  current,
                  previous,
                  rule.expected,
                  // A masked breakdown shows null for every value, which cannot
                  // be told from an empty one, so nothing is skipped then.
                  rule.skip_empty === true &&
                    (rule.by?.length ?? 0) > 0 &&
                    ![...masked.values()].some((entry) =>
                      (rule.by ?? []).includes(entry.field),
                    ),
                  previewScope === undefined,
                ),
                ...(masked.size > 0 && {
                  masked_fields: [...masked.values()].sort(
                    (left, right) =>
                      left.field.localeCompare(right.field) ||
                      left.tag.localeCompare(right.tag),
                  ),
                }),
              },
            };
          } catch (error) {
            if (error instanceof ServiceError && error.status === 404)
              return undefined;
            throw error;
          }
        },
      );
      const answers = evaluated.filter((answer) => answer !== undefined);
      if (!answers.length) return [];
      const current = (
        await pool.query<{ id: string; git_sha: string }>(CURRENT_CATALOG)
      ).rows[0];
      const visible = answers.filter(
        ({ generation }) =>
          current?.id === generation && current.git_sha === gitSha,
      );
      if (principal.observePreviewCatalog)
        await principal.observePreviewCatalog(
          visible.map(
            ({ answer, receipt }) => `alert:${answer.rule}:${receipt}`,
          ),
        );
      for (const item of visible) previewScope?.(item.rowScoped);
      return visible.map(({ answer }) => answer);
    },
  };
  return {
    currentWindows: (metrics: readonly string[], asOf: Date) =>
      service.currentWindows(metrics, asOf),
    authorizeSource(principal: Principal, rule: EvaluatedAlertRule) {
      return authorizedAlertSource(
        pool,
        datasets,
        gitSha,
        rule,
        authorizer,
        principal,
      );
    },
    /** A project rule by name, for a caller that checks its fields first. */
    projectRule: (name: string) => byName.get(name),
    /**
     * The last complete period of a grain as of a moment, by the project's
     * week start: the period evaluatePeriods reads latest for that `asOf`.
     */
    periodAt: (grain: CatalogAlertRule["grain"], asOf: Date = now()) =>
      alertPeriod(grain, queries.weekStarts, asOf),
    evaluate(
      principal: Principal,
      ruleNames: readonly string[],
      asOf?: Date,
      responseSignal?: AbortSignal,
      sourceDigest?: string,
      /** Collects every policy tag the answers show in the clear. */
      shown?: Set<string>,
    ) {
      return service.evaluate(
        principal,
        ruleNames,
        asOf,
        responseSignal,
        sourceDigest,
        undefined,
        shown,
      );
    },
    /**
     * An alerts block's rules, answered inside a page read: the same checks,
     * decisions, audit and answer as `evaluate`, with the value queries
     * carried by the read.
     */
    evaluateInRead(
      principal: Principal,
      ruleNames: readonly string[],
      read: AlertRead,
      responseSignal?: AbortSignal,
    ) {
      return service.evaluate(
        principal,
        ruleNames,
        undefined,
        responseSignal,
        undefined,
        undefined,
        undefined,
        read,
      );
    },
    /**
     * A rule's last `periods` complete periods, oldest first, for its preview
     * and trend: each period is one `evaluate` as the principal, with its
     * Cerbos decisions, source check, masking and audit. `rule` is a project
     * rule's name or a personal, team or draft rule the caller has already
     * admitted. The latest period runs first, so a refused rule reads nothing
     * more. An empty answer means the rule is hidden from the principal.
     * `read` files every period's decisions and queries under the caller's
     * request, and runs the queries through its reserved `query` when given.
     */
    async evaluatePeriods(
      principal: Principal,
      rule: string | EvaluatedAlertRule,
      periods: number,
      responseSignal?: AbortSignal,
      asOf = now(),
      read?: Pick<AlertRead, "requestId" | "query">,
    ) {
      const declared = typeof rule === "string" ? byName.get(rule) : rule;
      if (declared === undefined) return [];
      const ends: AlertPeriod[] = [
        alertPeriod(declared.grain, queries.weekStarts, asOf),
      ];
      while (ends.length < periods) {
        const last = ends.at(-1) as AlertPeriod;
        ends.push(comparisonPeriod(last, declared.grain, "prior_period"));
      }
      // A period that fails stops the ones still reading, as `evaluate` stops
      // a request's other rules.
      const stop = new AbortController();
      const signal = responseSignal
        ? AbortSignal.any([responseSignal, stop.signal])
        : stop.signal;
      const once = async (period: AlertPeriod) => {
        let rowScoped = true;
        const answers = await service.evaluate(
          principal,
          [declared.name],
          // The period whose end is this day is the last complete one.
          new Date(`${period.end}T00:00:00Z`),
          signal,
          undefined,
          typeof rule === "string" ? undefined : rule,
          undefined,
          read,
          (scoped) => {
            rowScoped = scoped;
          },
        );
        return answers.map((answer) => ({ ...answer, rowScoped }));
      };
      const [latest] = await once(ends[0] as AlertPeriod);
      if (latest === undefined) return [];
      const earlier = await byRule(ends.slice(1), stop, once);
      if (earlier.some((answers) => answers.length === 0)) return [];
      return [latest, ...earlier.map((answers) => answers[0])]
        .filter((answer) => answer !== undefined)
        .reverse();
    },
    evaluatePersonal(
      principal: Principal,
      owner: string,
      rule: EvaluatedAlertRule,
      asOf: Date,
      sourceDigest: string,
      /** Collects every policy tag the answers show in the clear. */
      shown?: Set<string>,
    ) {
      if (
        principal.kind !== "person" ||
        principal.id !== owner ||
        principal.via !== "alert_check" ||
        principal.impersonation
      )
        throw notFound("not_found");
      return service.evaluate(
        principal,
        [rule.name],
        asOf,
        undefined,
        sourceDigest,
        rule,
        shown,
      );
    },
  };
}
export type AlertService = ReturnType<typeof createAlertService>;
