/*
 * The host of `parts.nav.template: none`: a bar with the brand and the account
 * button and no list, and the open screen's own panel as a column beside the
 * screen. Loaded only for a project that chose it.
 */
import { useLocation } from "@tanstack/react-router";
import { isSettingsPath } from "../settings/navigation";
import type { Brand } from "./brand";
import { DemoNotice } from "./demo-notice";
import { Account, SectionNav, SettingsRail } from "./nav";
import { useDarkRail, useNavigation } from "./nav-host";
import type { NavPanel } from "./nav-contract/types";
import { WORDS } from "./nav-contract/words";
import { BrandLink } from "./nav-templates/brand";

export default function NoNav({ brand }: { brand: Brand }) {
  const darkRail = useDarkRail();
  const inSettings = useLocation({
    select: ({ pathname }) => isSettingsPath(pathname),
  });
  const { nav, mb } = useNavigation(brand, false, "top");
  return (
    <>
      <header
        aria-label={WORDS.navigation}
        className={`navigation-sidebar top-nav look-rail hidden items-center gap-3 px-3 py-2 lg:flex ${darkRail ? "dark" : ""}`}
      >
        <BrandLink brand={nav.brand} compact={false} mb={mb} />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <DemoNotice placement="compact" />
          <Account
            compact
            inline
            desktop
            brand={brand}
            inSettings={inSettings}
          />
        </div>
      </header>
      <PanelColumn panel={nav.panel} />
    </>
  );
}

/** The open screen's own panel as a column beside the screen. */
export function PanelColumn({
  panel,
  className = "",
}: {
  panel: NavPanel | undefined;
  className?: string;
}) {
  const darkRail = useDarkRail();
  if (panel === undefined) return null;
  return (
    <aside
      className={`navigation-sidebar look-rail panel-column thin-scroll hidden w-64 flex-col overflow-y-auto pt-2 lg:flex ${className} ${darkRail ? "dark" : ""}`}
    >
      {panel.id === "settings" ? (
        <SettingsRail compact={false} />
      ) : (
        <div className="px-2 pt-2 pb-3">
          <SectionNav />
        </div>
      )}
    </aside>
  );
}
