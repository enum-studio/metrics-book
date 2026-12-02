import { Link } from "@tanstack/react-router";
import {
  createContext,
  useContext,
  type ComponentProps,
  type MouseEvent,
} from "react";

export type SheetMetric = { dataset: string; metric: string };

/** What a guide page offers its metric links: open this metric in the sheet. */
export const MetricSheetContext = createContext<
  ((metric: SheetMetric, opener: HTMLElement) => void) | undefined
>(undefined);

/** A plain left click, with no modifier: the only click a sheet takes over. */
export const isPlainClick = (event: MouseEvent) =>
  event.button === 0 &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.shiftKey &&
  !event.altKey;

/**
 * A link to a metric's page. Under a guide page it opens the sheet instead; a
 * modifier-click, a middle click and a link outside a guide keep their browser
 * meaning, and the address stays the metric's page for all of them.
 */
export function MetricLink({
  dataset,
  metric,
  onClick,
  ...props
}: SheetMetric &
  Omit<ComponentProps<typeof Link>, "to" | "params" | "search" | "hash">) {
  const open = useContext(MetricSheetContext);
  return (
    <Link
      {...props}
      to="/catalog/metrics/$dataset/$metric"
      params={{ dataset, metric }}
      onClick={(event) => {
        if (typeof onClick === "function") onClick(event);
        if (
          open === undefined ||
          event.defaultPrevented ||
          !isPlainClick(event)
        )
          return;
        event.preventDefault();
        open({ dataset, metric }, event.currentTarget);
      }}
    />
  );
}
