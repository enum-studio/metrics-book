// Ported from Power BI Metrics Book's admin/access/audit.tsx.
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useId, useState } from "react";
import { Select } from "../shell/page";
import { EmptyState } from "../shell/states";
import {
  auditQuery,
  alertRecipientDirectoryQuery,
  type AuditUser,
  type AuditFilters,
} from "./data";
import { AuditEvents } from "./audit-events";
import { BUTTON, INPUT, Page, Result } from "./ui";

const route = getRouteApi("/shell/notree/administration/admin/audit");
export function AuditFiltersForm({
  search,
  apply,
  users,
  usersStatus,
}: {
  users: readonly AuditUser[];
  usersStatus?: "pending" | "error" | "success";
  search: AuditFilters;
  apply: (search: AuditFilters) => void;
}) {
  const [draft, setDraft] = useState(search);
  // A phone shows the events first: one button names how many filters apply and opens the form.
  const [open, setOpen] = useState(false);
  const formId = useId();
  const active = (
    ["principal", "decision", "via", "from", "to"] as const
  ).filter((key) => (search[key] ?? "") !== "").length;
  return (
    <>
      <button
        type="button"
        className={`${BUTTON} self-start sm:hidden`}
        aria-expanded={open}
        aria-controls={formId}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {active === 0 ? "Filters" : `Filters (${String(active)} on)`}
      </button>
      <form
        id={formId}
        aria-label="Filter the audit log"
        className={`panel ${open ? "grid" : "hidden"} min-w-0 items-end gap-4 sm:grid sm:grid-cols-2 xl:grid-cols-3`}
        onSubmit={(event) => {
          event.preventDefault();
          setOpen(false);
          apply({ ...draft, cursor: undefined });
        }}
      >
        <label className="flex min-w-0 flex-col gap-1.5">
          User
          <Select
            aria-label="User"
            value={draft.principal ?? ""}
            onChange={(event) => {
              setDraft({
                ...draft,
                principal: event.target.value || undefined,
              });
            }}
          >
            <option value="">All users</option>
            {draft.principal &&
              !users.some((user) => user.id === draft.principal) && (
                <option value={draft.principal} disabled>
                  Selected user ({draft.principal})
                </option>
              )}
            {users.map((user) => (
              <option key={user.id} value={user.id}>
                {user.email}
              </option>
            ))}
            {usersStatus === "pending" && (
              <option disabled>Loading users…</option>
            )}
            {usersStatus === "error" && (
              <option disabled>Could not load users</option>
            )}
          </Select>
        </label>
        <label className="flex min-w-0 flex-col gap-1.5">
          Result
          <Select
            aria-label="Result"
            value={draft.decision ?? ""}
            onChange={(event) => {
              const decision = event.target.value;
              if (
                decision !== "" &&
                decision !== "allow" &&
                decision !== "deny"
              ) {
                throw new Error("Unknown audit decision");
              }
              setDraft({
                ...draft,
                decision: decision === "" ? undefined : decision,
              });
            }}
          >
            <option value="">All results</option>
            <option value="allow">Allowed</option>
            <option value="deny">Denied</option>
          </Select>
        </label>
        <label className="flex min-w-0 flex-col gap-1.5">
          Source
          <Select
            aria-label="Source"
            value={draft.via ?? ""}
            onChange={(event) => {
              setDraft({ ...draft, via: event.target.value });
            }}
          >
            <option value="">All sources</option>
            {(
              [
                ["browser", "Browser"],
                ["mcp", "MCP"],
                ["cli", "Command line"],
                ["api", "API"],
                ["download_link", "Download link"],
                ["alert_check", "Alert check"],
                ["alert_test", "Alert test"],
              ] as const
            ).map(([via, label]) => (
              <option key={via} value={via}>
                {label}
              </option>
            ))}
          </Select>
        </label>
        {(
          [
            ["from", "From"],
            ["to", "Before"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="flex min-w-0 flex-col gap-1.5">
            {label}
            <input
              className={INPUT}
              type="date"
              value={draft[key]?.slice(0, 10) ?? ""}
              onChange={(event) => {
                setDraft({
                  ...draft,
                  [key]:
                    event.target.value === ""
                      ? undefined
                      : `${event.target.value}T00:00:00Z`,
                });
              }}
            />
          </label>
        ))}
        <div className="flex flex-wrap items-end gap-2">
          <button className={BUTTON}>Apply filters</button>
          <button
            type="button"
            className={BUTTON}
            onClick={() => {
              setDraft({});
              setOpen(false);
              apply({});
            }}
          >
            Clear
          </button>
        </div>
      </form>
    </>
  );
}

export default function Audit() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const query = useQuery(auditQuery(search));
  const users = useQuery(alertRecipientDirectoryQuery);
  const apply = (search: AuditFilters) => {
    void navigate({ search });
  };
  return (
    <Page
      title="Audit"
      note="Every request for data, newest first. All times are UTC."
    >
      <AuditFiltersForm
        key={JSON.stringify(search)}
        search={search}
        users={users.data?.people ?? []}
        usersStatus={users.status}
        apply={apply}
      />
      <Result query={query} what="audit events">
        {(data) => (
          <>
            {data.events.length === 0 ? (
              <EmptyState title="No events found">
                Nothing matches these filters. Clear them to see every event.
              </EmptyState>
            ) : (
              <AuditEvents events={data.events} />
            )}
            {(search.cursor !== undefined || data.next_cursor !== null) && (
              <nav aria-label="Audit pages" className="flex gap-2">
                <button
                  className={BUTTON}
                  disabled={search.cursor === undefined}
                  onClick={() => {
                    apply({ ...search, cursor: undefined });
                  }}
                >
                  Newest
                </button>
                <button
                  className={BUTTON}
                  disabled={data.next_cursor === null}
                  onClick={() => {
                    if (data.next_cursor !== null)
                      apply({ ...search, cursor: data.next_cursor });
                  }}
                >
                  Older
                </button>
              </nav>
            )}
          </>
        )}
      </Result>
    </Page>
  );
}
