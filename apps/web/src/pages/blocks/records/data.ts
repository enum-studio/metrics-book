import { queryOptions, useQuery } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { useContext } from "react";
import { PageDefinition } from "../../definition-context";
import { api, read } from "../../../api/client";
import type { operations } from "../../../api/schema";
import { pageQuery, type Page } from "../../data";
import type { SignedInPageViewer } from "../../viewer";

export type Action = NonNullable<Page["actions"]>[number];
export type RecordEntry =
  operations["list_records"]["responses"][200]["content"]["application/json"]["records"][number];
/**
 * A person's name as a script in a frame is given it. A sign-in with no name of
 * its own has its email address as the name, which the page's own screens may
 * show a reader and a script is never handed.
 */
export const scriptName = (name: string | null | undefined) =>
  name?.includes("@") ? null : (name ?? null);
/** Records as a script in a frame is given them. */
export const forScript = <
  T extends { records: readonly { author_name?: string | null }[] },
>(
  answer: T,
): T => ({
  ...answer,
  records: answer.records.map((each) => ({
    ...each,
    author_name: scriptName(each.author_name),
  })),
});
export const recordsQuery = (
  type: string,
  keys: string[],
  viewer: SignedInPageViewer,
) =>
  queryOptions({
    queryKey: ["pages", "records", type, [...keys].sort(), viewer],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/records/{type}", {
          params: {
            path: { type },
            query: { keys_json: JSON.stringify(keys) },
          },
          signal,
        }),
      ),
    enabled: keys.length > 0,
    retry: false,
  });
export const historyQuery = (
  type: string,
  id: string,
  viewer: SignedInPageViewer,
) =>
  queryOptions({
    queryKey: ["pages", "records", type, "history", id, viewer],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/records/{type}/{id}/history", {
          params: { path: { type, id } },
          signal,
        }),
      ),
    retry: false,
  });
export function usePageDefinition() {
  const definition = useContext(PageDefinition);
  const path = useLocation({
    select: (location) => location.pathname.replace(/^\/pages\//, ""),
  });
  const cached = useQuery({ ...pageQuery(path), enabled: false }).data;
  return definition ?? cached;
}
export const recordText = (fields: Readonly<Record<string, unknown>>) =>
  Object.values(fields)
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join(" · ");
