import type { Goal, Goals } from "./data";

export const GOAL: Goal = {
  unavailable: false,
  metric: {
    key: "sales.total_net_sales_excl_vat",
    dataset: "sales",
    name: "total_net_sales_excl_vat",
    label: "Net sales",
    unit: "money",
    format: null,
    direction: "higher_is_better",
    owner: { name: "Alice", title: null },
  },
  target: { kind: "budget", level: null, change: null },
  so_far: "80",
  target_to_date: "90",
  full_target: "100",
  pace: "0.888889",
  gap: "-10",
  landing: "88.88889",
  last_year: "70",
  status: "off_track",
  split: { dimensions: ["country", "channel"], entered_by: "country" },
  children: [],
};
export const ANSWER: Goals = {
  plan: {
    key: "company",
    year: 2026,
    file: "goals/2026.yml",
    title: "2026 plan",
    objective: "Grow profit without buying it with returns.",
    target_gap: "percent",
  },
  plans: [
    { key: "company", title: "2026 plan", root: GOAL.metric.key, yours: false },
    {
      key: "marketing",
      title: "Marketing",
      root: GOAL.metric.key,
      yours: true,
    },
  ],
  period: {
    key: "2026-Q4",
    start: "2026-10-01",
    end: "2026-12-31",
    through: "2026-11-29",
  },
  status_rules: {
    at_risk: "0.98",
    off_track: "0.93",
    band: { at_risk: "0.08", on_track: "0.03" },
  },
  summary: { goals: 3, on_track: 1, at_risk: 1, off_track: 1, no_status: 0 },
  tree: [
    {
      ...GOAL,
      children: [
        {
          ...GOAL,
          metric: {
            ...GOAL.metric,
            key: "sales.conversion_rate",
            name: "conversion_rate",
            label: "Conversion rate",
            unit: "rate",
          },
          target: { kind: "level", level: "0.0215", change: null },
          so_far: "0.021",
          gap: "-0.0005",
          pace: "0.976744",
          target_to_date: "0.0215",
          full_target: "0.0215",
          split: null,
          status: "at_risk",
        },
        {
          ...GOAL,
          metric: {
            ...GOAL.metric,
            key: "sales.number_of_sessions",
            name: "number_of_sessions",
            label: "Sessions",
            unit: "count",
          },
          target: { kind: "vs_last_year", level: null, change: "0.1" },
          split: null,
          status: "on_track",
        },
      ],
    },
  ],
  guardrails: [],
  splits: [],
  left_out: 2,
  csv_url: "/api/v1/goals?format=csv",
};
