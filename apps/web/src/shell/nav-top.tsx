/*
 * The host of a navigation over the screen (`parts.nav.template: top` or
 * `none`): the bar the template draws, the account button at its end and the
 * open screen's own panel as a column beside the screen. Loaded only for a
 * project that chose one.
 */
import { useLocation } from "@tanstack/react-router";
import { isSettingsPath } from "../settings/navigation";
import type { Brand } from "./brand";
import { DemoNotice } from "./demo-notice";
import { Account, SectionNav, SettingsRail } from "./nav";
import { ShowTabs, useDarkRail, useNavigation } from "./nav-host";
import type { NavPanel } from "./nav-contract/types";
import { WORDS } from "./nav-contract/words";
import { Top } from "./nav-templates/top";

export default function TopNav({ brand }: { brand: Brand }) {
  const darkRail = useDarkRail();
  const inSettings = useLocation({
    select: ({ pathname }) => isSettingsPath(pathname),
  });
  const { nav, mb, show } = useNavigation(brand, false, "top");
  return (
    <>
      <header
        aria-label={WORDS.navigation}
        className={`navigation-sidebar top-nav look-rail hidden items-center gap-3 px-3 py-2 lg:flex ${darkRail ? "dark" : ""}`}
      >
        <ShowTabs value={show}>
          <Top
            nav={nav}
            mb={mb}
            end={
              <>
                <DemoNotice placement="compact" />
                <Account
                  compact
                  inline
                  desktop
                  brand={brand}
                  inSettings={inSettings}
                />
              </>
            }
          />
        </ShowTabs>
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
      className={`navigation-sidebar panel-column thin-scroll hidden w-64 flex-col overflow-y-auto pt-2 lg:flex ${className} ${darkRail ? "dark" : ""}`}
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
