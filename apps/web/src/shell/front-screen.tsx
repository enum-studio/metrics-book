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
  useSearch,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { ownHomeQuery } from "../api/curation";
import { appAddress } from "../apps/address";
import { appHref } from "../apps/contract";
import { shellQuery, type Shell } from "../pages/data";
import { useTeamChoice } from "../pages/rail";
import { routeOf } from "./nav-host";
import { meQuery } from "./theme";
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

/** Kept while the project replaces a section's front, to wait next time. */
const replacedKey = (section: Section) => `mb-front:${section}`;

/**
 * Whether the team a person chose is known: it is remembered under their id,
 * and a team of curation alone comes with their own home.
 */
function useTeamSettled() {
  const me = useQuery(meQuery);
  const person = me.data?.kind === "person";
  const own = useQuery({ ...ownHomeQuery, ...(!person && { enabled: false }) });
  return !me.isPending && (!person || !own.isPending);
}

function Front({ section, Ours }: { section: Section; Ours: RouteComponent }) {
  const shell = useQuery(shellQuery);
  const { selected } = useTeamChoice();
  const teamSettled = useTeamSettled();
  // An area of the catalog is our screen, not the section's front.
  const { area } = useSearch({ strict: false });
  const front = !(section === "catalog" && area !== undefined);
  const chosen = front ? shell.data?.parts?.screens?.[section] : undefined;
  // A path that could leave its app is not followed (D11).
  const screen =
    chosen !== undefined && "app" in chosen && appAddress(chosen.path) === null
      ? undefined
      : chosen;
  const replaced = screen !== undefined;
  useEffect(() => {
    if (shell.data === undefined || !front) return;
    if (replaced) localStorage.setItem(replacedKey(section), "1");
    else localStorage.removeItem(replacedKey(section));
  }, [shell.data, front, replaced, section]);
  // Ours draws at once, as it did before the shell answers. Only where this
  // browser saw the front replaced does it wait, to start no read of ours.
  const waiting = <Loading what="this screen" />;
  if (shell.isPending)
    return front && localStorage.getItem(replacedKey(section)) !== null ? (
      waiting
    ) : (
      <Ours />
    );
  if (screen === undefined) return <Ours />;
  // A team's home stays ours: choosing a team opens its numbers and its list.
  if (section === "home") {
    if (!teamSettled) return waiting;
    if (selected !== "") return <Ours />;
  }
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
