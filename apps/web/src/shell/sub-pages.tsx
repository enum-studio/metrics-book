import { Link, useLocation, useParams } from "@tanstack/react-router";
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
 * A page's sub pages, indented under it with a rule, in the parent's order.
 * The open one is the current page. The collapsed rail has no room for them,
 * so they show only in the open sidebar and the phone drawer.
 */
export function SubPages({
  subpages,
  compact = false,
}: {
  subpages: readonly SubPage[];
  compact?: boolean;
}) {
  const pathname = useOpenAddress();
  if (compact || subpages.length === 0) return null;
  return (
    <ul className="mt-px mb-1 ml-2.5 flex basis-full flex-col gap-px border-l border-border pl-1">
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
