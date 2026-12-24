import {
  personAssistants,
  roleAssistants,
} from "../services/assistant-rights.js";
import { ACCESS_WRITE_SCOPE } from "../auth/oauth.js";
import { callers, type OperationDoc } from "./validation.js";
import { metricPeopleBody } from "./metric-owners.js";
import { metricPeopleResult, titleBody } from "../services/metric-owners.js";
import { accessPreview } from "../services/access-sensitive.js";
import {
  accessChange,
  accessResult,
  assignmentsResult,
  type AccessManagement,
} from "../services/access-management.js";
import { type Context, Hono } from "hono";
import {
  passwordLinkBody,
  passwordLinkResult,
} from "../services/password-links.js";
import {
  pauseBody,
  pauseResult,
  pausesResult,
} from "../services/access-pauses.js";
import { z } from "zod";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import { connectionList, revokedConnection } from "../admin/shapes.js";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { accessRolesResult } from "../services/access-roles.js";
import { actionRightsTable, personActions } from "../services/action-rights.js";
import {
  accessTestBody,
  accessTestResult,
  peoplePage,
  personAccess,
  policyTagPeople,
  serviceAccountsResult,
  type AdminPeople,
} from "../services/admin-people.js";

// Who may call these (createPersonAccess in services/access-management.ts and createAdminActions in services/admin-action.ts decide): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "change_access",
  "preview_access_change",
  "issue_password_link",
  "list_access_pauses",
  "pause_access",
  "resume_access",
  "list_access_assignments",
  "list_access_invitations",
  "list_people",
  "get_person_access",
  "set_person_title",
  "access_test",
  "list_access_roles",
  "list_action_rights",
  "get_person_actions",
  "list_role_assistants",
  "get_person_assistants",
  "list_service_accounts",
  "list_policy_tag_people",
);

export function adminPeopleRoutes(
  authenticate: Authenticate,
  resource: Resource,
  services: AdminPeople,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<AppEnv>();
  const register = (
    method: "get" | "post" | "put" | "delete",
    path: string,
    operation: string,
    doc: OperationDoc,
    response: z.ZodType,
    work: (
      principal: Awaited<ReturnType<Authenticate>>,
      c: Context<AppEnv>,
    ) => Promise<object>,
    body?: z.ZodType,
  ) => {
    routes[method](
      path,
      describeAdmin(
        operation,
        doc,
        200,
        async (c) => {
          const principal = await authenticate(c, resource);
          return (
            credentialRefusal(c, principal) ??
            crossSite(c) ??
            answer(c, async () =>
              c.json(await work(principal, c), 200, {
                "cache-control": "no-store",
              }),
            )
          );
        },
        {
          response,
          ...(body === undefined ? {} : { body }),
          session: path.startsWith("/me/"),
          ...(operation === "set_person_title" && {
            scope: ACCESS_WRITE_SCOPE,
          }),
          ...(path.includes(":email") && {
            parameters: [
              {
                in: "path",
                name: "email",
                required: true,
                schema: { type: "string" },
              },
            ],
          }),
          ...(path.startsWith("/admin/people/:id/") && {
            parameters: [
              {
                in: "path",
                name: "id",
                required: true,
                schema: { type: "string" },
              },
            ],
          }),
          ...(path.includes(":tag") && {
            parameters: [
              {
                in: "path",
                name: "tag",
                required: true,
                schema: { type: "string" },
              },
            ],
          }),
          ...(path === "/admin/assistants" && {
            parameters: [
              { in: "query", name: "role", schema: { type: "string" } },
            ],
          }),
          ...(path === "/admin/people" && {
            parameters: [
              {
                in: "query",
                name: "limit",
                schema: {
                  type: "integer",
                  minimum: 1,
                  maximum: 200,
                  default: 50,
                },
              },
              { in: "query", name: "cursor", schema: { type: "string" } },
            ],
          }),
        },
      ),
    );
  };
  register(
    "put",
    "/admin/people/:email/title",
    "set_person_title",
    "Set a person's title",
    metricPeopleResult,
    async (principal, c) =>
      services.title(
        principal,
        c.get("requestId"),
        c.req.param("email") ?? "",
        await metricPeopleBody(c),
      ),
    titleBody,
  );
  register(
    "get",
    "/admin/people",
    "list_people",
    "List people",
    peoplePage,
    (principal, c) =>
      services.people(principal, c.get("requestId"), c.req.query()),
  );
  register(
    "get",
    "/admin/access/roles",
    "list_access_roles",
    {
      summary: "List the roles access can be given with",
      description:
        "Every role the project names or somebody holds, where its name comes from, how many hold it, and what each opens by itself: the policies decide it as for a person who holds that role alone and no attribute. A role only a policy condition names is not listed, and giving it still works.",
    },
    accessRolesResult,
    (principal, c) => services.accessRoles(principal, c.get("requestId")),
  );
  register(
    "get",
    "/admin/people/:id/access",
    "get_person_access",
    {
      summary: "Show what one person can do, and which role gives it",
      description:
        "What the person's roles and attributes open together, as the policies decide it now, and what each role opens by itself. It also lists the policy tags whose values stay hidden from them and the rules that give the roles.",
    },
    personAccess,
    (principal, c) =>
      services.personAccess(
        principal,
        c.get("requestId"),
        c.req.param("id") ?? "",
      ),
  );
  register(
    "get",
    "/admin/access/actions",
    "list_action_rights",
    {
      summary: "List the actions, and what each role may do with them",
      description:
        "Each action with the services it calls and one line for each role that may run it: how many people hold it, on which rows, how much each time and how much in total. The words are read from the action's policy as Cerbos leaves it, its row rules and its fields, with a person's own values as names, such as own markets. What cannot be read says more rules apply. The role that may do the most stands first.",
    },
    actionRightsTable,
    (principal, c) => services.actionRights(principal, c.get("requestId")),
  );
  register(
    "get",
    "/admin/people/:id/actions",
    "get_person_actions",
    {
      summary: "Show what one person may do with each action",
      description:
        "One sentence or two for each action, with the person's own values and what is left of their totals now, or why they may not. It is what get_action_limits tells that person in the browser, with the row rules and no row named. A help and never the decision, which a press makes with the real values.",
    },
    personActions,
    (principal, c) =>
      services.personActions(
        principal,
        c.get("requestId"),
        c.req.param("id") ?? "",
      ),
  );
  register(
    "get",
    "/admin/assistants",
    "list_role_assistants",
    {
      summary:
        "List what the assistants of each role get of the project's tools",
      description:
        "Every action and every read of an app, with the level its file gives an assistant and which answer holds it back, for somebody who holds the role alone, has no value of their own and switched every app on. Send role to read one. A help and never the decision, which each call makes again.",
    },
    roleAssistants,
    (principal, c) =>
      services.roleAssistants(
        principal,
        c.get("requestId"),
        c.req.query("role"),
      ),
  );
  register(
    "get",
    "/admin/people/:id/assistants",
    "get_person_assistants",
    {
      summary: "Show what one person's assistants get of the project's tools",
      description:
        "Every action and every read of an app for any assistant of theirs, and for each one they connected with what they chose for it: the level its file gives and which answer holds it back. A help and never the decision, which each call makes again.",
    },
    personAssistants,
    (principal, c) =>
      services.personAssistants(
        principal,
        c.get("requestId"),
        c.req.param("id") ?? "",
      ),
  );
  register(
    "post",
    "/admin/access-test",
    "access_test",
    "Test what a person could do under their roles",
    accessTestResult,
    async (principal, c) => {
      let body: unknown;
      try {
        body = JSON.parse(await c.req.text());
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      return services.accessTest(principal, c.get("requestId"), body);
    },
    accessTestBody,
  );
  register(
    "get",
    "/admin/service-accounts",
    "list_service_accounts",
    "List service accounts",
    serviceAccountsResult,
    (principal, c) => services.serviceAccounts(principal, c.get("requestId")),
  );
  register(
    "get",
    "/admin/policy-tags/:tag/people",
    "list_policy_tag_people",
    "List who sees a policy tag's real values",
    policyTagPeople,
    (principal, c) =>
      services.policyTagPeople(
        principal,
        c.get("requestId"),
        c.req.param("tag") ?? "",
      ),
  );
  register(
    "get",
    "/me/connections",
    "list_own_connections",
    "List your own connections",
    connectionList,
    (principal, c) =>
      services.own(principal).list(principal, c.get("requestId")),
  );
  register(
    "delete",
    "/me/connections/:id",
    "revoke_own_connection",
    "Revoke one of your connections",
    revokedConnection,
    (principal, c) =>
      services
        .own(principal)
        .revoke(principal, c.get("requestId"), c.req.param("id") ?? ""),
  );
  register(
    "post",
    "/me/sign-out-everywhere",
    "sign_out_everywhere",
    {
      summary: "Sign out everywhere",
      description: "Ends every session and every connection of the person.",
    },
    z.object({ signed_out: z.boolean() }),
    (principal, c) =>
      services.own(principal).signOut(principal, c.get("requestId")),
  );
  return routes;
}

export function accessManagementRoutes(
  authenticate: Authenticate,
  resource: Resource,
  services: AccessManagement,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<AppEnv>();
  const description =
    "Requires an original live person browser session or a fixed mb-cli API token. Changes additionally require access:write, issued only by device flow for at most one hour without refresh. Read, ops-only, MCP, service-account, API-key and impersonated credentials cannot change access. Missing write scope returns access.scope_required before target lookup.";
  routes.post(
    "/admin/access/changes",
    describeAdmin(
      "change_access",
      "Change a person's role assignments",
      200,
      async (c) => {
        c.header("cache-control", "no-store");
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () => {
            let body: unknown;
            try {
              body = JSON.parse(await c.req.text());
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
            }
            return c.json(
              await services.change(principal, c.get("requestId"), body),
            );
          })
        );
      },
      {
        response: accessResult,
        body: accessChange,
        description: `${description} When somebody gains a permission of an app marked sensitive, the audit records it and the app's owner is told in their inbox. A change that gives you one is refused with access.sensitive_self while another administrator could make it; value names them.`,
        scope: ACCESS_WRITE_SCOPE,
      },
    ),
  );
  routes.post(
    "/admin/access/changes/preview",
    describeAdmin(
      "preview_access_change",
      "Say what an access change would open, without making it",
      200,
      async (c) => {
        c.header("cache-control", "no-store");
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () => {
            let body: unknown;
            try {
              body = JSON.parse(await c.req.text());
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
            }
            return c.json(
              await services.preview(principal, c.get("requestId"), body),
            );
          })
        );
      },
      {
        response: accessPreview,
        body: accessChange,
        description:
          "Takes the body of change_access and changes nothing. It needs an original live person sign-in that may change access; an API token needs no access:write. The database makes the change and takes it back, so a change that would be refused is refused here with the same code. One that would give you a sensitive permission while another administrator could make it answers 200 with refused, which names them. Each person says the roles they gain and lose and what the policies then let them do in the project's apps, sensitive permissions first. told names the owners who hear of it.",
      },
    ),
  );
  routes.post(
    "/admin/access/password-links",
    describeAdmin(
      "issue_password_link",
      "Issue a one-time password link",
      200,
      async (c) => {
        c.header("cache-control", "no-store");
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () => {
            let body: unknown;
            try {
              body = JSON.parse(await c.req.text());
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
            }
            return c.json(
              await services.passwordLink(principal, c.get("requestId"), body),
            );
          })
        );
      },
      {
        response: passwordLinkResult,
        body: passwordLinkBody,
        scope: ACCESS_WRITE_SCOPE,
        description: `${description} Issues a one-time set-password link for a person who signs in with a password: it lives 24 hours, works once, ends when the sign-in that made it is revoked, revokes the address's earlier links, and when used ends the person's sessions. The link is in this answer alone; the database keeps its digest and the audit names the admin and the address.`,
      },
    ),
  );
  routes.get(
    "/admin/access/pauses",
    describeAdmin(
      "list_access_pauses",
      "List what can be paused, and what is",
      200,
      async (c) => {
        c.header("cache-control", "no-store");
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          answer(c, async () =>
            c.json(await services.pauses(principal, c.get("requestId"))),
          )
        );
      },
      {
        response: pausesResult,
        description: `${description} Every app and connection of the project's files, with who paused it, when and why, or null. An app also says its owner and what people can do there: each permission of its file with the roles that the policies give it to now, each with how many people hold the role, or null where only some of them have the permission or there were too many to ask about each. can_change says whether the policies let you pause and resume. waiting counts the sends still pending that a pause ends as not sent: for an app those of the actions on it, and for a connection its own and those of every handler action that may call it. A connection also says the host its file points at and the labels of the actions that go through it.`,
      },
    ),
  );
  for (const [method, operation, doc, hold] of [
    ["put", "pause_access", "Pause an app or a connection", true],
    ["delete", "resume_access", "Resume an app or a connection", false],
  ] as const)
    routes[method](
      "/admin/access/pauses/:kind/:name",
      describeAdmin(
        operation,
        doc,
        200,
        async (c) => {
          c.header("cache-control", "no-store");
          const principal = await authenticate(c, resource);
          return (
            credentialRefusal(c, principal) ??
            crossSite(c) ??
            answer(c, async () => {
              let body: unknown = {};
              const text = hold ? await c.req.text() : "";
              try {
                if (text !== "") body = JSON.parse(text);
              } catch (error) {
                if (!(error instanceof SyntaxError)) throw error;
                body = null;
              }
              return c.json(
                await services.setPaused(
                  principal,
                  c.get("requestId"),
                  c.req.param("kind") ?? "",
                  c.req.param("name") ?? "",
                  hold,
                  body,
                ),
              );
            })
          );
        },
        {
          response: pauseResult,
          ...(hold && { body: pauseBody.optional() }),
          scope: ACCESS_WRITE_SCOPE,
          description: `${description} ${
            hold
              ? "The body is optional: a reason, which the audit keeps and only those who can read Access or the audit log see. Whoever may open the app reads who paused it in the navigation, and a person whose action is refused is told it, by display name and with no reason. An app and a service account are told no name. It holds from the next request. A paused app gets no token, its service account is refused, its work is not shown or told, its feeds are not read, and an action on it is refused, with what waits to be sent to it ended as failed with the reason paused and nothing sent. A paused connection takes no new action, and what waits for it ends as failed with the reason paused and nothing sent. What is being sent already goes on."
              : "What a pause ended stays ended, and an app's open work is listed again."
          } One that is already so answers the same and changes nothing. A name the project does not have answers access.pause_not_found.`,
          parameters: [
            {
              in: "path",
              name: "kind",
              required: true,
              schema: { type: "string", enum: ["app", "connection"] },
            },
            {
              in: "path",
              name: "name",
              required: true,
              schema: { type: "string" },
            },
          ],
        },
      ),
    );
  for (const [path, invitations, doc] of [
    ["assignments", false, "List role assignments"],
    ["invitations", true, "List open access invitations"],
  ] as const)
    routes.get(
      `/admin/access/${path}`,
      describeAdmin(
        `list_access_${path}`,
        doc,
        200,
        async (c) => {
          c.header("cache-control", "no-store");
          const principal = await authenticate(c, resource);
          return (
            credentialRefusal(c, principal) ??
            answer(c, async () =>
              c.json(
                await services.list(
                  principal,
                  c.get("requestId"),
                  invitations,
                  c.req.query(),
                ),
              ),
            )
          );
        },
        {
          response: assignmentsResult,
          description,
          parameters: [
            {
              in: "query",
              name: "limit",
              schema: {
                type: "integer",
                minimum: 1,
                maximum: 200,
                default: 50,
              },
            },
            {
              in: "query",
              name: "cursor",
              schema: { type: "string", format: "uuid" },
            },
          ],
        },
      ),
    );
  return routes;
}
