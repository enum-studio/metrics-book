import { Link, type LinkOptions } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { CatalogMetricName } from "../metric/metric-name";
import { MetricLink, type SheetMetric } from "../metric/sheet-link";
import { TermName, termIn, termOf } from "../terms/term-name";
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
        // An address written out, such as /catalog/terms/term:churn.
        if (reference === undefined)
          return (
            <Link to={href}>
              <TermName term={termOf(href)}>{children}</TermName>
            </Link>
          );
        const { opens, ...link } = reference;
        if (opens !== undefined)
          return (
            <MetricLink dataset={opens.dataset} metric={opens.metric}>
              <CatalogMetricName dataset={opens.dataset} metric={opens.metric}>
                {children}
              </CatalogMetricName>
            </MetricLink>
          );
        return (
          <Link {...link}>
            <TermName term={termIn(link)}>{children}</TermName>
          </Link>
        );
      }}
    />
  );
}
