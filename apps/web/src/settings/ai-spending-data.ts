import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";

/** The limits of AI spend and what has been spent against them. */
export const aiSpendingQuery = queryOptions({
  queryKey: ["ai-spending"],
  queryFn: () => read(api.GET("/api/v1/ask-in-search/limits")),
});

/** Micro-dollars as a person reads them. */
export function money(amount: number, locale: string): string {
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
  });
  return amount > 0 && amount < 10_000
    ? `under ${dollars.format(0.01)}`
    : dollars.format(amount / 1_000_000);
}
