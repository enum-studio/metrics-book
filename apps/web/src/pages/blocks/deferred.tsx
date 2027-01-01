import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";
import type { Markdown } from "../../catalog/markdown/markdown";
import type { LineView } from "../../charts/line";
import { loadLine, loadMarkdown } from "./renderers";
import { BlockSkeleton } from "./skeleton";

const Chart = lazy(() =>
  loadLine().then(({ LineView }) => ({ default: LineView })),
);
const Text = lazy(() =>
  loadMarkdown().then(({ Markdown }) => ({ default: Markdown })),
);

/** Exports wait for a renderer's code before checking that it has drawn. */
export function ReportRenderer({
  what,
  as = { shape: "prose" },
  waiting,
  children,
}: {
  what: string;
  /** The outline of what is coming; lines of text without it. */
  as?: Pick<
    ComponentProps<typeof BlockSkeleton>,
    "shape" | "inputs" | "height"
  >;
  /** What stands there until the code is in; a loading line without it. */
  waiting?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Suspense
      fallback={
        waiting ?? (
          <div data-custom-settled="pending">
            <BlockSkeleton what={what} {...as} />
          </div>
        )
      }
    >
      {children}
    </Suspense>
  );
}

const CHART = { shape: "trend" } as const;
/** Report figures and tables can paint while a visible line chart loads. */
export function ReportLine(props: ComponentProps<typeof LineView>) {
  return (
    <ReportRenderer what="chart" as={CHART}>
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
