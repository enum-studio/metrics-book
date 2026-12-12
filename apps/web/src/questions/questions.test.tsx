import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as apiClient from "../api/client";
import { ApiError } from "../api/client";
import { close, openAt } from "../pages/test-open";
import { meQuery } from "../shell/theme";
import { AskForm } from "./ask";
import {
  personalCountQuery,
  questionQuery,
  questionsListQuery,
  resourceCountQuery,
  resourceQuestionsQuery,
  verifiedAnswersQuery,
  type Question,
  type QuestionSummary,
  type QuestionView,
} from "./data";
import { QuestionsChip } from "./questions-chip";
import { QuestionsSection } from "./questions-section";

vi.mock("../api/client", async (original) => {
  const module = await original<typeof apiClient>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});

const summary = (
  id: string,
  over: Partial<QuestionSummary> = {},
): QuestionSummary => ({
  id,
  resource: {
    kind: "metric",
    key: "shop.sales",
    label: "Net sales",
    href: "/catalog/metrics/shop/sales",
    link_target: { kind: "metric", key: { dataset: "shop", name: "sales" } },
  },
  title: `Question ${id}`,
  status: "open",
  asked_by: "Ana Berg",
  asked_via: "web",
  asked_client: null,
  routed_to: { kind: "person", label: "Ana Berg" },
  answer_count: 0,
  docs_state: "none",
  created_at: "2026-11-24T10:00:00Z",
  updated_at: "2026-11-24T10:00:00Z",
  ...over,
});

const full = (over: Partial<Question> = {}): Question => ({
  ...summary("q1", { title: "Does net sales include returns?" }),
  body: "Orders were up but sales fell.",
  routing_reason: "Sent to Ana Berg, the business owner of Net sales.",
  docs_closed_by: null,
  answers: [],
  permissions: {
    can_answer: false,
    can_verify: false,
    can_edit: false,
    can_delete: false,
    can_request_docs: false,
    can_close_docs: false,
  },
  ...over,
});

const answer = (
  id: string,
  over: Partial<Question["answers"][number]> = {},
) => ({
  id,
  body: `Answer ${id}`,
  author: "Bo",
  created_at: "2026-11-24T11:00:00Z",
  edited_at: null,
  verified: false,
  verified_at: null,
  verified_by: null,
  can_edit: false,
  can_verify: false,
  can_delete: false,
  ...over,
});

const pageOf = (questions: QuestionSummary[]) => ({
  pages: [{ questions, next_cursor: null }],
  pageParams: [undefined],
});

afterEach(() => {
  close();
  vi.restoreAllMocks();
});

const text = () => document.body.textContent;
function press(label: string) {
  const button = [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent.trim() === label,
  );
  if (button === undefined) throw new Error(`Missing button ${label}`);
  act(() => {
    button.click();
  });
}
const has = (label: string) =>
  [...document.querySelectorAll("button")].some(
    (entry) => entry.textContent.trim() === label,
  );

const TABS: { view: QuestionView; tab: string; rows: string[] }[] = [
  { view: "you", tab: "you", rows: ["Why did sales drop?"] },
  { view: "mine", tab: "mine", rows: ["Is an exchange a refund?"] },
  { view: "open", tab: "open", rows: ["First open", "Second open"] },
  { view: "all", tab: "all", rows: ["Old verified one"] },
];

it.each(TABS)(
  "lists the $view tab's questions with their status",
  async ({ view, tab, rows }) => {
    await openAt(`/questions?tab=${tab}`, (client) => {
      client.setQueryData(personalCountQuery.queryKey, {
        for_me_open: 3,
        asked_by_me_open: 1,
      });
      client.setQueryData(
        questionsListQuery(view).queryKey,
        pageOf(
          rows.map((title, index) =>
            summary(`id${String(index)}`, {
              title,
              status: view === "all" ? "verified" : "open",
              asked_via: "mcp",
              asked_client: "Claude",
              answer_count: view === "all" ? 2 : 0,
            }),
          ),
        ),
      );
    });
    for (const row of rows) expect(text()).toContain(row);
    expect(text()).toContain("through Claude");
    expect(
      document.querySelector(
        `[data-question-status='${view === "all" ? "verified" : "open"}']`,
      ),
    ).not.toBeNull();
    expect(
      document
        .querySelector("[aria-label='Which questions'] [aria-current='page']")
        ?.textContent.startsWith(
          { you: "For you", mine: "Asked by you", open: "Open", all: "All" }[
            view
          ],
        ),
    ).toBe(true);
    expect(text()).toContain(view === "all" ? "2 answers" : "No answer yet");
    expect(document.querySelector("a[href='/questions/id0']")).not.toBeNull();
  },
);

it("counts what waits for you and every question you asked, answered ones too", async () => {
  await openAt("/questions?tab=you", (client) => {
    client.setQueryData(personalCountQuery.queryKey, {
      for_me_open: 3,
      asked_by_me_open: 0,
    });
    client.setQueryData(questionsListQuery("you").queryKey, pageOf([]));
    client.setQueryData(
      questionsListQuery("mine").queryKey,
      pageOf([summary("m1", { status: "verified" })]),
    );
  });
  const tabs = document.querySelector("[aria-label='Which questions']");
  expect(tabs?.textContent).toBe("For you3Asked by you1OpenAll");
});

it("counts what the Asked by you tab lists, with a plus while more wait", async () => {
  await openAt("/questions?tab=mine", (client) => {
    client.setQueryData(questionsListQuery("mine").queryKey, {
      pages: [
        { questions: [summary("m1"), summary("m2")], next_cursor: "more" },
      ],
      pageParams: [undefined],
    });
  });
  expect(
    document.querySelector("[aria-label='Which questions']")?.textContent,
  ).toBe("For youAsked by you2+OpenAll");
});

it("leaves the Asked by column off the Asked by you tab and keeps how it was asked", async () => {
  await openAt("/questions?tab=mine", (client) => {
    client.setQueryData(
      questionsListQuery("mine").queryKey,
      pageOf([summary("m1", { asked_via: "mcp", asked_client: "Claude" })]),
    );
  });
  const heads = [...document.querySelectorAll("thead th")].map(
    (head) => head.textContent,
  );
  expect(heads).toEqual(["Question", "About", "Asked", "Answers", "Status"]);
  expect(text()).toContain("through Claude");
  close();
  await openAt("/questions?tab=all", (client) => {
    client.setQueryData(
      questionsListQuery("all").queryKey,
      pageOf([summary("a1")]),
    );
  });
  expect(
    [...document.querySelectorAll("thead th")].map((head) => head.textContent),
  ).toContain("Asked by");
});

it("shows an open question in the neutral tone, not as bad news", async () => {
  await openQuestion(full({ status: "open" }));
  const pill = document.querySelector("[data-question-status='open']");
  expect(pill?.className).toBe("badge");
});

it("writes the answer count as a muted number after the heading", async () => {
  await openQuestion(
    full({ status: "answered", answers: [answer("a1"), answer("a2")] }),
  );
  const heading = document.querySelector("section[aria-label='Answers'] h2");
  expect(heading?.textContent).toBe("Answers2");
  expect(heading?.querySelector(".tab-count")?.textContent).toBe("2");
});

it("shows the team a question goes to by its label, the key in the tooltip", async () => {
  await openQuestion(
    full({
      routed_to: { kind: "team", label: "commercial" },
      routing_reason: "Sent to the commercial team.",
    }),
  );
  const team = document.querySelector("[data-routed-to='team'] span[title]");
  expect(team?.textContent).toBe("Commercial");
  expect(team?.getAttribute("title")).toBe("commercial");
});

it("quiets Edit and Delete on an answer and keeps Mark as the answer a button", async () => {
  await openQuestion(
    full({
      answers: [
        answer("a1", { can_verify: true, can_edit: true, can_delete: true }),
      ],
    }),
  );
  const buttons = [
    ...document.querySelectorAll("[data-answer='a1'] button"),
  ].map((button) => [button.textContent.trim(), button.className]);
  expect(buttons).toEqual([
    ["Mark as the answer", "mb-button"],
    ["Edit", "link"],
    ["Delete answer", "link"],
  ]);
});

it("shows the api's refusal when the author may not verify their own answer", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(() =>
    Promise.resolve(
      Response.json(
        {
          error: "questions.self_verify",
          message:
            "You wrote this answer, so only the assignee or an admin can verify it.",
          field: "answer",
          suggestion: "Ask the assignee to verify it.",
        },
        { status: 403 },
      ),
    ),
  );
  await openQuestion(full({ answers: [answer("a1", { can_verify: true })] }));
  press("Mark as the answer");
  await act(async () => {
    await vi.waitFor(() => {
      expect(document.querySelector("[role='alert']")?.textContent).toContain(
        "only the assignee or an admin can verify it.",
      );
    });
  });
  expect(document.querySelector("[role='alert']")?.textContent).toContain(
    "questions.self_verify",
  );
});

it.each([
  ["you", "Nothing waits for you"],
  ["mine", "You have not asked anything"],
  ["open", "No open questions"],
  ["all", "No questions yet"],
] as const)("says how to fill the empty %s tab", async (view, title) => {
  await openAt(`/questions?tab=${view}`, (client) => {
    client.setQueryData(questionsListQuery(view).queryKey, pageOf([]));
  });
  const empty = document.querySelector("[data-empty-state]");
  expect(empty?.textContent).toContain(title);
  expect(empty?.textContent.length).toBeGreaterThan(title.length + 10);
});

it.each(["mine", "all"] as const)(
  "points the empty %s tab to the tab a metric's page has, Overview",
  async (view) => {
    await openAt(`/questions?tab=${view}`, (client) => {
      client.setQueryData(questionsListQuery(view).queryKey, pageOf([]));
    });
    const empty = document.querySelector("[data-empty-state]");
    expect(empty?.textContent).toContain("metric's Overview tab");
    expect(empty?.textContent).not.toContain("Definition");
  },
);

it("shows loading while the list is not there", async () => {
  await openAt("/questions");
  expect(document.querySelector("[data-loading]")?.textContent).toContain(
    "Loading questions",
  );
});

it("shows the api's refusal and its failure with a retry", async () => {
  await openAt("/questions?tab=open", (client) => {
    failList(client, "open", new ApiError(500, "boom", "The list broke."));
  });
  expect(text()).toContain("The list broke.");
  expect(has("Try again")).toBe(true);
  close();
  await openAt("/questions?tab=all", (client) => {
    failList(client, "all", new ApiError(403, "forbidden", "Not for you."));
  });
  expect(document.querySelector("[data-refusal]")?.textContent).toContain(
    "Not for you.",
  );
});

const failList = (client: QueryClient, view: QuestionView, error: ApiError) => {
  client
    .getQueryCache()
    .build(client, { queryKey: questionsListQuery(view).queryKey })
    .setState({ status: "error", error, fetchStatus: "idle" });
};

const openQuestion = (question: Question) =>
  openAt(`/questions/${question.id}`, (client) => {
    client.setQueryData(questionQuery(question.id).queryKey, question);
  });

it("names who a question went to and why, and where it was asked through", async () => {
  await openQuestion(
    full({ asked_via: "mcp", asked_client: "Claude", status: "answered" }),
  );
  expect(text()).toContain("Does net sales include returns?");
  expect(text()).toContain("Asked by Ana Berg through Claude");
  expect(
    document.querySelector("[data-routed-to='person']")?.textContent,
  ).toContain("Sent to Ana Berg, the business owner of Net sales.");
  expect(
    document.querySelector("a[href='/catalog/metrics/shop/sales']")
      ?.textContent,
  ).toBe("Net sales");
});

it("lists the verified answer first and marks it", async () => {
  await openQuestion(
    full({
      status: "verified",
      answers: [
        answer("a2", { verified: true, verified_by: "Ana Berg" }),
        answer("a1"),
      ],
    }),
  );
  const items = [...document.querySelectorAll("[data-answer]")];
  expect(items.map((item) => item.getAttribute("data-answer"))).toEqual([
    "a2",
    "a1",
  ]);
  expect(items[0]?.textContent).toContain("Verified answer");
  expect(items[1]?.textContent).not.toContain("Verified answer");
});

it("shows only the actions the api allows", async () => {
  await openQuestion(
    full({
      status: "verified",
      docs_state: "none",
      answers: [answer("a1", { can_verify: true })],
      permissions: {
        can_answer: true,
        can_verify: true,
        can_edit: true,
        can_delete: true,
        can_request_docs: true,
        can_close_docs: false,
      },
    }),
  );
  for (const label of [
    "Mark as the answer",
    "Post answer",
    "Edit question",
    "Delete question",
    "Belongs in the docs",
  ])
    expect(has(label), label).toBe(true);
  close();
  await openQuestion(
    full({
      status: "verified",
      answers: [answer("a1", { verified: true })],
    }),
  );
  for (const label of [
    "Mark as the answer",
    "Unmark as the answer",
    "Post answer",
    "Edit question",
    "Delete question",
    "Belongs in the docs",
  ])
    expect(has(label), label).toBe(false);
  expect(document.querySelector("[data-docs]")).toBeNull();
});

it("offers to unmark the answer, edit own text and delete an answer only when allowed", async () => {
  await openQuestion(
    full({
      status: "verified",
      answers: [
        answer("a1", {
          verified: true,
          can_verify: true,
          can_edit: true,
          can_delete: true,
        }),
      ],
    }),
  );
  for (const label of ["Unmark as the answer", "Edit", "Delete answer"])
    expect(has(label), label).toBe(true);
  expect(has("Mark as the answer")).toBe(false);
});

it.each([
  ["requested", "Waiting for the docs.", true],
  ["requested", "Waiting for the docs.", false],
  ["closed", "In the docs", false],
] as const)("shows the docs state %s", async (state, words, canClose) => {
  await openQuestion(
    full({
      status: "verified",
      docs_state: state,
      docs_closed_by: state === "closed" ? "commit:abcdef1234" : null,
      answers: [answer("a1", { verified: true })],
      permissions: {
        can_answer: false,
        can_verify: false,
        can_edit: false,
        can_delete: false,
        can_request_docs: false,
        can_close_docs: canClose,
      },
    }),
  );
  expect(
    document.querySelector(`[data-docs='${state}']`)?.textContent,
  ).toContain(words);
  expect(has("Mark as done")).toBe(canClose);
  expect(has("Belongs in the docs")).toBe(false);
});

it("says when a question is gone, loading and when it fails", async () => {
  await openAt("/questions/nope", (client) => {
    client
      .getQueryCache()
      .build(client, { queryKey: questionQuery("nope").queryKey })
      .setState({
        status: "error",
        error: new ApiError(404, "question_not_found", "No such question."),
        fetchStatus: "idle",
      });
  });
  expect(text()).toContain("Question not found");
  close();
  await openAt("/questions/slow");
  expect(document.querySelector("[data-loading]")?.textContent).toContain(
    "Loading the question",
  );
  close();
  await openAt("/questions/bad", (client) => {
    client
      .getQueryCache()
      .build(client, { queryKey: questionQuery("bad").queryKey })
      .setState({
        status: "error",
        error: new ApiError(500, "boom", "It broke."),
        fetchStatus: "idle",
      });
  });
  expect(text()).toContain("It broke.");
  close();
  await openAt("/questions/hidden", (client) => {
    client
      .getQueryCache()
      .build(client, { queryKey: questionQuery("hidden").queryKey })
      .setState({
        status: "error",
        error: new ApiError(403, "questions.forbidden", "Not yours to see."),
        fetchStatus: "idle",
      });
  });
  expect(document.querySelector("[data-refusal]")).not.toBeNull();
});

it("marks an answer as the answer through the api and refetches", async () => {
  const sent: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((request) => {
    if (!(request instanceof Request)) throw new Error("Expected a Request");
    sent.push(`${request.method} ${new URL(request.url).pathname}`);
    return Promise.resolve(Response.json(full(), { status: 200 }));
  });
  await openQuestion(full({ answers: [answer("a1", { can_verify: true })] }));
  press("Mark as the answer");
  await act(async () => {
    await vi.waitFor(() => {
      expect(sent).toContain("POST /api/v1/answers/a1/verify");
    });
  });
});

/** The pieces that live inside other pages, on a small router of their own. */
let root: Root | undefined;
async function mount(
  element: ReactNode,
  seed: (client: QueryClient) => void = () => undefined,
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "viewer",
    name: "Viewer",
    email: "viewer@example.test",
    may_admin: false,
    access_version: "v1",
    theme: "light",
  });
  seed(client);
  const rootRoute = createRootRoute({ component: () => element });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "/" }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/questions/$id",
      }),
      createRoute({ getParentRoute: () => rootRoute, path: "/questions" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  return client;
}
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
});

const ref = {
  kind: "metric",
  target: "shop.sales",
  label: "Net sales",
} as const;

const VERIFIED = {
  answer: "Yes, refunds are taken off.",
  answered_by: "Ana Berg",
  edited_at: null,
  question: "Verified one",
  question_id: "v",
  resource_key: "shop.sales",
  resource_kind: "metric",
  source: "people",
  verified_at: "2026-11-24T12:00:00Z",
  verified_by: "Bo Lund",
} as const;

it("shows the verified answers' text first, then the other questions, and a way to ask", async () => {
  await mount(<QuestionsSection {...ref} />, (client) => {
    client.setQueryData(
      resourceQuestionsQuery("metric", "shop.sales").queryKey,
      {
        next_cursor: null,
        questions: [
          summary("v", { title: "Verified one", status: "verified" }),
          summary("o", { title: "Open one" }),
        ],
      },
    );
    client.setQueryData(verifiedAnswersQuery("metric", "shop.sales").queryKey, {
      answers: [
        VERIFIED,
        {
          ...VERIFIED,
          question: "Edited one",
          question_id: "e",
          answer: "Net of VAT.",
          edited_at: "2026-11-25T09:00:00Z",
        },
        {
          ...VERIFIED,
          question: "Same person",
          question_id: "s",
          verified_by: "Ana Berg",
        },
      ],
    });
  });
  const answers = [...document.querySelectorAll("[data-verified-answer]")];
  expect(
    answers.map((item) => item.getAttribute("data-verified-answer")),
  ).toEqual(["v", "e", "s"]);
  expect(answers[2]?.textContent).toContain(
    "Answered and verified by Ana Berg",
  );
  expect(answers[0]?.textContent).toContain("Yes, refunds are taken off.");
  expect(answers[0]?.textContent).toContain(
    "Ana Berg answered, Bo Lund verified it",
  );
  expect(answers[0]?.textContent).not.toContain("edited");
  expect(answers[1]?.textContent).toContain("edited");
  // The question that has its answer printed is not listed a second time.
  expect(
    [...document.querySelectorAll("[data-question]")].map((item) =>
      item.getAttribute("data-question"),
    ),
  ).toEqual(["o"]);
  expect(text()).toContain("Questions2");
  expect(has("Ask the owner")).toBe(true);
  expect(document.querySelector("#questions")).not.toBeNull();
});

it("shows nothing and asks nothing for a visitor who is not a person", async () => {
  const get = vi.spyOn(globalThis, "fetch");
  await mount(<QuestionsSection {...ref} />, (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "",
      email: "",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
  });
  expect(document.querySelector("[data-questions-section]")).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

const sectionError = (error: ApiError) => (client: QueryClient) => {
  // The section asks for itself, so keep it from refetching the failure the test set.
  client.setQueryDefaults(
    resourceQuestionsQuery("metric", "shop.sales").queryKey,
    { retryOnMount: false },
  );
  client
    .getQueryCache()
    .build(client, {
      queryKey: resourceQuestionsQuery("metric", "shop.sales").queryKey,
    })
    .setState({ status: "error", error, fetchStatus: "idle" });
};

it("says how to start when no one has asked", async () => {
  await mount(<QuestionsSection {...ref} />, (client) => {
    client.setQueryData(
      resourceQuestionsQuery("metric", "shop.sales").queryKey,
      {
        next_cursor: null,
        questions: [],
      },
    );
  });
  expect(text()).toContain("No one has asked about this yet");
});

it("shows the section loading", async () => {
  await mount(<QuestionsSection {...ref} />);
  expect(document.querySelector("[data-loading]")).not.toBeNull();
});

it("shows the section failing and refused", async () => {
  await mount(
    <QuestionsSection {...ref} />,
    sectionError(new ApiError(500, "boom", "Could not list.")),
  );
  expect(text()).toContain("Could not list.");
});

it("shows the section refused", async () => {
  await mount(
    <QuestionsSection {...ref} />,
    sectionError(new ApiError(403, "questions.forbidden", "Not for you.")),
  );
  expect(document.querySelector("[data-refusal]")).not.toBeNull();
});

it("shows the header chip with the count and jumps to the section", async () => {
  await mount(<QuestionsChip {...ref} />, (client) => {
    client.setQueryData(resourceCountQuery("metric", "shop.sales").queryKey, {
      open: 1,
      answered: 0,
      verified: 1,
    });
  });
  const chip = document.querySelector("[data-questions-chip]");
  expect(chip?.textContent).toBe("2 questions");
  expect(chip?.getAttribute("href")).toBe("#questions");
});

it("shows no chip for no questions or no count yet, and jumps to the section on a page", async () => {
  await mount(<QuestionsChip {...ref} />, (client) => {
    client.setQueryData(resourceCountQuery("metric", "shop.sales").queryKey, {
      open: 0,
      answered: 0,
      verified: 0,
    });
  });
  expect(document.querySelector("[data-questions-chip]")).toBeNull();
  act(() => root?.unmount());
  document.body.replaceChildren();
  await mount(<QuestionsChip {...ref} />);
  expect(document.querySelector("[data-questions-chip]")).toBeNull();
  act(() => root?.unmount());
  document.body.replaceChildren();
  await mount(
    <QuestionsChip kind="page" target="ops/orders" label="Orders" />,
    (client) => {
      client.setQueryData(resourceCountQuery("page", "ops/orders").queryKey, {
        open: 1,
        answered: 0,
        verified: 0,
      });
    },
  );
  expect(
    document.querySelector("[data-questions-chip]")?.getAttribute("href"),
  ).toBe("#questions");
});

it("shows Answered before in the ask form, and posts the question", async () => {
  const sent: { method: string; path: string; body: unknown }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
    if (!(request instanceof Request)) throw new Error("Expected a Request");
    sent.push({
      method: request.method,
      path: new URL(request.url).pathname,
      body: await request.json(),
    });
    return Response.json(full({ id: "new" }), { status: 200 });
  });
  const target = {
    kind: "metric",
    key: "shop.sales",
    label: "Net sales",
  } as const;
  await mount(
    <AskForm target={target} onDone={() => undefined} />,
    (client) => {
      client.setQueryData(
        verifiedAnswersQuery("metric", "shop.sales").queryKey,
        {
          answers: [
            { ...VERIFIED, question: "Are returns in?", question_id: "old" },
          ],
        },
      );
    },
  );
  const before = document.querySelector("[data-answered-before]");
  expect(before?.textContent).toContain("Answered before");
  expect(before?.textContent).toContain("Are returns in?");
  expect(before?.querySelector("a")?.getAttribute("href")).toBe(
    "/questions/old",
  );
  expect(text()).toContain("Net sales");
  const input = document.querySelector("input");
  if (input === null) throw new Error("No title field");
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, "Is it net of VAT?");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  press("Ask");
  await act(async () => {
    await vi.waitFor(() => {
      expect(sent[0]?.path).toBe("/api/v1/questions");
    });
  });
  expect(sent[0]?.method).toBe("POST");
  expect(sent[0]?.body).toEqual({
    resource_kind: "metric",
    resource_key: "shop.sales",
    title: "Is it net of VAT?",
  });
});

it("hides Answered before when nothing was answered", async () => {
  await mount(
    <AskForm
      target={{ kind: "metric", key: "shop.sales", label: "Net sales" }}
      onDone={() => undefined}
    />,
    (client) => {
      client.setQueryData(
        verifiedAnswersQuery("metric", "shop.sales").queryKey,
        {
          answers: [],
        },
      );
    },
  );
  expect(document.querySelector("[data-answered-before]")).toBeNull();
});
