import {
  onlineManager,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { pageQuery, type Shell as ShellAnswer } from "../pages/data";
import { shellQueryKey } from "../pages/shell-key";
import { Outlet, useLocation, useParams } from "@tanstack/react-router";
import { WifiOff } from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { DemoNotice } from "./demo-notice";
import { brandQuery } from "./brand";
import { FolderFolds } from "./folder-folds";
import { announce, Announcement, CommandMenu } from "./command-menu";
import { Keys } from "./keys";
import { NavigationSpace, PhoneBar, DeskNav, useSearchShortcut } from "./nav";
import { chooseTheme, demoTheme, meQuery } from "./theme";
import { showProjectStyles } from "./project-styles";
import { sectionOf } from "./section";
import { RowsHost } from "../rows/host";
import { GuidesLayout } from "../guides/layout";
import { pathOn, useUi } from "./ui";
import { useGuidesPlace } from "../guides/place";
import { ViewingBanner } from "./viewing";

/** The left navigation on every screen but the access pages, and the screen beside it. */
export function Shell({ children }: { children?: ReactNode }) {
  const location = useLocation();
  const { data: me } = useQuery(meQuery);
  const kind = me?.kind;
  const theme = me?.theme;
  useLayoutEffect(() => {
    if (kind === "anonymous") chooseTheme(demoTheme());
    else if (theme !== undefined) chooseTheme(theme);
  }, [kind, theme]);
  const shell = useQuery<ShellAnswer>({
    queryKey: shellQueryKey,
    enabled: false,
  });
  const answered = shell.data !== undefined;
  const styles = shell.data?.styles?.url;
  useLayoutEffect(() => {
    if (answered) void showProjectStyles(styles);
  }, [answered, styles]);
  const page = useQuery({
    ...pageQuery(location.pathname.replace(/^\/pages\//, "")),
    enabled: false,
  });
  const presenting =
    location.pathname.startsWith("/pages/") &&
    Reflect.get(location.search, "export") === "present" &&
    page.data?.exports.includes("present") === true;
  return (
    <div
      className="shell flex min-h-dvh flex-col"
      // One marker on every rail, settings included, that a person is signed in.
      data-shell={kind === "person" ? "signed-in" : undefined}
    >
      {/* The first Tab stop jumps past the navigation to the screen itself. */}
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <ViewingBanner />
      <div className="shell-row flex flex-1 flex-col lg:flex-row">
        {!presenting && (
          <Suspense fallback={<NavigationSpace />}>
            <Navigation />
          </Suspense>
        )}
        <div className="shell-screen flex min-w-0 flex-1 flex-col">
          <OfflineBanner />
          {presenting && <DemoNotice placement="present" />}
          <RowsHost>{children ?? <Outlet />}</RowsHost>
        </div>
      </div>
      <Announcement />
    </div>
  );
}

function subscribeOnline(listener: () => void) {
  const stop = onlineManager.subscribe(listener);
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    stop();
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}
const isOnline = () => onlineManager.isOnline() && navigator.onLine;

/**
 * Says so while the browser is offline: what the screen shows is from the last
 * load, and TanStack Query refetches when the connection returns. A status,
 * not an alert: nothing failed that the reader must act on.
 */
export function OfflineBanner() {
  const online = useSyncExternalStore(subscribeOnline, isOnline);
  const before = useRef(online);
  useEffect(() => {
    if (online && !before.current)
      announce("Back online. The numbers refresh now.");
    before.current = online;
  }, [online]);
  if (online) return null;
  return (
    <div role="status" className="offline-banner">
      <WifiOff size={16} strokeWidth={1.5} aria-hidden="true" />
      <span>
        You're offline. The numbers shown are from the last load and refresh
        when you're back online.
      </span>
    </div>
  );
}

function Navigation() {
  const { data: brand } = useSuspenseQuery(brandQuery);
  const { node } = useParams({ strict: false });
  const path = useLocation({ select: (location) => location.pathname });
  const guides = useGuidesPlace();
  const section = sectionOf(path, node, guides.addresses)?.label;
  // On a guide the bar says "Guides / <title>", so the title is what it says.
  const named = guides.guide?.title ?? section;
  // Every screen names itself in its h1, so the tab follows that heading. A
  // section's own page, whose heading says what the top bar says, is marked
  // so the heading steps aside on narrow screens.
  useEffect(() => {
    const show = () => {
      const page = document.querySelector("h1")?.textContent;
      document.title = page ? `${page} · ${brand.name}` : brand.name;
      const own =
        named !== undefined &&
        document.querySelector("#main h1.page-title")?.textContent.trim() ===
          named;
      document.documentElement.toggleAttribute("data-section-page", own);
    };
    show();
    const observer = new MutationObserver(show);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      document.documentElement.removeAttribute("data-section-page");
    };
  }, [brand.name, named]);
  useSearchShortcut();
  const [menu, setMenu] = useState(false);
  const openMenu = useCallback(() => {
    setMenu(true);
  }, []);
  const closeMenu = useCallback(() => {
    setMenu(false);
  }, []);
  return (
    <>
      <FolderFolds>
        <PhoneBar brand={brand} />
        <DeskNav brand={brand} />
      </FolderFolds>
      <CommandMenu open={menu} onClose={closeMenu} />
      <Keys onCommandMenu={openMenu} />
    </>
  );
}

/** The page as one sheet. The content inside stops at a readable width; a screen of cards passes wide. */
export function Sheet({
  children,
  wide = false,
}: {
  children: ReactNode;
  wide?: boolean;
}) {
  // Every screen of Guides is laid out as the docs lay out a page; an export
  // of a guide is not.
  const place = useGuidesPlace();
  const ui = useUi();
  const exporting = useLocation({
    select: (location) => Reflect.get(location.search, "export") !== undefined,
  });
  const guides = place.inGuides && pathOn(ui, "/guides") && !exporting;
  return (
    <main id="main" tabIndex={-1} className="page-inset">
      <section className="page-sheet">
        <div className={`mx-auto w-full ${wide ? "" : "max-w-(--page-max)"}`}>
          {guides ? <GuidesLayout>{children}</GuidesLayout> : children}
        </div>
      </section>
    </main>
  );
}

/** Every screen but a report: the catalog, search, settings, admin. */
export function PageLayout({ children }: { children?: ReactNode } = {}) {
  return <Sheet>{children ?? <Outlet />}</Sheet>;
}

/** The reports overview: as many cards as the window holds. */
export function WidePageLayout() {
  return (
    <Sheet wide>
      <Outlet />
    </Sheet>
  );
}
