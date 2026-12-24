import type { Pool } from "pg";
import { z } from "zod";
import type { Principal } from "../access/principal.js";
import { APPS_USE_SCOPE } from "../auth/requested-scope.js";
import { choicesOf, chosen } from "./assistant-choices.js";
import type {
  AssistantAccess,
  AssistantTool,
  Refuser,
} from "./assistant-tools.js";
import { notFound } from "./service-error.js";

/*
 * What the assistants of a role, or of one person, get of the project's tools, and which
 * of the four answers holds back the rest (`mb assistants show` and `can`). It asks what
 * a list of tools asks (assistant-tools.ts), so it cannot say more than a call allows. A
 * help for whoever manages access and never the decision: each call asks again.
 */

/** Most roles in one answer, and most connections of one person, newest first. */
const ROLE_LIMIT = 100;
const CONNECTION_LIMIT = 10;

const toolShape = z.object({
  tool: z.string().describe("The name an assistant calls it by."),
  label: z.string(),
  about: z.string().describe("The app, the services or our records it is in."),
  kind: z.enum(["action", "read"]),
  level: z
    .enum(["look", "ask"])
    .nullable()
    .describe("What its file gives an assistant, or null where it gives none."),
  held_back_by: z
    .enum(["person", "file", "ceiling", "choice", "not_served"])
    .nullable()
    .describe(
      "Null where an assistant gets it. Else the first that says no: person (their own rights), file (it names no level), ceiling (access/policies/assistant.yaml), choice (what the person chose for the connection), or not_served (it asks for a change, which assistants cannot do yet).",
    ),
});
export const roleAssistants = z
  .object({
    roles: z.array(z.object({ role: z.string(), tools: z.array(toolShape) })),
    truncated: z.boolean(),
  })
  .meta({ id: "RoleAssistants" });
export const personAssistants = z
  .object({
    id: z.string(),
    email: z.string(),
    suspended: z.boolean(),
    roles: z.array(z.string()),
    tools: z
      .array(toolShape)
      .describe("For any assistant of theirs, before what they chose for one."),
    connections: z
      .array(
        z.object({
          client: z.object({ id: z.string(), name: z.string().nullable() }),
          uses_apps: z
            .boolean()
            .describe(
              "False where it was connected without apps:use, so it gets none.",
            ),
          tools: z.array(toolShape),
        }),
      )
      .describe("Each assistant they connected, newest first, at most 10."),
  })
  .meta({ id: "PersonAssistants" });

type Held = Pick<Principal, "id" | "roles" | "attributes">;

/** As any connector of theirs would ask, or the one that is named. */
const assistantFor = (
  { id, roles, attributes }: Held,
  clientId: string | null,
): Principal => ({
  kind: "person",
  id,
  roles: [...roles],
  attributes,
  via: "mcp",
  client_id: clientId,
});

export function createAssistantRights(deps: {
  pool: Pick<Pool, "query">;
  access: Pick<AssistantAccess, "tools" | "verdicts">;
  /** Every role the project names or somebody holds. */
  roles: () => Promise<readonly { role: string }[]>;
}) {
  const { pool, access } = deps;
  const { tools } = access;
  const said = (tool: AssistantTool, by: Refuser | null) => ({
    tool: tool.name,
    label: tool.label,
    about: tool.about,
    kind: tool.kind,
    level: tool.level,
    held_back_by: by ?? (tool.level === "ask" ? ("not_served" as const) : null),
  });
  return {
    /** Somebody who holds the role alone, with no value of their own and every app switched on. */
    async ofRoles(only?: string) {
      const all = (await deps.roles()).map(({ role }) => role);
      if (only !== undefined && !all.includes(only))
        throw notFound("access.target_unavailable");
      const asked = only === undefined ? all.slice(0, ROLE_LIMIT) : [only];
      const roles = [];
      // One role after the other: every reader shares the line to Cerbos.
      for (const role of asked) {
        const by = await access.verdicts(
          assistantFor(
            { id: `role:${role}`, roles: [role], attributes: {} },
            null,
          ),
          tools,
        );
        roles.push({
          role,
          tools: tools.map((tool, index) => said(tool, by[index] ?? null)),
        });
      }
      return {
        roles,
        truncated: only === undefined && all.length > ROLE_LIMIT,
      };
    },
    async ofPerson(person: Held) {
      const { rows } = await pool.query<{
        client_id: string;
        name: string | null;
        scopes: string[];
      }>(
        `select * from (
           select distinct on (c.client_id) c.client_id,o.name,c.scopes,c.created_at
             from oauth_consent c join oauth_client o on o.client_id=c.client_id
            where c.user_id=$1 order by c.client_id,c.created_at desc,c.id) latest
          order by created_at desc,client_id limit ${String(CONNECTION_LIMIT)}`,
        [person.id],
      );
      const any = await access.verdicts(assistantFor(person, null), tools);
      const connections = [];
      for (const { client_id: id, name, scopes } of rows) {
        const uses = scopes.includes(APPS_USE_SCOPE);
        const [by, choices] = await Promise.all([
          access.verdicts(assistantFor(person, id), tools),
          choicesOf(pool, { personId: person.id, clientId: id }),
        ]);
        connections.push({
          client: { id, name },
          uses_apps: uses,
          tools: tools.map((tool, index) =>
            said(
              tool,
              by[index] ?? (uses && chosen(choices, tool) ? null : "choice"),
            ),
          ),
        });
      }
      return {
        tools: tools.map((tool, index) => said(tool, any[index] ?? null)),
        connections,
      };
    },
  };
}
export type AssistantRights = ReturnType<typeof createAssistantRights>;
