import { Link, useLocation, useParams } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import type { SubPage } from "../pages/data";
import { NAV_ROW } from "./tree";

/** The address of a page's own screen. */
export const pageAddress = (path: string) => `/pages/${path}`;

/**
 * The open address, written as `pageAddress` writes it: the router keeps a
 * colon or a percent sign in a key encoded, and a page's path does not.
 */
export function useOpenAddress() {
  const { _splat } = useParams({ strict: false });
  const pathname = useLocation({ select: (location) => location.pathname });
  return _splat !== undefined && pathname.startsWith("/pages/")
    ? pageAddress(_splat)
    : pathname;
}

/** Whether the open address is one of these sub pages. */
export const subPageOpen = (subpages: readonly SubPage[], pathname: string) =>
  subpages.some((subpage) => pageAddress(subpage.path) === pathname);

/**
 * Which pages show their sub pages, by page path. A page starts folded. The
 * page the reader is on, or one of whose sub pages they are on, is open, until
 * they fold it there; moving to another address opens it again. A fold the
 * reader opens stays open while the sidebar is drawn, in this tab only:
 * nothing is saved.
 */
export function useSubPageFolds() {
  const address = useOpenAddress();
  const [state, setState] = useState<{
    at: string;
    folds: ReadonlyMap<string, boolean>;
  }>({ at: address, folds: new Map() });
  let { folds } = state;
  if (state.at !== address) {
    // A fold the reader closed counts only where they closed it.
    folds = new Map([...folds].filter(([, open]) => open));
    setState({ at: address, folds });
  }
  const isOpen = (path: string, current: boolean) => folds.get(path) ?? current;
  const set = (path: string, open: boolean) => {
    setState((before) => ({
      ...before,
      folds: new Map(before.folds).set(path, open),
    }));
  };
  return {
    isOpen,
    toggle: (path: string, current: boolean) => {
      set(path, !isOpen(path, current));
    },
    /** Opening the page itself shows its sub pages. */
    show: (path: string) => {
      set(path, true);
    },
  };
}

/**
 * The button that shows or folds a page's sub pages without opening the page.
 * Its arrow points right when folded and down when open, as a group's does.
 */
export function SubPagesToggle({
  title,
  controls,
  open,
  onToggle,
}: {
  title: string;
  controls: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      aria-label={`Show pages of ${title}`}
      className="flex min-h-8 w-7 shrink-0 cursor-pointer items-center justify-center rounded-nav-item text-ink-muted hover:bg-state-hover hover:text-ink pointer-coarse:min-h-(--tap) pointer-coarse:w-(--tap)"
      onClick={onToggle}
    >
      <ChevronRight
        size={16}
        strokeWidth={1.75}
        aria-hidden="true"
        className={open ? "shrink-0 rotate-90" : "shrink-0"}
      />
    </button>
  );
}

/**
 * A page's sub pages, indented under it with a rule, in the parent's order.
 * The open one is the current page. The collapsed rail has no room for them,
 * so they show only in the open sidebar and the phone drawer, and there only
 * while `open`: folded, the list stays for the toggle to name, hidden and empty.
 */
export function SubPages({
  subpages,
  compact = false,
  id,
  open = true,
}: {
  subpages: readonly SubPage[];
  compact?: boolean;
  id?: string;
  open?: boolean;
}) {
  const pathname = useOpenAddress();
  if (compact || subpages.length === 0) return null;
  if (!open) return <ul id={id} hidden />;
  return (
    <ul
      id={id}
      className="mt-px mb-1 ml-2.5 flex basis-full flex-col gap-px border-l border-border pl-1"
    >
      {subpages.map((subpage) => (
        <li key={subpage.path}>
          <Link
            to="/pages/$"
            params={{ _splat: subpage.path }}
            activeOptions={{ exact: true }}
            activeProps={{}}
            title={subpage.title}
            className={NAV_ROW}
            aria-current={
              pageAddress(subpage.path) === pathname ? "page" : undefined
            }
          >
            <span className="min-w-0 flex-1 truncate">{subpage.tab}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
