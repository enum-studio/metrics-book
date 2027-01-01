import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { ListPlus, Plus, X } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { api, ApiError, read } from "../api/client";
import type { paths } from "../api/schema";
import { Popover } from "../shell/popover";
import { choiceWords, sentence } from "../shell/text";
import { meQuery } from "../shell/theme";
import { useViewing } from "../shell/viewing";
import { columnsOf, tableSortColumn } from "@metrics-book/charts/page-queries";
import { BarFoldContext } from "./bar-fit";
import {
  blockChoices,
  isBlockChoiceKey,
  isTableSplitKey,
  tableSplitKeys,
  tableSplitsOf,
  withTableSplit,
} from "./filters";
import type { Page } from "./data";
import { useFilterNameOf } from "./value-names";
import "./views.css";

const route = getRouteApi("/shell/wide/pages/$");

type Listed =
  paths["/api/v1/me/views"]["get"]["responses"][200]["content"]["application/json"];
export type SavedView = Listed["views"][number];
type FilterValues = Record<string, string | string[]>;

/** The signed-in person's own views of one page, by its path. */
export const viewsQuery = (page: string) =>
  queryOptions({
    queryKey: ["me", "views", page],
    queryFn: () =>
      read(api.GET("/api/v1/me/views", { params: { query: { page } } })),
  });

/**
 * Only the page's declared filters, each as text or a list of text; an empty
 * text is a dimension's default the person cleared. A stored view is data,
 * not a location: any other key it holds is dropped here, so it never reaches
 * the address.
 */
export function declaredFilters(
  stored: unknown,
  filters: readonly string[],
): FilterValues {
  const kept: FilterValues = {};
  if (typeof stored !== "object" || stored === null) return kept;
  for (const name of filters) {
    if (!Object.hasOwn(stored, name)) continue;
    const value: unknown = Reflect.get(stored, name);
    if (typeof value === "string") kept[name] = value;
    else if (Array.isArray(value)) {
      const list = value.filter(
        (each): each is string => typeof each === "string" && each !== "",
      );
      if (list.length > 0) kept[name] = list;
    }
  }
  return kept;
}

type Choices = ReturnType<typeof blockChoices>;

/** What a view keeps of an address: the page's filters, and what is chosen on its trends and tables. */
const viewValues = (
  stored: unknown,
  filters: readonly string[],
): FilterValues => ({
  ...declaredFilters(stored, filters),
  ...(typeof stored === "object" &&
    stored !== null &&
    blockChoices({ ...stored })),
});

/** Two sets of values hold the same filters, in any order of keys or of a list's values. */
export function sameFilters(left: FilterValues, right: FilterValues): boolean {
  const key = (values: FilterValues) =>
    JSON.stringify(
      Object.keys(values)
        .sort()
        .map((name) => {
          const value = values[name] ?? [];
          return [name, (Array.isArray(value) ? [...value] : [value]).sort()];
        }),
    );
  return key(left) === key(right);
}

/** A first name for the view from what it filters, which the person may change. */
function suggestName(
  values: FilterValues,
  filters: readonly string[],
  drawn: Choices,
  nameOf: (value: string, filter: string) => string,
): string {
  const parts = filters.flatMap((name) => {
    const value = values[name];
    if (value === undefined) return [];
    if (value === "") return [`All ${sentence(name).toLowerCase()} values`];
    if (!Array.isArray(value)) return [sentence(value)];
    return value.length <= 2
      ? [value.map((each) => nameOf(each, name)).join(" and ")]
      : [`${String(value.length)} ${sentence(name).toLowerCase()} values`];
  });
  const words = new Set(Object.values(drawn).map(choiceWords));
  parts.push(...[...words].map((each) => `by ${each}`));
  const name = parts.join(", ").slice(0, 60);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The api's refusal as a person reads it: what went wrong, then what would pass. */
function refusalText(error: unknown, fallback: string): string {
  if (!(error instanceof ApiError)) return fallback;
  if (error.kind === "views.limit_reached")
    return "You have 100 saved views on your account. Delete one to save another.";
  if (error.kind === "invalid_body" && error.detail?.field === "search_params")
    return "This view holds too many filters to save. Remove some, then save again.";
  const suggestion = error.detail?.suggestion;
  if (error.message === "") return fallback;
  return suggestion ? `${error.message} ${suggestion}` : error.message;
}

/** How long a deleted view can be brought back. */
const UNDO_MS = 6000;
/** Where focus goes when no tab is left to hold it; no view has this id. */
const UNDO = "undo";

/**
 * The person's own views of the page, at the end of its filters: the page with
 * no saved filters, then each view. Someone with none sees only Save view, and
 * that once a filter is changed. A tab applies its view's declared filters on
 * this same route; the stored page path and any undeclared key are ignored.
 * Saving and deleting show only once the api has listed the person's views,
 * so a demo visitor, an impersonation or a service account sees neither.
 */
export function ViewTabs({
  path,
  filters,
  needed = [],
  choices = {},
  sections = [],
  className,
}: {
  path: string;
  filters: readonly string[];
  /** The filters the page reads nothing without: a tab that names none keeps them. */
  needed?: readonly string[];
  /** What the page's trends and tables are drawn by, for a new view's name. */
  choices?: Choices;
  sections?: Page["sections"];
  /** The views part's own class in the layout. */
  className?: string | undefined;
}) {
  const me = useQuery(meQuery);
  const viewing = useViewing();
  const row = { path, filters, needed, choices, sections, className };
  // Only a person has views of their own; anyone else would only collect a
  // 401. While viewing as someone else, each request would also be audited as
  // a refusal, so the list waits until the browser is on its own account.
  if (me.data?.kind !== "person")
    return <TabRow {...row} views={[]} editable={false} />;
  // If the context cannot be read, say so rather than show only Default.
  if (viewing.isError)
    return (
      <TabRow
        {...row}
        views={[]}
        editable={false}
        failed
        retry={() => {
          void viewing.refetch();
        }}
      />
    );
  if (viewing.data !== null)
    return <TabRow {...row} views={[]} editable={false} />;
  return <OwnViews {...row} />;
}

type RowProps = {
  path: string;
  filters: readonly string[];
  needed: readonly string[];
  choices: Choices;
  sections: Page["sections"];
  className?: string | undefined;
};

function OwnViews(row: RowProps) {
  const views = useQuery(viewsQuery(row.path));
  return (
    <TabRow
      {...row}
      views={views.data?.views ?? []}
      editable={views.data !== undefined}
      failed={
        views.isError &&
        !(
          views.error instanceof ApiError &&
          (views.error.status === 401 || views.error.status === 403)
        )
      }
      retry={() => {
        void views.refetch();
      }}
    />
  );
}

function TabRow({
  path,
  filters,
  needed,
  choices,
  sections,
  className,
  views,
  editable,
  failed = false,
  retry,
}: RowProps & {
  views: readonly SavedView[];
  editable: boolean;
  failed?: boolean;
  retry?: () => void;
}) {
  const nameOf = useFilterNameOf();
  const client = useQueryClient();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const row = useRef<HTMLDivElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);
  const [focus, setFocus] = useState<string | null>(null);
  const [undoable, setUndoable] = useState<SavedView | null>(null);
  const [holding, setHolding] = useState(false);
  const key = viewsQuery(path).queryKey;

  const splitKeys = tableSplitKeys(sections);
  const tables = sections.flatMap(({ blocks }, section) =>
    blocks.flatMap(({ table }, block) => {
      const place = `${String(section)}.${String(block)}`;
      const key = splitKeys[place];
      return key === undefined ||
        typeof table !== "object" ||
        table === null ||
        Array.isArray(table)
        ? []
        : [{ key, place, table }];
    }),
  );
  function offered(values: FilterValues): FilterValues {
    return Object.fromEntries(
      Object.entries(values).filter(
        ([key, value]) =>
          !isTableSplitKey(key) ||
          tables.some(
            (each) =>
              each.key === key &&
              tableSplitsOf(each.table).some((split) => split.rows === value),
          ),
      ),
    );
  }
  const current = offered(viewValues(search, filters));
  const tabs = views.map((view) => ({
    id: view.id,
    name: view.name,
    values: offered(viewValues(view.search_params, filters)),
  }));
  // What the page needs is always chosen, so it alone is no view of its own,
  // and a tab that names no value for it keeps the one on the page.
  const held = declaredFilters(current, needed);
  const bare = Object.keys(current).length === Object.keys(held).length;
  const matched =
    Object.keys(current).length === 0
      ? ""
      : tabs.find((tab) => sameFilters({ ...held, ...tab.values }, current))
          ?.id;
  const active = matched ?? (bare ? "" : undefined);

  // A saved tab appears once the list updates; focus moves to it then.
  useEffect(() => {
    if (focus === null) return;
    const target = row.current?.querySelector<HTMLElement>(
      focus === UNDO
        ? ".views-undo button"
        : `[data-view="${CSS.escape(focus)}"]`,
    );
    if (target === null || target === undefined) return;
    target.focus();
    setFocus(null);
  }, [focus, views]);

  const apply = (chosen: FilterValues) => {
    setSaving(false);
    void navigate({
      search: (previous) => {
        const remove = new Set(filters);
        for (const { table, key, place } of tables) {
          const old = withTableSplit(table, previous[key]);
          if (old.rows === withTableSplit(table, chosen[key]).rows) continue;
          const prefix = `table.${place}.`;
          const sort = tableSortColumn(
            columnsOf(old),
            previous[`${prefix}sort`],
          );
          const clear = [
            "search",
            "segment",
            "page",
            "open",
            "openall",
            "closed",
          ];
          if (!sort || sort.kind === "dimension")
            clear.push("sort", "direction");
          for (const field of clear) remove.add(prefix + field);
        }
        const kept = Object.fromEntries(
          Object.entries(previous).filter(
            ([name]) => !remove.has(name) && !isBlockChoiceKey(name),
          ),
        );
        return { ...kept, ...held, ...chosen };
      },
    });
  };

  const remove = useMutation({
    mutationFn: (view: SavedView) =>
      read(
        api.DELETE("/api/v1/me/views/{id}", {
          params: { path: { id: view.id } },
        }),
      ),
    onMutate: () => {
      restore.reset();
      setUndoable(null);
    },
    onSuccess: (_removed, view) => {
      client.setQueryData(key, (data) =>
        data === undefined
          ? data
          : { views: data.views.filter((each) => each.id !== view.id) },
      );
      // With the last view gone its row is too, so focus goes to Undo.
      setFocus(views.some((each) => each.id !== view.id) ? "" : UNDO);
      setUndoable(view);
    },
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  });

  const restore = useMutation({
    mutationFn: (view: SavedView) =>
      read(
        api.POST("/api/v1/me/views", {
          body: {
            name: view.name,
            page_path: path,
            search_params: view.search_params,
          },
        }),
      ),
    onSuccess: (view) => {
      client.setQueryData(key, (data) => ({
        views: [...(data?.views ?? []), view],
      }));
      void client.invalidateQueries({ queryKey: key });
      setUndoable(null);
      setFocus(view.id);
    },
  });

  // A deleted view can be brought back for a few seconds. The clock waits
  // while Undo is in flight, while its refusal is shown, and while focus is
  // inside the notice, so the notice never leaves under a keyboard user.
  const idle = !restore.isPending && restore.error === null && !holding;
  useEffect(() => {
    if (undoable === null || !idle) return;
    const timer = setTimeout(() => {
      setUndoable(null);
    }, UNDO_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [undoable, idle]);
  useEffect(() => {
    if (undoable === null) setHolding(false);
  }, [undoable]);

  const savable = editable && matched === undefined;
  // In a folded bar it is a row of the menu, and its form stands under the
  // button that opens that.
  const fold = useContext(BarFoldContext);
  // Nothing to choose, save, undo or say: no empty place in the bar.
  if (
    tabs.length === 0 &&
    !savable &&
    !failed &&
    undoable === null &&
    remove.error === null
  )
    return null;
  return (
    <div
      ref={row}
      className={className ? `views-bar ${className}` : "views-bar"}
      data-views
      data-mb-part="views"
    >
      <div className="views-line">
        {(tabs.length > 0 || failed) && (
          <div className="views" role="group" aria-label="Saved views">
            {tabs.length > 0 && (
              <button
                type="button"
                className="view-tab"
                data-view=""
                aria-pressed={active === ""}
                onClick={() => {
                  apply({});
                }}
              >
                Default
              </button>
            )}
            {tabs.map((tab) => (
              <span key={tab.id} className="view-group">
                <button
                  type="button"
                  className="view-tab"
                  data-view={tab.id}
                  aria-pressed={active === tab.id}
                  title={tab.name}
                  onClick={() => {
                    apply(tab.values);
                  }}
                >
                  <span className="view-name">{tab.name}</span>
                </button>
                {editable && (
                  <button
                    type="button"
                    className="view-del"
                    aria-label={`Delete the view ${tab.name}`}
                    title="Delete view"
                    disabled={remove.isPending}
                    onClick={() => {
                      const view = views.find((each) => each.id === tab.id);
                      if (view !== undefined) remove.mutate(view);
                    }}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </span>
            ))}
            {failed && (
              <span className="views-failed" role="status">
                Your saved views could not load.
                <button type="button" className="view-link" onClick={retry}>
                  Retry
                </button>
              </span>
            )}
          </div>
        )}
        {savable && (
          <>
            {tabs.length > 0 && (
              <span className="view-sep" aria-hidden="true" />
            )}
            <button
              ref={saveButton}
              type="button"
              className="view-tab view-new"
              aria-haspopup="dialog"
              aria-expanded={saving}
              onClick={() => {
                setSaving(!saving);
              }}
            >
              <Plus size={16} aria-hidden="true" />
              Save view
            </button>
            {fold !== null &&
              createPortal(
                <button
                  type="button"
                  className="opt-row"
                  aria-haspopup="dialog"
                  onClick={() => {
                    // The form opens over the page, not in the menu.
                    flushSync(fold.close);
                    setSaving(true);
                  }}
                >
                  <ListPlus size={16} aria-hidden="true" />
                  <span>Save view</span>
                </button>,
                fold.views,
              )}
          </>
        )}
      </div>
      {remove.error !== null && (
        <p className="views-error" role="alert">
          {refusalText(remove.error, "The view could not be deleted.")}
        </p>
      )}
      <div
        className="views-undo"
        role="status"
        onFocus={() => {
          setHolding(true);
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget))
            setHolding(false);
        }}
      >
        {undoable !== null && (
          <>
            <span>Deleted {undoable.name}.</span>
            <button
              type="button"
              className="view-link"
              disabled={restore.isPending}
              onClick={() => {
                restore.mutate(undoable);
              }}
            >
              Undo
            </button>
            {restore.error !== null && (
              <span>
                {refusalText(restore.error, "The view could not be restored.")}
              </span>
            )}
          </>
        )}
      </div>
      <Popover
        anchor={fold?.more ?? saveButton}
        open={saving && savable}
        title="Save this view"
        onClose={() => {
          setSaving(false);
        }}
      >
        <SaveForm
          path={path}
          values={current}
          suggested={suggestName(current, filters, choices, nameOf)}
          close={() => {
            setSaving(false);
          }}
          saved={(view) => {
            client.setQueryData(key, (data) => ({
              views: [...(data?.views ?? []), view],
            }));
            void client.invalidateQueries({ queryKey: key });
            setSaving(false);
            setFocus(view.id);
          }}
        />
      </Popover>
    </div>
  );
}

function SaveForm({
  path,
  values,
  suggested,
  close,
  saved,
}: {
  path: string;
  values: FilterValues;
  suggested: string;
  close: () => void;
  saved: (view: SavedView) => void;
}) {
  const [name, setName] = useState(suggested);
  const fieldId = useId();
  const refusalId = useId();
  const save = useMutation({
    mutationFn: (body: { name: string }) =>
      read(
        api.POST("/api/v1/me/views", {
          body: { name: body.name, page_path: path, search_params: values },
        }),
      ),
    onSuccess: saved,
  });
  const refused = save.error !== null;
  return (
    <form
      className="view-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({ name: name.trim() });
      }}
    >
      <label className="view-field" htmlFor={fieldId}>
        Name
      </label>
      <input
        id={fieldId}
        className="field"
        name="name"
        autoComplete="off"
        maxLength={60}
        value={name}
        aria-invalid={refused}
        aria-describedby={refused ? refusalId : undefined}
        onFocus={(event) => {
          event.currentTarget.select();
        }}
        onChange={(event) => {
          setName(event.target.value);
          if (refused) save.reset();
        }}
      />
      {refused && (
        <p id={refusalId} className="view-refusal" role="alert">
          {refusalText(save.error, "The view could not be saved.")}
        </p>
      )}
      <p className="view-note">
        Saves the period, the comparison and every filter.
      </p>
      <div className="view-foot">
        <button type="button" className="mb-button" onClick={close}>
          Cancel
        </button>
        <button
          type="submit"
          className="mb-button primary"
          disabled={save.isPending}
        >
          Save view
        </button>
      </div>
    </form>
  );
}
