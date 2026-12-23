/*
 * A project's own navigation in its sandboxed frame
 * (docs/specs/2026-12-23-parts-and-templates.md, D4). The script gets the
 * navigation object and asks by id; the host decides each ask. The frame has no
 * query, no export and no record call: `mountReport` is not used for that
 * reason (`mount_security_test.ts`).
 */
import { createHost, type Plugin } from "@holistics/anfra-sdk/host";
import {
  HEARD_PRESSES,
  handKey,
  hearPresses,
  pressIn,
} from "../../pages/blocks/custom/bridge";
import { frameHead, type FrameLook } from "../../pages/blocks/custom/look";
import { reportTheme } from "../../reports/frame-theme";
import {
  ARIA_CURRENT,
  type NavEntry,
  type NavObject,
  type NavTool,
  TOOL_IDS,
} from "../nav-contract/types";
import type { Theme } from "../theme";

/** The object a script draws, `Anfra.nav`. */
export type FrameNav = NavObject & {
  settings: {
    place: "side" | "top";
    size: number;
    hide: readonly string[];
    order: readonly string[];
  };
};

/** The shapes inside a 24 by 24 icon: the element's name and its attributes. */
export type IconShape = readonly [string, Readonly<Record<string, string>>];

/** What the frame is told, at its start and at each change. */
export type FrameContent = {
  nav: FrameNav;
  icons: Readonly<Record<string, readonly IconShape[]>>;
};

/** What a press in the frame asks for, once it is found in the object. */
export type NavAct =
  | { do: "go"; entry: NavEntry; tab: boolean }
  | { do: "tool"; tool: NavTool; at: number }
  | { do: "settings" }
  | { do: "theme" }
  | { do: "fold"; id: string; open: boolean }
  | { do: "compact"; compact: boolean }
  | { do: "team"; id: string };

/** An entry to name beside a narrow column, and where it stands in the frame. */
export type Pointed = {
  label: string;
  right: number;
  middle: number;
} | null;

export type NavFrameHost = {
  act: (act: NavAct) => void;
  /** The script threw, or a promise of its own was refused. */
  failed: () => void;
  /** The project's script is about to run. */
  started: () => void;
  /** The body holds something with a size. */
  drawn: () => void;
  point: (pointed: Pointed) => void;
  /** Escape, pressed while the reader is in the frame. */
  escape: () => void;
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** The entry with this id, wherever it stands. Home is also where the brand leads. */
export function entryOf(nav: NavObject, id: unknown): NavEntry | undefined {
  const find = (entries: readonly NavEntry[]): NavEntry | undefined => {
    for (const entry of entries) {
      if (entry.id === id) return entry;
      const inside = find(entry.entries ?? []);
      if (inside !== undefined) return inside;
    }
    return undefined;
  };
  const found = find(nav.entries);
  if (found !== undefined || id !== "home" || nav.brand.href === undefined)
    return found;
  return { id, kind: "home", label: nav.brand.name, href: nav.brand.href };
}

/**
 * Every name `mb.tool` takes. A tool only opens or shows something: after a
 * press the script chooses which one happens, so nothing that writes what others
 * see, signs out or changes access may join.
 */
export const FRAME_TOOLS = [...TOOL_IDS, "settings", "theme"] as const;

/** What a script asked for, or nothing when the object it was given lacks it. */
export function actOf(nav: NavObject, request: unknown): NavAct | undefined {
  if (!record(request)) return undefined;
  switch (request.do) {
    case "go": {
      const entry = entryOf(nav, request.id);
      return entry?.href === undefined
        ? undefined
        : { do: "go", entry, tab: request.tab === true };
    }
    case "tool": {
      // The list decides, also for a tool the object carries.
      const name = FRAME_TOOLS.find((each) => each === request.id);
      if (name === undefined) return undefined;
      // Ours to open in any navigation, so the object does not list them.
      if (name === "settings" || name === "theme") return { do: name };
      const tool = nav.tools.find(({ id }) => id === name);
      return tool === undefined
        ? undefined
        : { do: "tool", tool, at: finite(request.at) ? request.at : 0 };
    }
    case "fold": {
      const entry = entryOf(nav, request.id);
      return entry?.open === undefined || typeof request.open !== "boolean"
        ? undefined
        : { do: "fold", id: entry.id, open: request.open };
    }
    case "compact":
      return nav.place !== "side" || typeof request.compact !== "boolean"
        ? undefined
        : { do: "compact", compact: request.compact };
    case "team": {
      const { id } = request;
      return typeof id === "string" &&
        nav.teams.length > 0 &&
        (id === "" || nav.teams.some((team) => team.id === id))
        ? { do: "team", id }
        : undefined;
    }
    default:
      return undefined;
  }
}

/** The keys of ours that also work while the reader is in the frame. */
const KEYS: Readonly<Record<string, KeyboardEventInit>> = {
  "/": { key: "/" },
  "[": { key: "[" },
  k: { key: "k", metaKey: true },
};

const TOLD = (value: unknown) => (value === true ? true : undefined);

const STOP_WORDS = {
  into: "Navigation. Press Tab to use it with the keyboard.",
  back: "End of the navigation. Press Shift and Tab to go back into it.",
};

const json = (value: unknown) =>
  JSON.stringify(value).replaceAll("<", "\\u003c");

/** The one plugin of the frame: what the script reads and what it may ask. */
export function navPlugin(
  first: FrameContent,
  host: NavFrameHost,
  /** The page's own frame, which holds the script's. */
  outer: HTMLElement,
) {
  const drawing = {};
  const press = pressIn(drawing);
  // The object last sent: an ask counts only for what is in it.
  let sent = first;
  let emit: ((content: FrameContent) => void) | undefined;
  const plugin: Plugin = {
    name: "nav",
    version: "1.0.0",
    host: {
      events: {
        failure: TOLD,
        started: TOLD,
        drawn: TOLD,
        point: (value: unknown) =>
          value === false || record(value) ? value : undefined,
      },
      mount(context) {
        const { stops, deaf } = hearPresses(drawing, context.frame, STOP_WORDS);
        // Every navigation is used with the keyboard.
        stops();
        emit = (content) => {
          context.emit("nav.changed", content);
        };
        const ends = [
          // What changed while the frame was loading.
          context.onReady(() => {
            if (sent !== first) emit?.(sent);
          }),
          context.on("nav.failure", host.failed),
          context.on("nav.started", host.started),
          context.on("nav.drawn", host.drawn),
          context.on("nav.point", (value: unknown) => {
            const entry = record(value)
              ? entryOf(sent.nav, value.id)
              : undefined;
            host.point(
              record(value) &&
                entry !== undefined &&
                sent.nav.compact &&
                finite(value.right) &&
                finite(value.middle)
                ? {
                    label: entry.label,
                    right: value.right,
                    middle: value.middle,
                  }
                : null,
            );
          }),
        ];
        return () => {
          emit = undefined;
          for (const end of ends) end();
          deaf();
        };
      },
      calls: {
        // One press inside this frame does one thing, and only something the
        // object holds. A press elsewhere, the one that brought the person here
        // included, never counts: it is not this frame's. Anything else
        // answers false, so a script that asks without a press has not failed.
        act: {
          frame: true,
          handler: (request: unknown) => {
            const act = actOf(sent.nav, request);
            if (act === undefined || !press.fresh()) return false;
            press.use();
            host.act(act);
            return true;
          },
        },
        key: {
          frame: true,
          handler: (name: unknown) => {
            // Escape is no press to the browser. It counts while the focus is
            // here, which a script cannot bring about behind an open dialog.
            if (name === "Escape") {
              if (document.activeElement !== outer) return false;
              host.escape();
              return true;
            }
            const key =
              typeof name === "string" && Object.hasOwn(KEYS, name)
                ? KEYS[name]
                : undefined;
            if (key === undefined || !press.fresh()) return false;
            press.use();
            handKey(outer, key);
            return true;
          },
        },
      },
    },
    frame: { setup: frameSetup(first) },
  };
  return {
    plugin,
    send: (content: FrameContent) => {
      sent = content;
      emit?.(content);
    },
  };
}

/** The runtime, which runs in the frame before the project's script. */
const frameSetup = (
  first: FrameContent,
) => `var __anfraPlugin = { default(context) {
      // Strict, so a function the script puts in place of a built-in cannot read
      // which function called it and take the listeners below.
      "use strict";
      const { window } = context;
      const { document } = window;
      const fail = () => context.emit("failure", true);
      // A resize observer that runs out of time in a frame is no fault of the script.
      window.addEventListener("error", event => { if (!String(event.message).startsWith("ResizeObserver loop")) fail(); });
      window.addEventListener("unhandledrejection", fail);
${HEARD_PRESSES}
      const ARIA = ${json(ARIA_CURRENT)};
      let { nav: given, icons } = ${json(first)};
      // One object for the life of the frame, so a script may keep it.
      const nav = { ...given };
      context.provide(nav);

      // A false answer, never a refusal: an ask without a press is no fault.
      const ask = async (name, request) => {
        await heard;
        try { return await context.call("nav." + name, request) === true; } catch { return false; }
      };
      let pressedAt = 0;
      window.addEventListener("pointerdown", event => { pressedAt = event.clientY; }, true);
      const go = (id, tab) => ask("act", { do: "go", id: String(id), tab: tab === true });

      const entryOf = id => {
        const find = entries => {
          for (const entry of entries) {
            if (entry.id === id) return entry;
            const inside = find(entry.entries ?? []);
            if (inside !== undefined) return inside;
          }
        };
        return find(given.entries) ?? (id === "home" && given.brand.href !== undefined ? { id, label: given.brand.name, href: given.brand.href } : undefined);
      };
      // What an element marked data-mb-entry becomes: a link, in the Tab order,
      // with the address and the mark of the entry it names.
      const set = (element, name, value) => {
        if (value === undefined) element.removeAttribute(name);
        else if (element.getAttribute(name) !== value) element.setAttribute(name, value);
      };
      const link = element => {
        const entry = entryOf(element.getAttribute("data-mb-entry"));
        const opens = entry?.href !== undefined;
        if (element.localName === "a") set(element, "href", opens ? entry.href : undefined);
        else {
          if (opens && !element.hasAttribute("role")) element.setAttribute("role", "link");
          if (opens && !element.hasAttribute("tabindex")) element.setAttribute("tabindex", "0");
        }
        set(element, "aria-current", entry?.current === undefined ? undefined : ARIA[entry.current]);
        if (entry?.title !== undefined && !element.hasAttribute("title")) element.setAttribute("title", entry.title);
        if (entry !== undefined && !element.hasAttribute("aria-label") && element.textContent.trim() === "") element.setAttribute("aria-label", entry.label);
      };
      const links = root => {
        if (root.matches?.("[data-mb-entry]")) link(root);
        root.querySelectorAll?.("[data-mb-entry]").forEach(link);
      };
      new window.MutationObserver(changes => {
        for (const { type, target, addedNodes } of changes) {
          if (type === "attributes") link(target);
          else addedNodes.forEach(links);
        }
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-mb-entry"] });

      const linkAt = target => {
        if (!(target instanceof window.Element)) return undefined;
        const found = target.closest("[data-mb-entry]");
        // A button the script put inside the link does its own work.
        const inner = target.closest("a, button, input, select, textarea, label, summary");
        return found === null || (inner !== null && inner !== found && found.contains(inner)) ? undefined : found;
      };
      const opened = (event, tab) => {
        const found = event.isTrusted === true && !event.defaultPrevented ? linkAt(event.target) : undefined;
        if (found === undefined) return;
        event.preventDefault();
        void go(found.getAttribute("data-mb-entry"), tab);
      };
      window.addEventListener("click", event => opened(event, event.metaKey || event.ctrlKey || event.shiftKey));
      window.addEventListener("auxclick", event => { if (event.button === 1) opened(event, true); });

      const typing = target => target instanceof window.HTMLElement && (target.isContentEditable || target.closest("input, textarea, select") !== null);
      window.addEventListener("keydown", event => {
        if (event.isTrusted !== true || event.defaultPrevented || event.repeat) return;
        const command = (event.metaKey || event.ctrlKey) && !event.altKey;
        if (event.key === "Enter" && event.target instanceof window.Element && event.target.matches("[data-mb-entry]:not(a, button)")) return opened(event, command);
        if (command && event.key.toLowerCase() === "k") { event.preventDefault(); void ask("key", "k"); return; }
        if (command || event.altKey) return;
        if (event.key === "Escape") void ask("key", "Escape");
        else if ((event.key === "/" || event.key === "[") && !typing(event.target)) { event.preventDefault(); void ask("key", event.key); }
      });

      // The name beside an entry of a narrow column: the host draws it, since a
      // frame cannot draw outside itself.
      let pointed;
      const point = found => {
        const next = given.compact ? found : undefined;
        if (next === pointed) return;
        pointed = next;
        if (next === undefined) { context.emit("point", false); return; }
        const box = next.getBoundingClientRect();
        context.emit("point", { id: next.getAttribute("data-mb-entry"), right: box.right, middle: box.top + box.height / 2 });
      };
      document.addEventListener("pointerover", event => point(linkAt(event.target)));
      document.documentElement.addEventListener("pointerleave", () => point(undefined));
      document.addEventListener("focusin", event => { if (event.target.matches(":focus-visible")) point(linkAt(event.target)); });
      document.addEventListener("focusout", () => point(undefined));
      window.addEventListener("scroll", () => point(undefined), true);

      const SVG = "http://www.w3.org/2000/svg";
      const icon = name => {
        const svg = document.createElementNS(SVG, "svg");
        for (const [key, value] of Object.entries({ width: "16", height: "16", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.75", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false" })) svg.setAttribute(key, value);
        for (const [shape, attributes] of Object.hasOwn(icons, String(name)) ? icons[String(name)] : []) {
          const part = document.createElementNS(SVG, shape);
          for (const [key, value] of Object.entries(attributes)) part.setAttribute(key, value);
          svg.append(part);
        }
        return svg;
      };

      // The frame has drawn once its body holds something with a size.
      const sized = ({ width, height }) => width > 0 && height > 0;
      const holds = () => {
        const { body } = document;
        if (body === null) return false;
        if ([...body.querySelectorAll("*")].some(element => sized(element.getBoundingClientRect()))) return true;
        const text = document.createRange();
        text.selectNodeContents(body);
        return [...text.getClientRects()].some(sized);
      };
      const watch = () => { if (holds()) context.emit("drawn", true); else setTimeout(watch, 50); };
      document.addEventListener("mb:start", () => { context.emit("started", true); watch(); }, { once: true });

      // A script that draws everything again loses the focus with the element
      // that held it: the reader gets it back on the same link or button.
      const nameOf = element => element.getAttribute("data-mb-entry") ?? element.getAttribute("aria-label") ?? element.textContent;
      const keepingFocus = async draw => {
        const { activeElement: held, body } = document;
        const name = held === null || held === body ? undefined : nameOf(held);
        await draw();
        if (name === undefined || held.isConnected || document.activeElement !== body) return;
        [...body.querySelectorAll(held.localName)].find(element => nameOf(element) === name)?.focus({ preventScroll: true });
      };
      const draws = [];
      const redraw = () => keepingFocus(async () => {
        await Promise.all(draws.map(draw => draw(nav)));
        links(document);
      }).catch(fail);
      const onNav = draw => {
        if (typeof draw !== "function") throw new TypeError("mb.onNav takes the function that draws");
        draws.push(draw);
        const drawn = draw(nav);
        if (typeof drawn?.then === "function") drawn.then(undefined, fail);
      };
      context.on("changed", next => {
        given = next.nav;
        icons = next.icons;
        for (const key of Object.keys(nav)) if (!(key in given)) delete nav[key];
        Object.assign(nav, given);
        point(undefined);
        void redraw();
      });
      window.addEventListener("resize", () => void redraw());

      window.mb = Object.freeze({
        get width() { return window.innerWidth; },
        get height() { return window.innerHeight; },
        contract: given.contract,
        onNav,
        go: id => go(id, false),
        tool: name => ask("act", { do: "tool", id: String(name), at: pressedAt }),
        fold: (id, open) => ask("act", { do: "fold", id: String(id), open: open === true }),
        compact: compact => ask("act", { do: "compact", compact: compact === true }),
        team: id => ask("act", { do: "team", id: String(id) }),
        icon,
      });
      const apply = theme => {
        document.documentElement.style.colorScheme = theme.scheme;
        document.documentElement.classList.toggle("dark", theme.scheme === "dark");
      };
      apply(context.sdk.theme);
      context.sdk.theme.subscribe(apply);
    }};`;

/** The stylesheet of one fontsource package at one version, as a brand pins it. */
const PINNED_FONT =
  /^(https:\/\/cdn\.jsdelivr\.net\/npm\/@fontsource(?:-variable)?\/[a-z0-9]+(?:-[a-z0-9]+)*@\d+\.\d+\.\d+\/)index\.css$/;

/*
 * The policy of GET /nav-frame (apps/api/src/spa/nav-frame.ts), written into the
 * document too: the SDK's own lets a script load libraries from a CDN, which this
 * frame never may. A browser holds a document to every policy it has. No outside
 * host, unless the brand pins a font: then that package's folder, slash and all.
 */
function policy(look: FrameLook): string {
  const pinned = [
    ...new Set(
      look.fonts.flatMap(({ href }) => PINNED_FONT.exec(href)?.[1] ?? []),
    ),
  ];
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    ["style-src", "'unsafe-inline'", ...pinned].join(" "),
    ["font-src", "data:", ...pinned].join(" "),
    "img-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

/** The frame's document: the project's look, the kit and the script. */
export function navDocument(script: string, look: FrameLook): string {
  // The ground is the column's or the bar's own, seen through the frame. The
  // script runs in the frame's global scope, as a block's does. It runs a turn
  // after the frame has said it starts, so that word is out before a script
  // that never returns.
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy(look)}"><style>html,body{margin:0;height:100%;background:transparent;color:var(--mb-ink-secondary);font:400 var(--mb-type-ui)/var(--mb-leading-ui) var(--mb-font-text,system-ui,sans-serif)}</style>${frameHead(look)}</head><body><script>(() => {document.dispatchEvent(new Event("mb:start")); setTimeout(() => {const drawing = document.createElement('script'); drawing.textContent = ${json(script)}; document.body.append(drawing);});})()</script></body></html>`;
}

/** The SDK takes no host without a plugin of this name. This one answers nothing. */
const NO_DATA: Plugin = { name: "core", version: "1.0.0", host: { calls: {} } };

export function mountNav(
  /** The page's own frame, loaded from /nav-frame. */
  outer: HTMLIFrameElement,
  body: HTMLElement,
  /** `navDocument`, with the project's own fonts written into it. */
  definition: string,
  scheme: Theme,
  first: FrameContent,
  asked: NavFrameHost,
) {
  const doc = body.ownerDocument;
  doc.documentElement.style.cssText = "height:100%;margin:0";
  body.style.cssText = "height:100%;margin:0";
  const { plugin, send } = navPlugin(first, asked, outer);
  const host = createHost({
    plugins: [NO_DATA, plugin],
    captureConsole: false,
    theme: reportTheme(scheme),
  });
  const mounted = host.mount({
    container: body,
    definition,
    datasets: {},
    user: {
      id: 0,
      name: "Viewer",
      email: "",
      role: "",
      timezone: "UTC",
      permissions: { canViewGeneratedSql: false, canExportData: false },
    },
    title: "Navigation",
  });
  const { frame } = mounted;
  frame.style.cssText = "display:block;width:100%;height:100%;border:0";
  // Named for a screen reader without a tooltip over the whole navigation.
  frame.setAttribute("aria-label", "Navigation");
  frame.removeAttribute("title");
  // A frame shows the ground behind it only in the scheme of the page around it.
  const paint = (next: Theme) => {
    doc.documentElement.style.colorScheme = next;
  };
  paint(scheme);
  return {
    frame,
    send,
    setTheme(next: Theme) {
      paint(next);
      host.setTheme(reportTheme(next));
    },
    unmount() {
      mounted.unmount();
    },
  };
}
