import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { components } from "../api/schema";

type ApiGoal = components["schemas"]["GoalNode"];
type ApiGoals = components["schemas"]["GoalsAnswer"];

export type Goal = Omit<ApiGoal, "children"> & { children: Goal[] };
export type Goals = Omit<ApiGoals, "tree" | "guardrails"> & {
  tree: Goal[];
  guardrails: Goal[];
};
export type GoalsSearch = {
  period?: string;
  plan?: string;
  view?: "list" | "map";
  /** How the gap to target reads; the plan file's `target_gap` when absent. */
  gap?: "absolute" | "percent";
  /** The column each level's rows are ordered by; the plan's order when absent. */
  sort?: "name" | "so_far" | "target" | "progress" | "landing";
  /** With `sort`: ascending when absent. */
  direction?: "asc" | "desc";
};

const SORTS = ["name", "so_far", "target", "progress", "landing"] as const;

export function goalsSearch(search: Record<string, unknown>): GoalsSearch {
  const sort = SORTS.find((name) => name === search.sort);
  return {
    period: typeof search.period === "string" ? search.period : undefined,
    plan: typeof search.plan === "string" ? search.plan : undefined,
    view: search.view === "map" ? "map" : "list",
    gap:
      search.gap === "absolute" || search.gap === "percent"
        ? search.gap
        : undefined,
    // A direction means nothing without a sort, so it is not kept.
    sort,
    direction:
      sort !== undefined && search.direction === "desc" ? "desc" : undefined,
  };
}

/** The choices around the project's day, `YYYY-MM-DD` (the shell's `days.today`). */
export function periods(today: string) {
  const year = today.slice(0, 4);
  const month = Number(today.slice(5, 7));
  return [
    { key: `${year}-${String(month).padStart(2, "0")}`, label: "This month" },
    { key: `${year}-Q${String(Math.ceil(month / 3))}`, label: "This quarter" },
    { key: year, label: "This year" },
  ];
}

export const goalsQuery = (search: GoalsSearch = {}, split: string[] = []) =>
  queryOptions({
    queryKey: ["goals", search.period ?? null, search.plan ?? null, split],
    queryFn: async (): Promise<Goals> => {
      const answer = await read(
        api.GET("/api/v1/goals", {
          params: {
            query: {
              period: search.period,
              plan: search.plan,
              split,
              format: "json",
            },
          },
          querySerializer: { array: { style: "form", explode: true } },
        }),
      );
      if (typeof answer === "string")
        throw new Error("Goals returned CSV for a JSON request");
      return answer;
    },
    retry: false,
  });
