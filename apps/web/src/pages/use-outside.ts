import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { treeQuery } from "../api/catalog";
import { datasetQuery } from "../catalog/dataset/queries";
import { optionsQuery, optionsSourceQuery } from "./data";
import { entitiesQuery, neededParameter } from "./entity";
import type { ShellFilter } from "./filters";
import {
  changedSince,
  narrowersOf,
  useChanges,
  type Chosen,
} from "./narrowing";

const PAGE_READ = { queryKey: ["pages", "read"] };

/** True for `key` once the page's own read is out of the way. */
export function useAfterPageRead(key: string | undefined) {
  const client = useQueryClient();
  const [ready, setReady] = useState<string>();
  useEffect(() => {
    if (key === undefined || ready === key) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Looked at a turn later: the page's read starts after this effect, in the
    // same commit, and the cache says so before React does.
    const look = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (client.isFetching(PAGE_READ) === 0) setReady(key);
      });
    };
    const stop = client.getQueryCache().subscribe(look);
    look();
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [client, key, ready]);
  return key !== undefined && ready === key;
}

const NOTHING: readonly string[] = [];

/**
 * The chosen values of `filter` that stopped fitting when the reader changed
 * another filter that narrows it. Only that change reads anything: not a page
 * load, a link or a saved view. The list read is the one its menu opens with,
 * and a cut or masked list proves nothing.
 */
export function useOutside(
  filter: ShellFilter,
  chosen: readonly string[],
  others: readonly Chosen[],
): readonly string[] {
  const changed = changedSince(useChanges(), filter.name, others);
  const asked =
    chosen.length > 0 && filter.narrowed !== false && changed.size > 0;
  const needed = filter.needed !== undefined;
  const parameter = neededParameter(filter);
  const tree = useQuery({ ...treeQuery, enabled: asked && !needed });
  const datasets = tree.data?.datasets.map((each) => each.name) ?? [];
  const field = filter.dimension ?? "";
  const source = useQuery({
    ...optionsSourceQuery(field, datasets),
    enabled: asked && !needed && tree.data !== undefined,
  });
  const held = useQuery({
    ...datasetQuery(filter.choices?.dataset ?? ""),
    enabled: asked && needed && filter.choices !== undefined,
  });
  const detail = needed ? held.data : source.data?.detail;
  const by =
    asked && detail !== undefined ? narrowersOf(detail, filter, others) : [];
  const concerned = by.some((each) => changed.has(each.name));
  const ready = useAfterPageRead(concerned ? JSON.stringify(by) : undefined);
  const values = useQuery({
    ...optionsQuery(field, source.data?.dataset, by),
    enabled: ready && !needed,
  });
  const entities = useQuery({
    ...entitiesQuery(parameter, "", by),
    enabled: ready && needed,
  });
  if (!concerned) return NOTHING;
  if (needed) {
    const found = entities.data;
    if (!found || found.by.length === 0 || found.cut || found.masked)
      return NOTHING;
    const keys = new Set(found.entities.map(({ key }) => key));
    return chosen.filter((value) => !keys.has(value));
  }
  const list = values.data;
  return list?.whole && list.by.length > 0
    ? chosen.filter((value) => !list.values.includes(value))
    : NOTHING;
}
