import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { pagesOf } from "../apps/contract";
import { isGuidePage, shellQuery, type ShellPage } from "../pages/data";
import "./command-menu.css";
import { useHasSidebar, useSideCollapsed } from "./nav";
import { meQuery } from "./theme";
import { entryOn, sectionOn, uiOf, useUi } from "./ui";

/** What the command menu and `f`, `c` ask of a dashboard's filter bar, which listens for the event. */
export type FilterAction = "open-period" | "add-filter" | "toggle-compare";

export function filterCommand(action: FilterAction) {
  window.dispatchEvent(
    new CustomEvent("mb:filter-command", { detail: { action } }),
  );
}

/** What `p` asks of a resource header's Save button, which listens for the event. */
export function resourceCommand(action: "pin") {
  window.dispatchEvent(
    new CustomEvent("mb:resource-command", { detail: { action } }),
  );
}

export const isMac = () => /Mac|iPhone|iPad/u.test(navigator.userAgent);

/** The sidebar collapses only beside the page, from laptop width up. */
export const wideScreen = () => matchMedia("(min-width: 1024px)").matches;

/** A key a person is typing into a field is theirs, never a shortcut. */
export function isTyping(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.closest(
        "input, textarea, select, [contenteditable], [role=separator]",
      ) !== null)
  );
}

/** Keys go to the dialog in front, not to the page behind it. */
export function modalOpen() {
  return (
    document.querySelector(
      'dialog:modal, [role="dialog"][aria-modal="true"]',
    ) !== null
  );
}

/** Keys pressed inside an open popover panel or dialog belong to it, not to the page. */
export function inPanel(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest('.pop, [role="dialog"], dialog[open]') !== null
  );
}

/** The project's pages as the rail lists them. */
export function useShellPages(): ShellPage[] {
  const { data: shell } = useQuery(shellQuery);
  const ui = uiOf(shell);
  return (shell?.groups ?? []).flatMap((group) =>
    pagesOf(group.pages).filter(
      (page) => group.book === true || entryOn(ui, page),
    ),
  );
}

/** A dashboard page has a filter bar; a guide has none. */
export function useOnDashboard() {
  const path = useLocation({ select: (location) => location.pathname });
  const { data: shell } = useQuery(shellQuery);
  if (!path.startsWith("/pages/")) return false;
  const page = path.slice("/pages/".length);
  return !isGuidePage(shell, page);
}

/** `g` then one of these letters goes to a fixed place. */
export const GO_KEYS = {
  c: "Catalog",
  s: "Search",
  i: "Alerts",
  r: "Reports",
  h: "First data app",
} as const;
type GoKey = keyof typeof GO_KEYS;
const isGoKey = (key: string): key is GoKey => key in GO_KEYS;

/** Every shortcut, as the `?` dialog lists them. */
export function shortcutGroups(): {
  title: string;
  rows: { keys: string[]; label: string }[];
}[] {
  return [
    {
      title: "General",
      rows: [
        {
          keys: [isMac() ? "⌘" : "Ctrl", "K"],
          label: "Search and run a command",
        },
        { keys: ["/"], label: "Search" },
        { keys: ["?"], label: "Show these shortcuts" },
        { keys: ["["], label: "Collapse or expand the sidebar" },
        { keys: ["Esc"], label: "Close a menu or dialog" },
      ],
    },
    {
      title: "Go to",
      rows: Object.entries(GO_KEYS).map(([key, label]) => ({
        keys: ["G", "then", key.toUpperCase()],
        label,
      })),
    },
    {
      title: "On a metric, page or report",
      rows: [{ keys: ["P"], label: "Pin it to your home, or unpin it" }],
    },
    {
      title: "In a data app",
      rows: [
        { keys: ["F"], label: "Add a filter" },
        { keys: ["C"], label: "Compare, on or off" },
      ],
    },
  ];
}

const shortcutsListeners = new Set<() => void>();
/** Opens the shortcuts dialog, from the command menu among others. */
export function openShortcuts() {
  for (const listener of shortcutsListeners) listener();
}

const CHORD_WAIT_MS = 1500;

/**
 * The page-wide shortcuts, the `?` dialog and the "G then" hint. ⌘K (Ctrl+K)
 * opens the command menu even from a field; every other key is ignored while
 * a person types or a modal dialog is open.
 */
export function Keys({ onCommandMenu }: { onCommandMenu: () => void }) {
  const navigate = useNavigate();
  const pages = useShellPages();
  const ui = useUi();
  const onDashboard = useOnDashboard();
  const { data: me } = useQuery(meQuery);
  const [collapsed, setCollapsed] = useSideCollapsed();
  const sidebar = useHasSidebar();
  // A ref, so a key pressed before the next render still sees the chord.
  const waiting = useRef(false);
  const [chord, setChord] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  // The listener subscribes once and reads the latest values from here.
  const latest = useRef({
    collapsed,
    me,
    navigate,
    onCommandMenu,
    onDashboard,
    pages,
    setCollapsed,
    sidebar,
    ui,
  });
  useLayoutEffect(() => {
    latest.current = {
      collapsed,
      me,
      navigate,
      onCommandMenu,
      onDashboard,
      pages,
      setCollapsed,
      sidebar,
      ui,
    };
  });

  useEffect(() => {
    const show = () => {
      setShortcuts(true);
    };
    shortcutsListeners.add(show);
    return () => {
      shortcutsListeners.delete(show);
    };
  }, []);

  useEffect(() => {
    const stopChord = () => {
      window.clearTimeout(timer.current);
      waiting.current = false;
      setChord(false);
    };
    const go = (key: GoKey) => {
      const { me, navigate, pages, ui } = latest.current;
      // A key of a section the project turned off does nothing.
      if (key === "c") {
        if (sectionOn(ui, "catalog")) void navigate({ to: "/catalog" });
      } else if (key === "s") {
        if (sectionOn(ui, "search"))
          void navigate({ to: "/search", search: { q: "" } });
      } else if (key === "i") {
        if (me?.kind === "person" && sectionOn(ui, "inbox"))
          void navigate({ to: "/inbox" });
      } else if (key === "r") {
        if (sectionOn(ui, "reports"))
          void navigate({ to: "/reports/$", params: { _splat: "" } });
      } else if (sectionOn(ui, "pages")) {
        const first = pages.find((page) => page.kind === "dashboard");
        if (first !== undefined)
          void navigate({ to: "/pages/$", params: { _splat: first.path } });
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && key === "k") {
        event.preventDefault();
        stopChord();
        setShortcuts(false);
        latest.current.onCommandMenu();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (
        event.defaultPrevented ||
        isTyping(event.target) ||
        inPanel(event.target) ||
        modalOpen()
      )
        return;
      const { collapsed, onDashboard, setCollapsed, sidebar } = latest.current;
      if (waiting.current) {
        stopChord();
        if (isGoKey(key)) {
          event.preventDefault();
          go(key);
        }
        return;
      }
      if (key === "g" && !event.shiftKey) {
        waiting.current = true;
        setChord(true);
        timer.current = window.setTimeout(stopChord, CHORD_WAIT_MS);
        return;
      }
      if (event.key === "?") {
        event.preventDefault();
        setShortcuts(true);
      } else if (event.key === "[" && sidebar && wideScreen()) {
        event.preventDefault();
        setCollapsed(!collapsed);
      } else if (
        key === "p" &&
        document.querySelector("[data-resource-meta]") !== null
      ) {
        event.preventDefault();
        resourceCommand("pin");
      } else if (onDashboard && key === "f") {
        event.preventDefault();
        filterCommand("add-filter");
      } else if (onDashboard && key === "c") {
        event.preventDefault();
        filterCommand("toggle-compare");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    [],
  );

  return (
    <>
      {chord && (
        <div className="key-chord" aria-hidden="true">
          <kbd>G</kbd>
          <span>then a page key</span>
        </div>
      )}
      <ShortcutsDialog
        open={shortcuts}
        onClose={() => {
          setShortcuts(false);
        }}
      />
    </>
  );
}

function ShortcutsDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  useEffect(() => {
    const element = dialog.current;
    if (element === null) return;
    if (open && !element.open) element.showModal();
    else if (!open && element.open) element.close();
  }, [open]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      className="keys-dialog"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      {open && (
        <div className="keys-dialog-body">
          <div className="keys-dialog-head">
            <h2 id={title}>Keyboard shortcuts</h2>
            <button
              type="button"
              aria-label="Close"
              className="icon-button"
              onClick={() => dialog.current?.close()}
            >
              <X size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </div>
          <div className="keys-grid">
            {shortcutGroups().map((group) => (
              <section key={group.title} aria-label={group.title}>
                <h3>{group.title}</h3>
                <dl>
                  {group.rows.map((row) => (
                    <div key={row.label} className="key-row">
                      <dt>{row.label}</dt>
                      <dd>
                        {row.keys.map((key, index) =>
                          key === "then" ? (
                            <span key={index} className="key-then">
                              then
                            </span>
                          ) : (
                            <kbd key={index} className="kbd">
                              {key}
                            </kbd>
                          ),
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>
        </div>
      )}
    </dialog>
  );
}
