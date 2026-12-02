import { useQuery } from "@tanstack/react-query";
import { Outlet, useMatches } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { ErrorState, Loading } from "../shell/states";
import { meQuery } from "../shell/theme";

export const DEMO_ADMIN = {
  name: "Alex Morgan",
  email: "alex.morgan@example.com",
} as const;

/**
 * The Workspace group of Settings, for admins. Usage (`/admin/usage`) comes
 * after Warehouse and serves people only, so the anonymous demo leaves it out
 * (settingsGroups). Quality (`/settings/quality`, shown to everyone who may
 * read the catalog) joins after them when its page lands.
 */
export const ADMIN_SETTINGS = [
  {
    heading: "Workspace",
    pages: [
      {
        to: "/admin/people",
        label: "People",
      },
      {
        to: "/admin/curation",
        label: "Teams",
      },
      {
        to: "/admin/service-accounts",
        label: "Service accounts",
      },
      {
        to: "/admin/connections",
        label: "Workspace apps",
      },
      {
        to: "/admin/audit",
        label: "Audit",
      },
      {
        to: "/admin/ops",
        label: "Ops",
      },
      {
        to: "/admin/warehouse-resources",
        label: "Warehouse",
      },
      {
        to: "/admin/usage",
        label: "Usage",
      },
    ],
  },
] as const;

const DemoSettingsScreen = lazy(() => import("./demo-screen"));

const SETTINGS_DETAILS: ReadonlyMap<string, string> = new Map([
  ...ADMIN_SETTINGS.flatMap(({ pages }) =>
    pages.map(({ to, label }) => [to, label] as const),
  ),
  ["/settings/connections", "My connected apps"],
  ["/settings/notifications", "Notifications"],
  ["/settings/alerts", "Alert rules"],
  ["/settings/following", "Following"],
]);

function SettingsDetail({
  pathname,
  label,
}: {
  pathname: string;
  label: string;
}) {
  const me = useQuery(meQuery);
  if (me.isPending) return <Loading what={label.toLowerCase()} />;
  if (me.isError) return <ErrorState error={me.error} />;
  if (me.data.kind !== "anonymous") return <Outlet />;
  return (
    <Suspense fallback={<Loading what={label.toLowerCase()} />}>
      <DemoSettingsScreen key={pathname} pathname={pathname} label={label} />
    </Suspense>
  );
}

/** The demo uses examples in place of the authenticated account and admin screens. */
export function SettingsPreviewOutlet() {
  const pathname = useMatches({
    select: (matches) => matches.at(-1)?.pathname.replace(/\/$/u, "") ?? "",
  });
  const label = SETTINGS_DETAILS.get(pathname);
  return label === undefined ? (
    <Outlet />
  ) : (
    <SettingsDetail pathname={pathname} label={label} />
  );
}
