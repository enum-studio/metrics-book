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

export const changeAccess = (change: AccessChange) =>
  read(api.POST("/api/v1/admin/access/changes", { body: change }));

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

/**
 * Attributes as lines of "name: value, value" for a list and "name = 1000" for a
 * number, by whichever sign comes first. The database refuses a bad shape.
 */
export function attributesOf(typed: string): Attributes {
  const attributes: Attributes = {};
  for (const line of typed.split("\n")) {
    const at = line.indexOf(":");
    const equals = line.indexOf("=");
    if (equals >= 0 && (at < 0 || equals < at)) {
      const name = line.slice(0, equals).trim();
      const value = line.slice(equals + 1).trim();
      if (name === "" || !NUMBER.test(value))
        throw new Error(
          `"${line.trim()}" is not a name and a number. Write a number as refund_limit = 1000 and a list as markets: DK, SE.`,
        );
      attributes[name] = Number(value);
      continue;
    }
    const name = (at < 0 ? line : line.slice(0, at)).trim();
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
  Object.entries(attributes)
    .map(([name, value]) =>
      typeof value === "number"
        ? `${name} = ${String(value)}`
        : `${name}: ${value.join(", ")}`,
    )
    .join("\n");
