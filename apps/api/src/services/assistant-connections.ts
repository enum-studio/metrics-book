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
import type { AssistantAccess, AssistantLevel } from "./assistant-tools.js";
import type { CatalogService } from "./catalog.js";
import type { Connection } from "./connections.js";

/*
 * What My connected apps says of each assistant: what it may do in each app, and what it did
 * last. The words are those of the project's own files, never the assistant's, and only
 * the person themselves is told what their assistants did.
 */

/** One thing an assistant did. */
export type Did = {
  what: string;
  /** The app or service it was in; null where that says nothing more. */
  where: string | null;
  outcome: "ok" | "refused" | "failed";
  at: string;
};
const SHOWN = 3;
/** Rows read for the three: one question of an app is a row here and one for each query. */
const READ = 60;

type Row = {
  client_id: string;
  request_id: string;
  at: Date;
  action: string;
  resource_id: string;
  dataset: string | null;
  metrics: string[] | null;
  decision: string;
  status: string | null;
};
/** Where one request left several rows, the one that says what was asked for. */
const WEIGHT: Record<string, number> = {
  use_assistant_tool: 3,
  export: 2,
  query: 1,
};

export function createAssistantConnections(deps: {
  pool: Pick<Pool, "query">;
  access: Pick<AssistantAccess, "tools" | "labelOf">;
  choices: Pick<AssistantChoices, "switches">;
  catalog: { forPrincipal(principal: Principal): CatalogService };
  pages: Pick<PageCatalog, "pages">;
  logger: Logger;
}) {
  const { pool, access } = deps;
  const tools = new Map(access.tools.map((tool) => [tool.name, tool]));
  const titles = new Map(
    deps.pages.pages.map(({ path, title }) => [`page:${path}`, title]),
  );
  const mayChoose = ({ kind, scopes }: Connection) =>
    kind === "oauth_client" && scopes.includes(APPS_USE_SCOPE);

  /** What is stored for these connections, by the connection's id. */
  async function stored(connections: readonly Connection[]) {
    const { rows } = await pool.query<{
      id: string;
      app: string;
      level: AssistantLevel;
    }>(
      `select 'consent_'||consent_id as id,app,level from assistant_choice
        where 'consent_'||consent_id=any($1) order by app`,
      [connections.map(({ id }) => id)],
    );
    return Map.groupBy(rows, ({ id }) => id);
  }

  async function did(
    principal: Principal,
    connections: readonly Connection[],
  ): Promise<Map<string, Did[]>> {
    const { rows } = await pool.query<Row>(
      `select e.client_id,e.request_id,e.at,e.action,e.resource_id,e.dataset,e.metrics,e.decision,e.status
        from unnest($2::text[]) as client(id) cross join lateral (
          select * from audit_event a
           where a.principal_id=$1 and a.client_id=client.id and a.via='mcp'
             and a.action in ('use_assistant_tool','export','query')
             and (a.action='export' or a.status is distinct from 'decided')
           order by a.id desc limit $3) e
        order by e.id desc`,
      [principal.id, connections.map(({ client }) => client.id), READ],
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
    // A name that is no tool of the project is nothing it did.
    const known = [...asked.values()].filter(
      ({ action, resource_id }) =>
        action !== "use_assistant_tool" || tools.has(resource_id),
    );
    const last = new Map<string, Row[]>();
    for (const row of known) {
      const held = last.get(row.client_id) ?? [];
      if (held.length < SHOWN) last.set(row.client_id, [...held, row]);
    }
    const metrics = [
      ...new Set(
        [...last.values()]
          .flat()
          .flatMap(({ dataset, metrics }) =>
            dataset === null
              ? []
              : (metrics ?? []).map((metric) => `${dataset}.${metric}`),
          ),
      ),
    ].sort();
    // As this person reads them today: one they may no longer see is not named.
    const words =
      metrics.length === 0
        ? {}
        : await deps.catalog
            .forPrincipal(principal)
            .drawnMetrics(principal, metrics);
    const told = (row: Row): Pick<Did, "what" | "where"> => {
      const tool = tools.get(row.resource_id);
      if (row.action === "use_assistant_tool" && tool !== undefined)
        return { what: tool.label, where: tool.about };
      if (row.action === "export") {
        const title = titles.get(row.resource_id);
        return {
          what: title === undefined ? "Read a page" : `Read the page ${title}`,
          where: null,
        };
      }
      const names: string[] = (row.metrics ?? []).flatMap((metric) => {
        const said = words[`${row.dataset ?? ""}.${metric}`];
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
            row.status === "ok" || row.status === "decided"
              ? "ok"
              : row.decision === "deny"
                ? "refused"
                : "failed",
          at: row.at.toISOString(),
        })),
      ]),
    );
  }

  /** What is shown beside a connection must not keep a person from ending it. */
  const orNothing = async <T>(what: string, work: Promise<T>) =>
    work.catch((cause: unknown) => {
      deps.logger.error(`${what} not read`, describeError(cause));
      return undefined;
    });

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
