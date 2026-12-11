import { lazy, Suspense, type ComponentProps } from "react";
import type { Markdown } from "../../catalog/markdown/markdown";
import type { LineView } from "../../charts/line";
import { Loading } from "../../shell/states";

const Chart = lazy(() =>
  import("../../charts/line").then(({ LineView }) => ({ default: LineView })),
);
const Text = lazy(() =>
  import("../../catalog/markdown/markdown").then(({ Markdown }) => ({
    default: Markdown,
  })),
);

/** Report figures and tables can paint while a visible line chart loads. */
export function ReportLine(props: ComponentProps<typeof LineView>) {
  return (
    <Suspense fallback={<Loading what="chart" />}>
      <Chart {...props} />
    </Suspense>
  );
}

export function ReportMarkdown(props: ComponentProps<typeof Markdown>) {
  return (
    <Suspense fallback={<Loading what="text" />}>
      <Text {...props} />
    </Suspense>
  );
}
