import { Link, type LinkOptions } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { MetricLink, type SheetMetric } from "../metric/sheet-link";
import { MarkdownContent } from "./markdown-content";

/** A link a reference makes; `opens` names the metric a metric link opens in the sheet. */
type Reference = LinkOptions & { opens?: SheetMetric };

export function Markdown(
  props: Omit<
    ComponentProps<typeof MarkdownContent<Reference>>,
    "internalLink"
  >,
) {
  return (
    <MarkdownContent<Reference>
      {...props}
      internalLink={(reference, href, children) => {
        if (reference === undefined) return <Link to={href}>{children}</Link>;
        const { opens, ...link } = reference;
        if (opens !== undefined)
          return (
            <MetricLink dataset={opens.dataset} metric={opens.metric}>
              {children}
            </MetricLink>
          );
        return <Link {...link}>{children}</Link>;
      }}
    />
  );
}
