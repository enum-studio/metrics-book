/** The Targets tab's state in the URL: the year, the grain, the month its days are in and the level ("total" or a dimension). */
export type BudgetState = {
  year?: number;
  grain?: string;
  month?: number;
  by?: string;
};

const text = (value: unknown) =>
  typeof value === "string" && value !== "" ? value : undefined;
const whole = (value: unknown, least: number, most: number) => {
  const number = Number(value);
  return Number.isInteger(number) && number >= least && number <= most
    ? number
    : undefined;
};

export const budgetSearch = (search: Record<string, unknown>): BudgetState => {
  const year = whole(search.year, 2000, 2100);
  const grain = text(search.grain);
  const month = whole(search.month, 1, 12);
  const by = text(search.by);
  return {
    ...(year === undefined ? {} : { year }),
    ...(grain === undefined ? {} : { grain }),
    ...(month === undefined ? {} : { month }),
    ...(by === undefined ? {} : { by }),
  };
};
