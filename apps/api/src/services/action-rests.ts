/**
 * What an action rests on besides its own row: the datasets of the rows its fields
 * pick, and the reads its choices come from. Asked alike before a press, at the press,
 * at the release and of a send (action-send-access.ts). Each action is asked apart, since two
 * may ask Cerbos the same id with other words, and it takes each id once in a question.
 */
import type { Pool } from "pg";
import { mayRun } from "../access/action-decide.js";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { DatasetCatalog } from "./query.js";
import { recordDatasets } from "./records.js";

export function createActionRests({
  pool,
  authorizer,
  catalog,
  actions,
}: {
  pool: Pick<Pool, "query">;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  /** The project's actions, where the reads behind `options_from` are found. */
  actions: readonly CatalogAction[];
}) {
  /** The datasets an entity's rows are read in, as the catalog stands now. */
  const datasetsOf = (action: CatalogAction, entity: string | undefined) =>
    recordDatasets(pool, { name: action.name, entity });

  const readOf = (name: string) =>
    actions.find((each) => each.name === name && each.does === "read");

  /** May they query every dataset a row is picked from? Each is asked once by name. */
  async function mayPick(principal: Principal, action: CatalogAction) {
    const asked = new Map<string, AccessResource>();
    for (const of of new Set(
      action.fields.flatMap((field) => field.of ?? []),
    )) {
      const datasets = await datasetsOf(action, of);
      if (datasets.length === 0) return false;
      for (const name of datasets) {
        if (asked.has(name)) continue;
        const attr = await catalog.attributes(name);
        if (attr === null) return false;
        asked.set(name, { kind: "dataset", id: name, attr });
      }
    }
    if (asked.size === 0) return true;
    const allowed = await authorizer.authorize(
      principal,
      { dataset: ["query"] },
      [...asked.values()],
    );
    return allowed.length === asked.size && allowed.every(Boolean);
  }

  /** May they run every read a choice comes from, and query what it is about? */
  async function mayRead(principal: Principal, action: CatalogAction) {
    const names = action.fields.flatMap(
      ({ options_from: from }) => from?.action ?? [],
    );
    for (const name of new Set(names)) {
      const read = readOf(name);
      if (read === undefined) return false;
      const { all } = await mayRun(
        { principal, action: read },
        {
          datasets: async () => {
            const found = [];
            for (const each of await datasetsOf(read, read.entity))
              found.push({ name: each, attr: await catalog.attributes(each) });
            return found;
          },
        },
        authorizer,
      );
      if (!all) return false;
    }
    return true;
  }

  return {
    datasetsOf,
    readOf,
    mayUse: async (principal: Principal, action: CatalogAction) =>
      (await mayPick(principal, action)) && (await mayRead(principal, action)),
  };
}
