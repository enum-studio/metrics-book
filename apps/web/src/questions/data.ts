import {
  infiniteQueryOptions,
  queryOptions,
  type QueryClient,
} from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { components } from "../api/schema";

export type Question = components["schemas"]["Question"];
export type QuestionSummary = components["schemas"]["QuestionSummary"];
export type QuestionAnswer = components["schemas"]["Answer"];
export type QuestionStatus = Question["status"];
export type QuestionKind = Question["resource"]["kind"];

export const QUESTION_VIEWS = ["you", "mine", "open", "all"] as const;
export type QuestionView = (typeof QUESTION_VIEWS)[number];
/** The api's own name for each tab's view. */
export const API_VIEW = {
  you: "for_me",
  mine: "asked_by_me",
  open: "open",
  all: "all",
} as const;

const PAGE = 25;

/** A list of questions, a page at a time, for one tab. */
export const questionsListQuery = (view: QuestionView) =>
  infiniteQueryOptions({
    queryKey: ["questions", "list", view],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      read(
        api.GET("/api/v1/questions", {
          params: {
            query: {
              view: API_VIEW[view],
              cursor: pageParam,
              limit: PAGE,
              // "For you" is what waits for the person, the same set its count measures.
              ...(view === "you" ? { status: "open" as const } : {}),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

export const questionQuery = (id: string) =>
  queryOptions({
    queryKey: ["questions", "one", id],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/questions/{id}", {
          params: { path: { id } },
          signal,
        }),
      ),
  });

const rank = (status: QuestionStatus) =>
  status === "verified" ? 0 : status === "answered" ? 1 : 2;

/** Every question on one resource, verified ones first, then answered, then open. */
export const resourceQuestionsQuery = (kind: QuestionKind, key: string) =>
  queryOptions({
    queryKey: ["questions", "resource", kind, key],
    queryFn: async ({ signal }) => {
      const answer = await read(
        api.GET("/api/v1/questions", {
          params: {
            query: { view: "all", resource_kind: kind, resource_key: key },
          },
          signal,
        }),
      );
      return {
        ...answer,
        questions: [...answer.questions].sort(
          (a, b) => rank(a.status) - rank(b.status),
        ),
      };
    },
  });

export type VerifiedAnswer = components["schemas"]["VerifiedAnswer"];

/**
 * The verified answers on a resource, newest first, from the api's answers
 * route. The Questions section prints them and the ask form lists them as
 * "Answered before", so a person reads before posting.
 */
export const verifiedAnswersQuery = (kind: QuestionKind, key: string) =>
  queryOptions({
    queryKey: ["questions", "answers", kind, key],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/questions/answers", {
          params: { query: { resource_kind: kind, resource_key: key } },
          signal,
        }),
      ),
  });

export type ResourceCounts = {
  open: number;
  answered: number;
  verified: number;
};
export type PersonalCounts = {
  for_me_open: number;
  asked_by_me_open: number;
};

export const resourceCountQuery = (kind: QuestionKind, key: string) =>
  queryOptions({
    queryKey: ["questions", "count", kind, key],
    queryFn: async ({ signal }): Promise<ResourceCounts> => {
      const answer = await read(
        api.GET("/api/v1/questions/summary", {
          params: { query: { resource_kind: kind, resource_key: key } },
          signal,
        }),
      );
      if (!("open" in answer))
        throw new Error("The api answered a person's count for a resource.");
      return answer;
    },
  });

export const personalCountQuery = queryOptions({
  queryKey: ["questions", "count", "me"],
  queryFn: async ({ signal }): Promise<PersonalCounts> => {
    const answer = await read(api.GET("/api/v1/questions/summary", { signal }));
    if (!("for_me_open" in answer))
      throw new Error("The api answered a resource's count for a person.");
    return answer;
  },
});

/** Every query a write to a question can change. */
export function invalidateQuestions(client: QueryClient) {
  return client.invalidateQueries({ queryKey: ["questions"] });
}
