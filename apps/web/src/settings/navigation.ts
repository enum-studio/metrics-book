import {
  Activity,
  Bell,
  BellRing,
  Bookmark,
  Building2,
  ChartNoAxesColumn,
  ClipboardList,
  Coins,
  Database,
  Gauge,
  KeyRound,
  LockKeyhole,
  Link2,
  Plug,
  Settings2,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import { ADMIN_SETTINGS } from "./admin-preview";

const ADMIN_ICONS = {
  "/admin/access": UsersRound,
  "/admin/curation": Building2,
  "/admin/service-accounts": KeyRound,
  "/admin/connections": Plug,
  "/admin/audit": ClipboardList,
  "/admin/ops": Activity,
  "/admin/usage": ChartNoAxesColumn,
  "/admin/warehouse-resources": Database,
} satisfies Record<
  (typeof ADMIN_SETTINGS)[number]["pages"][number]["to"],
  LucideIcon
>;

/** What a person sets for themselves. */
export const ACCOUNT_SETTINGS = {
  heading: "You",
  pages: [
    {
      to: "/settings",
      label: "Overview",
      icon: Settings2,
    },
    {
      to: "/settings/notifications",
      label: "Notifications",
      icon: Bell,
    },
    {
      to: "/settings/alerts",
      label: "Alert rules",
      icon: BellRing,
    },
    {
      to: "/settings/connections",
      label: "My connected apps",
      icon: Link2,
    },
    {
      to: "/settings/following",
      label: "Following",
      icon: Bookmark,
    },
  ],
} as const;

type SettingsPage = { to: string; label: string; icon: LucideIcon };

/**
 * Workspace pages every person who may read the catalog sees, admin or not,
 * each merged into its group after the admin pages. Quality (quality spec Q7)
 * joins here.
 */
const READER_PAGES: readonly { heading: string; page: SettingsPage }[] = [
  {
    heading: "Workspace",
    page: { to: "/settings/quality", label: "Quality", icon: Gauge },
  },
];

/** Shown to whoever the profile says may open it, admin or not, never in the demo. */
const SECRETS_PAGE: SettingsPage = {
  to: "/settings/secrets",
  label: "Secrets",
  icon: LockKeyhole,
};

/** Shown to an admin where the project turns Ask AI in search on. */
const AI_SPENDING_PAGE: SettingsPage = {
  to: "/admin/ai-spending",
  label: "AI spending",
  icon: Coins,
};

/**
 * Admin pages that serve a signed-in admin only: the api answers neither
 * their screen nor their data to the anonymous demo, which has no example of
 * them, so the demo's menu leaves them out.
 */
const PEOPLE_ONLY: ReadonlySet<string> = new Set(["/admin/usage"]);

/**
 * You, then Workspace: the Settings menu, the picker and the Overview. Each
 * page shows only to a reader its route would serve: admin pages to admins and
 * the demo, less the demo's PEOPLE_ONLY.
 */
export function settingsGroups(
  mayAdmin: boolean,
  demo = false,
  mayOpenSecrets = false,
  askInSearch = false,
) {
  const admin = ADMIN_SETTINGS.map(({ heading, pages }) => ({
    heading,
    pages: pages
      .filter(({ to }) => !(demo && PEOPLE_ONLY.has(to)))
      .map(({ to, label }) => ({
        to,
        label,
        icon: ADMIN_ICONS[to],
      })),
  }));
  const headings = [
    ...new Set([...admin, ...READER_PAGES].map((group) => group.heading)),
  ];
  const workspace = headings
    .map((heading) => ({
      heading,
      pages: [
        ...(mayAdmin
          ? (admin.find((group) => group.heading === heading)?.pages ?? [])
          : []),
        ...(heading === "Workspace" && mayAdmin && askInSearch && !demo
          ? [AI_SPENDING_PAGE]
          : []),
        ...(heading === "Workspace" && mayOpenSecrets && !demo
          ? [SECRETS_PAGE]
          : []),
        ...READER_PAGES.filter((reader) => reader.heading === heading).map(
          ({ page }) => page,
        ),
      ] as SettingsPage[],
    }))
    .filter(({ pages }) => pages.length > 0);
  return [ACCOUNT_SETTINGS, ...workspace];
}

export function isSettingsPath(pathname: string) {
  return /^\/(settings|admin)(\/|$)/u.test(pathname);
}
