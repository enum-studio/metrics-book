import { useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import {
  accountsQuery,
  auditQuery,
  connectionsQuery,
  peopleQuery,
} from "../admin/data";
import { api, read } from "../api/client";
import { settingUp, setupOf } from "../admin/ops/setup";
import { teamsQuery } from "../api/curation";
import { followsQuery } from "../catalog/metric/ownership";
import { inboxQuery } from "../inbox/data";
import resourceMetadata from "../../../../stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json";
import { ago } from "../pages/freshness";
import { localDay } from "../shell/dates";
import { notificationSettingsQuery } from "./notification-data";
import { personalAlertsQuery } from "./personal-alert-data";
import { resourcesQuery } from "./warehouse-data";

/** One line on what is true on a settings page now; `warn` when it needs action. */
type Fact = { text: string; warn?: boolean } | null;

const count = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

const CHANNEL_LABELS: Readonly<Record<string, string>> = {
  inbox: "Inbox",
  email: "Email",
  slack: "Slack",
};

const listed = (items: readonly string[]) =>
  new Intl.ListFormat("en", { type: "conjunction" }).format(items);

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function useNotifications(): Fact {
  const { data } = useQuery(notificationSettingsQuery);
  if (data === undefined) return null;
  const channels =
    data.channels.length === 0
      ? "No channels"
      : listed(data.channels.map((name) => CHANNEL_LABELS[name] ?? name));
  const digest =
    data.digest === "daily"
      ? `Daily digest at ${String(data.digest_hour).padStart(2, "0")}:00`
      : "Each notification as it comes";
  return { text: `${channels}. ${digest}.` };
}

function useAlertRules(): Fact {
  const alerts = useQuery(personalAlertsQuery);
  const inbox = useQuery(inboxQuery());
  if (alerts.data === undefined) return null;
  const rules = alerts.data.alerts;
  const paused = rules.filter(({ enabled }) => !enabled).length;
  const parts = [count(rules.length, "rule")];
  if (paused > 0) parts.push(`${String(paused)} paused`);
  const notes = inbox.data?.notifications;
  const today = localDay(new Date());
  // Fired today is counted only when the first page reaches back past today.
  if (
    notes !== undefined &&
    (inbox.data?.next_cursor === null ||
      notes.some(({ created_at }) => localDay(created_at) !== today))
  ) {
    const names = new Set(rules.map(({ name }) => name));
    // The inbox also holds question events; only an alert has a rule.
    const fired = new Set(
      notes
        .flatMap((note) => (note.kind === "alert" ? [note] : []))
        .filter(
          ({ created_at, rule }) =>
            localDay(created_at) === today && names.has(rule),
        )
        .map(({ rule }) => rule),
    ).size;
    if (rules.length > 0) parts.push(`${String(fired)} fired today`);
  }
  return { text: `${parts.join(". ")}.` };
}

function minutesLeft(at: string) {
  return Math.max(1, Math.ceil((Date.parse(at) - Date.now()) / 60_000));
}

function useOwnConnections(): Fact {
  const { data } = useQuery(connectionsQuery(true));
  if (data === undefined) return null;
  const apps =
    data.connections.length === 0
      ? "No apps connected"
      : `${count(data.connections.length, "app")} connected`;
  const grant = data.connections
    .filter(
      ({ scopes, expires_at }) =>
        (scopes.includes("access:write") || scopes.includes("limits:write")) &&
        expires_at !== null &&
        Date.parse(expires_at) > Date.now(),
    )
    .map(({ expires_at }) => expires_at ?? "")
    .sort()[0];
  if (grant === undefined) return { text: `${apps}.` };
  return {
    text: `${apps}. Write grant ends in ${count(minutesLeft(grant), "minute")}.`,
    warn: true,
  };
}

function useFollowing(): Fact {
  const { data } = useQuery(followsQuery);
  if (data === undefined) return null;
  return {
    text:
      data.metrics.length === 0
        ? "No metrics followed."
        : `${count(data.metrics.length, "metric")} followed.`,
  };
}

function usePeople(): Fact {
  const { data } = useQuery(peopleQuery);
  if (data === undefined) return null;
  const n = data.people.length;
  return {
    text: data.complete
      ? `${count(n, "person", "people")}.`
      : `More than ${n.toLocaleString("en")} people.`,
  };
}

function useTeams(): Fact {
  const { data } = useQuery(teamsQuery);
  if (data === undefined) return null;
  return {
    text: `${count(data.filter((team) => team.declared).length, "team")}.`,
  };
}

function useServiceAccounts(): Fact {
  const { data } = useQuery(accountsQuery);
  if (data === undefined) return null;
  const accounts = count(data.service_accounts.length, "account");
  // The Service accounts page marks a key from seven days before rotation.
  const due = data.service_accounts
    .flatMap(({ keys }) => keys)
    .filter(({ rotation_due_days }) => rotation_due_days <= 7).length;
  return due === 0
    ? { text: `${accounts}.` }
    : {
        text: `${accounts}. ${count(due, "key")} due for rotation.`,
        warn: true,
      };
}

function useWorkspaceApps(): Fact {
  const { data } = useQuery(connectionsQuery(false));
  if (data === undefined) return null;
  const n = data.connections.length;
  const apps = data.truncated
    ? `More than ${n.toLocaleString("en")} apps connected`
    : n === 0
      ? "No apps connected"
      : `${count(n, "app")} connected`;
  const expiring = data.service_account_credentials.filter(
    ({ expires_at }) =>
      expires_at !== null &&
      Date.parse(expires_at) > Date.now() &&
      Date.parse(expires_at) - Date.now() < WEEK_MS,
  ).length;
  return expiring === 0
    ? { text: `${apps}.` }
    : {
        text: `${apps}. ${count(expiring, "key")} expire${expiring === 1 ? "s" : ""} this week.`,
        warn: true,
      };
}

function useOps(): Fact {
  const { data } = useQuery({
    queryKey: ["ops", "doctor"],
    queryFn: () => read(api.GET("/api/v1/ops/doctor")),
  });
  if (data === undefined) return null;
  const setup = setupOf(data.items);
  const waiting = settingUp(setup) ? setup?.checks : undefined;
  const failing = data.checks.filter(
    ({ passed, field }) => !passed && !waiting?.has(field),
  ).length;
  if (failing > 0)
    return { text: `${count(failing, "check")} failing.`, warn: true };
  if (waiting) return { text: "A new version is being set up." };
  return {
    text:
      data.checks.length === 1
        ? "The health check passes."
        : `All ${String(data.checks.length)} health checks pass.`,
  };
}

function useAudit(): Fact {
  const { data } = useQuery(auditQuery({}));
  if (data === undefined) return null;
  const [latest] = data.events;
  return {
    text:
      latest === undefined
        ? "No events recorded yet."
        : `Latest event ${ago(latest.at)}.`,
  };
}

function useWarehouse(): Fact {
  const { data } = useQuery(resourcesQuery);
  if (data === undefined) return null;
  const { name } = resourceMetadata.warehouses[data.warehouse];
  const limit = data.policy.overall_daily_limit;
  if (data.unit === "none" || !data.configured || limit <= 0)
    return { text: `${name}.` };
  const percent = Math.floor((data.usage.overall * 100) / limit);
  return {
    text: `${name}. ${String(percent)}% of today's budget used.`,
    warn: percent >= data.policy.soft_percent,
  };
}

/** The fact each settings page offers; a page left out shows no line. */
export const FACTS: Readonly<Record<string, () => Fact>> = {
  "/settings/notifications": useNotifications,
  "/settings/alerts": useAlertRules,
  "/settings/connections": useOwnConnections,
  "/settings/following": useFollowing,
  "/admin/access": usePeople,
  "/admin/curation": useTeams,
  "/admin/service-accounts": useServiceAccounts,
  "/admin/connections": useWorkspaceApps,
  "/admin/audit": useAudit,
  "/admin/ops": useOps,
  "/admin/warehouse-resources": useWarehouse,
};

export function FactLine({ useFact }: { useFact: () => Fact }) {
  const fact = useFact();
  if (fact === null) return null;
  return (
    <span
      className={
        fact.warn
          ? "settings-destination-fact settings-destination-warn"
          : "settings-destination-fact"
      }
    >
      {fact.warn && (
        <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" />
      )}
      {fact.text}
    </span>
  );
}
