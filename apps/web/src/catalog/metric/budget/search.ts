/** The Budget tab's state in the URL: the year, the grain and the level ("total" or a dimension). */
export type BudgetState = {
  year?: number;
  grain?: string;
  by?: string;
};

const text = (value: unknown) =>
  typeof value === "string" && value !== "" ? value : undefined;

export const budgetSearch = (search: Record<string, unknown>): BudgetState => {
  const year = Number(search.year);
  const grain = text(search.grain);
  const by = text(search.by);
  return {
    ...(Number.isInteger(year) && year >= 2000 && year <= 2100 ? { year } : {}),
    ...(grain === undefined ? {} : { grain }),
    ...(by === undefined ? {} : { by }),
  };
};
