import "./audit-events.css";
import type { components } from "../api/schema";
import { DataRow, DataTable } from "../shell/data-table";
import { readable, sentence } from "../shell/text";

type Event = components["schemas"]["AuditPage"]["events"][number];
const VIA: Readonly<Record<string, string>> = {
  browser: "Browser",
  mcp: "MCP",
  cli: "Command line",
  api: "API",
  download_link: "Download link",
  alert_check: "Alert check",
  alert_test: "Alert test",
};
const via = (event: Event) => VIA[event.via] ?? event.via;
function AuditTime({ event }: { event: Event }) {
  return (
    <time
      dateTime={event.at}
      className="whitespace-nowrap text-meta text-ink-secondary look-numbers tabular-nums"
    >
      <span>{event.at.slice(0, 10)}</span> <span>{event.at.slice(11, 19)}</span>
    </time>
  );
}
function Decision({ event }: { event: Event }) {
  return (
    <span
      title={event.reason ?? undefined}
      className={
        event.decision === "deny" ? "font-semibold text-worse" : "text-ink"
      }
    >
      {event.decision === "deny" ? "Denied" : "Allowed"}
    </span>
  );
}
const resource = (event: Event) =>
  `${event.resource_kind}: ${event.resource_id}`;
/** A resource id in words, unless it is a case-sensitive key that must stay exact. */
const resourceWords = ({ resource_kind: kind, resource_id: id }: Event) =>
  `${sentence(kind)} · ${/^[a-z0-9_.:]+$/u.test(id) ? readable(id.replace(/^[a-z_]+:/u, "")) : id}`;

const HEAD = [
  { label: "Time", className: "w-[19%]" },
  { label: "User", className: "w-[25%]" },
  "Action",
  { label: "Result", className: "w-[11%]" },
  { label: "Rows", className: "w-[8%] text-right" },
  { label: "ms", className: "w-[8%] text-right" },
] as const;
const COUNT = "look-numbers tabular-nums";

export function AuditEvents({ events }: { events: Event[] }) {
  return (
    <div className="audit-events">
      <DataTable label="Audit events" head={HEAD} fixed>
        {events.map((event) => (
          <DataRow
            key={event.id}
            className={event.decision === "deny" ? "bg-worse-soft" : undefined}
            lead={2}
            cells={[
              <AuditTime key="time" event={event} />,
              <span key="user" title={event.principal_id} className="block">
                <bdi className="block truncate text-ink">
                  {event.principal_label}
                </bdi>
                <span className="block truncate text-meta text-ink-muted">
                  {event.principal_kind === "service_account" &&
                    "Service account, "}
                  {event.principal_kind === "channel" && "Slack channel, "}
                  {via(event)}
                </span>
              </span>,
              <span key="action">
                <span
                  className="block truncate font-medium text-ink"
                  title={event.action}
                >
                  {sentence(event.action)}
                </span>
                <span
                  className="block truncate text-meta text-ink-muted"
                  title={resource(event)}
                >
                  {resourceWords(event)}
                </span>
              </span>,
              <Decision key="result" event={event} />,
              <span
                key="rows"
                className={COUNT}
                title={event.rows === null ? "Not recorded" : undefined}
              >
                {event.rows ?? "-"}
              </span>,
              <span
                key="ms"
                className={COUNT}
                title={event.duration_ms === null ? "Not recorded" : undefined}
              >
                {event.duration_ms ?? "-"}
              </span>,
            ]}
          />
        ))}
      </DataTable>
    </div>
  );
}
