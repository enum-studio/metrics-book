import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { accountQueryReference } from "../api/account-reference";
import { PageDefinition } from "./definition-context";
import { acceptedDrawn } from "./drawn-accept";
import type { MetricRef, PageDrawnMetrics, PageMetricDescriptor } from "./data";
import { readBy } from "./metric-reads";
import { PreviewIdentity, type PreviewViewer } from "./preview-context";

export type SignedInPageViewer =
  `person:${string}` | `preview:${PreviewViewer}`;
export type PageViewer = SignedInPageViewer | "anonymous";

/** The scope a person's own page answers are kept under. */
export const personViewer = (id: string): SignedInPageViewer => `person:${id}`;

/** A cache scope from the effective profile or an isolated preview client. */
export function usePageViewer(
  required: boolean,
): PageViewer | null | undefined {
  const preview = useContext(PreviewIdentity);
  const me = useQuery({
    ...accountQueryReference,
    enabled: required && preview === undefined,
  });
  if (!required) return null;
  if (preview !== undefined) return `preview:${preview}`;
  if (me.isError) return null;
  if (me.data === undefined) return undefined;
  return me.data.kind === "person" ? personViewer(me.data.id) : "anonymous";
}

/** Why the profile behind usePageViewer could not load, so a block can say so. */
export function usePageViewerFailure(): Error | null {
  const preview = useContext(PreviewIdentity);
  const me = useQuery({ ...accountQueryReference, enabled: false });
  return preview === undefined ? me.error : null;
}

/** Each metric as the page's answer describes it, what a row's menu may lead to included. */
export function usePageMetrics(viewer: PageViewer | null | undefined) {
  const descriptors = useContext(PageDefinition)?.metric_descriptors;
  return descriptors?.viewer === viewer ? descriptors?.items : undefined;
}

/** The same as a block reads its numbers by (`readBy`). */
export function usePageMetricDescriptors(
  viewer: PageViewer | null | undefined,
) {
  const descriptors = usePageMetrics(viewer);
  return descriptors && readBy(descriptors);
}

export type PageMetricRead = {
  viewer: PageViewer;
  metric?: PageMetricDescriptor;
};

export function usePageMetricRead(
  viewer: PageViewer | null | undefined,
  ref: MetricRef,
): PageMetricRead | null | undefined {
  const descriptors = useContext(PageDefinition)?.metric_descriptors;
  if (descriptors === undefined) return undefined;
  if (viewer == null) return null;
  return {
    viewer,
    metric:
      descriptors.viewer === viewer
        ? readBy(descriptors.items)[`${ref.dataset}.${ref.metric}`]
        : undefined,
  };
}

/** `usePageMetricRead` for several metrics at once, in the order given. */
export function usePageMetricReads(
  viewer: PageViewer | null | undefined,
  refs: readonly MetricRef[],
): (PageMetricRead | null | undefined)[] {
  const descriptors = useContext(PageDefinition)?.metric_descriptors;
  return refs.map((ref) => {
    if (descriptors === undefined) return undefined;
    if (viewer == null) return null;
    return {
      viewer,
      metric:
        descriptors.viewer === viewer
          ? readBy(descriptors.items)[`${ref.dataset}.${ref.metric}`]
          : undefined,
    };
  });
}

/**
 * What the page's drawings are told of their metrics, from the page read the
 * reader's own request made, so a drawing needs no request of its own. An
 * isolated preview or export client reads the page as that identity, so its
 * answer is that identity's; elsewhere it must be the signed-in reader's.
 */
export function usePageDrawnMetrics(): PageDrawnMetrics | undefined {
  const drawn = useContext(PageDefinition)?.drawn_metrics;
  const preview = useContext(PreviewIdentity);
  const viewer = usePageViewer(true);
  return acceptedDrawn(drawn, preview !== undefined, viewer)?.items;
}
