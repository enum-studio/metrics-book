import { createContext, type ComponentType } from "react";

/**
 * What draws a point's own page beside the map, in the app alone: it reads
 * the app's shell, which the preview bundle leaves out
 * (preview-bundle.test.ts).
 */
export const PointPages = createContext<ComponentType<{
  path: string;
}> | null>(null);
