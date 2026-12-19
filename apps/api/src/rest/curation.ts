import { callers } from "./validation.js";
import { ACCESS_WRITE_SCOPE } from "../auth/oauth.js";
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import {
  curationChange,
  curationRead,
  curationResult,
  type TeamCuration,
} from "../services/team-curation.js";
import { personalHome, type Home } from "../services/home.js";

// Who may call these (createPersonAccess in services/access-management.ts decides): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "get_own_home",
  "list_curated_teams",
  "get_curated_team",
  "change_team_curation",
);

/** The person's home: their team's curated sections and, with a home service, the personal sections. */
const ownHome = curationRead.extend(personalHome.partial().shape).meta({
  id: "OwnHome",
});

export function curationRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: TeamCuration,
  crossSite: (c: Context) => Response | null,
  home?: Home,
) {
  const routes = new Hono<AppEnv>();
  const description =
    "Person browser session or fixed mb-cli with metrics:read. Management requires read_access. Changes require an original session or one-hour access:write device grant without refresh and manage_access. MCP, service accounts, API keys and other clients refuse. Hidden targets are unavailable. Curation grants no data access. Database constraints return curation.invalid_home; edits at an old revision return access.stale_revision. A kept ID absent from the current home returns curation.item_replaced (409).";
  for (const [path, operation, doc] of [
    ["/me/home", "get_own_home", "Get your home"],
    ["/curation/teams", "list_curated_teams", "List curated teams"],
    ["/curation/teams/:role", "get_curated_team", "Get one curated team"],
  ] as const)
    routes.get(
      path,
      describeAdmin(
        operation,
        doc,
        200,
        async (c) => {
          const principal = await authenticate(c, resource);
          return (
            credentialRefusal(c, principal) ??
            answer(c, async () => {
              const query = c.req.query();
              // The personal sections come with the home's first page only.
              const personal =
                path === "/me/home" &&
                home !== undefined &&
                query.cursor === undefined;
              const [curated, own] = await Promise.all([
                service.read(
                  principal,
                  c.get("requestId"),
                  path === "/me/home"
                    ? undefined
                    : (c.req.param("role") ?? null),
                  query,
                ),
                personal ? home.read(principal, c.get("requestId")) : null,
              ]);
              if (own === null) return c.json(curated);
              const sections = await home?.lead?.(
                principal,
                curated.sections,
                c.get("requestId"),
              );
              return c.json({
                ...curated,
                ...own,
                ...(sections && { sections }),
              });
            })
          );
        },
        {
          response: path === "/me/home" ? ownHome : curationRead,
          description:
            path === "/me/home"
              ? `${description} Each declared team's section carries key_numbers, the curated metrics that lead the home. The home adds the person's attention kinds, what they last opened (recent, null during an impersonation) and the owned metrics whose inputs are behind or whose tests fail (health, null during an impersonation).`
              : description,
          parameters:
            path === "/me/home"
              ? []
              : [
                  {
                    in: "query",
                    name: "manage",
                    schema: { type: "boolean", default: false },
                  },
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
                  ...(path.endsWith(":role")
                    ? [
                        {
                          in: "path" as const,
                          name: "role",
                          required: true,
                          schema: { type: "string" as const },
                        },
                      ]
                    : []),
                ],
        },
      ),
    );
  routes.post(
    "/curation/changes",
    describeAdmin(
      "change_team_curation",
      "Change what a team curates",
      200,
      async (c) => {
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
              await service.change(principal, c.get("requestId"), body),
            );
          })
        );
      },
      {
        response: curationResult,
        body: curationChange,
        description,
        scope: ACCESS_WRITE_SCOPE,
      },
    ),
  );
  return routes;
}
