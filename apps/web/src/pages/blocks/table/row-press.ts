/*
 * What a row may ask an app to do (D5 of
 * docs/specs/2026-12-23-apps-and-their-contracts.md): an action on an app's
 * operation, pressed with the row's key and the menu's version of the app.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useHeldStops } from "../../../apps/gate";
import { shellQuery } from "../../data";
import type { Action } from "../records/data";

/** The app's `version` in this tab's menu, or why its button sends nothing now. */
export type AppPress = { version: string } | { why: string };

const appOf = ({ target }: Action) => ("app" in target ? target : undefined);

/**
 * For an action on an app's operation, what a press of it would carry, or null
 * where the person's menu has no such app or no such permission for them: there
 * is no button then. Not for any other action.
 */
export function useAppPress(
  actions: readonly Action[],
): (action: Action) => AppPress | null {
  const client = useQueryClient();
  // The menu as this tab holds it; a block only reads it.
  const apps = useQuery({ ...shellQuery, enabled: false }).data?.apps;
  const stopped = useHeldStops(client, [
    ...new Set(actions.flatMap((each) => appOf(each)?.app ?? [])),
  ]);
  return (action) => {
    const target = appOf(action);
    const app = apps?.find(({ name }) => name === target?.app);
    if (target === undefined || app === undefined) return null;
    const stop = stopped(app.name);
    if (app.paused !== undefined || stop?.why === "paused")
      return { why: `${app.label} is paused` };
    if (stop !== undefined || !app.permissions.includes(target.permission))
      return null;
    return { version: app.version };
  };
}

/**
 * Whether the action's entity is what a row of the table is: its `rows`, or the
 * key the table reads those rows by, which another action than an app's is pressed
 * with. Of anything else a button would send the key of one thing as another's.
 */
export function startsOnRows(
  { entity, target }: Action,
  rows: unknown,
  key: string,
): boolean {
  if (entity === undefined || typeof rows !== "string") return false;
  // A bare name is a field of the model the rows are of.
  const named = (name: string) =>
    name === entity || (!name.includes(".") && entity.endsWith(`.${name}`));
  return named(rows) || (!("app" in target) && named(key));
}
