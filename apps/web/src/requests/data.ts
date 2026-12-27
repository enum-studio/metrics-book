/* What a person's assistants ask them for. The bell loads this on every screen. */
import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, ApiError, read } from "../api/client";
import type { components, operations } from "../api/schema";
import { usePerson } from "../shell/use-person";
import { useViewing } from "../shell/viewing";

export type AssistantRequest = components["schemas"]["AssistantRequest"];
export type OwnRequest =
  operations["list_own_requests"]["responses"][200]["content"]["application/json"]["requests"][number];

/** An assistant asks while a page stands open, so it is asked again. */
const EVERY_MS = 60_000;
/** How often the page of an approved one looks whether it is done. */
const UNDER_WAY_MS = 3_000;

export const requestsQuery = queryOptions({
  queryKey: ["requests"],
  queryFn: () => read(api.GET("/api/v1/me/requests")),
  staleTime: 30_000,
  refetchInterval: EVERY_MS,
});

/** What waits for the person's answer, or undefined where nobody can answer: a guest, a view as someone else. */
export function useOwnRequests(wanted = true) {
  const person = usePerson();
  const viewing = useViewing();
  const reads = wanted && person && viewing.data === null;
  // Only ever turned off here: whether a query runs at all is the client's say.
  const query = useQuery({
    ...requestsQuery,
    ...(!reads && { enabled: false }),
  });
  return reads ? query : undefined;
}

/** Whether what was approved has not come to its end. */
export const underWay = ({ state, sent }: AssistantRequest) =>
  state === "approved" &&
  sent !== undefined &&
  ["pending", "sending", "waiting"].includes(sent.status);

/** The person's own page of it, and not the outcome their assistant reads. */
function page(answer: object): AssistantRequest {
  if ("asked_by" in answer) return answer as AssistantRequest;
  throw new ApiError(404, "request_not_found", "This request is not here.");
}

export const requestQuery = (id: string) =>
  queryOptions({
    queryKey: ["requests", id],
    queryFn: async ({ signal }) =>
      page(
        await read(
          api.GET("/api/v1/requests/{id}", {
            params: { path: { id } },
            signal,
          }),
        ),
      ),
    // What was shown before is never shown for what is so now.
    staleTime: 0,
    gcTime: 0,
    // What a person is to answer does not move because they looked away.
    refetchOnWindowFocus: ({ state: { data } }) => data?.state !== "waiting",
    refetchOnReconnect: ({ state: { data } }) => data?.state !== "waiting",
    refetchInterval: ({ state: { data } }) =>
      data !== undefined && underWay(data) ? UNDER_WAY_MS : false,
  });

export const answerRequest = (
  id: string,
  answer: { approve: string } | "decline",
) =>
  answer === "decline"
    ? read(
        api.POST("/api/v1/requests/{id}/decline", { params: { path: { id } } }),
      )
    : read(
        api.POST("/api/v1/requests/{id}/approve", {
          params: { path: { id } },
          body: { digest: answer.approve },
        }),
      );
