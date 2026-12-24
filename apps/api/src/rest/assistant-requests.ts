import { type Context, Hono } from "hono";
import { z } from "zod";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  requestAnswered,
  requestList,
  requestOutcome,
  requestView,
} from "../services/assistant-request-shapes.js";
import type { AssistantRequests } from "../services/assistant-requests.js";
import { callers } from "./validation.js";

// The assistant that asked may read how its request stands, and only the person's own
// browser session answers one. To anybody else a request is as one that is not there.
callers("any", "get_request");
callers("session", "approve_request", "decline_request");

const approval = z.strictObject({
  digest: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .describe("The `digest` of what the page showed."),
});
const noStore = { "cache-control": "no-store" };

/**
 * What a person's assistant asked them for, and their answer
 * (services/assistant-requests.ts). The person's own browser session alone answers, as
 * the service holds it, and only from our own pages.
 */
export function assistantRequestRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: Pick<AssistantRequests, "read" | "mine" | "approve" | "decline">,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<AppEnv>();
  const parameters = [
    {
      in: "path" as const,
      name: "id",
      required: true,
      schema: { type: "string" as const },
    },
  ];
  routes.get(
    "/me/requests",
    describeAdmin(
      "list_own_requests",
      {
        summary: "List what your assistants ask you for",
        description:
          "What waits for your answer, the first to run out first. Your own signed-in browser session alone. One you may no longer do is not in it.",
      },
      200,
      async (c: Context<AppEnv, "/me/requests">) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          answer(c, async () =>
            c.json(
              await service.mine(principal, c.get("requestId")),
              200,
              noStore,
            ),
          )
        );
      },
      { response: requestList, session: true },
    ),
  );
  routes.get(
    "/requests/:id",
    describeAdmin(
      "get_request",
      {
        summary: "Read what an assistant asked a person for",
        description:
          "In the person's own browser session: what it would do now, worked out as a press of theirs is, what changed since it was asked, and the `digest` an approval names. The sign-in that asked reads only `state`, `sent` and, while it waits, the `link` to give the person. To anybody else, an administrator who views as the person included, it answers as one that is not there.",
      },
      200,
      async (c: Context<AppEnv, "/requests/:id">) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          answer(c, async () =>
            c.json(
              await service.read(
                principal,
                c.get("requestId"),
                c.req.param("id"),
              ),
              200,
              noStore,
            ),
          )
        );
      },
      { response: z.union([requestView, requestOutcome]), parameters },
    ),
  );
  routes.post(
    "/requests/:id/approve",
    describeAdmin(
      "approve_request",
      {
        summary: "Approve what an assistant asked you for",
        description:
          "Your own signed-in browser session alone, from our own pages. It counts for what the page showed, which `digest` names: every question is asked again, and where the row, a value, a right or the action is another one now, nothing is sent, `answered` is false and `request` says how it stands. It counts once. What is sent is an ordinary send of yours, under Sent.",
      },
      200,
      async (c: Context<AppEnv, "/requests/:id/approve">) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () => {
            const given = approval.safeParse(
              await c.req.json().catch(() => undefined),
            );
            // An unreadable digest is one that nothing shows. Whose request it is
            // comes first, so nobody else learns that there is one.
            return c.json(
              await service.approve(
                principal,
                c.get("requestId"),
                c.req.param("id"),
                given.success ? given.data.digest : "",
                c.get("arrivedAt"),
              ),
              200,
              noStore,
            );
          })
        );
      },
      { response: requestAnswered, body: approval, parameters },
    ),
  );
  routes.post(
    "/requests/:id/decline",
    describeAdmin(
      "decline_request",
      {
        summary: "Decline what an assistant asked you for",
        description:
          "Your own signed-in browser session alone, from our own pages. Nothing is sent, and the assistant is told so. `answered` is false where it was answered or over before.",
      },
      200,
      async (c: Context<AppEnv, "/requests/:id/decline">) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () =>
            c.json(
              await service.decline(
                principal,
                c.get("requestId"),
                c.req.param("id"),
              ),
              200,
              noStore,
            ),
          )
        );
      },
      { response: requestAnswered, parameters },
    ),
  );
  return routes;
}
