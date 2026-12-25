import type { Pool } from "pg";
import { describeError } from "../auth/database-errors.js";
import { APPS_USE_SCOPE } from "../auth/requested-scope.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { Logger } from "../log.js";
import {
  asOffered,
  type AssistantChoices,
  type OfferedApp,
} from "./assistant-choices.js";
import { plain } from "./assistant-request-shapes.js";
import type { AssistantRequests } from "./assistant-requests.js";
import {
  type AssistantAccess,
  type AssistantLevel,
  switchNames,
} from "./assistant-tools.js";
import type { CatalogService } from "./catalog.js";
import type { Connection } from "./connections.js";

/*
 * What My connected apps says of each assistant: what it may do in each app, and what it did
 * last. The words are those of the project's own files, never the assistant's, and only
 * the person themselves is told what their assistants did. An app, a page or a metric is
 * named only if this person may use it today: an assistant can call a tool by a name
 * it guessed, and the answer must not reach the person as proof that there is one.
 */

/** One thing an assistant did: read metrics, a page or an app, make or remove an alert, or ask a question. */
export type Did = {
  what: string;
  /** The app or service it was in; null where that says nothing more. */
  where: string | null;
  outcome: "ok" | "refused" | "failed";
  at: string;
  /** What it asked the person for, and how that stands. */
  request?: {
    id: string;
    state: "waiting" | "approved" | "declined" | "expired" | "gone";
  };
};
const SHOWN = 3;
/** Rows read for the three: one question of an app is a row here and one for each query. */
const READ = 60;

type Row = {
  client_id: string;
  request_id: string;
  at: Date;
  action: string;
  resource_kind: string;
  resource_id: string;
  dataset: string | null;
  metrics: string[] | null;
  decision: string;
  status: string | null;
};
/** What it made for its person, by kind and action. Never what the person or it wrote. */
const MADE: Record<string, string> = {
  "personal_alert create": "Made an alert",
  "personal_alert remove": "Removed an alert",
  "question create": "Asked a question",
};
/** Where one request left several rows, the one that says what was asked for. */
const WEIGHT: Record<string, number> = {
  ask_person: 4,
  use_assistant_tool: 3,
  create: 3,
  remove: 3,
  export: 2,
  query: 1,
};

export function createAssistantConnections(deps: {
  pool: Pick<Pool, "query">;
  access: Pick<AssistantAccess, "tools" | "labelOf" | "verdicts">;
  choices: Pick<AssistantChoices, "switches">;
  catalog: { forPrincipal(principal: Principal): CatalogService };
  pages: Pick<PageCatalog, "pages" | "actions" | "apps" | "connections">;
  /** Which of these pages the person may open, as every link to a page asks it. */
  openPages: (
    principal: Principal,
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  /** Who may still do what was asked for, and whether its row may be named to them. */
  requests: Pick<AssistantRequests, "standings">;
  logger: Logger;
}) {
  const { pool, access } = deps;
  const tools = new Map(access.tools.map((tool) => [tool.name, tool]));
  const pages = new Map(
    deps.pages.pages.map((page) => [`page:${page.path}`, page]),
  );
  const declared = new Map(
    deps.pages.actions.map((action) => [action.name, action]),
  );
  const mayChoose = ({ kind, scopes }: Connection) =>
    kind === "oauth_client" && scopes.includes(APPS_USE_SCOPE);

  /** What is shown beside a connection must not keep a person from ending it. */
  const orNothing = async <T>(what: string, work: Promise<T>) =>
    work.catch((cause: unknown) => {
      deps.logger.error(`${what} not read`, describeError(cause));
      return undefined;
    });

  /** What is stored for these connections, by the connection's id, less what is gone. */
  async function stored(connections: readonly Connection[]) {
    const { rows } = await pool.query<{
      id: string;
      app: string;
      level: AssistantLevel;
    }>(
      `select 'consent_'||consent_id as id,app,level from assistant_choice
        where 'consent_'||consent_id=any($1) and app=any($2) order by app`,
      [connections.map(({ id }) => id), switchNames(deps.pages)],
    );
    return Map.groupBy(rows, ({ id }) => id);
  }

  const usedTool = ({ action }: Row) => action === "use_assistant_tool";
  const toolOf = ({ resource_id }: Row) => tools.get(resource_id);

  /**
   * What these requests asked for, in the project's words, with the key of the row: only
   * those whose page would still open for them. The rest say no more than a tool that is
   * withheld from them.
   */
  async function askedFor(
    principal: Principal,
    ids: readonly string[],
  ): Promise<Map<string, Pick<Did, "what" | "where" | "request">>> {
    if (ids.length === 0) return new Map();
    const { rows } = await pool.query<{
      id: string;
      action: string;
      client_id: string;
      door: "assistant" | "cli" | "api";
      entity_key: string | null;
      body: unknown;
      shown: unknown;
      state: NonNullable<Did["request"]>["state"];
    }>(
      `select id,action,client_id,door,entity_key,body,shown,
          case when state='waiting' and expires_at<=clock_timestamp() then 'expired' else state end as state
        from public.assistant_request where person_id=$1 and id::text=any($2)`,
      [principal.id, ids],
    );
    const standing = await deps.requests.standings(principal, rows);
    return new Map(
      rows.flatMap((row) => {
        const action = declared.get(row.action);
        const { by, theirs, key } = standing.get(row.id) ?? {};
        // One that waits is closed by any no, and one that is over by the person's own.
        const closed = row.state === "waiting" ? by !== null : by === "person";
        if (action === undefined || closed || theirs !== true) return [];
        const { label } = action;
        const what = `Asked to ${label.charAt(0).toLowerCase()}${label.slice(1)}${key == null ? "" : ` ${plain(key)}`}`;
        return [
          [
            row.id,
            { what, where: null, request: { id: row.id, state: row.state } },
          ] as const,
        ];
      }),
    );
  }

  async function did(
    principal: Principal,
    connections: readonly Connection[],
  ): Promise<Map<string, Did[]>> {
    const { rows } = await pool.query<Row>(
      // A name that is no tool of the project is nothing it did, and what the person or
      // the file refused is nothing to tell. Neither takes the place of what it did do.
      `select e.client_id,e.request_id,e.at,e.action,e.resource_kind,e.resource_id,e.dataset,e.metrics,e.decision,e.status
        from unnest($2::text[]) as client(id) cross join lateral (
          select * from audit_event a
           where a.principal_id=$1 and a.client_id=client.id and a.via='mcp'
             and (a.action='export'
               or a.action='ask_person' and a.decision='allow' and a.status='asked'
               or a.action='query' and a.status is distinct from 'decided'
               or a.action='use_assistant_tool' and a.resource_id=any($4::text[])
                 and coalesce(a."after"#>>'{assistant_tool,refused_by}','') not in ('person','file')
               or a.resource_kind='personal_alert' and a.action in ('create','remove')
               or a.resource_kind='question' and a.action='create')
           order by a.id desc limit $3) e
        order by e.id desc`,
      [
        principal.id,
        connections.map(({ client }) => client.id),
        READ,
        [...tools.keys()],
      ],
    );
    const asked = new Map<string, Row>();
    for (const row of rows) {
      const key = `${row.client_id} ${row.request_id}`;
      const held = asked.get(key);
      if (
        held === undefined ||
        (WEIGHT[row.action] ?? 0) > (WEIGHT[held.action] ?? 0)
      )
        asked.set(key, row);
    }
    const last = new Map<string, Row[]>();
    for (const row of asked.values()) {
      const held = last.get(row.client_id) ?? [];
      if (held.length < SHOWN) last.set(row.client_id, [...held, row]);
    }
    const shown = [...last.values()].flat();
    const metrics = [
      ...new Set(
        shown.flatMap(({ dataset, metrics }) =>
          dataset === null
            ? []
            : (metrics ?? []).map((metric) => `${dataset}.${metric}`),
        ),
      ),
    ].sort();
    const called = [...new Set(shown.filter(usedTool).map(toolOf))].filter(
      (tool) => tool !== undefined,
    );
    const paths = [
      ...new Set(
        shown.flatMap((row) => {
          const page = row.action === "export" && pages.get(row.resource_id);
          return page ? [page.path] : [];
        }),
      ),
    ];
    // As this person may use them today. What cannot be answered is not named.
    const [asks, words, theirs, open] = await Promise.all([
      orNothing(
        "what assistants asked for",
        askedFor(
          principal,
          shown.flatMap((row) =>
            row.action === "ask_person" ? [row.resource_id] : [],
          ),
        ),
      ),
      metrics.length === 0
        ? undefined
        : orNothing(
            "metrics that assistants read",
            deps.catalog
              .forPrincipal(principal)
              .drawnMetrics(principal, metrics),
          ),
      called.length === 0
        ? []
        : orNothing(
            "rights to what assistants used",
            access.verdicts(principal, called),
          ),
      paths.length === 0
        ? new Set<string>()
        : orNothing(
            "pages that assistants read",
            deps.openPages(principal, paths),
          ),
    ]);
    const may = new Set(
      called.filter((_, index) => {
        const said = theirs?.[index];
        return said !== undefined && said !== "person";
      }),
    );
    const told = (row: Row): Pick<Did, "what" | "where" | "request"> => {
      if (row.action === "ask_person")
        return (
          asks?.get(row.resource_id) ?? { what: "Used an app", where: null }
        );
      if (usedTool(row)) {
        const tool = toolOf(row);
        return tool !== undefined && may.has(tool)
          ? { what: tool.label, where: tool.about }
          : { what: "Used an app", where: null };
      }
      if (row.action === "export") {
        const page = pages.get(row.resource_id);
        return {
          what:
            page !== undefined && open?.has(page.path) === true
              ? `Read the page ${page.title}`
              : "Read a page",
          where: null,
        };
      }
      const made = MADE[`${row.resource_kind} ${row.action}`];
      if (made !== undefined) return { what: made, where: null };
      const names: string[] = (row.metrics ?? []).flatMap((metric) => {
        const said = words?.[`${row.dataset ?? ""}.${metric}`];
        return said?.label === undefined || said.label === null
          ? []
          : [said.label];
      });
      const [first, ...more] = names;
      if (first === undefined) return { what: "Read metrics", where: null };
      const rest = more.length === 0 ? "" : ` and ${String(more.length)} more`;
      return { what: `Read ${first}${rest}`, where: null };
    };
    return new Map(
      [...last].map(([client, done]) => [
        client,
        done.map((row): Did => ({
          ...told(row),
          outcome:
            row.status === "ok" ||
            row.status === "decided" ||
            row.status === "asked"
              ? "ok"
              : row.decision === "deny"
                ? "refused"
                : "failed",
          at: row.at.toISOString(),
        })),
      ]),
    );
  }

  return {
    /** The person's own connections, with what each may do and what it did last. */
    async own(
      principal: Principal,
      connections: readonly Connection[],
    ): Promise<Connection[]> {
      const oauth = connections.filter(({ kind }) => kind === "oauth_client");
      if (oauth.length === 0) return [...connections];
      const [levels, recent, switches] = await Promise.all([
        orNothing("choices of assistants", stored(oauth)),
        orNothing("last calls of assistants", did(principal, oauth)),
        orNothing(
          "apps for assistants",
          Promise.all(
            oauth.map(async (each) =>
              mayChoose(each)
                ? await deps.choices.switches(principal, each.client.id)
                : [],
            ),
          ),
        ),
      ]);
      return connections.map((each) => {
        if (each.kind !== "oauth_client") return each;
        const chosen = new Map(
          levels?.get(each.id)?.map(({ app, level }) => [app, level] as const),
        );
        const offered = asOffered(
          switches?.[oauth.indexOf(each)] ?? [],
          chosen,
        );
        // Chosen once and offered no more: in view, so that it can be switched off.
        const left = [...chosen]
          .filter(([app]) => offered.every(({ name }) => name !== app))
          .map(([name, level]): OfferedApp => ({
            name,
            label: access.labelOf(name),
            asks: level === "ask",
            level,
          }));
        return {
          ...each,
          ...(mayChoose(each) &&
            levels !== undefined &&
            switches !== undefined && { apps: [...offered, ...left] }),
          ...(recent !== undefined && {
            recent: recent.get(each.client.id) ?? [],
          }),
        };
      });
    },

    /** Everybody's, for whoever manages access: what each was let do, and nothing it did. */
    async all(connections: readonly Connection[]): Promise<Connection[]> {
      const levels = await orNothing(
        "choices of assistants",
        stored(connections.filter(mayChoose)),
      );
      return connections.map((each) => ({
        ...each,
        ...(levels !== undefined &&
          mayChoose(each) && {
            apps: (levels.get(each.id) ?? []).map(
              ({ app, level }): OfferedApp => ({
                name: app,
                label: access.labelOf(app),
                asks: level === "ask",
                level,
              }),
            ),
          }),
      }));
    },
  };
}
export type AssistantConnections = ReturnType<
  typeof createAssistantConnections
>;
