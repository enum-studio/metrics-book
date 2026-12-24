/*
 * What a row opens in an app (D8 of
 * docs/specs/2026-12-23-apps-and-their-contracts.md): the entry of the app's
 * `opens` a table's `open` names, by the row's key.
 */
import { useQuery } from "@tanstack/react-query";
import { drawableOrigin, keyAddress } from "../../../apps/address";
import { shellQuery } from "../../data";

/**
 * Where a key leads, as an address of ours, or null where rows open nothing:
 * the menu lists the app only to who may open it, and the person holds the
 * entry's permission, the app is not paused and may be drawn from its origin.
 */
export function useRowOpen(
  open: unknown,
): ((key: string) => string | null) | null {
  // The menu as this tab holds it; a block only reads it.
  const apps = useQuery({ ...shellQuery, enabled: false }).data?.apps;
  const named = (open ?? {}) as { app?: string; name?: string };
  const app = apps?.find(({ name }) => name === named.app);
  if (app === undefined || named.name === undefined) return null;
  const entry = Object.hasOwn(app.opens, named.name)
    ? app.opens[named.name]
    : undefined;
  if (
    entry?.entity === undefined ||
    app.paused !== undefined ||
    !app.permissions.includes(entry.permission) ||
    !drawableOrigin(app.origin, window.location)
  )
    return null;
  return (key) => keyAddress(app.name, entry.path, key);
}
