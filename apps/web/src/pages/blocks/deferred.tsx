import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";
import type { Markdown } from "../../catalog/markdown/markdown";
import type { LineView } from "../../charts/line";
import { Loading } from "../../shell/states";
import { loadLine, loadMarkdown } from "./renderers";

const Chart = lazy(() =>
  loadLine().then(({ LineView }) => ({ default: LineView })),
);
const Text = lazy(() =>
  loadMarkdown().then(({ Markdown }) => ({ default: Markdown })),
);

/** Exports wait for a renderer's code before checking that it has drawn. */
export function ReportRenderer({
  what,
  waiting,
  children,
}: {
  what: string;
  /** What stands there until the code is in; a loading line without it. */
  waiting?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Suspense
      fallback={
        waiting ?? (
          <div data-custom-settled="pending">
            <Loading what={what} />
          </div>
        )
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

export function ReportMarkdown({
  waiting,
  ...props
}: ComponentProps<typeof Markdown> & { waiting?: ReactNode }) {
  return (
    <ReportRenderer what="text" waiting={waiting}>
      <Text {...props} />
    </ReportRenderer>
  );
}
