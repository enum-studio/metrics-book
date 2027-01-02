import {
  formatResultCell,
  formatValue,
  isDecimal,
  type NumberBrand,
  valueName,
} from "@metrics-book/charts";
import {
  pageFilters,
  type DataDays,
  type QueryInput as PageInput,
} from "@metrics-book/charts/page-filters";
import {
  checkTableJoinKeys,
  figureRanges,
  joinTableRows,
  partNames,
  TableJoinError,
  tableColumnsQuery,
  tableParts,
  tableTotalQuery,
  type TableLayout,
} from "@metrics-book/charts/page-queries";
import { gridValue, shortColumn } from "@metrics-book/charts/short-value";
import type { Pool } from "pg";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog, ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { AppTokenVerifier } from "../auth/app-token.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import type { QueryValue } from "../semantic/types.js";
import {
  APP_PERSON_HEADER,
  type AppMetricsAnswer,
  type AppReadAnswer,
  type AppReadCell,
  type AppReadColumn,
  type AppReadInput,
} from "./app-read-shapes.js";
import {
  decideApps,
  holdsAccount,
  ownBrowserSession,
  servesApp,
  type OpenedApp,
} from "./apps.js";
import { invalidName } from "./audit-name.js";
import type { CatalogService } from "./catalog.js";
import { count, unrecorded } from "./counted.js";
import { refusePausedApp } from "./pauses.js";
import { pageAsks } from "./page-asks.js";
import { clockDays, type DataDaysReader } from "./clock-days.js";
import { catalogLookups } from "./page-read.js";
import type { DatasetCatalog, QueryAnswer, QueryService } from "./query.js";
import {
  APP_READ_LIMIT,
  APP_SERVER_READ_LIMIT,
  createRateLimiter,
  type RateLimiter,
} from "./rate-limit.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";
import { readableValueNames } from "./value-names.js";
import { visibleDatasets } from "./visibility.js";

/*
 * An app's declared reads (docs/specs/2026-12-23-apps-and-their-contracts.md,
 * D7 and D18). A read is a table of the project written in the app's file: the
 * page planner plans it and the query service runs it, so Cerbos decides it,
 * the row rules scope it, it is masked and audit_event records it, as a table
 * drawn here would be. This module adds who may ask, how much, and that a tag
 * stays masked unless the file lists it.
 */

/** The reads an app may ask for and how much of the warehouse one answers. */
export type AppReadLimits = { keys: number; rows: number };

export type AppReadsDeps = {
  /** At this deployment's origins (access/app-origins.ts). */
  apps: readonly ProjectApp[];
  authorizer: Authorizer;
  /** Says whether the app is paused. */
  pool: Pick<Pool, "query">;
  /** Backed by the deadlined audit_writer pool. */
  audit: AuditLog;
  catalog: {
    forPrincipal(principal: Principal): CatalogService;
  };
  datasets: DatasetCatalog;
  queries: Pick<
    QueryService,
    "queryDataset" | "queryPageDataset" | "weekStarts" | "metricWithholding"
  >;
  pages: Pick<PageCatalog, "shell" | "value_names">;
  brand: NumberBrand;
  /** The person a live token of this app names (auth/app-token.ts). */
  verify: AppTokenVerifier;
  /** A person as their roles and values stand now; null for one who may not sign in. */
  person: (id: string) => Promise<Principal | null>;
  /** Counts the queries one app makes for one person (appReadLimiter). */
  limiter: Pick<RateLimiter, "take">;
  /** Counts every call of one caller, refused ones too (appReadCallLimiter). */
  calls: Pick<RateLimiter, "take">;
  /** Counts all an app's server sends, after each person's (appServerReadLimiter). */
  server: Pick<RateLimiter, "take">;
  limits: AppReadLimits;
  /** The days a period covers, as on every page. Without it, those of the clock in UTC. */
  days?: DataDaysReader;
};

/** The limiter of an app's queries; `perMinute` is MB_APP_READS_PER_MINUTE. */
export const appReadLimiter = (
  pool: Pool,
  perMinute: number = APP_READ_LIMIT.default,
) => createRateLimiter(pool, { limit: perMinute, windowSeconds: 60 });

/**
 * The limiter of the calls themselves, refused ones too, at ten times the
 * reads. It bounds the Cerbos questions and audit rows one caller can cause.
 * A person is one caller. An app's server is one for each person it holds a
 * live token of, one for its calls without a token and one for its calls with a
 * token that names nobody.
 */
export const appReadCallLimiter = (
  pool: Pool,
  perMinute: number = APP_READ_LIMIT.default,
) => createRateLimiter(pool, { limit: perMinute * 10, windowSeconds: 60 });

/**
 * The limiter of all one service account sends, for all it reads for; `perMinute`
 * is MB_APP_SERVER_READS_PER_MINUTE. Taken after the caller's count for that
 * person, so one person's loop stops at theirs and leaves the rest to the others.
 */
export const appServerReadLimiter = (
  pool: Pool,
  perMinute: number = APP_SERVER_READ_LIMIT.default,
) => createRateLimiter(pool, { limit: perMinute, windowSeconds: 60 });

/** Who the numbers are for, and who asked for them. */
type Asker = {
  app: ProjectApp;
  /** The principal the queries run as, before it is narrowed. */
  reader: Principal;
  /** The permissions the person holds in the app; null for its account alone. */
  held: readonly string[] | null;
  /** The app's service account, when it asked. */
  account?: string;
};

/** A person's own connected assistant, and nobody viewing as them. */
const isAssistant = (caller: Principal) =>
  caller.kind === "person" &&
  caller.via === "mcp" &&
  caller.connection?.kind === "oauth" &&
  caller.impersonation === undefined;

const forbidden = (message: string, suggestion: string) =>
  new ServiceError(403, "forbidden", message, undefined, {
    field: "request",
    suggestion,
  });

const invalid = (
  field: string,
  message: string,
  suggestion: string,
  value?: string | number,
) =>
  new ServiceError(400, "invalid_body", message, undefined, {
    field,
    suggestion,
    ...(value !== undefined && { value }),
  });

/** A metric's or field's name in words, where the catalog gives it none. */
const inWords = (name: string) => {
  const words = name.slice(name.lastIndexOf(".") + 1).replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const tagValue = (tags: readonly string[], key: string) =>
  tags.find((tag) => tag.startsWith(`${key}:`))?.slice(key.length + 1) ?? null;

type Row = Record<string, QueryValue>;

/** An answer's rows by the names of its fields (`fields` maps each to its alias). */
function rowsOf(
  answer: QueryAnswer<string | null>,
  fields: readonly { name: string; alias: string }[],
): Row[] {
  const positions = fields.map(({ name, alias }) => {
    const index = answer.result.fields.indexOf(alias);
    if (index < 0) throw new Error(`An app read's answer lacks ${alias}`);
    return { name, index };
  });
  return answer.result.records.map((record) =>
    Object.fromEntries(
      positions.map(({ name, index }) => [name, record[index] ?? null]),
    ),
  );
}

type Read = NonNullable<ProjectApp["reads"]>[string];

/** Whether the warehouse has rows this answer does not hold. */
const cut = (answer: QueryAnswer<string | null>) =>
  answer.has_more || answer.next_cursor !== null;

/** What a read's queries come to, before the words and the formats. */
type Numbers = {
  rows: Row[];
  /** The names of the columns answered, the rows' dimension first. */
  names: string[];
  types: Map<string, string | undefined>;
  masked: AppReadAnswer["masked"];
  withheld: AppReadAnswer["withheld"];
  complete: boolean;
  /** Whether a query held a period. */
  dated: boolean;
};

export function createAppReads(deps: AppReadsDeps) {
  const byName = new Map(deps.apps.map((app) => [app.name, app]));
  const days = deps.days ?? clockDays();

  /**
   * Who is asking: a person's own browser session, for themselves, or the app's
   * own service account, for itself or for the person whose token stands beside
   * its credential, or their assistant, where the caller has asked what the person
   * chose for it (assistant-calls.ts). Nothing else reaches a read. An app that does
   * not exist, is not the account's or that the person may not open answers alike.
   */
  async function asker(
    caller: Principal,
    name: string,
    token: string | undefined,
    /** Who the token names (`claimedBy`). */
    claimed: string | null,
    person: (reader: Principal) => void,
    assistant = false,
  ): Promise<Asker> {
    const app = byName.get(name);
    const opened = async (reader: Principal): Promise<OpenedApp> => {
      // Every app is decided whatever the name, so one that is hidden from the
      // person costs what one that does not exist does.
      const found = (await decideApps(deps.authorizer, reader, deps.apps)).find(
        (each) => each.app.name === name,
      );
      if (found === undefined) throw notFound("app_not_found");
      return found;
    };
    if (holdsAccount(caller)) {
      if (
        app === undefined ||
        !(await servesApp(deps.authorizer, caller, app, "read"))
      )
        throw notFound("app_not_found");
      if (token === undefined)
        return { app, reader: caller, held: null, account: caller.id };
      if (claimed === null)
        throw new ServiceError(
          403,
          "app_token_refused",
          "That is not a live token of this app for this person.",
          undefined,
          {
            field: APP_PERSON_HEADER,
            suggestion:
              "An app's token lasts 60 seconds. Take the one the page just sent with its call, and read with it at once.",
          },
        );
      const reader = await deps.person(claimed);
      if (reader === null) throw notFound("app_not_found");
      person(reader);
      return {
        app,
        reader,
        held: (await opened(reader)).held,
        account: caller.id,
      };
    }
    if (!ownBrowserSession(caller) && !(assistant && isAssistant(caller)))
      throw forbidden(
        "An app's read is for a person's own signed-in browser session, or for the app's own service account.",
        "Sign in to the web app, or use the credential of the account apps/<name>.yml names.",
      );
    if (token !== undefined)
      throw forbidden(
        "A page reads as the person signed in, and takes no token beside the session.",
        "Send Metrics-Book-Person with the app's service account credential alone.",
      );
    const found = await opened(caller);
    return { app: found.app, reader: caller, held: found.held };
  }

  /** The person a live token of the caller's own app names; null otherwise. */
  async function claimedBy(
    caller: Principal,
    name: string,
    token: string | undefined,
  ) {
    const app = byName.get(name);
    return token !== undefined &&
      app !== undefined &&
      holdsAccount(caller) &&
      app.service_account === caller.id
      ? await deps.verify(token, app)
      : null;
  }

  function declared(found: Asker, name: string): Read {
    const read = Object.hasOwn(found.app.reads ?? {}, name)
      ? found.app.reads?.[name]
      : undefined;
    if (read === undefined) throw notFound("app_read_not_found");
    if (found.held !== null && !found.held.includes(read.permission))
      throw forbidden(
        `You can't do this in ${found.app.label}. Ask an administrator for: ${found.app.permissions[read.permission]?.label ?? read.permission}.`,
        "Ask an administrator for the permission.",
      );
    return read;
  }

  /** The filters the app sent, held to what the read declares and to its limits. */
  function filtersOf(read: Read, input: AppReadInput): PageInput {
    const filters: PageInput["filters"] = [];
    const listed = read.filters ?? [];
    for (const [field, values] of Object.entries(input.filters ?? {})) {
      if (!listed.includes(field))
        throw invalid(
          "filters",
          "This read takes no filter on that dimension.",
          listed.length === 0
            ? "Send no filters, or list the dimension under the read's filters in apps/<name>.yml."
            : `Filter by one of: ${listed.join(", ")}.`,
          field,
        );
      filters.push({ field, operator: "is", values: values.map(asValue) });
    }
    if (input.keys !== undefined) {
      if (read.rows === undefined)
        throw invalid(
          "keys",
          "This read has no rows, so it takes no keys.",
          "Send no keys, or give the read a rows dimension in apps/<name>.yml.",
        );
      if (input.keys.length > deps.limits.keys)
        throw invalid(
          "keys",
          `A read takes at most ${String(deps.limits.keys)} keys.`,
          "Ask for the rows on the screen, in one call each.",
          input.keys.length,
        );
      filters.push({
        field: read.rows,
        operator: "is",
        values: input.keys.map(asValue),
      });
    }
    return { filters, conditions: [], sorts: [], dateDrills: [] };
  }

  /** The read's queries, planned as a table of a page is and run through the query service. */
  async function numbersOf(
    principal: Principal,
    read: Read,
    filters: ReturnType<typeof pageFilters>,
    input: PageInput,
    dataDays: DataDays,
    requestId: string,
  ): Promise<Numbers> {
    const catalog = deps.catalog.forPrincipal(principal);
    const withholding = deps.queries.metricWithholding?.(principal);
    const columns = read.metrics.map(({ dataset, metric }) => ({
      dataset,
      metric,
    }));
    const sections = [
      {
        blocks: [
          {
            table: {
              rows: read.rows ?? "",
              columns,
            },
          },
        ],
      },
    ];
    const lookups = catalogLookups(catalog, principal, sections, withholding);
    const run = (query: {
      dataset: string;
      aql: string;
      input?: QueryTransforms | undefined;
    }) =>
      (deps.queries.queryPageDataset ?? deps.queries.queryDataset)(
        principal,
        {
          dataset: query.dataset,
          aql: query.aql,
          ...(query.input !== undefined && { input: query.input }),
          limit: deps.limits.rows,
          page_size: deps.limits.rows,
        },
        { requestId },
      );
    const types = new Map<string, string | undefined>();
    const masked: AppReadAnswer["masked"] = [];
    const answered = (
      answer: QueryAnswer<string | null>,
      fields: readonly { name: string; alias: string }[],
    ) => {
      for (const { name, alias } of fields) {
        const column = answer.columns.find((each) => each.name === alias);
        types.set(name, column?.semantic_type);
        for (const each of answer.masked_fields ?? [])
          // Each dataset's answer says it for the key, so once is enough.
          if (
            each.field === alias &&
            !masked.some((said) => said.name === name && said.tag === each.tag)
          )
            masked.push({ name, tag: each.tag, mask: each.mask });
      }
    };
    const left = (error: ServiceError, name: string) => ({
      name,
      code: error.code,
      message: error.message,
    });

    if (read.rows === undefined) {
      // Figures without rows: what a table's Total row reads, a dataset each.
      const withheld: AppReadAnswer["withheld"] = [];
      const open: typeof columns = [];
      for (const column of columns) {
        const error = await withholding?.withheld(
          column.dataset,
          column.metric,
        );
        if (error) withheld.push(left(error, column.metric));
        else open.push(column);
      }
      await withholding?.record(requestId);
      const datasets = [...new Set(open.map(({ dataset }) => dataset))];
      const row: Row = {};
      let dated = false;
      for (const dataset of datasets) {
        const metrics = open
          .filter((each) => each.dataset === dataset)
          .map(({ metric }) => metric);
        // A dataset's period is its first declared metric's date, withheld or
        // not, so every reader's figures cover the same days, as on a page.
        const date = await lookups.date({
          dataset,
          metric:
            columns.find((each) => each.dataset === dataset)?.metric ?? "",
        });
        dated ||= date !== null;
        const { aql, fields } = tableTotalQuery(metrics, {
          date,
          range: filters.range,
        });
        const answer = await run({ dataset, aql, input });
        answered(answer, fields);
        Object.assign(row, rowsOf(answer, fields)[0] ?? {});
      }
      return {
        rows: [row],
        names: open.map(({ metric }) => metric),
        types,
        masked,
        withheld,
        complete: true,
        dated,
      };
    }

    const { asks, refused } = await pageAsks(
      {
        sections,
        filters: { ...filters, input },
        figures: (ref) => figureRanges(filters, true, dataDays, ref),
        parameter: null,
        anonymous: false,
        recordTypes: [],
        skipHeader: true,
      },
      lookups,
    );
    await withholding?.record(requestId);
    const [refusal] = refused;
    if (refusal !== undefined) throw refusal.error;
    const [first, ...rest] = asks.flatMap((ask) =>
      ask.kind === "own" ? [ask] : [],
    );
    if (first?.tableLayout === undefined)
      throw new Error("A read's table planned no main query");
    const layout: TableLayout = first.tableLayout;
    const gone = new Set((layout.withheld ?? []).map(({ name }) => name));
    const parts = tableParts(
      {
        rows: read.rows,
        columns: columns.filter(({ metric }) => !gone.has(metric)),
      },
      layout.dataset,
    );
    const [main, ...others] = await Promise.all(
      [first, ...rest].map(({ dataset, aql, input: held }) =>
        run({ dataset, aql, input: held }),
      ),
    );
    if (main === undefined) throw new Error("A read answered nothing");
    answered(main, layout.fields);
    const besides = others.map((answer, index) => {
      const ask = rest[index];
      const part = parts.find(
        (each) => ask?.part === partNames.tableColumns(each.dataset),
      );
      if (ask === undefined || part === undefined)
        throw new Error("A read's table planned an unknown query");
      const { fields } = tableColumnsQuery(layout.key, part.metrics, {
        anonymous: false,
        date: null,
        range: filters.range,
      });
      answered(answer, fields);
      return { part, fields, answer };
    });
    return {
      rows: joined(layout, main, besides),
      names: [
        read.rows,
        ...columns.flatMap(({ metric }) => (gone.has(metric) ? [] : [metric])),
      ],
      types,
      masked,
      withheld: (layout.withheld ?? []).map(({ name, error }) => ({
        name,
        code: error.code,
        message: error.message,
      })),
      complete: [main, ...others].every((answer) => !cut(answer)),
      // The main query is the one whose period decides the rows.
      dated: await Promise.all(
        tableParts({ rows: read.rows, columns }, layout.dataset).map(
          ({ dataset, dated: metric }) =>
            metric === undefined
              ? Promise.resolve(null)
              : lookups.date({ dataset, metric }),
        ),
      ).then((dates) => dates.some((date) => date !== null)),
    };
  }

  /**
   * Each other dataset's metrics on the main rows with the same key, refused
   * where a table would refuse: a key masked so rows share it, or an answer cut
   * short, so no number ever lands on another row.
   */
  function joined(
    layout: TableLayout,
    main: QueryAnswer<string | null>,
    besides: readonly {
      part: { dataset: string; metrics: readonly string[] };
      fields: readonly { name: string; alias: string }[];
      answer: QueryAnswer<string | null>;
    }[],
  ): Row[] {
    const rows = rowsOf(main, layout.fields);
    if (besides.length === 0) return rows;
    try {
      checkTableJoinKeys(layout.key, [
        { fields: layout.fields, answer: main },
        ...besides,
      ]);
      return joinTableRows(
        layout.key,
        rows,
        besides.map(({ part, fields, answer }) => {
          const beside = rowsOf(answer, fields);
          return {
            dataset: part.dataset,
            metrics: part.metrics,
            rows: beside,
            // A cut answer may not lack a key of the main one.
            limit: cut(answer) ? beside.length : deps.limits.rows,
          };
        }),
      ) as Row[];
    } catch (error) {
      if (!(error instanceof TableJoinError)) throw error;
      throw new ServiceError(400, "invalid_query", error.message, undefined, {
        field: "request",
        suggestion:
          "Narrow the call with keys or filters, or read each dataset's metrics in a read of its own.",
      });
    }
  }

  /** Each column's governed words, and each value as a table writes it. */
  async function written(
    principal: Principal,
    read: Read,
    numbers: Numbers,
  ): Promise<Pick<AppReadAnswer, "columns" | "rows" | "freshness">> {
    const catalog = deps.catalog.forPrincipal(principal);
    const metrics = new Map(
      read.metrics.map(({ dataset, metric }) => [metric, dataset]),
    );
    const answered = numbers.names.flatMap((name) => {
      const dataset = metrics.get(name);
      return dataset === undefined ? [] : [`${dataset}.${name}`];
    });
    const [words, described, freshness, queryable] = await Promise.all([
      catalog.drawnMetrics(principal, answered),
      read.rows === undefined
        ? undefined
        : catalog.pageDescriptions(principal, {
            metrics: [],
            dimensions: [read.rows],
          }),
      catalog.pageDataFreshness(principal, answered),
      visibleDatasets(deps.authorizer, deps.datasets, principal, "query"),
    ]);
    const names = readableValueNames(
      deps.pages,
      deps.datasets,
      new Set(queryable),
    );
    const columns: AppReadColumn[] = numbers.names.map((name) => {
      const dataset = metrics.get(name);
      if (dataset === undefined) {
        const said = described?.dimensions[name];
        return {
          name,
          kind: "dimension",
          label: said?.label ?? inWords(name),
          ...(said?.text && { description: said.text }),
          format: null,
          unit: null,
          direction: null,
        };
      }
      const said = words[`${dataset}.${name}`];
      return {
        name,
        kind: "metric",
        dataset,
        label: said?.label ?? inWords(name),
        ...(said?.short_name !== undefined && { short_name: said.short_name }),
        ...(said?.text && { description: said.text }),
        format: said?.format ?? null,
        unit: tagValue(said?.tags ?? [], "unit"),
        direction: tagValue(said?.tags ?? [], "direction"),
      };
    });
    const writer = (column: AppReadColumn) => {
      if (column.kind === "dimension") {
        const type = numbers.types.get(column.name);
        const named = type === "text" || type === "truefalse";
        return (value: QueryValue): AppReadCell => {
          if (value === null) {
            const none = formatValue(null, null, deps.brand);
            return { value: null, short: none, full: none };
          }
          const raw = asText(value);
          const text = named
            ? valueName(raw, column.name, names)
            : formatResultCell(raw, { semantic_type: type });
          return { value: asStored(value), short: text, full: text };
        };
      }
      const short = shortColumn(
        words[`${column.dataset ?? ""}.${column.name}`]?.tags ?? [],
        numbers.rows.map((row) => row[column.name]),
      );
      return (value: QueryValue): AppReadCell => {
        if (value === null) {
          const none = formatValue(null, column.format, deps.brand);
          return { value: null, short: none, full: none };
        }
        const raw = asText(value);
        if (!isDecimal(raw)) {
          // A text or date metric reads as text.
          const text = formatResultCell(raw, {
            semantic_type: numbers.types.get(column.name),
          });
          return { value: raw, short: text, full: text };
        }
        const full = formatValue(raw, column.format, deps.brand);
        return {
          value: raw,
          full,
          short:
            (short && gridValue(Number(raw), column.format, deps.brand)) ||
            full,
        };
      };
    };
    const writers = columns.map((column) => ({
      name: column.name,
      write: writer(column),
    }));
    return {
      columns,
      rows: numbers.rows.map((row) =>
        Object.fromEntries(
          writers.map(({ name, write }) => [name, write(row[name] ?? null)]),
        ),
      ),
      freshness: freshness ?? null,
    };
  }

  return {
    /**
     * The metrics of the reads the person holds, in the words a drawn block is
     * given (`drawnMetrics`), for the app page's `mb.format`, `mb.change` and
     * `mb.metricName`. A metric they may not see is left out, and nothing says
     * so. A person's own browser session alone: an app they may not open, one
     * that does not exist and a paused one are answered as `read` answers them.
     */
    async metrics(
      caller: Principal,
      requestId: string,
      name: string,
      token?: string,
    ): Promise<AppMetricsAnswer> {
      let allowed = false;
      const record = (status: string) =>
        deps.audit.record({
          principal: caller,
          requestId,
          action: "read_app",
          resource: {
            kind: "app",
            id: byName.has(name) ? name : invalidName(name),
          },
          decision: allowed ? "allow" : "deny",
          status,
          reason: JSON.stringify({ metrics: true }),
        });
      try {
        await count(
          deps.calls,
          caller,
          `app_read_call:${caller.id}`,
          "Too many reads asked for this minute.",
        );
        if (!ownBrowserSession(caller))
          throw forbidden(
            "The words of an app's metrics are for a person's own signed-in browser session.",
            "Sign in to the web app.",
          );
        const found = await asker(caller, name, token, null, () => undefined);
        await refusePausedApp(deps.pool, found.app);
        const held = new Map(
          Object.values(found.app.reads ?? {})
            .filter((read) => found.held?.includes(read.permission) === true)
            .flatMap((read) =>
              read.metrics.map(
                ({ dataset, metric }) =>
                  [`${dataset}.${metric}`, { dataset, metric }] as const,
              ),
            ),
        );
        const keys = [...held.keys()].sort();
        const words =
          keys.length === 0
            ? {}
            : await deps.catalog
                .forPrincipal(caller)
                .drawnMetrics(caller, keys);
        const metrics = keys.flatMap((key) => {
          const of = held.get(key);
          const said = Object.hasOwn(words, key) ? words[key] : undefined;
          if (of === undefined || said === undefined) return [];
          return [
            {
              dataset: of.dataset,
              name: of.metric,
              label: said.label ?? inWords(of.metric),
              ...(said.short_name !== undefined && {
                short_name: said.short_name,
              }),
              text: said.text,
              format: said.format,
              unit: tagValue(said.tags, "unit"),
              direction: tagValue(said.tags, "direction"),
            },
          ];
        });
        allowed = true;
        await record("ok");
        return { metrics };
      } catch (cause) {
        const refused =
          cause instanceof ServiceError ? cause : unavailable(cause);
        if (!unrecorded.has(refused)) await record(refused.code);
        throw refused;
      }
    },
    /**
     * One declared read, answered with the numbers of whoever it is for, or
     * refused. audit_event names that person, the app and who asked; nothing
     * unrecorded is answered.
     */
    async read(
      caller: Principal,
      requestId: string,
      name: string,
      readName: string,
      input: AppReadInput,
      token?: string,
      /** Only for the tools of a person's assistant, once what they chose was asked. */
      assistant = false,
    ): Promise<AppReadAnswer> {
      // Names the project does not declare could be anything (audit-name.ts).
      const recorded = byName.has(name) ? name : invalidName(name);
      let subject = caller;
      let account: string | undefined;
      /** Who a server's token names, for a refusal that comes before them. */
      let claimed: string | null = null;
      let allowed = false;
      const record = (status: string, rows?: number) =>
        deps.audit.record({
          principal: subject,
          requestId,
          action: "read_app",
          resource: { kind: "app", id: recorded },
          decision: allowed || status === "ok" ? "allow" : "deny",
          status,
          ...(rows !== undefined && { rows }),
          reason: JSON.stringify({
            read: Object.hasOwn(byName.get(name)?.reads ?? {}, readName)
              ? readName
              : invalidName(readName),
            ...(account !== undefined && { account }),
            ...(claimed !== null && subject === caller && { person: claimed }),
          }),
        });
      try {
        claimed = await claimedBy(caller, name, token);
        // A token that names nobody is counted apart, so what an app forwards
        // unchecked takes nothing from its own numbers or the total.
        const refusedToken =
          holdsAccount(caller) && token !== undefined && claimed === null;
        const whose = refusedToken ? "refused" : claimed;
        // Before the app is looked at, so a refused call is counted too.
        await count(
          deps.calls,
          caller,
          `app_read_call:${caller.id}${whose === null ? "" : `:${whose}`}`,
          "Too many reads asked for this minute.",
        );
        if (holdsAccount(caller) && !refusedToken)
          await count(
            deps.server,
            caller,
            `app_server_read:${caller.id}`,
            "This app's server sent too many reads this minute.",
          );
        const found = await asker(
          caller,
          name,
          token,
          claimed,
          (reader) => {
            subject = reader;
            account = caller.id;
          },
          assistant,
        );
        subject = found.reader;
        account = found.account;
        await refusePausedApp(deps.pool, found.app);
        const read = declared(found, readName);
        // A count of its own, a person and an app, by query: an app that is
        // taken over gets no more of one person than this. A read runs a query
        // a dataset, each counted against the person's query rate besides.
        await count(
          deps.limiter,
          found.reader,
          `app_read:${found.app.name}:${found.reader.id}`,
          "This app has read too much for you this minute.",
          new Set(read.metrics.map(({ dataset }) => dataset)).size,
        );
        const principal: Principal = {
          ...found.reader,
          app_read: {
            app: found.app.name,
            read: readName,
            unmask: read.unmask ?? [],
          },
        };
        const queried = filtersOf(read, input);
        allowed = true;
        await record("decided");
        // The last complete day too: a period to date with none is the one
        // before it, here as on the pages.
        const dataDays = await days.read({
          datasets: new Set(read.metrics.map(({ dataset }) => dataset)),
        });
        const period = deps.pages.shell.filters.find(
          (each) => each.kind === "period",
        ) ?? { name: "period", kind: "period" as const };
        const filters = pageFilters(
          [period],
          input.period === undefined ? {} : { [period.name]: input.period },
          { ...dataDays, weekStarts: deps.queries.weekStarts },
        );
        const numbers = await numbersOf(
          principal,
          read,
          filters,
          queried,
          dataDays,
          requestId,
        );
        const shown = await written(principal, read, numbers);
        await record("ok", shown.rows.length);
        return {
          read: readName,
          for: {
            kind:
              principal.kind === "service_account"
                ? "service_account"
                : "person",
            id: principal.id,
          },
          period: numbers.dated
            ? {
                name: filters.period,
                from: filters.range.start,
                to: filters.range.end,
                ...(filters.steppedBack !== undefined && {
                  stepped_back: filters.steppedBack,
                }),
              }
            : null,
          ...shown,
          withheld: numbers.withheld,
          masked: numbers.masked,
          complete: numbers.complete,
        };
      } catch (cause) {
        const refused =
          cause instanceof ServiceError ? cause : unavailable(cause);
        if (!unrecorded.has(refused)) await record(refused.code);
        throw refused;
      }
    },
  };
}
export type AppReads = ReturnType<typeof createAppReads>;

/** A warehouse value as text; "" for none. */
const asText = (value: QueryValue) =>
  typeof value === "string"
    ? value
    : value === null
      ? ""
      : JSON.stringify(value);

/** A value as anfra compares it: a number as its digits. */
const asValue = (value: string | number | boolean) =>
  typeof value === "number" ? String(value) : value;

const asStored = (value: QueryValue) =>
  value === null || typeof value === "boolean" ? value : asText(value);
