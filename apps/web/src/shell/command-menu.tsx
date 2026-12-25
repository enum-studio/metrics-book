import { queryOptions, useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import {
  BookOpen,
  BookOpenText,
  Box,
  CalendarRange,
  ChartNoAxesCombined,
  ChevronsLeft,
  ChevronsRight,
  Filter,
  Bell,
  Keyboard,
  LayoutDashboard,
  Link as LinkIcon,
  Monitor,
  Moon,
  Repeat2,
  Search,
  Sigma,
  Sun,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api, read } from "../api/client";
import { treeQuery } from "../api/catalog";
import { words as formulaWords } from "../catalog/formula/formula";
import { splitMetricName } from "../catalog/metric/identity";
import { blockLink, blockTarget } from "../search/block-link";
import { brandQuery } from "./brand";
import "./command-menu.css";
import {
  filterCommand,
  openShortcuts,
  useOnDashboard,
  useShellPages,
  wideScreen,
} from "./keys";
import { useSideCollapsed, useThemeChoice } from "./nav";
import { sentence } from "./text";
import { sectionOn, type Section, useUi } from "./ui";
import { demoTheme, type ThemeChoice } from "./theme";

const SEARCH_WAIT_MS = 150;
const METRIC_LIMIT = 8;
/** The charts and tables pages answer with: a few, above the pages themselves. */
const BLOCK_ROWS = 3;
/** Half for names, half for metrics, and more of one where the other has few. */
const MENU_LIMIT = 2 * METRIC_LIMIT;
const NOTICE_MS = 4000;

/* ---------- A short message after an action, read out by screen readers ---------- */

let notice = "";
let noticeTimer: number | undefined;
const noticeListeners = new Set<() => void>();
function subscribeNotice(listener: () => void) {
  noticeListeners.add(listener);
  return () => {
    noticeListeners.delete(listener);
  };
}
/** Shows a short message at the bottom of the screen and reads it out. */
export function announce(message: string) {
  notice = message;
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    notice = "";
    for (const listener of noticeListeners) listener();
  }, NOTICE_MS);
  for (const listener of noticeListeners) listener();
}
/** The live region `announce` writes to; always present so a change is read out. */
export function Announcement() {
  const message = useSyncExternalStore(subscribeNotice, () => notice);
  return (
    <div role="status" aria-live="polite" className="command-notice-region">
      {message !== "" && <p className="command-notice">{message}</p>}
    </div>
  );
}

/* ---------- Copy a link ---------- */

/** The clipboard API, or a selected textarea where the browser refuses it (plain http, an old browser). */
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch (error) {
    const field = document.createElement("textarea");
    field.value = text;
    field.readOnly = true;
    field.className = "command-copy-field";
    document.body.append(field);
    field.select();
    // The fallback for a browser without the clipboard API; nothing replaces execCommand there.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const copied = document.execCommand("copy");
    field.remove();
    if (!copied)
      throw new Error("The browser refused to copy the link", {
        cause: error,
      });
  }
}

/* ---------- Matching ---------- */

export function queryWords(query: string) {
  return query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
}
const matches = (text: string, words: string[]) =>
  words.every((word) => text.toLowerCase().includes(word));

/** The label with each matched word marked, as elements: no HTML is parsed. */
export function Highlight({ text, words }: { text: string; words: string[] }) {
  const lower = text.toLowerCase();
  const marked = Array.from(text, () => false);
  for (const word of words) {
    const start = lower.indexOf(word);
    if (start >= 0)
      for (let index = start; index < start + word.length; index++)
        marked[index] = true;
  }
  const parts: { text: string; marked: boolean }[] = [];
  for (const [index, character] of Array.from(text).entries()) {
    const last = parts.at(-1);
    const on = marked[index] === true;
    if (last?.marked === on) last.text += character;
    else parts.push({ text: character, marked: on });
  }
  return (
    <>
      {parts.map((part, index) =>
        part.marked ? <mark key={index}>{part.text}</mark> : part.text,
      )}
    </>
  );
}

/* ---------- Rows ---------- */

type Row = {
  id: string;
  label: string;
  /** What the row is, shown on touch screens and to every screen reader. */
  kind: string;
  icon: LucideIcon;
  /** The shortcut, shown as keys on a pointer device. */
  keys?: string[];
  /** Extra words that find an action: "dark" finds the dark theme. */
  keywords?: string;
  /** The raw name, where the label is the name in words. */
  title?: string;
  run: () => void;
};
type Group = { title: string; rows: Row[] };
/** The menu's rows, and the kinds of entity this search did not look through. */
type Found = { groups: Group[]; unsearched: string[] };

/** The metrics the app's search finds for `q`: by name, alias and meaning. */
export const metricSearch = (q: string) =>
  queryOptions({
    queryKey: ["search", "command-menu", q],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/search", {
          params: { query: { q, kinds: "metric", limit: METRIC_LIMIT } },
          signal,
        }),
      ),
  });

/** What ⌘K finds for `q`: partners, stores and the like by name, charts and tables on pages, and metrics. */
const menuSearch = (q: string, kinds: string) =>
  queryOptions({
    queryKey: ["search", "command-menu", q, kinds],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/search", {
          params: { query: { q, kinds, limit: MENU_LIMIT } },
          signal,
        }),
      ),
  });

const THEMES: { theme: ThemeChoice; label: string; icon: LucideIcon }[] = [
  { theme: "light", label: "Use the light theme", icon: Sun },
  { theme: "dark", label: "Use the dark theme", icon: Moon },
  { theme: "system", label: "Use the system theme", icon: Monitor },
];

/**
 * ⌘K's menu: a combobox over a listbox in a modal dialog. Empty, it lists
 * where to go and what to do; typed, what carries that name, the matching
 * pages, metrics and actions, and last a row that searches everything.
 */
export function CommandMenu({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (element === null) return;
    if (open && !element.open) {
      element.showModal();
      // The field mounts inside the closed dialog, where it cannot take focus.
      element.querySelector<HTMLInputElement>("[role=combobox]")?.focus();
    } else if (!open && element.open) element.close();
  }, [open]);
  return (
    <dialog
      ref={dialog}
      aria-label="Search and commands"
      className="command-menu"
      data-material-layer="panel"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      {open && (
        <MenuBody
          close={() => {
            if (dialog.current?.open) dialog.current.close();
            onClose();
          }}
        />
      )}
    </dialog>
  );
}

function useRows(query: string, close: () => void): Found {
  const navigate = useNavigate();
  const ui = useUi();
  const on = (section: Section) => sectionOn(ui, section);
  const pages = useShellPages();
  const onDashboard = useOnDashboard();
  const [collapsed, setCollapsed] = useSideCollapsed();
  const theme = useThemeChoice({
    onError: (error) => {
      announce(`The theme was not saved: ${error.message}`);
    },
  });
  const { data: brand } = useQuery(brandQuery);
  const { data: tree } = useQuery(treeQuery);
  const words = queryWords(query);
  const [searched, setSearched] = useState(query.trim());
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearched(query.trim());
    }, SEARCH_WAIT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [query]);
  const kinds = [
    ...(on("pages") ? ["entity"] : []),
    ...(on("catalog") ? ["metric"] : []),
    ...(on("pages") ? ["block"] : []),
  ].join(",");
  const found = useQuery({
    ...menuSearch(searched, kinds),
    enabled: searched !== "" && kinds !== "",
  });
  const run = (action: () => void) => () => {
    close();
    action();
  };

  const firstDashboard = pages.find((page) => page.kind === "dashboard");
  const goTo: Row[] = [
    ...(on("pages") ? pages : []).map((page) => ({
      id: `page:${page.path}`,
      label: page.title,
      kind: sentence(page.kind),
      icon: page.kind === "guide" ? BookOpenText : LayoutDashboard,
      keys: page === firstDashboard ? ["G", "H"] : undefined,
      run: run(() => {
        void navigate({ to: "/pages/$", params: { _splat: page.path } });
      }),
    })),
    ...(on("catalog")
      ? [
          {
            id: "go:catalog",
            label: "Catalog",
            kind: "Page",
            icon: BookOpen,
            keys: ["G", "C"],
            run: run(() => {
              void navigate({ to: "/catalog" });
            }),
          },
        ]
      : []),
    ...(on("search")
      ? [
          {
            id: "go:search",
            label: "Search",
            kind: "Page",
            icon: Search,
            keys: ["G", "S"],
            run: run(() => {
              void navigate({ to: "/search", search: { q: "" } });
            }),
          },
        ]
      : []),
    ...(theme.me?.kind === "person" && on("inbox")
      ? [
          {
            id: "go:inbox",
            label: "Alerts",
            kind: "Page",
            icon: Bell,
            keys: ["G", "I"],
            run: run(() => {
              void navigate({ to: "/inbox" });
            }),
          },
        ]
      : []),
    ...(on("reports")
      ? [
          {
            id: "go:reports",
            label: "Reports",
            kind: "Page",
            icon: ChartNoAxesCombined,
            keys: ["G", "R"],
            run: run(() => {
              void navigate({ to: "/reports/$", params: { _splat: "" } });
            }),
          },
        ]
      : []),
  ];

  const current =
    theme.me?.kind === "anonymous"
      ? (demoTheme() ?? "system")
      : theme.me?.theme;
  const actions: Row[] = [
    ...(onDashboard
      ? [
          {
            id: "action:period",
            label: "Change the period",
            kind: "Action",
            icon: CalendarRange,
            keywords: "period date range time",
            run: run(() => {
              filterCommand("open-period");
            }),
          },
          {
            id: "action:filter",
            label: "Add a filter",
            kind: "Action",
            icon: Filter,
            keys: ["F"],
            keywords: "filter dimension",
            run: run(() => {
              filterCommand("add-filter");
            }),
          },
          {
            id: "action:compare",
            label: "Compare, on or off",
            kind: "Action",
            icon: Repeat2,
            keys: ["C"],
            keywords: "compare comparison previous last year",
            run: run(() => {
              filterCommand("toggle-compare");
            }),
          },
        ]
      : []),
    {
      id: "action:copy-link",
      label: "Copy link to this page",
      kind: "Action",
      icon: LinkIcon,
      keywords: "share url address",
      run: run(() => {
        // A block a link arrived at is not part of the view.
        copyText(window.location.href.replace(/#block=[^#]*$/u, "")).then(
          () => {
            announce("Link copied");
          },
          (error: unknown) => {
            announce(
              error instanceof Error
                ? error.message
                : "The browser refused to copy the link",
            );
          },
        );
      }),
    },
    ...(brand !== undefined && brand.modes.length > 1
      ? THEMES.filter((each) => each.theme !== current).map((each) => ({
          id: `action:theme-${each.theme}`,
          label: each.label,
          kind: "Action",
          icon: each.icon,
          keywords: "theme appearance mode colour color",
          run: run(() => {
            theme.choose(each.theme);
          }),
        }))
      : []),
    ...(wideScreen()
      ? [
          {
            id: "action:sidebar",
            label: collapsed ? "Expand the sidebar" : "Collapse the sidebar",
            kind: "Action",
            icon: collapsed ? ChevronsRight : ChevronsLeft,
            keys: ["["],
            keywords: "sidebar navigation rail",
            run: run(() => {
              setCollapsed(!collapsed);
            }),
          },
        ]
      : []),
    {
      id: "action:shortcuts",
      label: "Keyboard shortcuts",
      kind: "Action",
      icon: Keyboard,
      keys: ["?"],
      keywords: "help keys hotkeys",
      run: run(openShortcuts),
    },
  ];

  if (words.length === 0)
    return {
      groups: [
        { title: "Go to", rows: goTo },
        { title: "Actions", rows: actions },
      ],
      unsearched: [],
    };

  const labels = new Map(
    (tree?.domains ?? []).flatMap((domain) =>
      domain.metrics.map((metric) => [metric.name, metric.label] as const),
    ),
  );
  const answer =
    searched === query.trim() && kinds !== "" ? found.data : undefined;
  const hits = answer?.anchors ?? [];
  const nameRows: Row[] = hits
    .filter((hit) => hit.kind === "entity")
    .map((hit) => ({
      id: hit.id,
      label: hit.name,
      kind: hit.summary,
      icon: Box,
      run: run(() => {
        void navigate({
          to: "/pages/$",
          params: { _splat: hit.id.replace(/^entity:/u, "") },
        });
      }),
    }));
  const metricRows: Row[] = hits
    .filter((hit) => hit.kind === "metric")
    .map((hit) => {
      const name = hit.id.replace(/^[^:]+:/u, "");
      return {
        id: `metric:${hit.id}`,
        label: labels.get(hit.name) ?? sentence(formulaWords(hit.name)),
        title: hit.name,
        kind: "Metric",
        icon: Sigma,
        run: run(() => {
          if (hit.from_template)
            void navigate({
              to: "/catalog/lineage/$node",
              params: { node: hit.id },
            });
          else
            void navigate({
              to: "/catalog/metrics/$dataset/$metric",
              params: splitMetricName(name),
            });
        }),
      };
    });
  // Only a chart that holds enough of what was typed: the menu has no line
  // that could say a weaker one is no answer.
  const blockRows: Row[] = hits
    .flatMap((hit) => {
      const target = hit.strong === true ? blockTarget(hit) : undefined;
      return target === undefined ? [] : [{ hit, target }];
    })
    .slice(0, BLOCK_ROWS)
    .map(({ hit, target }) => ({
      id: hit.id,
      label: hit.name,
      kind: hit.page?.title ?? "Chart",
      icon: LayoutDashboard,
      run: run(() => {
        void navigate(blockLink(target));
      }),
    }));
  const trimmed = query.trim();
  const groups: Group[] = [
    { title: "By name", rows: nameRows },
    { title: "On your pages", rows: blockRows },
    {
      title: "Pages",
      rows: goTo.filter((row) => matches(`${row.label} ${row.kind}`, words)),
    },
    { title: "Metrics", rows: metricRows },
    {
      title: "Actions",
      rows: actions.filter((row) =>
        matches(`${row.label} ${row.keywords ?? ""}`, words),
      ),
    },
    {
      title: "Search",
      rows: on("search")
        ? [
            {
              id: "search:everything",
              label: `Search everything for "${trimmed}"`,
              kind: "Search",
              icon: Search,
              run: run(() => {
                void navigate({ to: "/search", search: { q: trimmed } });
              }),
            },
          ]
        : [],
    },
  ].filter((group) => group.rows.length > 0);
  return { groups, unsearched: answer?.unsearched ?? [] };
}

function MenuBody({ close }: { close: () => void }) {
  const [query, setQuery] = useState("");
  // The row the reader moved to, by its id: rows that arrive later, above it,
  // never change what Enter opens. Null is the first row.
  const [active, setActive] = useState<string | null>(null);
  const { groups, unsearched } = useRows(query, close);
  const rows = groups.flatMap((group) => group.rows);
  const list = useId();
  const optionId = (index: number) => `${list}-option-${String(index)}`;
  const shown =
    rows.length === 0
      ? -1
      : Math.max(
          0,
          rows.findIndex((row) => row.id === active),
        );
  const move = (index: number) => {
    setActive(rows[index]?.id ?? null);
  };
  const words = queryWords(query);
  const path = useLocation({ select: (location) => location.pathname });
  const opened = useRef(path);
  // A route change behind the menu (the back button) closes it.
  useEffect(() => {
    if (path !== opened.current) close();
  }, [path, close]);
  useEffect(() => {
    if (shown >= 0)
      document
        .getElementById(`${list}-option-${String(shown)}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [shown, list]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const count = rows.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (count === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      move((((shown + step) % count) + count) % count);
    } else if (event.key === "Home" && count > 0) {
      event.preventDefault();
      move(0);
    } else if (event.key === "End" && count > 0) {
      event.preventDefault();
      move(count - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      rows[shown]?.run();
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };

  let index = -1;
  return (
    <div className="command-body">
      <div className="command-top">
        <Search
          size={18}
          strokeWidth={1.5}
          aria-hidden="true"
          className="command-top-icon"
        />
        <input
          type="text"
          role="combobox"
          aria-label="Search or run a command"
          aria-expanded="true"
          aria-controls={list}
          aria-autocomplete="list"
          aria-activedescendant={shown >= 0 ? optionId(shown) : undefined}
          placeholder="Search or run a command"
          autoComplete="off"
          spellCheck={false}
          className="command-field"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(null);
          }}
          onKeyDown={onKeyDown}
        />
        <kbd className="kbd command-escape" aria-hidden="true">
          Esc
        </kbd>
        <button
          type="button"
          aria-label="Close"
          className="icon-button command-close"
          onClick={close}
        >
          <X size={18} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      <div
        id={list}
        role="listbox"
        aria-label="Results"
        className="command-results thin-scroll"
      >
        {groups.map((group) => (
          <div key={group.title} role="group" aria-label={group.title}>
            <p className="command-heading" aria-hidden="true">
              {group.title}
            </p>
            {group.rows.map((row) => {
              index += 1;
              const own = index;
              const Icon = row.icon;
              return (
                <div
                  key={row.id}
                  id={optionId(own)}
                  role="option"
                  aria-selected={own === shown}
                  title={row.title}
                  className="command-row"
                  onPointerMove={() => {
                    if (own !== shown) move(own);
                  }}
                  onPointerDown={(event) => {
                    // Keep the caret in the field, so the keys still work after a click.
                    event.preventDefault();
                  }}
                  onClick={row.run}
                >
                  <Icon
                    size={16}
                    strokeWidth={1.5}
                    aria-hidden="true"
                    className="command-row-icon"
                  />
                  <span className="command-label">
                    <Highlight text={row.label} words={words} />
                  </span>
                  {row.keys !== undefined && (
                    <span className="command-keys" aria-hidden="true">
                      {row.keys.map((key) => (
                        <kbd key={key} className="kbd">
                          {key}
                        </kbd>
                      ))}
                    </span>
                  )}
                  <span className="command-kind">{row.kind}</span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {unsearched.length > 0 && (
        <p className="command-note">
          Not searched by name: {unsearched.join(", ")}.
        </p>
      )}
      <div className="command-foot" aria-hidden="true">
        <span>
          <kbd className="kbd">↑</kbd>
          <kbd className="kbd">↓</kbd> move
        </span>
        <span>
          <kbd className="kbd">↵</kbd> open
        </span>
        <span>
          <kbd className="kbd">?</kbd> shortcuts
        </span>
      </div>
    </div>
  );
}
