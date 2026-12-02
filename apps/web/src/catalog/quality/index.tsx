import { lazy, Suspense } from "react";
import { Loading } from "../../shell/states";
import type { QualityKind } from "./queries";

const Tab = lazy(async () => ({ default: (await import("./tab")).QualityTab }));

/** The Quality tab, loaded when first opened so its chart never weighs on the page that holds it. */
export function QualityTab(props: { kind: QualityKind; resourceKey: string }) {
  return (
    <Suspense fallback={<Loading what="the quality score" />}>
      <Tab {...props} />
    </Suspense>
  );
}
