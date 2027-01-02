import { queryOptions, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  type LucideIcon,
  Minus,
  UsersRound,
} from "lucide-react";
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { handKey } from "../../pages/blocks/custom/bridge";
import { useFrameLook } from "../../pages/blocks/custom/index";
import type { FrameLook } from "../../pages/blocks/custom/look";
import { withOwnFonts } from "../../reports/fonts";
import { NewFolderPanel } from "../../saved/new-folder";
import { brandImage } from "../brand";
import { useThemeChoice } from "../nav";
import type { OwnNav } from "../nav-contract/choice";
import type { NavBrand, NavEntry, NavObject } from "../nav-contract/types";
import { routeOf } from "../nav-host";
import type { NavHost } from "../nav-templates/host";
import { useShownTheme, type Theme } from "../theme";
import {
  type FrameContent,
  type IconShape,
  type NavAct,
  navDocument,
  type Pointed,
} from "./mount";
import { mountNav } from "../../reports/nav-host";
import { coloursOf, lookIn } from "./column-look";
import { noteStart } from "./hang";

/** How long a script may take to draw something, counted while it can be seen. */
const DRAWS_WITHIN_MS = 2000;
/** How long the frame may take to reach the script: its fonts load first. */
const STARTS_WITHIN_MS = 10_000;
// A frame, fonts or brand pictures that never arrive would leave the space empty.
const LOADS_WITHIN_MS = 20_000;
const TICK_MS = 100;

/** Icons every script may draw beside those the object names. */
const EXTRA_ICONS: Readonly<Record<string, LucideIcon>> = {
  "chevron-down": ChevronDown,
  "chevron-right": ChevronRight,
  "chevrons-left": ChevronsLeft,
  "chevrons-right": ChevronsRight,
  minus: Minus,
  "users-round": UsersRound,
};

const IMAGES = ["logo", "mark", "logo_dark", "mark_dark"] as const;
type Images = Partial<Record<(typeof IMAGES)[number], string>>;

/**
 * The brand's files as the frame may show them: it loads nothing, so each is
 * written into the object. One that does not load leaves the brand's name.
 */
const imagesQuery = (brand: NavBrand) =>
  queryOptions({
    queryKey: ["nav-frame", "images", ...IMAGES.map((role) => brand[role])],
    staleTime: Infinity,
    meta: { keep: () => false },
    queryFn: async (): Promise<Images> => {
      const read = await Promise.allSettled(
        IMAGES.map(async (role): Promise<Images> => {
          const path = brand[role];
          return path === undefined ? {} : { [role]: await brandImage(path) };
        }),
      );
      return Object.assign(
        {},
        ...read.map((each) => (each.status === "fulfilled" ? each.value : {})),
      ) as Images;
    },
  });

function iconNames(nav: NavObject): string[] {
  const names = new Set(Object.keys(EXTRA_ICONS));
  const add = (entries: readonly NavEntry[]) => {
    for (const { icon, entries: inside, folders = [] } of entries) {
      if (icon !== undefined) names.add(icon);
      for (const folder of folders) names.add(folder.icon);
      add(inside ?? []);
    }
  };
  add(nav.entries);
  for (const { icon } of nav.tools) names.add(icon);
  return [...names].sort();
}

/** The shapes of each icon as the page drew it (`IconSource`). */
function shapesIn(source: Element | null): FrameContent["icons"] {
  return Object.fromEntries(
    [...(source?.querySelectorAll("svg[data-name]") ?? [])].map((svg) => [
      svg.getAttribute("data-name") ?? "",
      [...svg.children].map((shape): IconShape => [
        shape.localName,
        Object.fromEntries(
          [...shape.attributes].map(({ name, value }) => [name, value]),
        ),
      ]),
    ]),
  );
}

/** The name beside an entry of a narrow column, drawn outside the frame. */
function EntryName({
  pointed,
  frame,
}: {
  pointed: Pointed;
  frame: RefObject<HTMLIFrameElement | null>;
}) {
  const tip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = tip.current;
    const box = frame.current?.getBoundingClientRect();
    if (pointed === null || element === null || box === undefined) return;
    // The place is the frame's word, so it is held to the frame.
    const within = (value: number, most: number) =>
      Math.min(most, Math.max(0, value));
    element.style.setProperty(
      "left",
      `${String(box.left + within(pointed.right, box.width) + 10)}px`,
    );
    element.style.setProperty(
      "top",
      `${String(box.top + within(pointed.middle, box.height))}px`,
    );
    if (!("showPopover" in element)) return;
    element.showPopover();
    return () => {
      element.hidePopover();
    };
  }, [pointed, frame]);
  return (
    <div
      ref={tip}
      popover="manual"
      className="rail-tip"
      aria-hidden="true"
      hidden={pointed === null}
    >
      {pointed?.label}
    </div>
  );
}

/**
 * The project's look in the colours of the column the frame stands in
 * (column-look.ts), read again when either changes. A new look makes the frame anew,
 * so only the finished one is handed on: never a scheme with the other's colours.
 */
export function useColumnLook(
  look: FrameLook | Error,
  column: RefObject<HTMLElement | null>,
  shown: Theme,
  scheme: Theme,
): FrameLook | Error {
  const [drawn, setDrawn] = useState(look);
  useLayoutEffect(() => {
    if (look instanceof Error || column.current === null) {
      setDrawn(look);
      return;
    }
    const style = getComputedStyle(column.current);
    setDrawn(
      lookIn(
        look,
        scheme,
        coloursOf((name) => style.getPropertyValue(name)),
      ),
    );
  }, [look, column, shown, scheme]);
  return drawn;
}

/**
 * A project's own drawing of the navigation, in its frame. `onFail` puts ours in
 * its place: the script threw, or drew nothing in time.
 */
export function NavFrame({
  own,
  nav,
  mb,
  show,
  onCompact,
  onEscape,
  onFail,
  className,
  height,
}: {
  own: OwnNav;
  nav: NavObject;
  mb: NavHost;
  /** Unfolds the tabs of a page that opens. */
  show: (entry: NavEntry) => void;
  onCompact: (compact: boolean) => void;
  /** What Escape does here; without it the page hears the key. */
  onEscape?: () => void;
  onFail: () => void;
  className: string;
  height?: number;
}) {
  const navigate = useNavigate();
  const theme = useThemeChoice();
  // The person's own light or dark: mb.dark also says so for a dark navigation.
  const shown = useShownTheme();
  const { brandError, look: pageLook, fonts } = useFrameLook();
  const images = useQuery(imagesQuery(nav.brand)).data;
  const outer = useRef<HTMLIFrameElement>(null);
  const icons = useRef<HTMLSpanElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const [loads, setLoads] = useState(0);
  const [pointed, setPointed] = useState<Pointed>(null);
  const [adding, setAdding] = useState(false);
  const mounted = useRef<ReturnType<typeof mountNav>>(undefined);
  const told = useRef("");
  const scheme: Theme = mb.dark ? "dark" : "light";
  const column = useRef<HTMLDivElement>(null);
  const look = useColumnLook(pageLook, column, shown, scheme);

  const act = (asked: NavAct) => {
    setPointed(null);
    switch (asked.do) {
      case "go":
        if (asked.tab) openTab(asked.entry.href);
        else {
          if (asked.entry.entries?.some(({ kind }) => kind === "tab") === true)
            show(asked.entry);
          void open(asked.entry);
        }
        return;
      case "tool":
        if (asked.tool.id === "new_section") {
          const most = outer.current?.offsetHeight ?? 0;
          anchor.current?.style.setProperty(
            "top",
            `${String(Math.min(most, Math.max(0, asked.at)))}px`,
          );
          setAdding(true);
          return;
        }
        if (asked.tool.id === "search") {
          const field = document.getElementById("catalog-search-query");
          if (field !== null) {
            outer.current?.closest("dialog")?.close();
            field.focus();
            return;
          }
          // The search page puts the caret in its own field.
          void navigate(routeOf(asked.tool) as Parameters<typeof navigate>[0]);
          return;
        }
        // Help is a guide, which is a page.
        void open(
          asked.tool.id === "help"
            ? {
                id: "help",
                kind: "page",
                label: asked.tool.label,
                href: asked.tool.href,
              }
            : asked.tool,
        );
        return;
      case "settings":
        void navigate({ to: "/settings" });
        return;
      case "theme":
        theme.choose(shown === "dark" ? "light" : "dark");
        return;
      case "fold":
        mb.fold(asked.id, asked.open);
        return;
      case "compact":
        onCompact(asked.compact);
        return;
      case "team":
        mb.team(asked.id);
        return;
    }
  };
  const open = async (target: Parameters<typeof routeOf>[0]) => {
    // At once, so a person who goes back into the navigation while the screen
    // loads is not taken out of it. A screen that is made anew takes the focus
    // with the old one, and gets it again.
    const toScreen = () =>
      document.getElementById("main")?.focus({ preventScroll: true });
    toScreen();
    await navigate(routeOf(target) as Parameters<typeof navigate>[0]);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) toScreen();
    });
  };

  // What the mounted frame calls and reads, as this render has it.
  const now = useRef({ act, onEscape, onFail, scheme });
  const content = useRef<() => FrameContent>(undefined);
  useLayoutEffect(() => {
    now.current = { act, onEscape, onFail, scheme };
    content.current = () => {
      const { name, href } = nav.brand;
      const { place, size, hide, order } = own;
      return {
        nav: {
          ...nav,
          brand: { name, ...(href !== undefined && { href }), ...images },
          settings: { place, size, hide, order },
        },
        icons: shapesIn(icons.current),
      };
    };
  });

  const failure = brandError !== null || look instanceof Error;
  useEffect(() => {
    if (failure) now.current.onFail();
  }, [failure]);

  const ready = fonts !== undefined && images !== undefined;
  const script = own.code.text;
  const waiting = loads === 0 || !ready;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => {
      now.current.onFail();
    }, LOADS_WITHIN_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [waiting]);
  useEffect(() => {
    if (loads === 0 || !ready || look instanceof Error) return;
    const frame = outer.current;
    // Null for an error page, which is another origin's to this one.
    const body = frame?.contentDocument?.body;
    const first = content.current?.();
    if (frame === null || body == null || first === undefined) {
      now.current.onFail();
      return;
    }
    // A start that hangs leaves its note behind (hang.ts).
    const ended = noteStart(own.code.sha256);
    const fail = () => {
      ended("ran");
      now.current.onFail();
    };
    let started = false;
    let seen = 0;
    let last = performance.now();
    // Only time in which the drawing could be seen counts, and a tick the page
    // held up counts as one.
    const clock = window.setInterval(() => {
      const time = performance.now();
      const passed = Math.min(time - last, 2 * TICK_MS);
      last = time;
      if (document.hidden || frame.getClientRects().length === 0) return;
      seen += passed;
      if (seen < (started ? DRAWS_WITHIN_MS : STARTS_WITHIN_MS)) return;
      window.clearInterval(clock);
      fail();
    }, TICK_MS);
    told.current = JSON.stringify(first);
    mounted.current = mountNav(
      frame,
      body,
      withOwnFonts(navDocument(script, look), fonts),
      now.current.scheme,
      first,
      {
        act: (asked) => {
          now.current.act(asked);
        },
        failed: fail,
        started: () => {
          if (started) return;
          started = true;
          seen = 0;
        },
        drawn: () => {
          ended("ran");
          window.clearInterval(clock);
        },
        point: setPointed,
        escape: () => {
          if (now.current.onEscape === undefined)
            handKey(frame, { key: "Escape" });
          else now.current.onEscape();
        },
      },
    );
    return () => {
      window.clearInterval(clock);
      ended();
      setPointed(null);
      mounted.current?.unmount();
      mounted.current = undefined;
    };
  }, [loads, ready, script, own.code.sha256, look, fonts]);

  useEffect(() => {
    mounted.current?.setTheme(scheme);
  }, [scheme]);
  // After every render: the object is made anew each time, and only one that
  // says something else is sent.
  useEffect(() => {
    if (mounted.current === undefined || content.current === undefined) return;
    const next = content.current();
    const text = JSON.stringify(next);
    if (text === told.current) return;
    told.current = text;
    mounted.current.send(next);
  });

  return (
    <div ref={column} className={`relative ${className}`} style={{ height }}>
      <iframe
        ref={outer}
        src="/nav-frame"
        aria-label="Navigation"
        data-nav-frame
        className="block size-full border-0"
        // The ground behind shows only where both have one scheme.
        style={{ colorScheme: scheme }}
        onLoad={() => {
          setLoads((count) => count + 1);
        }}
      />
      <span ref={icons} hidden>
        {iconNames(nav).map((name) => {
          const Icon = EXTRA_ICONS[name] ?? mb.icon(name);
          return <Icon key={name} data-name={name} />;
        })}
      </span>
      <EntryName pointed={pointed} frame={outer} />
      <span ref={anchor} className="absolute inset-x-2" />
      <NewFolderPanel
        parent={null}
        anchor={anchor}
        open={adding}
        onClose={() => {
          setAdding(false);
        }}
      />
    </div>
  );
}

/** Opens an entry beside this tab. The object holds only this origin's paths. */
function openTab(href: string | undefined) {
  const url = new URL(href ?? "/", location.origin);
  if (url.origin === location.origin)
    window.open(url.href, "_blank", "noopener");
}
