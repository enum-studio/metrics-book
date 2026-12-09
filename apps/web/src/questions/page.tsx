import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ApiError } from "../api/client";
import { EmptyState, ErrorState, Loading, RefusalState } from "../shell/states";
import { AskButton } from "./ask";
import {
  personalCountQuery,
  questionsListQuery,
  type QuestionView,
} from "./data";
import { QuestionsTable } from "./parts";

const TABS: readonly { view: QuestionView; label: string }[] = [
  { view: "you", label: "For you" },
  { view: "mine", label: "Asked by you" },
  { view: "open", label: "Open" },
  { view: "all", label: "All" },
];

const EMPTY: Record<QuestionView, { title: string; hint: string }> = {
  you: {
    title: "Nothing waits for you",
    hint: "Questions about what you own come here.",
  },
  mine: {
    title: "You have not asked anything",
    hint: "Ask from any metric's Overview tab, or with Ask a question above.",
  },
  open: {
    title: "No open questions",
    hint: "Every question has an answer. Ask a new one with Ask a question above.",
  },
  all: {
    title: "No questions yet",
    hint: "Ask the owner of a number with Ask a question above, or from a metric's Overview tab.",
  },
};

export default function Questions() {
  const { tab } = getRouteApi("/shell/notree/questions").useSearch();
  const list = useInfiniteQuery(questionsListQuery(tab));
  const counts = useQuery(personalCountQuery);
  // The tab lists every question the person asked, so its number counts those, not only the open ones.
  const asked = useInfiniteQuery(questionsListQuery("mine"));
  const questions = list.data?.pages.flatMap((page) => page.questions) ?? [];
  const count = (view: QuestionView) => {
    if (view === "you") return counts.data?.for_me_open;
    if (view !== "mine" || asked.data === undefined) return undefined;
    const n = asked.data.pages.flatMap((page) => page.questions).length;
    return asked.hasNextPage ? `${String(n)}+` : n;
  };
  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="page-title">Questions</h1>
          <p className="page-note">
            Ask the people who own a number. A verified answer shows on the
            metric and in search, for people and for agents.
          </p>
        </div>
        <AskButton label="Ask a question" primary />
      </div>
      <nav className="mb-segmented mt-4" aria-label="Which questions">
        {TABS.map(({ view, label }) => {
          const n = count(view);
          return (
            <Link
              key={view}
              to="/questions"
              search={{ tab: view }}
              aria-current={tab === view ? "page" : undefined}
            >
              {label}
              {n !== undefined && <span className="tab-count">{n}</span>}
            </Link>
          );
        })}
      </nav>
      <div className="mt-4">
        {list.error instanceof ApiError &&
        (list.error.status === 403 || list.error.status === 401) ? (
          <RefusalState error={list.error} />
        ) : list.error ? (
          <ErrorState
            error={list.error}
            retry={() => {
              void list.refetch();
            }}
          />
        ) : list.isPending ? (
          <Loading what="questions" />
        ) : questions.length === 0 ? (
          <EmptyState title={EMPTY[tab].title}>{EMPTY[tab].hint}</EmptyState>
        ) : (
          <>
            <QuestionsTable
              label={
                TABS.find((each) => each.view === tab)?.label ?? "Questions"
              }
              questions={questions}
              byYou={tab === "mine"}
            />
            {list.hasNextPage && (
              <button
                type="button"
                className="mb-button mt-4"
                disabled={list.isFetchingNextPage}
                onClick={() => {
                  void list.fetchNextPage();
                }}
              >
                Show more
              </button>
            )}
          </>
        )}
      </div>
    </>
  );
}
