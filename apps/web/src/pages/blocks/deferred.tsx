import { Suspense, use, type ComponentProps, type ReactNode } from "react";
import type { Markdown } from "../../catalog/markdown/markdown";
import type { LineView } from "../../charts/line";
import { Loading } from "../../shell/states";
import { loadLine, loadMarkdown } from "./renderers";

// Read with `use`, not React.lazy: code that has already loaded draws in the
// same render, where a lazy component would show its fallback once first.
function Chart(props: ComponentProps<typeof LineView>) {
  const { LineView: Line } = use(loadLine());
  return <Line {...props} />;
}

function Text(props: ComponentProps<typeof Markdown>) {
  const { Markdown: Prose } = use(loadMarkdown());
  return <Prose {...props} />;
}

/** Exports wait for a renderer's code before checking that it has drawn. */
export function ReportRenderer({
  what,
  children,
}: {
  what: string;
  children: ReactNode;
}) {
  return (
    <Suspense
      fallback={
        <div data-custom-settled="pending">
          <Loading what={what} />
        </div>
      }
    >
      {children}
    </Suspense>
  );
}

/** Report figures and tables can paint while a visible line chart loads. */
export function ReportLine(props: ComponentProps<typeof LineView>) {
  return (
    <ReportRenderer what="chart">
      <Chart {...props} />
    </ReportRenderer>
  );
}

export function ReportMarkdown(props: ComponentProps<typeof Markdown>) {
  return (
    <ReportRenderer what="text">
      <Text {...props} />
    </ReportRenderer>
  );
}
