import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { api, ApiError, read } from "../api/client";
import type { operations } from "../api/schema";
import type { ResourceKind } from "../shell/resource-kind";

type Json<Operation extends keyof operations> =
  operations[Operation]["responses"] extends { 200: infer Ok }
    ? Ok extends { content: { "application/json": infer Body } }
      ? Body
      : never
    : never;

export type Saved = Json<"list_saved">;
export type SavedFolder = Saved["folders"][number];
export type SavedItem = Saved["items"][number];
export type Pins = Json<"list_pins">;
export type Pin = Pins["items"][number];
export type SavedState = Json<"get_saved_state">;
/** What deleting a folder answers, and what restoring it takes back unchanged. */
export type FolderUndo = Json<"delete_saved_folder">["undo"];

/** Every resource kind is a saved and pin kind of the api, `source` included. */
const apiKind = (kind: ResourceKind): Exclude<SavedItem["kind"], "block"> =>
  kind;

/** Folders nest this deep, as the api's trigger enforces. */
export const FOLDER_DEPTH = 3;

export const savedQuery = queryOptions({
  queryKey: ["saved", "list"],
  queryFn: () => read(api.GET("/api/v1/me/saved")),
});
export const pinsQuery = queryOptions({
  queryKey: ["pins", "list"],
  queryFn: () => read(api.GET("/api/v1/me/pins")),
});
export const savedStateQuery = (kind: ResourceKind, target: string) =>
  queryOptions({
    queryKey: ["saved", "state", kind, target],
    queryFn: () =>
      read(
        api.GET("/api/v1/me/saved/state", {
          params: { query: { kind: apiKind(kind), target } },
        }),
      ),
  });

/** The api's own sentence for a refusal, then what would pass. */
export function refusalText(error: unknown, otherwise: string): string {
  if (!(error instanceof ApiError)) return otherwise;
  const suggestion = error.detail?.suggestion;
  return suggestion ? `${error.message} ${suggestion}` : error.message;
}

/** The pins the api keeps for one person (PIN_LIMIT in its services/pins.ts). */
export const PIN_LIMIT = 50;

/** The refusal of a change that needs several pins, before its first write. */
export const pinLimitReached = () =>
  new ApiError(
    409,
    "pins.limit",
    `You can keep up to ${String(PIN_LIMIT)} pins. Unpin something from your home first.`,
  );

/** The folders as a tree: each with the depth it sits at, parents before children. */
export function folderRows(folders: readonly SavedFolder[]) {
  const rows: { folder: SavedFolder; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    const children = folders
      .filter((each) => each.parent_id === parent)
      .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
    for (const folder of children) {
      rows.push({ folder, depth });
      if (depth < FOLDER_DEPTH - 1) walk(folder.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

/** The folder and its parents, outermost first. */
export function folderPath(folders: readonly SavedFolder[], id: string) {
  const path: SavedFolder[] = [];
  let folder = folders.find((each) => each.id === id);
  while (folder !== undefined && path.length <= FOLDER_DEPTH) {
    path.unshift(folder);
    const parent: string | null = folder.parent_id;
    folder = folders.find((each) => each.id === parent);
  }
  return path;
}

type Target = { kind: ResourceKind | "block"; target: string };
/** A block of a page as the space keeps it. */
export type BlockInput = {
  page: string;
  place: string;
  filters: Record<string, string | string[]> | null;
  folder: string | null;
  name?: string | null;
};
/** A pin's kind is a resource kind or a saved view. */
type PinTarget = Pick<Pin, "kind" | "target">;

/**
 * Every change a person makes to what they saved, each refreshing every list
 * and state it can change. A refusal reaches the caller as an ApiError.
 */
export function useSavedActions() {
  const client = useQueryClient();
  const onSettled = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["saved"] }),
      client.invalidateQueries({ queryKey: ["pins"] }),
    ]);
  };
  const pin = useMutation({
    mutationFn: ({ kind, target }: PinTarget) =>
      read(api.POST("/api/v1/me/pins", { body: { kind, target } })),
    onSettled,
  });
  const unpin = useMutation({
    mutationFn: ({ kind, target }: PinTarget) =>
      read(
        api.DELETE("/api/v1/me/pins", { params: { query: { kind, target } } }),
      ),
    onSettled,
  });
  const file = useMutation({
    mutationFn: ({
      kind,
      target,
      folder,
    }: Target & { folder: string | null }) =>
      read(
        api.PUT("/api/v1/me/saved/items", {
          body: {
            kind: kind === "block" ? kind : apiKind(kind),
            target,
            folder_id: folder,
          },
        }),
      ),
    onSettled,
  });
  const unfile = useMutation({
    mutationFn: ({ kind, target }: Target) =>
      read(
        api.DELETE("/api/v1/me/saved/items", {
          params: {
            query: { kind: kind === "block" ? kind : apiKind(kind), target },
          },
        }),
      ),
    onSettled,
  });
  /** Puts one block of a page in a section. */
  const addBlock = useMutation({
    mutationFn: ({ page, place, filters, folder, name }: BlockInput) =>
      read(
        api.POST("/api/v1/me/saved/blocks", {
          body: {
            page,
            place,
            filters,
            folder_id: folder,
            ...(name == null ? {} : { name }),
          },
        }),
      ),
    onSettled,
  });
  /** Moves an item to a section or a place in it, or renames it. */
  const updateItem = useMutation({
    mutationFn: ({
      kind,
      target,
      ...change
    }: Pick<SavedItem, "kind" | "target"> & {
      folder_id?: string | null;
      index?: number;
      name?: string | null;
    }) =>
      read(
        api.PATCH("/api/v1/me/saved/items", {
          body: { kind, target, ...change },
        }),
      ),
    onSettled,
  });
  /** Puts a section at a place among its siblings. */
  const placeFolder = useMutation({
    mutationFn: ({ id, index }: { id: string; index: number }) =>
      read(
        api.PATCH("/api/v1/me/saved/folders/{id}", {
          params: { path: { id } },
          body: { index },
        }),
      ),
    onSettled,
  });
  const createFolder = useMutation({
    mutationFn: ({ name, parent }: { name: string; parent: string | null }) =>
      read(
        api.POST("/api/v1/me/saved/folders", {
          body: { name, parent_id: parent },
        }),
      ),
    onSettled,
  });
  const renameFolder = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      read(
        api.PATCH("/api/v1/me/saved/folders/{id}", {
          params: { path: { id } },
          body: { name },
        }),
      ),
    onSettled,
  });
  const deleteFolder = useMutation({
    mutationFn: (id: string) =>
      read(
        api.DELETE("/api/v1/me/saved/folders/{id}", {
          params: { path: { id } },
        }),
      ),
    onSettled,
  });
  const restoreFolder = useMutation({
    mutationFn: (undo: FolderUndo) =>
      read(api.POST("/api/v1/me/saved/folders/restore", { body: { undo } })),
    onSettled,
  });
  return {
    pin,
    unpin,
    file,
    unfile,
    addBlock,
    updateItem,
    placeFolder,
    createFolder,
    renameFolder,
    deleteFolder,
    restoreFolder,
  };
}
