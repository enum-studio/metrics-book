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
};

export function goalsSearch(search: Record<string, unknown>): GoalsSearch {
  return {
    period: typeof search.period === "string" ? search.period : undefined,
    plan: typeof search.plan === "string" ? search.plan : undefined,
    view: search.view === "map" ? "map" : "list",
    gap:
      search.gap === "absolute" || search.gap === "percent"
        ? search.gap
        : undefined,
  };
}

export function periods(today = new Date()) {
  const year = String(today.getUTCFullYear());
  const month = today.getUTCMonth() + 1;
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
