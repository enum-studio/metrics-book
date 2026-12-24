import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { operations } from "../api/schema";
export type Person =
  operations["list_people"]["responses"][200]["content"]["application/json"]["people"][number];
/** Everyone, page by page: the search runs over the whole list, in the browser. */
/** At most this many people are read for the search: ten pages of the api's largest. */
export const PEOPLE_READ = 2000;
export const peopleQuery = queryOptions({
  queryKey: ["people"],
  // `actions` and `pausable` are how many the project has, which every page says
  // to who may read access.
  queryFn: async (): Promise<{
    people: Person[];
    complete: boolean;
    actions?: number;
    pausable?: number;
  }> => {
    const people: Person[] = [];
    let cursor: string | undefined;
    let actions: number | undefined;
    let pausable: number | undefined;
    do {
      const page = await read(
        api.GET("/api/v1/admin/people", {
          params: { query: { limit: 200, cursor } },
        }),
      );
      people.push(...page.people);
      actions = page.actions;
      pausable = page.pausable;
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined && people.length < PEOPLE_READ);
    return {
      people,
      complete: cursor === undefined,
      ...(actions !== undefined && { actions }),
      ...(pausable !== undefined && { pausable }),
    };
  },
});
export type AuditUser = { id: string; email: string };
export const alertRecipientDirectoryQuery = queryOptions({
  queryKey: ["alert-recipient-directory"],
  queryFn: async () => {
    const people: AuditUser[] = [];
    let cursor: string | undefined;
    let roles: string[];
    do {
      const page = await read(
        api.GET("/api/v1/me/alert-recipients", {
          params: { query: { cursor } },
        }),
      );
      // An admin is told the addresses; anyone else who reads the audit log, the names.
      people.push(
        ...page.people.map(({ id, email, name }) => ({
          id,
          email: email ?? name ?? id,
        })),
      );
      roles = page.roles;
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    people.sort((a, b) => a.email.localeCompare(b.email));
    return { people, roles };
  },
});
export const accountsQuery = queryOptions({
  queryKey: ["service-accounts"],
  queryFn: () => read(api.GET("/api/v1/admin/service-accounts")),
});
export const connectionsQuery = (own: boolean) =>
  queryOptions({
    queryKey: ["connections", own ? "own" : "all"],
    queryFn: () =>
      read(
        api.GET(own ? "/api/v1/me/connections" : "/api/v1/admin/connections"),
      ),
  });
export type Connection = Awaited<
  ReturnType<NonNullable<ReturnType<typeof connectionsQuery>["queryFn"]>>
>["connections"][number];
/** What one of the person's own assistants may do in one app, from its next call. */
export const chooseAssistantApp = (
  id: string,
  app: string,
  level: "off" | "look" | "ask",
) =>
  read(
    api.PUT("/api/v1/me/connections/{id}/apps/{app}", {
      params: { path: { id, app } },
      body: { level },
    }),
  );
export type AuditFilters = NonNullable<
  operations["read_audit"]["parameters"]["query"]
>;
export const auditQuery = (filters: AuditFilters) =>
  queryOptions({
    queryKey: ["audit", filters],
    queryFn: () =>
      read(
        api.GET("/api/v1/admin/audit", {
          params: { query: { limit: 20, ...filters } },
        }),
      ),
  });
export const revokeConnection = (own: boolean, id: string) =>
  read(
    api.DELETE(
      own ? "/api/v1/me/connections/{id}" : "/api/v1/admin/connections/{id}",
      { params: { path: { id } } },
    ),
  );
export async function revokeKey(account: string, kind: string, id: string) {
  return kind === "key_pair"
    ? read(
        api.DELETE("/api/v1/admin/service-accounts/{name}/keys/{kid}", {
          params: { path: { name: account, kid: id } },
        }),
      )
    : read(
        api.DELETE("/api/v1/admin/service-accounts/{name}/api-keys/{id}", {
          params: { path: { name: account, id } },
        }),
      );
}
