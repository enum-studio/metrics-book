/*
 * A section's front screen (`parts.<section>.screen` in shell.yml,
 * docs/specs/2026-12-23-parts-and-templates.md, D5): the project's own page or
 * app screen where ours stands. The api names one only for a person who may
 * open it, so everyone else gets ours. It opens at its own address, so the
 * screen works as it does everywhere else.
 */
import { useQuery } from "@tanstack/react-query";
import {
  Navigate,
  type RouteComponent,
  useParams,
} from "@tanstack/react-router";
import { appHref } from "../apps/contract";
import { shellQuery, type Shell } from "../pages/data";
import { useTeamChoice } from "../pages/rail";
import { routeOf } from "./nav-host";
import { Loading } from "./states";
import { pageAddress } from "./sub-pages";

export type Section = "home" | "catalog" | "goals" | "questions" | "reports";
type Screen = NonNullable<NonNullable<Shell["parts"]>["screens"]>[Section];

/** Where a chosen screen is, as the navigation's entries say it. */
export function screenTarget(screen: NonNullable<Screen>) {
  return routeOf(
    "page" in screen
      ? {
          id: screen.page,
          kind: "page",
          label: screen.page,
          href: pageAddress(
            screen.page.split("/").map(encodeURIComponent).join("/"),
          ),
        }
      : {
          id: screen.app,
          kind: "app",
          label: screen.label,
          href: appHref(screen.app, screen.path),
        },
  );
}

function Front({ section, Ours }: { section: Section; Ours: RouteComponent }) {
  const shell = useQuery(shellQuery);
  const { selected } = useTeamChoice();
  // Ours would start reads the project's screen never needs.
  if (shell.isPending) return <Loading what="this screen" />;
  const screen = shell.data?.parts?.screens?.[section];
  // A team's home stays ours: choosing a team opens its numbers and its list.
  if (screen === undefined || (section === "home" && selected !== ""))
    return <Ours />;
  return <Navigate {...screenTarget(screen)} replace />;
}

/*
 * The return types are written out: inferred, they would depend on the router
 * that uses them, and every route's types would fall back to `any`.
 */

/** The router loads a lazy screen's code ahead through `preload`. */
const preloading = (
  Component: RouteComponent,
  Ours: RouteComponent,
): RouteComponent => Object.assign(Component, { preload: Ours.preload });

/** A route's component for a section's front address, ours unless chosen. */
export function frontScreen(
  section: Section,
  Ours: RouteComponent,
): RouteComponent {
  return preloading(() => <Front section={section} Ours={Ours} />, Ours);
}

/** `/reports` is the section's front; a report under it is not. */
export function reportsFront(Report: RouteComponent): RouteComponent {
  return preloading(() => {
    const { _splat: path = "" } = useParams({ strict: false });
    return path === "" ? <Front section="reports" Ours={Report} /> : <Report />;
  }, Report);
}
