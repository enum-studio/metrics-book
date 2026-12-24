import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { components, operations } from "../api/schema";

export type Assignment = components["schemas"]["AccessAssignment"];
export type AccessChange = components["schemas"]["AccessChange"];
export type AccessResult = Awaited<ReturnType<typeof changeAccess>>;
export type AccessTest =
  operations["access_test"]["responses"][200]["content"]["application/json"];

/** At most this many rules are read, as for people: ten pages of the api's largest. */
export const ASSIGNMENTS_READ = 2000;
/** Every access rule, invitations included, oldest first by id. */
export const assignmentsQuery = queryOptions({
  queryKey: ["access", "assignments"],
  queryFn: async () => {
    const assignments: Assignment[] = [];
    let cursor: string | undefined;
    do {
      const page = await read(
        api.GET("/api/v1/admin/access/assignments", {
          params: { query: { limit: 200, cursor } },
        }),
      );
      assignments.push(...page.assignments);
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined && assignments.length < ASSIGNMENTS_READ);
    return { assignments, complete: cursor === undefined };
  },
});

export type AccessRoles =
  operations["list_access_roles"]["responses"][200]["content"]["application/json"];
/** The project's roles and what each opens; it changes with a deploy or a grant. */
export const accessRolesQuery = queryOptions({
  queryKey: ["access", "roles"],
  queryFn: () => read(api.GET("/api/v1/admin/access/roles")),
  staleTime: 5 * 60_000,
});

export type PersonAccess =
  operations["get_person_access"]["responses"][200]["content"]["application/json"];
/** What one person can do now, as the policies decide it, and what gives it. */
export const personAccessQuery = (id: string) =>
  queryOptions({
    // Under "access", so a change of anyone's access reads it again.
    queryKey: ["access", "person", id],
    queryFn: () =>
      read(
        api.GET("/api/v1/admin/people/{id}/access", {
          params: { path: { id } },
        }),
      ),
  });

export type ActionRights =
  operations["list_action_rights"]["responses"][200]["content"]["application/json"];
export type PersonActions =
  operations["get_person_actions"]["responses"][200]["content"]["application/json"];
/** Each action of the project and what each role may do with it, in the api's words. */
export const actionRightsQuery = queryOptions({
  queryKey: ["access", "actions"],
  queryFn: () => read(api.GET("/api/v1/admin/access/actions")),
  // The api keeps a finished table for 30 seconds, so nothing is kept here on top
  // of that: the tab reads again each time it is opened. Every read counts
  // against the few a minute, so looking back at the window is not one.
  staleTime: 0,
  refetchOnWindowFocus: false,
});
/** What one person may do with each action now, and what is left of it. */
export const personActionsQuery = (id: string) =>
  queryOptions({
    queryKey: ["access", "person-actions", id],
    queryFn: () =>
      read(
        api.GET("/api/v1/admin/people/{id}/actions", {
          params: { path: { id } },
        }),
      ),
  });

export type Pauses =
  operations["list_access_pauses"]["responses"][200]["content"]["application/json"];
/** What can be paused, what is, and what people can do in each app. */
export const pausesQuery = queryOptions({
  queryKey: ["access", "pauses"],
  queryFn: () => read(api.GET("/api/v1/admin/access/pauses")),
  // How many sends wait is asked again each time the tab is opened.
  staleTime: 0,
});
export type PauseChange = {
  kind: "app" | "connection";
  name: string;
  /** Pauses with this reason, "" for none; left out, it resumes. */
  reason?: string;
};
export const changePause = ({ kind, name, reason }: PauseChange) => {
  const params = { path: { kind, name } };
  const path = "/api/v1/admin/access/pauses/{kind}/{name}";
  return read(
    reason === undefined
      ? api.DELETE(path, { params })
      : api.PUT(path, { params, body: reason === "" ? {} : { reason } }),
  );
};

export const changeAccess = (change: AccessChange) =>
  read(api.POST("/api/v1/admin/access/changes", { body: change }));

export type AccessPreview = components["schemas"]["AccessPreview"];
/** What a change would open, and who hears of it. The database takes it back. */
export const previewAccess = (change: AccessChange) =>
  read(api.POST("/api/v1/admin/access/changes/preview", { body: change }));

export const testAccess = (email: string) =>
  read(api.POST("/api/v1/admin/access-test", { body: { email } }));

/** What a rule matches, as a person reads it. */
export function matcherOf(rule: {
  email: string | null;
  domain: string | null;
  idp_group: string | null;
}) {
  if (rule.email !== null) return { kind: "Email", value: rule.email };
  if (rule.domain !== null) return { kind: "Domain", value: rule.domain };
  return { kind: "Group", value: rule.idp_group ?? "" };
}

/** An invitation past its expiry grants nothing; the database's clock decides at sign-in. */
export const expired = (rule: Assignment, now = Date.now()) =>
  rule.state === "pending" &&
  rule.expires_at !== null &&
  Date.parse(rule.expires_at) <= now;

/** A text field of a submitted form, trimmed; a missing one is empty. */
export function fieldOf(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

export type Attributes = Assignment["attributes"];

/** A number as JavaScript writes one, so what the form shows can be read back. */
const NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/iu;

/** A text as a person reads it: in quotes where it would pass for a number. */
export const shownText = (text: string) =>
  NUMBER.test(text) ? `"${text}"` : text;

/** One attribute as the form's line, on one line whatever its text holds. */
const lineOf = ([name, value]: [string, Attributes[string]]) =>
  (typeof value === "number"
    ? `${name} = ${String(value)}`
    : `${name}: ${value.join(", ")}`
  ).replace(/\s*\n\s*/gu, " ");

/**
 * Attributes as lines of "name: value, value" for a list and "name = 1000" for a
 * number, by whichever sign comes first. The database refuses a bad shape.
 *
 * A line that still reads as one of `stored` keeps its name and value as they
 * are, since a name may hold a sign and a text a comma. A changed line keeps the
 * stored name it begins with.
 */
export function attributesOf(
  typed: string,
  stored: Attributes = {},
): Attributes {
  const attributes: Attributes = {};
  const unchanged = Object.entries(stored);
  const names = Object.keys(stored).sort((a, b) => b.length - a.length);
  for (const line of typed.split("\n")) {
    const same = unchanged.findIndex(
      (each) => lineOf(each).trim() === line.trim(),
    );
    if (same >= 0) {
      for (const [name, value] of unchanged.splice(same, 1))
        attributes[name] = value;
      continue;
    }
    const known = names.find(
      (name) =>
        line.startsWith(name) && /^\s*[:=]/u.test(line.slice(name.length)),
    );
    const from = known?.length ?? 0;
    const at = line.indexOf(":", from);
    const equals = line.indexOf("=", from);
    if (equals >= 0 && (at < 0 || equals < at)) {
      const name = known ?? line.slice(0, equals).trim();
      const value = line.slice(equals + 1).trim();
      if (name === "" || !NUMBER.test(value))
        throw new Error(
          `"${line.trim()}" is not a name and a number. Write a number as refund_limit = 1000 and a list as markets: DK, SE.`,
        );
      attributes[name] = Number(value);
      continue;
    }
    const name = known ?? (at < 0 ? line : line.slice(0, at)).trim();
    if (name === "") continue;
    attributes[name] =
      at < 0
        ? []
        : line
            .slice(at + 1)
            .split(",")
            .map((value) => value.trim())
            .filter((value) => value !== "");
  }
  return attributes;
}

export const attributesText = (attributes: Attributes) =>
  Object.entries(attributes).map(lineOf).join("\n");
