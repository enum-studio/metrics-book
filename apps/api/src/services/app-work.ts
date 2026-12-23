import type { Pool } from "pg";
import type { Authorizer } from "../access/authorize.js";
import type { ProjectApp } from "../access/page-catalog.js";
import { nameFor, type Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { HoldersOf } from "./app-holders.js";
import type {
  AppPeopleAnswer,
  AppWorkAnswer,
  AppWorkInput,
  MyWorkAnswer,
} from "./app-work-shapes.js";
import {
  attributesFor,
  holdsAccount,
  openApps,
  ownBrowserSession,
  servesApp,
} from "./apps.js";
import { invalidName, sha256 } from "./audit-name.js";
import { auditedRead } from "./audited-read.js";
import { count, unrecorded } from "./counted.js";
import { constraintOf } from "./pins.js";
import {
  APP_OPEN_WORK_LIMIT,
  APP_PEOPLE_RATE_LIMIT,
  APP_WORK_LIMIT,
  createRateLimiter,
  type RateLimiter,
} from "./rate-limit.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";

/*
 * What waits for people in the project's apps, and who an app can give it to
 * (docs/specs/2026-12-23-apps-and-their-contracts.md, D9 and D10). The app's
 * own service account sets and ends a piece and reads the people. Who a piece
 * waits for is worked out when a person looks, so one who joins sees what waits
 * and one who left does not.
 */

/** What a person without a name of their own is called to an app. */
export const UNNAMED = "Unnamed person";
/** The most pieces a person's list answers; the counts have no limit. */
export const MY_WORK_MAX = 200;
/** Longer than any address an app needs (apps/web/src/apps/address.ts). */
const MAX_ADDRESS = 2048;

/** The limiter of sets and ends; `perMinute` is MB_APP_WORK_PER_MINUTE. */
export const appWorkLimiter = (
  pool: Pool,
  perMinute: number = APP_WORK_LIMIT.default,
) => createRateLimiter(pool, { limit: perMinute, windowSeconds: 60 });
export const appPeopleLimiter = (pool: Pool) =>
  createRateLimiter(pool, APP_PEOPLE_RATE_LIMIT);

/** Whether a key in a path could step out of it, however often it is decoded. */
function movesPath(key: string): boolean {
  for (let read = key; ;) {
    if (
      /\\|\/\/|^\/|\/$|\p{Cc}/u.test(read) ||
      read.split("/").some((segment) => segment === "." || segment === "..")
    )
      return true;
    const next = read.replace(/%([0-7][0-9a-f])/giu, (_, code: string) =>
      String.fromCharCode(parseInt(code, 16)),
    );
    if (next === read) return false;
    read = next;
  }
}

/** All that is not a letter, a digit, `-`, `.`, `_` or `~`, percent-encoded. */
const encoded = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Our own address of a path inside an app, as the web app writes it. */
const shellAddress = (app: string, path: string) =>
  `/apps/${app}${path.replace(/^\/(?=\?|$)/u, "")}`;

/**
 * Our address of an entry of the app's `opens`, with the key in its path. Null
 * where the web app would not open it: no such entry, no key for a path that
 * needs one, or a key that could leave the path.
 */
export function openAddress(
  app: ProjectApp,
  name: string,
  key: string | null | undefined,
): string | null {
  const opens = app.opens ?? {};
  const path = Object.hasOwn(opens, name) ? opens[name]?.path : undefined;
  if (path === undefined) return null;
  if (!path.includes("{key}")) return shellAddress(app.name, path);
  if (key === undefined || key === null) return null;
  if (path.split("?")[0]?.includes("{key}") && movesPath(key)) return null;
  const filled = path.split("{key}").join(encoded(key));
  return filled.length > MAX_ADDRESS ? null : shellAddress(app.name, filled);
}

const invalid = (
  field: string,
  message: string,
  rule: string,
  suggestion: string,
) =>
  new ServiceError(400, "invalid_body", message, undefined, {
    field,
    rule,
    suggestion,
  });

const oneOf = (names: readonly string[], under: string) =>
  names.length === 0
    ? `List it under ${under} in apps/<name>.yml first.`
    : `Use one of: ${names.join(", ")}.`;

/** Refuses what names something the app's file does not have. */
function checkNames(app: ProjectApp, work: string, input: AppWorkInput) {
  const known = (
    field: string,
    name: string,
    entries: object | readonly string[],
    under: string,
  ) => {
    const names = Array.isArray(entries)
      ? (entries as string[])
      : Object.keys(entries);
    if (!names.includes(name))
      throw invalid(
        field,
        `The app's file has no such name under ${under}.`,
        `A name under ${under} in the app's file.`,
        oneOf(names, under),
      );
  };
  known("work", work, app.work ?? {}, "work");
  known("open.name", input.open.name, app.opens ?? {}, "opens");
  if ("permission" in input.for) {
    known(
      "for.permission",
      input.for.permission,
      app.permissions,
      "permissions",
    );
    for (const name of Object.keys(input.for.where ?? {}))
      known("for.where", name, app.attributes ?? [], "attributes");
  }
  if (openAddress(app, input.open.name, input.open.key) === null)
    throw invalid(
      "open.key",
      "That key does not make an address of the app.",
      "The entry's path holds {key}, and the key stays inside that path.",
      "Send the key the entry's path needs, without a leading or trailing slash, a backslash or a . or .. segment.",
    );
}

/** What an app reads back for each check of app_work that refused its piece. */
const refusedBy = (constraint: string, most: number): ServiceError | null => {
  switch (constraint) {
    case "app_work_open_limit":
      return new ServiceError(
        409,
        "app_work_limit",
        `This app has ${String(most)} open pieces of work, the most it may have.`,
        undefined,
        {
          field: "key",
          rule: "An app's open pieces of work stay within MB_APP_OPEN_WORK.",
          suggestion:
            "End what no longer waits with DELETE on its address, then set this one again.",
        },
      );
    case "app_work_names_check":
      return invalid(
        "work",
        "A name is too long.",
        "The names of an app, its work and what it opens hold at most 63 characters each.",
        "Shorten the name in apps/<name>.yml.",
      );
    case "app_work_where_check":
      return invalid(
        "for.where",
        "There are too many values in where.",
        "All names and values of where hold at most 64 KiB.",
        "Send fewer values, or use a permission that fewer people hold.",
      );
    case "app_work_key_check":
    case "app_work_title_check":
    case "app_work_open_key_check":
    case "app_work_due_check":
    case "app_work_people_check":
    case "unstorable":
      return invalid(
        "body",
        "A text of this piece cannot be kept.",
        "A key holds 1 to 200 characters and a title 1 to 140, with no control characters.",
        "Send plain text of one line.",
      );
    default:
      return null;
  }
};

export type AppWorkDeps = {
  /** At this deployment's origins (access/app-origins.ts). */
  apps: readonly ProjectApp[];
  authorizer: Authorizer;
  /** Backed by the deadlined audit_writer pool. */
  audit: AuditLog;
  pool: Pick<Pool, "query">;
  /** Who holds what in an app (app-holders.ts). */
  holders: HoldersOf;
  /** Counts one account's sets and ends, refused ones too (appWorkLimiter). */
  limiter: Pick<RateLimiter, "take">;
  /** Counts one account's reads of the people (appPeopleLimiter). */
  peopleLimiter: Pick<RateLimiter, "take">;
  /** MB_APP_OPEN_WORK: the open pieces one app may have. */
  most?: number;
};

type Call = {
  caller: Principal;
  requestId: string;
  name: string;
  audited: "set_app_work" | "end_app_work" | "list_app_people";
  detail: Record<string, string>;
};

export function createAppWork({
  apps,
  authorizer,
  audit,
  pool,
  holders,
  limiter,
  peopleLimiter,
  most = APP_OPEN_WORK_LIMIT.default,
}: AppWorkDeps) {
  const byName = new Map(apps.map((app) => [app.name, app]));
  const workName = (app: string, work: string) =>
    Object.hasOwn(byName.get(app)?.work ?? {}, work) ? work : invalidName(work);

  /**
   * Runs a call of the app's own service account, and of nobody else: another
   * account and an app that does not exist answer alike. It is recorded before
   * the work and with its outcome, so nothing unrecorded is done or answered.
   */
  async function asAccount<T>(
    { caller, requestId, name, audited, detail }: Call,
    work: (
      app: ProjectApp,
      decided: () => Promise<void>,
    ) => Promise<{ answer: T; rows?: number }>,
  ): Promise<T> {
    let allowed = false;
    const record = (status: string, rows?: number) =>
      audit.record({
        principal: caller,
        requestId,
        action: audited,
        // A name the project does not declare could be anything (audit-name.ts).
        resource: {
          kind: "app",
          id: byName.has(name) ? name : invalidName(name),
        },
        decision: allowed ? "allow" : "deny",
        status,
        ...(rows !== undefined && { rows }),
        reason: JSON.stringify(detail),
      });
    try {
      const people = audited === "list_app_people";
      // Before the app is looked at, so a refused call is counted too.
      await count(
        people ? peopleLimiter : limiter,
        caller,
        `${people ? "app_people" : "app_work"}:${caller.id}`,
        people
          ? "Too many reads of an app's people this minute."
          : "Too much work set or ended this minute.",
      );
      if (!holdsAccount(caller))
        throw new ServiceError(
          403,
          "forbidden",
          "Only an app's own service account sets work and reads the app's people.",
          undefined,
          {
            field: "request",
            suggestion:
              "Use the credential of the account apps/<name>.yml names.",
          },
        );
      const app = byName.get(name);
      if (
        app === undefined ||
        !(await servesApp(
          authorizer,
          caller,
          app,
          people ? "list_people" : "set_work",
        ))
      )
        throw notFound("app_not_found");
      const { answer, rows } = await work(app, async () => {
        allowed = true;
        await record("decided");
      });
      await record("ok", rows);
      return answer;
    } catch (cause) {
      const refused =
        cause instanceof ServiceError ? cause : unavailable(cause);
      if (!unrecorded.has(refused)) await record(refused.code);
      throw refused;
    }
  }

  return {
    /** Sets a piece by the app's own key; an open one is updated. */
    set: (
      caller: Principal,
      requestId: string,
      name: string,
      work: string,
      key: string,
      input: AppWorkInput,
    ): Promise<AppWorkAnswer> =>
      asAccount(
        {
          caller,
          requestId,
          name,
          audited: "set_app_work",
          // The key is the app's own text, so the log keeps its digest.
          detail: { work: workName(name, work), key: sha256(key) },
        },
        async (app, decided) => {
          checkNames(app, work, input);
          await decided();
          const { for: whom } = input;
          await pool
            .query(
              "select id from app_work_set($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
              [
                app.name,
                work,
                key,
                "people" in whom ? [...new Set(whom.people)] : null,
                "permission" in whom ? whom.permission : null,
                JSON.stringify(("permission" in whom && whom.where) || {}),
                input.title,
                input.open.name,
                input.open.key ?? null,
                input.due ?? null,
                most,
              ],
            )
            .catch((cause: unknown) => {
              throw refusedBy(constraintOf(cause), most) ?? cause;
            });
          return { answer: { app: app.name, work, key, waiting: true } };
        },
      ),

    /**
     * Ends a piece. One that is not open answers the same. The work need not be
     * in the app's file any more, so an app can end what an earlier one set.
     */
    end: (
      caller: Principal,
      requestId: string,
      name: string,
      work: string,
      key: string,
    ): Promise<AppWorkAnswer> =>
      asAccount(
        {
          caller,
          requestId,
          name,
          audited: "end_app_work",
          detail: { work: workName(name, work), key: sha256(key) },
        },
        async (app, decided) => {
          await decided();
          await pool.query("select app_work_end($1,$2,$3)", [
            app.name,
            work,
            key,
          ]);
          return { answer: { app: app.name, work, key, waiting: false } };
        },
      ),

    /** Who holds a permission of the app: id, name and what they hold, never an address. */
    people: (
      caller: Principal,
      requestId: string,
      name: string,
      permission: string,
    ): Promise<AppPeopleAnswer> =>
      asAccount(
        {
          caller,
          requestId,
          name,
          audited: "list_app_people",
          detail: {
            permission: Object.hasOwn(
              byName.get(name)?.permissions ?? {},
              permission,
            )
              ? permission
              : invalidName(permission),
          },
        },
        async (app, decided) => {
          const names = Object.keys(app.permissions);
          if (!names.includes(permission))
            throw invalid(
              "permission",
              "The app's file has no such permission.",
              "A name under permissions in the app's file.",
              oneOf(names, "permissions"),
            );
          await decided();
          const found = await holders(app);
          const people = found.holders
            .filter(({ held }) => held.includes(permission))
            .map(({ principal, name: own, held }) => ({
              id: principal.id,
              // A sign-in without a name stores the address as one (nameFor).
              name: nameFor(caller, own?.trim()) ?? UNNAMED,
              permissions: [...held],
            }))
            .sort((one, other) =>
              one.name === other.name
                ? one.id < other.id
                  ? -1
                  : 1
                : one.name < other.name
                  ? -1
                  : 1,
            );
          return {
            answer: { people, complete: found.complete },
            rows: people.length,
          };
        },
      ),

    /**
     * What waits for the person at this browser. A piece is theirs, title and
     * count alike, when it is for them, they hold the permission of what it
     * opens and the permission of the screen its work stands on.
     */
    async mine(principal: Principal, requestId: string): Promise<MyWorkAnswer> {
      if (!ownBrowserSession(principal))
        throw new ServiceError(
          403,
          "forbidden",
          "Only a person's own signed-in browser session reads what waits for them.",
        );
      return auditedRead(
        audit,
        "app_work",
        principal,
        principal.id,
        async () => {
          const opened = await openApps(authorizer, principal, apps);
          const shown = opened.map(({ app, held }) => ({
            app: app.name,
            permissions: held,
            works: Object.entries(app.work ?? {}).flatMap(([work, entry]) => {
              const screen = app.screens[entry.screen];
              return screen !== undefined && held.includes(screen.permission)
                ? [work]
                : [];
            }),
            opens: Object.entries(app.opens ?? {}).flatMap(([name, entry]) =>
              held.includes(entry.permission) ? [name] : [],
            ),
            attributes: attributesFor(app, principal),
          }));
          const { rows } = await pool.query<{
            items: {
              app: string;
              work: string;
              title: string;
              open_name: string;
              open_key: string | null;
              due: string | null;
            }[];
            counts: { app: string; work: string; count: number }[];
          }>(
            `with mine as materialized (select * from app_work_waiting($1,$2))
             select (select coalesce(jsonb_agg(to_jsonb(i) order by i.due nulls last, i.created_at, i.id), '[]')
                 from (select * from mine order by due nulls last, created_at, id limit $3) i) as items,
               (select coalesce(jsonb_agg(to_jsonb(c) order by c.app, c.work), '[]')
                 from (select app, work, count(*) as count from mine group by app, work) c) as counts`,
            [principal.id, JSON.stringify(shown), MY_WORK_MAX],
          );
          const [found] = rows;
          if (found === undefined) throw unavailable();
          const entryOf = (name: string, work: string) => {
            const app = byName.get(name);
            const entry = app?.work?.[work];
            const screen =
              entry === undefined ? undefined : app?.screens[entry.screen];
            // Only what `shown` names comes back.
            if (app === undefined || entry === undefined || !screen)
              throw unavailable();
            return { app, entry, screen };
          };
          const items = found.items.map((item) => {
            const { app, entry, screen } = entryOf(item.app, item.work);
            return {
              app: app.name,
              app_label: app.label,
              work: item.work,
              label: entry.label,
              screen: entry.screen,
              title: item.title,
              due: item.due,
              open: { name: item.open_name, key: item.open_key },
              // The file may have changed since: then its screen opens.
              link:
                openAddress(app, item.open_name, item.open_key) ??
                shellAddress(app.name, screen.path),
            };
          });
          const counts: MyWorkAnswer["counts"] = [];
          for (const each of found.counts) {
            const { screen } = entryOf(each.app, each.work).entry;
            const same = counts.find(
              (count) => count.app === each.app && count.screen === screen,
            );
            if (same === undefined)
              counts.push({ app: each.app, screen, count: each.count });
            else same.count += each.count;
          }
          return { answer: { items, counts }, rows: items.length };
        },
        requestId,
      );
    },
  };
}
export type AppWork = ReturnType<typeof createAppWork>;
