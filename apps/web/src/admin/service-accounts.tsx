// Ported from Power BI Metrics Book's admin/access/keys.tsx.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CopyValue } from "../shell/page";
import { EmptyState, ErrorState } from "../shell/states";
import { sentence } from "../shell/text";
import { accountsQuery, revokeKey } from "./data";
import { ConfirmButton, Page, Result, stamp } from "./ui";
import { DataRow, DataTable } from "../shell/data-table";

export function ServiceAccountDetails({
  owner,
  roles,
  keyAge,
}: {
  owner: string;
  roles: readonly string[];
  keyAge: number;
}) {
  return (
    <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-3">
      <div className="min-w-0">
        <dt className="text-meta text-ink-muted">Owner</dt>
        <dd className="[overflow-wrap:anywhere]">{owner}</dd>
      </div>
      <div>
        <dt className="text-meta text-ink-muted">Roles</dt>
        <dd>{roles.map(sentence).join(", ")}</dd>
      </div>
      <div>
        <dt className="text-meta text-ink-muted">Key rotation</dt>
        <dd>Every {keyAge} days</dd>
      </div>
    </dl>
  );
}

export default function ServiceAccounts() {
  const client = useQueryClient();
  const query = useQuery(accountsQuery);
  const revoke = useMutation({
    mutationFn: ({
      account,
      kind,
      id,
    }: {
      account: string;
      kind: string;
      id: string;
    }) => revokeKey(account, kind, id),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: accountsQuery.queryKey }),
        client.invalidateQueries({ queryKey: ["connections"] }),
      ]);
    },
  });
  return (
    <Page
      title="Service accounts"
      note={
        <>
          To add an account or change its roles, edit{" "}
          <code>access/service_accounts.yml</code> through a pull request.
          Private keys stay on the machine that uses them. All times are UTC.
        </>
      }
    >
      <Result query={query} what="service accounts">
        {(data) =>
          data.service_accounts.length === 0 ? (
            <EmptyState title="No service accounts yet">
              Add an account to access/service_accounts.yml through a pull
              request.
            </EmptyState>
          ) : (
            data.service_accounts.map((account) => (
              <section
                key={account.name}
                className="panel flex min-w-0 flex-col gap-3"
                aria-label={sentence(account.name)}
              >
                <div>
                  <h2 className="section-title" title={account.name}>
                    {sentence(account.name)}
                  </h2>
                </div>
                <ServiceAccountDetails
                  owner={account.owner}
                  roles={account.roles}
                  keyAge={account.max_key_age_days}
                />
                {account.keys.length === 0 ? (
                  <p className="text-ink-muted">
                    No keys yet. This account cannot sign in until it has one.
                  </p>
                ) : (
                  <DataTable
                    label={`Keys of ${sentence(account.name)}`}
                    head={["Fingerprint", "Age", "Rotation", "Last used", ""]}
                  >
                    {account.keys.map((key) => (
                      <DataRow
                        key={`${key.kind}:${key.id}`}
                        cells={[
                          <span key="fingerprint">
                            <span className="font-mono break-all">
                              {key.fingerprint}
                            </span>
                            <span className="block text-meta text-ink-muted">
                              {key.kind === "key_pair" ? "Key pair" : "API key"}
                            </span>
                          </span>,
                          `${String(key.age_days)} of ${String(account.max_key_age_days)} days`,
                          key.rotation_due_days > 7 ? (
                            `Due in ${String(key.rotation_due_days)} days`
                          ) : (
                            <span
                              key="rotation"
                              className="font-medium text-worse"
                            >
                              {key.rotation_due_days < 0
                                ? `Rotation overdue by ${String(-key.rotation_due_days)} day${key.rotation_due_days === -1 ? "" : "s"}`
                                : key.rotation_due_days === 0
                                  ? "Rotate today"
                                  : `Rotate within ${String(key.rotation_due_days)} days`}
                            </span>
                          ),
                          stamp(key.last_used_at),
                        ]}
                        actions={
                          <ConfirmButton
                            label="Revoke"
                            name={`Revoke ${key.fingerprint}`}
                            question="Revoke this key now? Whatever uses it loses access immediately."
                            confirm="Revoke key"
                            disabled={revoke.isPending}
                            onConfirm={() => {
                              revoke.mutate({
                                account: account.name,
                                kind: key.kind,
                                id: key.id,
                              });
                            }}
                          />
                        }
                      />
                    ))}
                  </DataTable>
                )}
                <CopyValue
                  label={`Create a key for ${sentence(account.name)}`}
                  value={`mb sa keygen ${account.name} --url ${location.origin}`}
                />
              </section>
            ))
          )
        }
      </Result>
      {revoke.isError && <ErrorState error={revoke.error} />}
    </Page>
  );
}
