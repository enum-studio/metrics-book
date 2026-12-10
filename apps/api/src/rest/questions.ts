import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { Questions } from "../services/questions.js";
import {
  answerInput,
  docsGapShape,
  questionAnswersQuery,
  questionDocsQuery,
  questionEdit,
  questionId,
  questionInput,
  questionListQuery,
  questionListShape,
  questionShape,
  questionSummaryQuery,
  questionSummaryShape,
  removedShape,
  resourceAnswersShape,
} from "../services/question-shapes.js";
import {
  describe,
  emptyQuery,
  jsonBody,
  validate,
  type RestEnv,
  callers,
} from "./validation.js";
// Who may call these (requireReader in services/questions.ts): a person or a service account.
callers(
  "any",
  "list_question_docs_gaps",
  "question_summary",
  "list_resource_answers",
  "list_questions",
  "get_question",
);
// Who may call these (requireWriter in services/questions.ts): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "ask_question",
  "edit_question",
  "delete_question",
  "answer_question",
  "request_question_docs",
  "close_question_docs",
  "edit_answer",
  "delete_answer",
  "verify_answer",
  "unverify_answer",
);

/**
 * Questions on a resource and their answers
 * (docs/specs/2026-11-30-saved-usage-questions-adoption.md, S3). Every route
 * checks its own credential; writes also refuse a cross-site request.
 */
export function questionRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: Questions,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  const noStore = { "cache-control": "no-store" };
  const read: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  const write: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return crossSite(c) ?? next();
  };
  const body = (example: string) =>
    jsonBody("Use a JSON object as the request body.", `Send ${example}.`);
  const reply = <T>(c: Context<RestEnv>, work: () => Promise<T>) =>
    answer(c, async () => c.json((await work()) as object, 200, noStore));

  // Fixed paths first, so neither reads as a question id.
  routes.get(
    "/questions/docs",
    read,
    describe(
      "list_question_docs_gaps",
      "List questions that point at missing documentation",
      docsGapShape,
    ),
    validate("query", questionDocsQuery),
    (c) =>
      reply(c, () => service.docsGaps(c.get("principal"), c.get("requestId"))),
  );
  routes.get(
    "/questions/summary",
    read,
    describe(
      "question_summary",
      "Summarize the questions on a resource",
      questionSummaryShape,
    ),
    validate("query", questionSummaryQuery),
    (c) =>
      reply(c, () =>
        service.summary(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("query"),
        ),
      ),
  );
  routes.get(
    "/questions/answers",
    read,
    describe(
      "list_resource_answers",
      "List the answers on a resource",
      resourceAnswersShape,
    ),
    validate("query", questionAnswersQuery),
    (c) =>
      reply(c, () =>
        service.answersOn(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("query"),
        ),
      ),
  );
  routes.get(
    "/questions",
    read,
    describe("list_questions", "List questions", questionListShape),
    validate("query", questionListQuery),
    (c) =>
      reply(c, () =>
        service.list(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("query"),
        ),
      ),
  );
  routes.post(
    "/questions",
    write,
    describe("ask_question", "Ask a question", questionShape),
    validate("query", emptyQuery),
    body(
      '{"resource_kind":"metric","resource_key":"sales.net_sales","title":"Does net sales include returns?"}',
    ),
    validate("json", questionInput),
    (c) =>
      reply(c, () =>
        service.create(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("json"),
        ),
      ),
  );
  routes.get(
    "/questions/:id",
    read,
    describe("get_question", "Get a question", questionShape),
    validate("query", emptyQuery),
    validate("param", questionId),
    (c) =>
      reply(c, () =>
        service.get(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("param"),
        ),
      ),
  );
  routes.patch(
    "/questions/:id",
    write,
    describe("edit_question", "Edit a question", questionShape),
    validate("query", emptyQuery),
    validate("param", questionId),
    body('{"title":"Does net sales include returns?"}'),
    validate("json", questionEdit),
    (c) =>
      reply(c, () =>
        service.edit(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("param"),
          c.req.valid("json"),
        ),
      ),
  );
  routes.delete(
    "/questions/:id",
    write,
    describe("delete_question", "Delete a question", removedShape),
    validate("query", emptyQuery),
    validate("param", questionId),
    (c) =>
      reply(c, () =>
        service.remove(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("param"),
        ),
      ),
  );
  routes.post(
    "/questions/:id/answers",
    write,
    describe("answer_question", "Answer a question", questionShape),
    validate("query", emptyQuery),
    validate("param", questionId),
    body('{"body":"Yes, returns are subtracted on the day they arrive."}'),
    validate("json", answerInput),
    (c) =>
      reply(c, () =>
        service.answer(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("param"),
          c.req.valid("json").body,
        ),
      ),
  );
  for (const [path, close, operation, doc] of [
    [
      "/questions/:id/docs",
      false,
      "request_question_docs",
      "Request documentation for a question",
    ],
    [
      "/questions/:id/docs/close",
      true,
      "close_question_docs",
      "Close a documentation request",
    ],
  ] as const)
    routes.post(
      path,
      write,
      describe(operation, doc, questionShape),
      validate("query", emptyQuery),
      validate("param", questionId),
      (c) =>
        reply(c, () =>
          service.docs(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param"),
            close,
          ),
        ),
    );
  routes.patch(
    "/answers/:id",
    write,
    describe("edit_answer", "Edit an answer", questionShape),
    validate("query", emptyQuery),
    validate("param", questionId),
    body('{"body":"Yes, returns are subtracted on the day they arrive."}'),
    validate("json", answerInput),
    (c) =>
      reply(c, () =>
        service.editAnswer(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("param"),
          c.req.valid("json").body,
        ),
      ),
  );
  routes.delete(
    "/answers/:id",
    write,
    describe("delete_answer", "Delete an answer", questionShape),
    validate("query", emptyQuery),
    validate("param", questionId),
    (c) =>
      reply(c, () =>
        service.removeAnswer(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("param"),
        ),
      ),
  );
  for (const [method, verified, operation, doc] of [
    ["post", true, "verify_answer", "Mark an answer as verified"],
    [
      "delete",
      false,
      "unverify_answer",
      "Remove the verified mark from an answer",
    ],
  ] as const)
    routes[method](
      "/answers/:id/verify",
      write,
      describe(operation, doc, questionShape),
      validate("query", emptyQuery),
      validate("param", questionId),
      (c) =>
        reply(c, () =>
          service.verify(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param"),
            verified,
          ),
        ),
    );
  return routes;
}

export type QuestionShape = z.infer<typeof questionShape>;
