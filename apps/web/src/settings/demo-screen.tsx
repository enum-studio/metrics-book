import { getRouteApi, Link } from "@tanstack/react-router";
import { lazy, Suspense, type ReactNode } from "react";
import { AuditEvents } from "../admin/audit-events";
import { AuditFiltersForm } from "../admin/audit";
import { ServiceAccountDetails } from "../admin/service-accounts";
import { AdminSearch, Page } from "../admin/ui";
import type { components } from "../api/schema";
import { DataRow, DataTable } from "../shell/data-table";
import { EmptyState, Loading } from "../shell/states";
import { DEMO_ADMIN } from "./admin-preview";
import { DemoWarehouseResources } from "./warehouse-resources";
import { DemoAlertRules } from "./alert-rules";
import {
  DEMO_ALERT_RULES,
  DEMO_PERSONAL_ALERT,
  QUESTION_EVENTS,
} from "./notification-data";
import { ConnectApp } from "./connect-guide";
import { SignOutAll } from "./connections";
import { BrowseMetrics, FollowingList } from "./following";
import { AlertSetupLink, NotificationForm } from "./notifications";

const DemoOperations = lazy(() => import("./demo-operations"));

const PEOPLE_ROWS = [
  [
    DEMO_ADMIN.email,
    "Workspace admin",
    "Email access rule",
    "26 Nov 2026, 09:00",
    "Active",
  ],
  [
    "maya.chen@example.com",
    "Finance",
    "Finance group",
    "26 Nov 2026, 09:12",
    "Active",
  ],
  [
    "sam.rivera@example.com",
    "Marketing",
    "Marketing group",
    "25 Nov 2026, 14:30",
    "Active",
  ],
] as const;

const TEAM_HOMES = [
  {
    team: "finance",
    label: "Finance",
    heading: "Finance overview",
    items: [
      { label: "Profit", page: "management/profit" },
      {
        label: "Gross margin rate",
        dataset: "ecommerce_profit",
        metric: "gross_margin_rate",
      },
      {
        label: "Total net sales",
        dataset: "ecommerce_sales",
        metric: "total_net_sales_excl_vat",
      },
    ],
  },
  {
    team: "marketing",
    label: "Marketing",
    heading: "Marketing overview",
    items: [
      { label: "Customer acquisition", page: "management/acquisition" },
      { label: "Customer retention", page: "management/retention" },
    ],
  },
] as const;

const APP_ROWS = [
  [
    DEMO_ADMIN.email,
    "Metrics Book CLI",
    "Metrics read",
    "24 Nov 2026",
    "24 Dec 2026",
    "26 Nov 2026",
  ],
  [
    "maya.chen@example.com",
    "Claude",
    "Metrics read",
    "20 Nov 2026",
    "20 Dec 2026",
    "25 Nov 2026",
  ],
] as const;

const EVENT: components["schemas"]["AuditPage"]["events"][number] = {
  id: "1",
  at: "2026-11-26T09:18:00Z",
  principal_id: DEMO_ADMIN.email,
  principal_label: DEMO_ADMIN.email,
  principal_kind: "person",
  action: "query",
  resource_kind: "dataset",
  resource_id: "ecommerce_profit",
  via: "browser",
  decision: "allow",
  reason: null,
  rows: 12,
  duration_ms: 146,
  actor_person_id: null,
  actor_session_id: null,
  after: null,
  before: null,
  bytes: null,
  client_id: null,
  dataset: "ecommerce_profit",
  error: null,
  impersonation_id: null,
  metrics: null,
  preview_actor_id: null,
  prefetch_id: null,
  request_id: "4a606038-582b-4674-a8ea-529555a956ab",
  session_id: null,
  status: "passed",
};

const AUDIT_EVENTS = [
  EVENT,
  {
    ...EVENT,
    id: "2",
    at: "2026-11-26T09:12:00Z",
    principal_id: "maya.chen@example.com",
    principal_label: "maya.chen@example.com",
    via: "mcp",
  },
  {
    ...EVENT,
    id: "3",
    at: "2026-11-25T14:30:00Z",
    principal_id: "sam.rivera@example.com",
    principal_label: "sam.rivera@example.com",
    decision: "deny",
    reason: "Dataset access required",
    rows: null,
    duration_ms: null,
    status: "refused",
  },
] satisfies (typeof EVENT)[];

function Table({
  label,
  head,
  rows,
}: {
  label: string;
  head: string[];
  rows: readonly (readonly string[])[];
}) {
  return (
    <DataTable label={label} head={head}>
      {rows.map((row) => (
        <DataRow key={row[0]} cells={row} />
      ))}
    </DataTable>
  );
}

function Section({
  title,
  children,
  panel = false,
}: {
  title: string;
  children: ReactNode;
  panel?: boolean;
}) {
  return (
    <section
      className={`flex min-w-0 flex-col gap-3 ${panel ? "panel" : ""}`}
      aria-label={title}
    >
      <h2 className="section-title">{title}</h2>
      {children}
    </section>
  );
}

function People() {
  const route = getRouteApi("/shell/notree/administration/admin/people");
  const { q } = route.useSearch();
  const navigate = route.useNavigate();
  const words = (q ?? "").trim().toLowerCase().split(/\s+/u);
  const people = PEOPLE_ROWS.filter(([email, role]) =>
    words.every((word) => `${email} ${role}`.toLowerCase().includes(word)),
  );
  return (
    <>
      <Section title="Members">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <AdminSearch
            label="Search people"
            placeholder="Search by email address or role"
            value={q ?? ""}
            onChange={(value) => {
              void navigate({
                search: { q: value || undefined },
                replace: true,
              });
            }}
          />
          <p className="text-meta text-ink-secondary" role="status">
            {people.length} of {PEOPLE_ROWS.length} shown
          </p>
        </div>
        {people.length > 0 ? (
          <Table
            label="People"
            head={[
              "Email",
              "Roles",
              "Given by",
              "Last sign-in (UTC)",
              "Status",
            ]}
            rows={people}
          />
        ) : (
          <EmptyState title="Nobody matches this search">
            Try another email address or role.
          </EmptyState>
        )}
      </Section>
      <Section title="Invitations">
        <Table
          label="Invitations"
          head={["Email", "Roles", "Provider", "Status"]}
          rows={[["jordan.lee@example.com", "Marketing", "Google", "Pending"]]}
        />
      </Section>
      <Section title="Access rules">
        <Table
          label="Access rules"
          head={["Rule", "Provider", "Roles", "Status"]}
          rows={[
            [DEMO_ADMIN.email, "Google", "Workspace admin", "Active"],
            ["Finance group", "Google", "Finance", "Active"],
            ["Marketing group", "Google", "Marketing", "Active"],
          ]}
        />
      </Section>
    </>
  );
}

function TeamHomes() {
  const { team } = getRouteApi(
    "/shell/notree/administration/admin/curation",
  ).useSearch();
  const selected =
    TEAM_HOMES.find((home) => home.team === team) ?? TEAM_HOMES[0];
  return (
    <>
      <nav className="mb-segmented self-start" aria-label="Team preview">
        {TEAM_HOMES.map((home) => (
          <Link
            key={home.team}
            to="/admin/curation"
            search={{ team: home.team }}
            aria-current={selected.team === home.team ? "page" : undefined}
          >
            {home.label}
          </Link>
        ))}
      </nav>
      <Section title={selected.heading} panel>
        <ol className="grid divide-y divide-border">
          {selected.items.map((item) => (
            <li className="flex gap-3 py-2" key={item.label}>
              {"page" in item ? (
                <Link
                  to="/pages/$"
                  params={{ _splat: item.page }}
                  className="link"
                >
                  {item.label}
                </Link>
              ) : (
                <Link
                  to="/catalog/metrics/$dataset/$metric"
                  params={{ dataset: item.dataset, metric: item.metric }}
                  className="link"
                >
                  {item.label}
                </Link>
              )}
              <span className="text-meta text-ink-muted">
                {"page" in item ? "Page" : "Metric"}
              </span>
            </li>
          ))}
        </ol>
      </Section>
    </>
  );
}

function DemoWorkspaceApps() {
  const route = getRouteApi("/shell/notree/administration/admin/connections");
  const { q } = route.useSearch();
  const navigate = route.useNavigate();
  const searchWords = (q ?? "").trim().toLowerCase().split(/\s+/u);
  const apps = APP_ROWS.filter(([email, app]) =>
    searchWords.every((word) => `${email} ${app}`.toLowerCase().includes(word)),
  );
  return (
    <>
      <AdminSearch
        label="Search connected apps"
        placeholder="Search by app or person"
        value={q ?? ""}
        onChange={(value) => {
          void navigate({ search: { q: value || undefined }, replace: true });
        }}
      />
      {apps.length > 0 ? (
        <Table
          label="Connected apps"
          head={[
            "Person",
            "App",
            "Permissions",
            "Connected",
            "Expires",
            "Last used",
          ]}
          rows={apps}
        />
      ) : (
        <EmptyState title="No matching apps">
          Try another app or person.
        </EmptyState>
      )}
    </>
  );
}

function DemoAudit() {
  const route = getRouteApi("/shell/notree/administration/admin/audit");
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const events = AUDIT_EVENTS.filter(
    (row) =>
      (!search.principal || row.principal_id === search.principal) &&
      (!search.decision || row.decision === search.decision) &&
      (!search.via || row.via === search.via) &&
      (!search.from || Date.parse(row.at) >= Date.parse(search.from)) &&
      (!search.to || Date.parse(row.at) < Date.parse(search.to)),
  );
  return (
    <>
      <AuditFiltersForm
        users={PEOPLE_ROWS.map(([email]) => ({ id: email, email }))}
        key={JSON.stringify(search)}
        search={search}
        apply={(next) => {
          void navigate({ search: next });
        }}
      />
      {events.length > 0 ? (
        <AuditEvents events={events} />
      ) : (
        <EmptyState title="No events found">
          Clear the filters to see every example event.
        </EmptyState>
      )}
    </>
  );
}

const VIEWS: Readonly<Record<string, () => ReactNode>> = {
  "/settings/connections": () => (
    <>
      <Table
        label="Connected apps"
        head={["App", "Permissions", "Connected", "Expires", "Last used"]}
        rows={[APP_ROWS[0].slice(1)]}
      />
      <ConnectApp readOnly />
      <SignOutAll />
    </>
  ),
  "/settings/notifications": () => (
    <>
      <NotificationForm
        settings={{
          channels: ["inbox", "email"],
          available_channels: ["inbox", "email", "slack"],
          questions: QUESTION_EVENTS,
          rules: [
            ...DEMO_ALERT_RULES,
            { ...DEMO_PERSONAL_ALERT, source: "personal" },
          ],
          rule_channels: {
            net_sales_down: ["inbox", "slack"],
            [DEMO_PERSONAL_ALERT.name]: DEMO_PERSONAL_ALERT.channels ?? [],
            example_gross_margin_down: ["email"],
            example_return_rate_up: [],
          },
          timezone: "Europe/Copenhagen",
          quiet_start: "21:00",
          quiet_end: "08:00",
          digest: "daily",
          digest_hour: 9,
        }}
        saving={false}
      />
      <AlertSetupLink />
    </>
  ),
  "/settings/alerts": () => <DemoAlertRules />,
  "/settings/following": () => (
    <>
      <BrowseMetrics />
      <FollowingList
        metrics={[
          "ecommerce_profit.gross_margin_rate",
          "ecommerce_sales.total_net_sales_excl_vat",
        ]}
      />
    </>
  ),
  "/admin/people": () => <People />,
  "/admin/curation": () => <TeamHomes />,
  "/admin/service-accounts": () => (
    <Section title="Warehouse checks" panel>
      <ServiceAccountDetails
        owner={DEMO_ADMIN.email}
        roles={["viewer"]}
        keyAge={90}
      />
      <Table
        label="Keys of Warehouse checks"
        head={["Fingerprint", "Age", "Rotation", "Last used (UTC)"]}
        rows={[
          [
            "Example fingerprint",
            "6 days",
            "Due in 84 days",
            "26 Nov 2026, 07:30",
          ],
        ]}
      />
    </Section>
  ),
  "/admin/connections": () => <DemoWorkspaceApps />,
  "/admin/audit": () => <DemoAudit />,
  "/admin/warehouse-resources": () => <DemoWarehouseResources />,
  "/admin/ops": () => (
    <Suspense fallback={<Loading what="operations" />}>
      <DemoOperations />
    </Suspense>
  ),
};

export default function DemoSettingsScreen({
  pathname,
  label,
}: {
  pathname: string;
  label: string;
}) {
  const Screen = VIEWS[pathname];
  // A page with no example, reached by its address, still says what it is.
  if (!Screen)
    return (
      <Page title={label} note="Read-only demo">
        <EmptyState title={`${label} is not in the demo`}>
          The public demo has no example of this page.
        </EmptyState>
      </Page>
    );
  return (
    <Page title={label} note="Read-only demo · Example data">
      <Screen />
    </Page>
  );
}
