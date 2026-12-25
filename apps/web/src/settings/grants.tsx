// Ported from Power BI Metrics Book's access/connections.tsx.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { EmptyState, ErrorState } from "../shell/states";
import { connectionsQuery, revokeConnection } from "../admin/data";
import { ConfirmButton, Result, stamp } from "../admin/ui";
import { LEVEL_WORDS } from "./assistant-levels";
import { DataRow, DataTable } from "../shell/data-table";

export const SCOPE_LABELS: Readonly<Record<string, string>> = {
  "metrics:read": "Read metrics",
  "alerts:write": "Manage personal alerts",
  "questions:write": "Ask questions",
  "apps:use": "Use apps",
  "access:write": "Manage access",
  "secrets:read": "Read secret names",
  "limits:write": "Change AI spending limits",
  "ops:write": "Run operational jobs",
  profile: "See your name",
  offline_access: "Stay connected",
};

/** Everybody's connections, for whoever manages access. A person's own are in assistants.tsx. */
export function Grants({ search = "" }: { search?: string }) {
  const client = useQueryClient();
  const query = useQuery(connectionsQuery(false));
  const revoke = useMutation({
    mutationFn: (id: string) => revokeConnection(false, id),
    onSuccess: () => client.invalidateQueries({ queryKey: ["connections"] }),
  });
  return (
    <>
      <Result query={query} what="connected apps">
        {(data) => {
          const words = search.trim().toLowerCase().split(/\s+/u);
          const grants = data.connections.filter((grant) => {
            const text =
              `${grant.client.name ?? grant.client.id} ${grant.person.email}`.toLowerCase();
            return words.every((word) => text.includes(word));
          });
          return (
            <>
              {data.connections.length === 0 ? (
                <EmptyState title="No connected apps yet">
                  Connect an AI assistant with the MCP URL, or sign in from the
                  command line with mb login.
                </EmptyState>
              ) : grants.length === 0 ? (
                <EmptyState title="No matching apps">
                  Try another app or person.
                </EmptyState>
              ) : (
                <DataTable
                  label="Connected apps"
                  head={[
                    "Person",
                    "App",
                    "Permissions",
                    "Connected",
                    "Expires",
                    "Last used",
                    "",
                  ]}
                >
                  {grants.map((grant) => {
                    const name = grant.client.name ?? grant.client.id;
                    return (
                      <DataRow
                        key={grant.id}
                        cells={[
                          grant.person.email,
                          <span key="app">
                            <bdi className="font-medium text-ink [overflow-wrap:anywhere]">
                              {name.slice(0, 64)}
                            </bdi>
                            <span className="block text-meta text-ink-muted">
                              {grant.kind === "cli" ? "Command line" : "MCP"}
                            </span>
                          </span>,
                          <span key="permissions">
                            {grant.scopes
                              .map((scope) => SCOPE_LABELS[scope] ?? scope)
                              .join(", ")}
                            {grant.apps?.map(({ name: app, label, level }) => (
                              <span
                                key={app}
                                className="block text-meta text-ink-muted"
                              >
                                {label}: {LEVEL_WORDS[level]}
                              </span>
                            ))}
                          </span>,
                          stamp(grant.created_at),
                          grant.expires_at === null
                            ? "Unknown"
                            : stamp(grant.expires_at),
                          stamp(grant.last_used_at),
                        ]}
                        actions={
                          <ConfirmButton
                            label="Disconnect"
                            name={`Disconnect ${name.slice(0, 64)}`}
                            question={`Disconnect ${name.slice(0, 64)} for ${grant.person.email}? It loses access right away and must connect again.${grant.kind === "cli" ? " Every command line sign-in approved in the same browser session ends with it." : ""}`}
                            confirm="Disconnect"
                            disabled={revoke.isPending}
                            onConfirm={() => {
                              revoke.mutate(grant.id);
                            }}
                          />
                        }
                      />
                    );
                  })}
                </DataTable>
              )}
              {data.truncated && (
                <p role="status" className="text-ink-muted">
                  Not all connected apps are listed here. Run mb connections
                  list to see them all.
                </p>
              )}
            </>
          );
        }}
      </Result>
      {revoke.isError && <ErrorState error={revoke.error} />}
    </>
  );
}
