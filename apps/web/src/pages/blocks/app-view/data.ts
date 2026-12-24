/*
 * What a page says of its views (D17), and the address a view is opened at.
 * The field names are the page answer's own; the types stand here until the
 * OpenAPI file names them.
 */
import { appAddress } from "../../../apps/address";
import type { PageFilters } from "../../filters";
import type { Parameter } from "../types";
import type { LivePage } from "../table/live-data";

export type LiveView = {
  app: string;
  view: string;
  label: string;
  origin: string;
  path: string;
  contract: string;
  /** The dimension whose open key stands for `{key}` in `path`. */
  entity?: string;
  /** `period`, or names of the page's dimension filters. */
  takes?: readonly string[];
  permission: string;
  permission_label: string;
  /** The pages of the project the view may open, of those the person may see. */
  links?: readonly string[];
  /** Other apps' entries the view may open, as the app's file lists them. */
  app_links?: { app: string; opens: string }[];
};

export type ViewPage = LivePage & {
  /** By `<app>.<view>`. */
  live_views?: Readonly<Record<string, LiveView>>;
};

export const DEFAULT_HEIGHT = 400;
/** The heights a page file may open a view at. */
export const isDeclaredHeight = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 120 &&
  value <= 800;

/** All that is not a letter, a digit, `-`, `.`, `_` or `~`, percent-encoded. */
const encoded = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * The path and query a view opens at inside its app: the open entity's key in
 * place of `{key}`, and the filters it takes. Judged like any app address
 * (apps/address.ts); null when it cannot be written. A key goes out only on
 * the page of the dimension the view names.
 */
export function viewAddress(
  view: Pick<LiveView, "path" | "entity" | "takes">,
  parameter: Parameter,
  filters: Pick<PageFilters, "range" | "dimensions">,
): string | null {
  const asked: (readonly [string, string])[] = (view.takes ?? []).flatMap(
    (name): (readonly [string, string])[] => {
      if (name === "period")
        return [
          ["period_from", filters.range.start],
          ["period_to", filters.range.end],
        ];
      const chosen = Object.hasOwn(filters.dimensions, name)
        ? filters.dimensions[name]
        : undefined;
      return (chosen ?? []).map((value) => [name, value] as const);
    },
  );
  const keyed = view.path.includes("{key}");
  const key =
    parameter !== null && parameter.dimension === view.entity
      ? parameter.value
      : undefined;
  if (keyed && (key === undefined || key === "")) return null;
  // Half a surrogate pair has no percent encoding.
  if (![key ?? "", ...asked.flat()].every((value) => value.isWellFormed()))
    return null;
  const path = keyed
    ? view.path.split("{key}").join(encoded(key ?? ""))
    : view.path;
  const query = asked
    .map(([name, value]) => `${encoded(name)}=${encoded(value)}`)
    .join("&");
  return appAddress(
    query === "" ? path : `${path}${path.includes("?") ? "&" : "?"}${query}`,
  );
}
