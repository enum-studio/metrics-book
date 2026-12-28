import { queryOptions } from "@tanstack/react-query";
import { api, ApiError, read } from "../../api/client";
import type { paths } from "../../api/schema";
import {
  applyLine,
  pageReadQuery,
  readLines,
  startSnapshot,
  type PageReadSnapshot,
} from "../../pages/page-read";
import type { PageViewer } from "../../pages/viewer";

type Routes = {
  ask: paths["/api/v1/ask-in-search/ask"]["post"];
  read: paths["/api/v1/ask-in-search/ask/read"]["post"];
  use: paths["/api/v1/ask-in-search/use"]["get"];
  prepared: paths["/api/v1/ask-in-search/prepared"]["get"];
};
export type AskAnswer =
  Routes["ask"]["responses"][200]["content"]["application/json"];
export type AskUse =
  Routes["use"]["responses"][200]["content"]["application/json"];
export type AskSelection = NonNullable<
  Routes["read"]["requestBody"]
>["content"]["application/json"];

/** The longest question the api takes. */
export const QUESTION_MOST = 500;

/** What this person has spent this month, and who a question goes to. */
export const askUseQuery = queryOptions({
  queryKey: ["ask-use"],
  queryFn: () => read(api.GET("/api/v1/ask-in-search/use")),
  retry: false,
});

export type Prepared =
  Routes["prepared"]["responses"][200]["content"]["application/json"];

/** The questions an open demo's assistant answers, each with its answer. */
export const preparedQuery = queryOptions({
  queryKey: ["ask-prepared"],
  queryFn: () => read(api.GET("/api/v1/ask-in-search/prepared")),
  staleTime: Infinity,
  retry: false,
});

export const sendQuestion = (question: string) =>
  read(api.POST("/api/v1/ask-in-search/ask", { body: { question } }));

export const rateAnswer = (id: string, right: boolean) =>
  read(
    api.POST("/api/v1/ask-in-search/{id}/rating", {
      params: { path: { id } },
      body: { right },
    }),
  );

/** The one block of a new answer, as its read names it. */
export const MADE_PLACE = "0.0";

/**
 * A new block's data: the page read's own query, sent to the route that builds
 * the block again from its names. Its parts are then a page's, so every block
 * reads them as it does there. Nothing of it outlives the tab.
 */
export function madeReadQuery(
  selection: AskSelection,
  viewer: PageViewer | null,
): ReturnType<typeof pageReadQuery> {
  const page = pageReadQuery(
    `ask ${JSON.stringify(selection)}`,
    {},
    null,
    viewer,
    "interactive",
    [MADE_PLACE],
  );
  return {
    ...page,
    meta: { deferKpiComparisons: false, keep: () => false },
    queryFn: async ({ client, signal, queryKey }) => {
      let snapshot = startSnapshot();
      client.setQueryData(queryKey, snapshot);
      const body = await read(
        api.POST("/api/v1/ask-in-search/ask/read", {
          body: selection,
          parseAs: "stream",
          signal,
        }),
      );
      if (body !== null)
        await readLines(body, signal, (line) => {
          signal.throwIfAborted();
          snapshot = applyLine(snapshot, line);
          client.setQueryData(queryKey, snapshot);
        });
      if (snapshot.phase === "reading")
        throw new ApiError(
          0,
          "page_read.incomplete",
          "The answer's data stopped arriving before it was complete. Ask again.",
        );
      return snapshot;
    },
  };
}

const LIMITED: readonly string[] = ["masked_field_use", "masked_field_denied"];

/**
 * Why a new block shows nothing at all, where that is a tag that limits its
 * figure for this person. A block with a figure that did answer draws itself,
 * and says of the refused one what a page would.
 */
export function limitedFor(snapshot: PageReadSnapshot): string | null {
  if (snapshot.phase === "reading") return null;
  const parts = [...snapshot.parts.values()];
  const refusals = parts.flatMap((part) =>
    part.status === "error" && LIMITED.includes(part.error.kind)
      ? [part.error.message]
      : [],
  );
  return refusals.length === parts.length ? (refusals[0] ?? null) : null;
}
