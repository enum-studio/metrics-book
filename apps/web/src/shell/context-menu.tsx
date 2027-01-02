import type { LucideIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import "./context-menu.css";

/** One thing a person can do from a menu. Leave out what they cannot do. */
export type MenuItem = {
  key: string;
  label: string;
  icon?: LucideIcon;
  run: () => void;
};
/**
 * What a menu shows: a heading naming the object, then its actions. `name` is
 * the object's name for a screen reader when the title uses a symbol, such as
 * "a → b", that reads badly aloud.
 */
export type MenuContent = {
  title: string;
  name?: string;
  items: readonly MenuItem[];
};

/** How far the menu sits from the pointer, so the object stays visible. */
const NUDGE = 8;
/** The menu never comes closer than this to the window's edge. */
const EDGE = 8;
/** A touch held this long without moving opens the menu, as on iOS, which sends no `contextmenu`. */
export const LONG_PRESS_MS = 500;
/** A touch that moves further than this is a pan, not a press. */
const PRESS_SLOP = 8;
/**
 * An item of a menu a drawing asked for takes no press until it has been on the
 * screen this long: where and when the menu opens is the script's to choose, so it
 * may land under a press meant for something else, as the second of a double click.
 */
export const SETTLE_MS = 500;

/** How a menu is opened from a drawing's frame. */
type FromDrawing = {
  /** Gives the focus back into the frame, which cannot take it itself. */
  restore: () => void;
};

type Opened = MenuContent & {
  /** Another for each menu, so none takes over what the last one was counting. */
  id: number;
  x: number;
  y: number;
  back: Element | null;
  drawing?: FromDrawing | undefined;
};

/** The key of the item an event is on. */
const itemAt = ({ target }: SyntheticEvent) =>
  (target instanceof Element ? target : null)
    ?.closest("[data-menu-item]")
    ?.getAttribute("data-menu-item") ?? undefined;

/** Focus the object a menu was opened from, or the first control inside it. */
function focusBack({ back, drawing }: Opened) {
  if (drawing !== undefined) {
    drawing.restore();
    return;
  }
  if (!(back instanceof HTMLElement) || !back.isConnected) return;
  const target = back.matches("a[href], button, [tabindex]")
    ? back
    : back.querySelector<HTMLElement>("a[href], button, [tabindex]");
  target?.focus({ preventScroll: true });
}

/**
 * A right-click menu for objects on a screen, such as a lineage card. It opens
 * from the pointer, from a held touch, and from the keyboard with Shift+F10 or
 * the menu key on a focused object. Spread `trigger(build)` on the object; text
 * and links outside such objects keep the browser's own menu. Render `element`
 * once. `build` returns null, or no items, when the object has nothing to offer,
 * and then the browser's menu stays. `add` puts items that came late after the
 * others of the open menu, so none moves from under a pointer.
 */
export function useContextMenu() {
  const [opened, setOpened] = useState<Opened | null>(null);
  const press = useRef<{
    timer: number;
    x: number;
    y: number;
    id: number;
  } | null>(null);
  /** When a held touch last opened a menu, so the click and `contextmenu` that follow it are swallowed. */
  const pressed = useRef(0);
  const count = useRef(0);

  const show = useCallback(
    (
      content: MenuContent,
      x: number,
      y: number,
      back: Element | null,
      drawing?: FromDrawing,
    ) => {
      if (content.items.length === 0) return false;
      count.current += 1;
      setOpened({ ...content, id: count.current, x, y, back, drawing });
      return true;
    },
    [],
  );
  const add = useCallback((items: readonly MenuItem[]) => {
    setOpened((was) => {
      const late = items.filter(
        ({ key }) => was?.items.some((each) => each.key === key) === false,
      );
      return was === null || late.length === 0
        ? was
        : { ...was, items: [...was.items, ...late] };
    });
  }, []);
  const current = useRef<Opened | null>(null);
  useEffect(() => {
    current.current = opened;
  }, [opened]);
  const close = useCallback((restore: boolean) => {
    const was = current.current;
    current.current = null;
    setOpened(null);
    if (restore && was !== null) focusBack(was);
  }, []);

  const trigger = useCallback(
    (build: () => MenuContent | null) => {
      const cancelPress = () => {
        if (press.current) window.clearTimeout(press.current.timer);
        press.current = null;
      };
      return {
        onContextMenu: (event: MouseEvent<HTMLElement>) => {
          if (Date.now() - pressed.current < 1000) {
            event.preventDefault();
            return;
          }
          const content = build();
          if (content === null) return;
          if (
            show(
              content,
              event.clientX,
              event.clientY,
              document.activeElement &&
                event.currentTarget.contains(document.activeElement)
                ? document.activeElement
                : event.currentTarget,
            )
          )
            event.preventDefault();
        },
        onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
          if (!(
            event.key === "ContextMenu" ||
            (event.shiftKey && event.key === "F10")
          ))
            return;
          const content = build();
          if (content === null) return;
          const focused =
            event.target instanceof Element
              ? event.target
              : event.currentTarget;
          const box = focused.getBoundingClientRect();
          if (show(content, box.left + 12, box.bottom - 4, focused)) {
            event.preventDefault();
            event.stopPropagation();
          }
        },
        onPointerDown: (event: PointerEvent<HTMLElement>) => {
          if (event.pointerType !== "touch") return;
          cancelPress();
          const { clientX: x, clientY: y, pointerId: id } = event;
          const target = event.currentTarget;
          press.current = {
            x,
            y,
            id,
            timer: window.setTimeout(() => {
              press.current = null;
              const content = build();
              if (content !== null && show(content, x, y, target))
                pressed.current = Date.now();
            }, LONG_PRESS_MS),
          };
        },
        onPointerMove: (event: PointerEvent<HTMLElement>) => {
          const held = press.current;
          if (
            held !== null &&
            held.id === event.pointerId &&
            Math.hypot(event.clientX - held.x, event.clientY - held.y) >
              PRESS_SLOP
          )
            cancelPress();
        },
        onPointerUp: cancelPress,
        onPointerCancel: cancelPress,
        onClickCapture: (event: MouseEvent<HTMLElement>) => {
          if (Date.now() - pressed.current < 1000) {
            event.preventDefault();
            event.stopPropagation();
          }
        },
      };
    },
    [show],
  );

  useEffect(
    () => () => {
      if (press.current) window.clearTimeout(press.current.timer);
    },
    [],
  );

  const element = useMemo(
    () =>
      opened === null ? null : (
        <ContextMenu
          key={opened.id}
          title={opened.title}
          {...(opened.name !== undefined ? { name: opened.name } : {})}
          items={opened.items}
          x={opened.x}
          y={opened.y}
          back={opened.back}
          settles={opened.drawing !== undefined}
          onClose={close}
        />
      ),
    [opened, close],
  );
  return { element, show, add, close, trigger, open: opened !== null };
}

/**
 * The menu itself: `role="menu"`, headed by the object's name, 8px off the
 * point it opened from, flipped up or left where there is no room, always whole
 * inside the window: one taller than it scrolls in itself. Arrow keys, Home, End and a first letter move between
 * items; Escape and Tab close it and return focus to the object. A click
 * outside closes it and leaves focus where the click put it. A wheel, a resize
 * or a scroll that moves the object close it too, and return focus to the
 * object when focus was in the menu, so a keyboard reader is never left on the
 * page's body. A scroll of a pane beside the object, such as the sidebar
 * bringing its current link into view, leaves the menu open.
 */
export function ContextMenu({
  title,
  name,
  items,
  x,
  y,
  back = null,
  settles = false,
  onClose,
}: MenuContent & {
  x: number;
  y: number;
  /** The object the menu opened on, when there is one. */
  back?: Element | null;
  /** A drawing asked for it, so no item takes a press at first (SETTLE_MS). */
  settles?: boolean;
  onClose: (restore: boolean) => void;
}): ReactNode {
  const menu = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const opening = useRef({ x, y, back });
  // From when each item takes a press, and whether the last one began before that.
  const from = useRef(new Map<string, number>());
  const early = useRef(false);
  /**
   * Whether a press was made before its item took any, by the time of the press
   * itself: a page that was held up hears of it late.
   */
  const tooSoon = ({ nativeEvent }: SyntheticEvent, key: string | undefined) =>
    settles &&
    key !== undefined &&
    nativeEvent.timeStamp < (from.current.get(key) ?? Number.POSITIVE_INFINITY);
  useEffect(() => {
    if (!settles) return;
    // The next frame draws the items and the one after it comes once they are
    // seen. Until then there is no press of theirs. One that came late has its own.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const at = performance.now() + SETTLE_MS;
        for (const { key } of items)
          if (!from.current.has(key)) from.current.set(key, at);
      });
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [items, settles]);
  useEffect(() => {
    opening.current = { x, y, back };
  }, [x, y, back]);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);

  useLayoutEffect(() => {
    const element = menu.current;
    if (element === null) return;
    const width = element.offsetWidth,
      height = element.offsetHeight;
    // Whatever point it is given, above, below or beside the window too.
    const within = (at: number, size: number, room: number) =>
      Math.max(EDGE, Math.min(at, room - size - EDGE));
    const left = within(x + NUDGE, width, window.innerWidth);
    const top = within(
      y + NUDGE + height > window.innerHeight - EDGE
        ? y - height - NUDGE
        : y + NUDGE,
      height,
      window.innerHeight,
    );
    element.style.setProperty("--menu-left", `${String(left)}px`);
    element.style.setProperty("--menu-top", `${String(top)}px`);
    element
      .querySelector<HTMLElement>("[role=menuitem]")
      ?.focus({ preventScroll: true });
  }, [x, y]);

  useEffect(() => {
    const outside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target))
        close.current(false);
    };
    const focused = () =>
      menu.current?.contains(document.activeElement) === true;
    const away = (event: Event) => {
      if (event.target instanceof Node && menu.current?.contains(event.target))
        return;
      close.current(focused());
    };
    // The document's own scroll moves everything; an element's scroll moves
    // the object only when the object sits inside it. Without an object, the
    // pane under the opening point stands in for it.
    const scrolled = (event: Event) => {
      const target = event.target;
      if (target instanceof Element) {
        const { x: left, y: top, back: object } = opening.current;
        const box = target.getBoundingClientRect();
        const holds =
          object?.isConnected === true
            ? target.contains(object)
            : left >= box.left &&
              left <= box.right &&
              top >= box.top &&
              top <= box.bottom;
        if (!holds) return;
      }
      away(event);
    };
    const resized = () => {
      close.current(focused());
    };
    // Another window took focus: it does not come back here on its own.
    const gone = () => {
      close.current(false);
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("wheel", away, { capture: true, passive: true });
    window.addEventListener("resize", resized);
    window.addEventListener("blur", gone);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("wheel", away, true);
      window.removeEventListener("resize", resized);
      window.removeEventListener("blur", gone);
    };
  }, []);

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const rows = [
      ...event.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]"),
    ];
    const index = rows.findIndex((row) => row === document.activeElement);
    const go = (next: number) => {
      event.preventDefault();
      rows[(next + rows.length) % rows.length]?.focus();
    };
    switch (event.key) {
      // A key held since before the menu stood chooses nothing in it.
      case "Enter":
      case " ":
        early.current = event.repeat || tooSoon(event, itemAt(event));
        if (early.current) event.preventDefault();
        return;
      case "Escape":
      case "Tab":
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
        return;
      case "ArrowDown":
        go(index + 1);
        return;
      case "ArrowUp":
        go(index < 0 ? rows.length - 1 : index - 1);
        return;
      case "Home":
        go(0);
        return;
      case "End":
        go(rows.length - 1);
        return;
      default:
        if (event.key.length === 1 && /\S/u.test(event.key)) {
          const letter = event.key.toLowerCase();
          const order = [...rows.slice(index + 1), ...rows.slice(0, index + 1)];
          const match = order.find((row) =>
            row.textContent.trim().toLowerCase().startsWith(letter),
          );
          if (match) {
            event.preventDefault();
            match.focus();
          }
        }
    }
  };

  return createPortal(
    <div
      ref={menu}
      role="menu"
      aria-label={`Actions for ${name ?? title}`}
      className="context-menu"
      data-material-layer="panel"
      onPointerDown={(event) => {
        early.current = tooSoon(event, itemAt(event));
      }}
      onKeyDown={keys}
      onKeyUp={() => {
        // The press of a refused key may come with its release, so after that.
        window.setTimeout(() => {
          early.current = false;
        });
      }}
      onContextMenu={(event) => {
        event.preventDefault();
      }}
    >
      <div className="context-menu-head" aria-hidden="true" title={title}>
        {title}
      </div>
      {items.map(({ key, label, icon: Icon, run }) => (
        <button
          key={key}
          type="button"
          role="menuitem"
          tabIndex={-1}
          data-menu-item={key}
          onClick={(event) => {
            // Of this press alone: the next may be a key, or a screen reader's.
            const began = early.current;
            early.current = false;
            if (began || tooSoon(event, key)) return;
            onClose(true);
            run();
          }}
        >
          {Icon && <Icon aria-hidden="true" size={15} strokeWidth={2} />}
          <span>{label}</span>
        </button>
      ))}
    </div>,
    // Over a modal dialog, such as a block's large view, only what stands in
    // that dialog is seen and can be pressed.
    back?.closest("dialog[open]") ?? document.body,
  );
}
