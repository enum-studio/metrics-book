import { Link, type LinkOptions } from "@tanstack/react-router";
import { Bookmark, Ellipsis, Pin, type LucideIcon } from "lucide-react";
import {
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Popover } from "./popover";

/**
 * A button in a page's header. From 1024 px it sits beside the heading; below
 * that it moves into the top bar: Save as an icon, the rest under More. A page
 * whose header holds a control, such as a range switch, keeps it in place and
 * does not use this.
 */
export type PageAction =
  | {
      kind: "save";
      label: string;
      /** A pinned resource shows a pin in place of the bookmark. */
      pinned: boolean;
      /** Saved in a folder: pressed, as pinned is. */
      saved?: boolean;
      /** Whether the Save popover this button opens is open. */
      expanded?: boolean;
      /** The key that pins from the keyboard, such as `P`. */
      shortcut?: string;
      title?: string;
      /** Gets the button pressed, inline or in the top bar, to anchor a popover. */
      onSelect: (button: HTMLButtonElement) => void;
      disabled?: boolean;
    }
  | {
      kind?: "button";
      label: string;
      icon: LucideIcon;
      onSelect: () => void;
      disabled?: boolean;
      primary?: boolean;
    }
  | {
      kind: "link";
      label: string;
      icon: LucideIcon;
      link: LinkOptions;
    };

let shown: readonly PageAction[] = [];
const listeners = new Set<() => void>();
function publish(actions: readonly PageAction[]) {
  shown = actions;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The current page's actions, for the top bar. */
export function usePageActions() {
  return useSyncExternalStore(subscribe, () => shown);
}

const saveIcon = (pinned: boolean) => (pinned ? Pin : Bookmark);

/** What the Save button says to assistive technology, inline and in the top bar alike. */
const saveAttributes = (save: Extract<PageAction, { kind: "save" }>) => ({
  "aria-pressed": save.pinned || save.saved === true,
  "aria-haspopup":
    save.expanded === undefined ? undefined : ("dialog" as const),
  "aria-expanded": save.expanded,
  "aria-keyshortcuts": save.shortcut,
  title: save.title,
});

/** The page's header buttons, shown inline from 1024 px and handed to the top bar below it. */
export function PageActions({
  actions,
  className = "",
  trailing,
}: {
  actions: readonly PageAction[];
  className?: string;
  /** Drawn after the buttons, inline only, such as "Help for this page"; the top bar has its own. */
  trailing?: ReactNode;
}) {
  useLayoutEffect(() => {
    publish(actions);
    return () => {
      if (shown === actions) publish([]);
    };
  }, [actions]);
  if (actions.length === 0 && trailing === undefined) return null;
  return (
    <div
      data-page-actions
      className={`hidden shrink-0 flex-wrap items-center gap-2 lg:flex ${className}`}
    >
      {actions.map((action) => {
        if (action.kind === "link") {
          const Icon = action.icon;
          return (
            <Link key={action.label} {...action.link} className="mb-button">
              <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
              {action.label}
            </Link>
          );
        }
        const Icon =
          action.kind === "save" ? saveIcon(action.pinned) : action.icon;
        return (
          <button
            key={action.label}
            type="button"
            className={
              action.kind !== "save" && action.primary
                ? "mb-button primary"
                : "mb-button"
            }
            {...(action.kind === "save" ? saveAttributes(action) : {})}
            disabled={action.disabled}
            onClick={(event) => {
              action.onSelect(event.currentTarget);
            }}
          >
            <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
            {action.label}
          </button>
        );
      })}
      {trailing}
    </div>
  );
}

/** The page's buttons in the top bar on a narrow screen: Save as an icon, the rest under More. */
export function TopBarActions({ className }: { className: string }) {
  const actions = usePageActions();
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const save = actions.find((action) => action.kind === "save");
  const rest = actions.filter((action) => action !== save);
  const close = () => {
    setOpen(false);
  };
  return (
    <>
      {save !== undefined && (
        <button
          type="button"
          data-topbar-action="save"
          aria-label={save.label}
          {...saveAttributes(save)}
          title={save.title ?? save.label}
          disabled={save.disabled}
          className={className}
          onClick={(event) => {
            save.onSelect(event.currentTarget);
          }}
        >
          {(() => {
            const Icon = saveIcon(save.pinned);
            return <Icon size={18} strokeWidth={1.75} aria-hidden="true" />;
          })()}
        </button>
      )}
      {rest.length > 0 && (
        <button
          ref={more}
          type="button"
          data-topbar-action="more"
          aria-label="More actions"
          aria-haspopup="dialog"
          aria-expanded={open}
          className={className}
          onClick={() => {
            setOpen(true);
          }}
        >
          <Ellipsis size={18} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}
      {rest.length > 0 && (
        <Popover anchor={more} open={open} onClose={close} title="Actions">
          {rest.map((action) => {
            if (action.kind === "link")
              return (
                <Link
                  key={action.label}
                  {...action.link}
                  className="opt-row"
                  onClick={close}
                >
                  <action.icon size={16} strokeWidth={1.75} aria-hidden />
                  <span>{action.label}</span>
                </Link>
              );
            if (action.kind === "save") return null;
            return (
              <button
                key={action.label}
                type="button"
                className="opt-row"
                disabled={action.disabled}
                onClick={() => {
                  close();
                  action.onSelect();
                }}
              >
                <action.icon size={16} strokeWidth={1.75} aria-hidden />
                <span>{action.label}</span>
              </button>
            );
          })}
        </Popover>
      )}
    </>
  );
}
