import type pg from "pg";
import type { Principal } from "../access/principal.js";
import {
  numberRef,
  type HiddenNumbers,
  type NumberRef,
} from "./hidden-numbers.js";
import { unavailable } from "./query.js";
import { homeNumbers } from "./visit-queries.js";

/** A team's home as far as its numbers go: the metrics curated on it, in order. */
type Curated = {
  role: string;
  declared?: boolean;
  items: readonly object[];
};

const metricsOf = (home: Curated): NumberRef[] =>
  home.items.flatMap((item) =>
    "kind" in item && item.kind === "metric" && "target_name" in item
      ? [numberRef(String(item.target_name))]
      : [],
  );

/**
 * A team's key numbers: the metrics curated on its home, in the team's order,
 * less the ones the reader may not see, then the first eight. The person's
 * home and its warm-up read the same lists.
 */
export function createTeamNumbers(deps: {
  pool: pg.Pool;
  /** The teams the project declares (declaredTeams). */
  teams: readonly string[];
  hidden: HiddenNumbers;
}) {
  async function lead(
    principal: Principal,
    lists: readonly NumberRef[][],
    requestId: string,
  ) {
    const unseen = await deps.hidden(principal, lists.flat(), requestId);
    return lists.map((list) =>
      homeNumbers(
        list,
        list.filter(({ dataset, metric }) =>
          unseen.has(`${dataset}.${metric}`),
        ),
      ),
    );
  }
  /** The person's home sections, each declared team's with its `key_numbers`. */
  async function ofSections<Section extends Curated>(
    principal: Principal,
    sections: readonly Section[],
    requestId: string,
  ): Promise<(Section & { key_numbers?: NumberRef[] })[]> {
    const lists = await lead(
      principal,
      sections.map((home) => (home.declared ? metricsOf(home) : [])),
      requestId,
    );
    return sections.map((home, index) =>
      home.declared ? { ...home, key_numbers: lists[index] } : home,
    );
  }
  /**
   * The key numbers of every team these roles hold, one list a team, for the
   * warm-up: it reads them for a reader shape, which is no one person.
   */
  async function ofRoles(principal: Principal, requestId: string) {
    const held = deps.teams.filter((team) => principal.roles.includes(team));
    if (held.length === 0) return [];
    const { rows } = await deps.pool
      .query<{ home_role: string; target_name: string }>(
        `select home_role, target_name from team_home_item
          where kind = 'metric' and home_role = any($1::text[])
          order by home_role, position`,
        [held],
      )
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    return lead(
      principal,
      held.map((team) =>
        rows
          .filter((row) => row.home_role === team)
          .map((row) => numberRef(row.target_name)),
      ),
      requestId,
    );
  }
  return { ofSections, ofRoles };
}
export type TeamNumbers = ReturnType<typeof createTeamNumbers>;
