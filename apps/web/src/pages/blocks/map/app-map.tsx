import { lazy } from "react";
import type { BlockProps } from "../types";
import MapBlock from "./index";
import { PointPages } from "./point-pages";

const PointPage = lazy(() => import("./point-page"));

/** The map block as the app draws it: a point opens its page beside the map. */
export default function AppMap(props: BlockProps) {
  return (
    <PointPages.Provider value={PointPage}>
      <MapBlock {...props} />
    </PointPages.Provider>
  );
}
