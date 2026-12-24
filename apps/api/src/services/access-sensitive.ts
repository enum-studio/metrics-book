import { sentence } from "@metrics-book/charts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { grantShape } from "../access/database-access.js";
import type { ProjectApp } from "../access/page-catalog.js";
import type { KnownRole } from "./access-roles.js";
import { inBatches } from "./action-rights.js";
import type { AppRights } from "./app-rights.js";
import { ownName } from "./pauses.js";
import { ServiceError } from "./service-error.js";

/*
 * What a change of access opens in the project's apps, and the rule on `sensitive`
 * permissions (docs/specs/2026-12-23-apps-and-their-contracts.md, D2). The database
 * decides the rule, in the transaction of the change, on the roles the api read from
 * Cerbos and on what Cerbos says its maker holds before and after (app-rights.ts). What
 * stands here only asks and words it.
 */

/** The database refused a change that gives its own maker a sensitive permission. */
export const SELF_CHECK = "access_sensitive_self_check";
/** The most people one preview asks Cerbos about, and administrators it names. */
const PEOPLE_MOST = 200;
const NAMES_MOST = 20;
const RULE =
  "Nobody gives a sensitive permission to themselves while another administrator could.";

const roleNamed = z.object({
  role: z.string(),
  label: z
    .string()
    .describe("The name a team's home gives it, else its own in words."),
});
const opened = z.object({
  app: z.string(),
  app_label: z.string(),
  permission: z.string(),
  label: z.string().describe("The permission's label."),
  writes: z.boolean().describe("It changes something."),
  sensitive: z
    .boolean()
    .describe("It shows what most colleagues should not see."),
});
const opens = z
  .array(opened)
  .describe(
    "What they may do after the change and not before, as the policies decide it for this person: sensitive ones first, then those that write.",
  );
const unnamed = z
  .number()
  .int()
  .nonnegative()
  .describe("How many more have no name of their own here, only an address.");
export const accessPreview = z
  .object({
    people: z
      .array(
        z.object({
          id: z
            .string()
            .nullable()
            .describe("Null for an invited address that has not signed in."),
          name: z.string().nullable(),
          email: z.string(),
          roles_added: z.array(roleNamed),
          roles_removed: z.array(roleNamed),
          opens,
        }),
      )
      .describe(
        "Everyone whose roles or values the change alters now, those it opens a sensitive permission to first.",
      ),
    complete: z
      .boolean()
      .describe("False when it alters more people than are listed."),
    later: opens
      .nullable()
      .describe(
        "What the rule alone opens to whoever signs in later and matches it. Null for a change of one address or person.",
      ),
    told: z
      .array(
        z.object({
          app: z.string(),
          app_label: z.string(),
          owner: z.object({ name: z.string().nullable(), email: z.string() }),
          has_account: z
            .boolean()
            .describe(
              "False when the owner cannot sign in here: then nobody is told, and the audit says so.",
            ),
          now: z
            .boolean()
            .describe(
              "True when somebody gains it with the change, false when only a later sign-in will.",
            ),
        }),
      )
      .describe(
        "The owners told in their inbox that somebody gained a sensitive permission of their app.",
      ),
    refused: z
      .object({
        code: z.literal("access.sensitive_self"),
        message: z.string(),
        administrators: z
          .array(z.string())
          .describe(
            "The display names of those who could make the change, at most 20.",
          ),
        unnamed,
      })
      .nullable()
      .describe(
        "Set when the change would be refused, because it gives you a sensitive permission.",
      ),
    suspended: z
      .object({
        message: z.string(),
        administrators: z
          .array(z.string())
          .describe(
            "The display names of those who were suspended, at most 20.",
          ),
        unnamed,
      })
      .nullable()
      .describe(
        "Set when the change is allowed only because administrators who could have made it were suspended in the last 24 hours. The audit and the owner's notice of a gain the change makes at once say so too.",
      ),
  })
  .meta({ id: "AccessPreview" });

/** What access_change_preview answers. */
const drawn = z.object({
  rule: grantShape
    .extend({
      email: z.string().nullable(),
      state: z.string(),
    })
    .nullable(),
  invited: grantShape.nullable(),
  gains: z.array(z.object({ app: z.string() })),
  refused: z.boolean(),
  admins: z.array(z.string()),
  suspended: z.array(z.string()),
  people: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      before: grantShape,
      after: grantShape,
    }),
  ),
});
type Drawn = z.infer<typeof drawn>;
type Grant = z.infer<typeof grantShape>;
type Client = Pick<PoolClient, "query">;

/** Display names, never an address, and how many have none. */
const displayNames = (names: readonly string[]) => {
  const own = names.flatMap((name) => ownName(name) ?? []);
  return {
    administrators: own.slice(0, NAMES_MOST),
    unnamed: names.length - own.length,
  };
};
type Named = ReturnType<typeof displayNames>;

const list = new Intl.ListFormat("en-GB");
/** The named first, then how many more there are. */
const inWords = ({ administrators, unnamed }: Named) =>
  administrators.length === 0
    ? `${String(unnamed)} without a name`
    : list.format([
        ...administrators,
        ...(unnamed > 0 ? [`${String(unnamed)} more without a name`] : []),
      ]);

const selfMessage = (who: Named) =>
  `This gives you a sensitive permission, so another administrator must make the change: ${inWords(who)}.`;

const suspendedMessage = (who: Named) =>
  `This gives you a sensitive permission. It would be refused, had these administrators not been suspended in the last 24 hours: ${inWords(who)}.`;

/** The refusal, with the names of who could make the change. Call it after the rollback. */
export async function selfRefusal(client: Client, person: string) {
  const { rows } = await client.query<{ name: string }>(
    "select name from access_other_admins($1)",
    [person],
  );
  const who = displayNames(rows.map(({ name }) => name));
  return new ServiceError(
    409,
    "access.sensitive_self",
    selfMessage(who),
    undefined,
    {
      field: "administrators",
      value: inWords(who),
      rule: RULE,
      suggestion: "Ask one of them to make this change.",
    },
  );
}

/** One line for each app whose owner has no account, so nobody was told of a gain. */
export async function untold(
  client: Client,
  apps: readonly ProjectApp[],
  requestId: string,
) {
  const { rows } = await client.query<{ app: string }>(
    `select distinct "after"->>'app' as app from audit_event
      where request_id=$1 and action='access_sensitive_gain' and "after"->'told'='[]'::jsonb
      order by 1`,
    [requestId],
  );
  return rows.flatMap(({ app }) => {
    const found = apps.find(({ name }) => name === app);
    return found === undefined
      ? []
      : [
          `Somebody gained a sensitive permission of ${found.label}, and its owner ${found.owner} was not told: nobody with that address can sign in here. The audit has it.`,
        ];
  });
}

const RANK = ({ sensitive, writes }: z.infer<typeof opened>) =>
  (sensitive ? 0 : 2) + (writes ? 0 : 1);

export function createAccessPreview({
  apps,
  roles,
  rights,
}: {
  apps: readonly ProjectApp[];
  roles: () => Promise<readonly KnownRole[]>;
  rights: Pick<AppRights, "heldBy">;
}) {
  const none: Grant = { roles: [], attributes: {} };
  /** What `after` opens beyond `before`, in the order a reader needs it. */
  const opensTo = async (id: string, before: Grant, after: Grant) => {
    if (apps.length === 0 || after.roles.length === 0) return [];
    const [had, has] = await Promise.all([
      before.roles.length === 0
        ? new Set<string>()
        : rights.heldBy({ id, ...before }),
      rights.heldBy({ id, ...after }),
    ]);
    return apps
      .flatMap((app) =>
        Object.entries(app.permissions).flatMap(([name, permission]) => {
          const key = `${app.name}.${name}`;
          return has.has(key) && !had.has(key)
            ? [
                {
                  app: app.name,
                  app_label: app.label,
                  permission: name,
                  label: permission.label,
                  writes: permission.writes === true,
                  sensitive: permission.sensitive === true,
                },
              ]
            : [];
        }),
      )
      .sort((one, other) => RANK(one) - RANK(other));
  };

  /** Runs the change in the database, which takes it back. */
  const draw = async (
    client: Client,
    parameters: readonly unknown[],
  ): Promise<{ drawn: Drawn; owners: ReadonlyMap<string, string | null> }> => {
    const { rows } = await client.query<{ preview: unknown }>(
      "select access_change_preview($1,$2,$3,$4,$5,$6,$7,$8) as preview",
      [...parameters],
    );
    const owners = await client.query<{ owner: string; name: string }>(
      `select o.owner,u.name from unnest($1::text[]) as o(owner)
        join "user" u on access_fold(u.email)=access_fold(o.owner)
        where u.email_verified_at_sign_in and not u.banned
          and jsonb_array_length(access_person(u.id)->'roles')>0`,
      [[...new Set(apps.map(({ owner }) => owner))]],
    );
    return {
      drawn: drawn.parse(rows[0]?.preview),
      owners: new Map(
        owners.rows.map(({ owner, name }) => [owner, ownName(name)]),
      ),
    };
  };

  /** What it means, asked of Cerbos once the database has let go. */
  const explain = async ({
    drawn: { rule, invited, gains, refused, admins, suspended, people },
    owners,
  }: Awaited<ReturnType<typeof draw>>): Promise<
    z.infer<typeof accessPreview>
  > => {
    const headings = new Map(
      (await roles()).map(({ role, heading }) => [role, heading]),
    );
    const named = (from: Grant, without: Grant) =>
      from.roles
        .filter((role) => !without.roles.includes(role))
        .map((role) => ({
          role,
          label: headings.get(role) ?? sentence(role),
        }));
    const touched = [
      ...(rule?.state === "pending" && invited !== null && rule.email !== null
        ? [
            {
              id: null,
              name: null,
              email: rule.email,
              before: none,
              after: invited,
            },
          ]
        : []),
      ...people,
    ];
    const answered = await inBatches(
      touched.slice(0, PEOPLE_MOST),
      async ({ id, name, email, before, after }) => ({
        id,
        name: ownName(name),
        email,
        roles_added: named(after, before),
        roles_removed: named(before, after),
        opens: await opensTo(id ?? "access-preview", before, after),
      }),
    );
    const later =
      rule === null || rule.email !== null || rule.state === "revoked"
        ? null
        : await opensTo("access-preview", none, rule);
    const now = new Set(gains.map(({ app }) => app));
    const atSignIn = new Set(
      [
        ...(later ?? []),
        ...answered
          .filter(({ id }) => id === null)
          .flatMap(({ opens }) => opens),
      ].flatMap(({ app, sensitive }) => (sensitive ? [app] : [])),
    );
    const could = displayNames(admins);
    const away = displayNames(suspended);
    const first = ({ opens }: (typeof answered)[number]) =>
      opens[0] === undefined ? 4 : RANK(opens[0]);
    return {
      people: answered.sort((one, other) => first(one) - first(other)),
      complete: touched.length <= PEOPLE_MOST,
      later,
      told: apps
        .filter(({ name }) => now.has(name) || atSignIn.has(name))
        .map(({ name, label, owner }) => ({
          app: name,
          app_label: label,
          owner: { name: owners.get(owner) ?? null, email: owner },
          has_account: owners.has(owner),
          now: now.has(name),
        })),
      refused: refused
        ? {
            code: "access.sensitive_self",
            message: selfMessage(could),
            ...could,
          }
        : null,
      suspended:
        suspended.length > 0
          ? { message: suspendedMessage(away), ...away }
          : null,
    };
  };
  return { draw, explain };
}
