/*
 * Where a project's own drawing of the navigation stands: a column beside the
 * screen, a bar over it, or the phone's drawer
 * (docs/specs/2026-12-23-parts-and-templates.md, D4). The account button, the
 * sample data notice and the open screen's panel are the host's, outside the
 * frame. Loaded only for a project that has a drawing of its own.
 */
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useSyncExternalStore,
} from "react";
import { shellQuery } from "../../pages/data";
import { isSettingsPath } from "../../settings/navigation";
import type { Brand } from "../brand";
import { DemoNotice } from "../demo-notice";
import {
  Account,
  AccountFoot,
  NavContent,
  OwnSpace,
  ownWidth,
  SectionNav,
  SIDE_COLUMN,
  SideNav,
  useSideCollapsed,
} from "../nav";
import type { OwnNav } from "../nav-contract/choice";
import { brandOf } from "../nav-contract/nav-object";
import { WORDS } from "../nav-contract/words";
import { useDarkRail, useNavigation } from "../nav-host";
import { BrandLink } from "../nav-templates/brand";
import TopNav, { PanelColumn } from "../nav-top";
import { meQuery } from "../theme";
import { useSectionOn } from "../ui";
import { useViewing } from "../viewing";
import { NavFrame } from "./frame";
import { hungBefore } from "./hang";

type Place = OwnNav["place"] | "menu";

/** The drawing that failed at each place, until something it was made for changes. */
const failures = new Map<Place, string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const tell = () => {
  for (const listener of listeners) listener();
};

/**
 * What a drawing is made for: the script, the person, their access and whom they
 * view as. A frame never outlives a change of one of them. Undefined until each
 * is known, "" when one cannot be read, where ours stands.
 */
function useMadeFor(own: OwnNav): string | undefined {
  const shell = useQuery(shellQuery);
  const me = useQuery(meQuery);
  const viewing = useViewing();
  const alone = me.data?.kind === "anonymous";
  // Not isError: ours reads these too, and that refetch would turn it false,
  // take ours away and start over.
  const failed = (read: { errorUpdatedAt: number }) =>
    read.errorUpdatedAt > 0 ? "" : undefined;
  if (me.data === undefined) return failed(me);
  if (shell.data === undefined) return failed(shell);
  if (!alone && viewing.data === undefined) return failed(viewing);
  const view = viewing.data ?? null;
  return JSON.stringify([
    own.template,
    own.code.sha256,
    me.data.kind,
    me.data.kind === "anonymous" ? null : [me.data.id, me.data.access_version],
    typeof view === "object" && view !== null
      ? [view.actor, view.target]
      : view,
  ]);
}

function useDrawing(own: OwnNav, place: Place) {
  const madeFor = useMadeFor(own);
  const failed = useSyncExternalStore(subscribe, () => failures.get(place));
  useEffect(() => {
    if (madeFor === undefined || failed === undefined || failed === madeFor)
      return;
    failures.delete(place);
    tell();
  }, [madeFor, failed, place]);
  const onFail = useCallback(() => {
    if (madeFor === undefined) return;
    failures.set(place, madeFor);
    tell();
  }, [madeFor, place]);
  return {
    madeFor,
    onFail,
    ours:
      madeFor !== undefined &&
      (madeFor === "" || failed === madeFor || hungBefore(own.code.sha256)),
  };
}

/** Said to an administrator alone: everyone else just sees ours. */
function DidNotStart({ className }: { className: string }) {
  const { data: me } = useQuery(meQuery);
  if (me?.kind !== "person" || !me.may_admin) return null;
  return (
    <p
      role="status"
      className={`rounded-md border border-border bg-surface px-3 py-2 text-xs ${className}`}
    >
      The project&apos;s navigation did not start, so ours is shown. Run{" "}
      <code>mb shell preview</code> to see why.
    </p>
  );
}

const WIDE = "(min-width: 1024px)";
const subscribeWide = (listener: () => void) => {
  const query = matchMedia(WIDE);
  query.addEventListener("change", listener);
  return () => {
    query.removeEventListener("change", listener);
  };
};

type Props = { brand: Brand; own: OwnNav };

/** Beside or over the screen, from 1024 px: below it the bar's menu draws. */
export default function OwnNavigation({ brand, own }: Props) {
  const { place, size } = own;
  const wide = useSyncExternalStore(
    subscribeWide,
    () => matchMedia(WIDE).matches,
  );
  const { ours, madeFor, onFail } = useDrawing(own, place);
  if (!wide) return null;
  if (ours)
    return (
      <>
        {place === "top" ? <TopNav brand={brand} /> : <SideNav brand={brand} />}
        <DidNotStart className="fixed right-3 bottom-3 z-40 max-w-sm shadow-md" />
      </>
    );
  if (madeFor === undefined) return <OwnSpace place={place} size={size} />;
  const Own = place === "top" ? OwnTop : OwnSide;
  return <Own key={madeFor} brand={brand} own={own} onFail={onFail} />;
}

function useInSettings() {
  return useLocation({ select: ({ pathname }) => isSettingsPath(pathname) });
}

function OwnSide({ brand, own, onFail }: Props & { onFail: () => void }) {
  const darkRail = useDarkRail();
  const inSettings = useInSettings();
  const [collapsed, setCollapsed] = useSideCollapsed();
  const { nav, mb, show } = useNavigation(brand, collapsed, "side", true);
  return (
    <>
      <aside
        aria-label={WORDS.navigation}
        data-compact={collapsed ? "" : undefined}
        className={`${SIDE_COLUMN} box-content ${darkRail ? "dark" : ""}`}
        style={{ width: ownWidth(collapsed, own.size) }}
      >
        <div className="flex h-full min-h-0 flex-col">
          <NavFrame
            own={own}
            nav={nav}
            mb={mb}
            show={show}
            onCompact={setCollapsed}
            onFail={onFail}
            className="min-h-0 flex-1"
          />
          <div className={collapsed ? "flex flex-col items-center" : ""}>
            <AccountFoot
              compact={collapsed}
              brand={brand}
              inSettings={inSettings}
              // The script draws help, as every tool of the object.
              desktop={false}
            />
          </div>
        </div>
      </aside>
      <PanelColumn
        panel={nav.panel}
        className="sticky top-(--viewing-bar) h-[calc(100dvh-var(--viewing-bar))] shrink-0"
      />
    </>
  );
}

function OwnTop({ brand, own, onFail }: Props & { onFail: () => void }) {
  const darkRail = useDarkRail();
  const inSettings = useInSettings();
  const { nav, mb, show } = useNavigation(brand, false, "top");
  return (
    <>
      <header
        aria-label={WORDS.navigation}
        className={`navigation-sidebar top-nav look-rail hidden items-center gap-3 pr-3 lg:flex ${darkRail ? "dark" : ""}`}
      >
        <NavFrame
          own={own}
          nav={nav}
          mb={mb}
          show={show}
          onCompact={() => undefined}
          onFail={onFail}
          className="min-w-0 flex-1"
          height={own.size}
        />
        <DemoNotice placement="compact" />
        <Account
          compact
          inline
          desktop={false}
          brand={brand}
          inSettings={inSettings}
        />
      </header>
      <PanelColumn panel={nav.panel} />
    </>
  );
}

type MenuProps = Props & {
  /** The host's own button that closes the drawer. */
  edge: ReactNode;
  onClose: () => void;
};

/** The phone's drawer: the brand and the closing button are the host's. */
export function OwnMenu({ brand, own, edge, onClose }: MenuProps) {
  const { ours, madeFor, onFail } = useDrawing(own, "menu");
  if (ours)
    return (
      <div className="flex h-full min-h-0 flex-col">
        <DidNotStart className="m-2 shrink-0" />
        <div className="min-h-0 flex-1">
          <NavContent brand={brand} compact={false} edge={edge} />
        </div>
      </div>
    );
  return (
    <Menu
      key={madeFor}
      brand={brand}
      own={own}
      edge={edge}
      onClose={onClose}
      onFail={onFail}
      waits={madeFor === undefined}
    />
  );
}

function Menu({
  brand,
  own,
  edge,
  onClose,
  onFail,
  waits,
}: MenuProps & { onFail: () => void; waits: boolean }) {
  const inSettings = useInSettings();
  const homeOn = useSectionOn("home");
  const { nav, mb, show } = useNavigation(brand, false, "menu");
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 px-2 pt-[calc(var(--space-2)+var(--safe-top))] pb-3 pl-4">
        <BrandLink brand={brandOf(brand, homeOn)} compact={false} mb={mb} />
        {edge}
      </div>
      {waits ? (
        <div className="flex-1" />
      ) : (
        <NavFrame
          own={own}
          nav={nav}
          mb={mb}
          show={show}
          onCompact={() => undefined}
          onEscape={onClose}
          onFail={onFail}
          className="min-h-0 flex-1"
        />
      )}
      {/* Settings has a picker of its own at the head of its screens. */}
      {nav.panel !== undefined && nav.panel.id !== "settings" && (
        <div className="thin-scroll max-h-2/5 shrink-0 overflow-y-auto border-t border-border px-2 pt-2 pb-3">
          <SectionNav />
        </div>
      )}
      <AccountFoot
        compact={false}
        brand={brand}
        inSettings={inSettings}
        desktop={false}
      />
    </div>
  );
}
