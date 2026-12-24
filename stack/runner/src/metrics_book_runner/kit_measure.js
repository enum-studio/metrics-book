// The kit render's measuring script (docs/specs/2026-12-07-design-kit.md, K6
// layer 2). The kit_preview job reads it from the image and runs it in every
// frame after the page settles. It returns facts only: numbers, colours as
// #rrggbbaa and CSS selectors built from tag names, ids and class names. It
// returns no text of the page. metrics_book.kit.render decides the findings,
// with the palette core's contrast formula.
/* global document, window, getComputedStyle, NodeFilter, SVGElement */
(options) => {
  const LIMIT = 1500;
  const op = options && options.op;
  const style = (element) => getComputedStyle(element);
  const NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,40}$/;

  const selector = (element) => {
    const parts = [];
    for (
      let node = element;
      node && node.nodeType === 1 && parts.length < 5;
      node = node.parentElement
    ) {
      let part = node.localName.replace(/[^a-z0-9-]/g, "");
      if (node.id && NAME.test(node.id)) {
        parts.unshift(part + "#" + node.id);
        break;
      }
      const classes = [...node.classList].filter((name) => NAME.test(name));
      if (classes.length) part += "." + classes.slice(0, 2).join(".");
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter(
          (child) => child.localName === node.localName,
        );
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      if (node.localName === "body") break;
    }
    return parts.join(" > ").slice(0, 200);
  };

  // Who draws an element (metrics_book.kit.render, owner). A child frame is a
  // report or a custom block: the project's. In the app's own document the
  // text a page's YAML fills into a page block ([data-block]) is the
  // project's; the shell and its own controls, tables and charts are the core's.
  const framed = window.top !== window;
  const CORE_PART =
    "button, select, input, textarea, summary, nav, table, [role='button'], " +
    "[role='tab'], [role='tablist'], [role='radiogroup'], [role='radio'], " +
    "[role='switch'], [role='checkbox'], [role='menuitem'], [role='listbox'], " +
    "[role='combobox'], [role='img'], [data-mb-chart], svg, canvas";
  // A link a block draws (a table's CSV link, an alert's metric link) is the
  // core's too; only a prose block's links are the project's own markdown.
  const owner = (element) => {
    if (framed) return "project";
    if (!element || !element.closest("[data-block]")) return "core";
    if (element.closest(CORE_PART)) return "core";
    if (element.closest("a") && !element.closest("[data-block='prose']"))
      return "core";
    return "project";
  };

  // Any CSS colour as #rrggbbaa, the way the browser paints it. A computed
  // rgb() or rgba() is read as it is: a canvas reads a see-through colour back
  // premultiplied, a few steps off, and then no role matches it. Anything else
  // (color-mix, oklab) is painted on the canvas.
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const pen = canvas.getContext("2d", { willReadFrequently: true });
  const seen = new Map();
  const rgb =
    /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/;
  const hex = (colour, opacity = 1) => {
    if (!colour || colour === "none" || colour.startsWith("url(")) return null;
    let bytes = seen.get(colour);
    const parts = bytes ? null : rgb.exec(colour);
    if (parts) {
      const alpha =
        parts[4] === undefined
          ? 1
          : Number(parts[4]) / (parts[5] === "%" ? 100 : 1);
      bytes = [
        ...parts.slice(1, 4).map((value) => Math.min(255, Number(value))),
        Math.round(Math.min(1, alpha) * 255),
      ];
      seen.set(colour, bytes);
    }
    if (!bytes) {
      pen.clearRect(0, 0, 1, 1);
      pen.fillStyle = "#00000000";
      pen.fillStyle = colour;
      pen.fillRect(0, 0, 1, 1);
      bytes = [...pen.getImageData(0, 0, 1, 1).data];
      seen.set(colour, bytes);
    }
    const [r, g, b, a] = bytes;
    const alpha = Math.round(a * opacity);
    return (
      "#" +
      [r, g, b, alpha]
        .map((value) => value.toString(16).padStart(2, "0"))
        .join("")
    );
  };

  const opacity = (element) => {
    let value = 1;
    for (
      let node = element;
      node && node.nodeType === 1;
      node = node.parentElement
    )
      value *= Number(style(node).opacity);
    return value;
  };

  // What paints behind an element, nearest first, until an opaque layer. null
  // when a picture or gradient is behind it, which no ratio can be read from.
  const canvasColour = () => {
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;background-color:Canvas";
    document.documentElement.appendChild(probe);
    const value = hex(style(probe).backgroundColor);
    probe.remove();
    return value;
  };
  const grounds = (element) => {
    const layers = [];
    for (
      let node = element;
      node && node.nodeType === 1;
      node = node.parentElement
    ) {
      const computed = style(node);
      if (computed.backgroundImage && computed.backgroundImage !== "none")
        return { layers: null, open: false };
      const colour = hex(computed.backgroundColor);
      if (colour && !colour.endsWith("00")) {
        layers.push(colour);
        if (colour.endsWith("ff")) return { layers, open: false };
      }
    }
    // The top of a frame's document: the parent's ground shows through.
    if (window.top !== window) return { layers, open: true };
    layers.push(canvasColour() || "#ffffffff");
    return { layers, open: false };
  };

  if (op === "ground") return grounds(options.element);

  if (op === "zoom") {
    // Every px token of --mb-type-* and --mb-leading-* doubled; the unitless
    // display line height and any other value stay.
    const names = new Set(
      ["title", "heading", "body", "ui", "meta", "label", "display"].flatMap(
        (name) => [`--mb-type-${name}`, `--mb-leading-${name}`],
      ),
    );
    for (const sheet of document.styleSheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of rules || [])
        for (const name of rule.style || [])
          if (/^--mb-(type|leading)-/.test(name)) names.add(name);
    }
    const root = document.documentElement;
    const doubled = [];
    for (const name of names) {
      const value = style(root).getPropertyValue(name).trim();
      const px = /^(\d+(?:\.\d+)?)px$/.exec(value);
      if (px) {
        root.style.setProperty(name, `${Number(px[1]) * 2}px`);
        doubled.push(name);
      }
    }
    return { doubled: doubled.sort() };
  }

  const visible = (element) => {
    if (!element.getClientRects().length) return false;
    const computed = style(element);
    return computed.visibility === "visible" && opacity(element) > 0;
  };
  const clips = (value) => value === "hidden" || value === "clip";
  const scrolls = (value) => value === "auto" || value === "scroll";

  // Pixels of a text box its own box or a clipping ancestor cuts off, up to
  // the nearest box that scrolls. A box of one pixel or less hides text from
  // the eye on purpose (a screen-reader label) and is not counted.
  const clipped = (element, box) => {
    let x = 0;
    let y = 0;
    let ellipsis = false;
    let blocker = null;
    for (
      let node = element;
      node && node.nodeType === 1;
      node = node.parentElement
    ) {
      const computed = style(node);
      // overflow does not apply to an inline box, whatever its style says.
      if (computed.display === "inline" || computed.display === "contents")
        continue;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return null;
      if (computed.clip !== "auto" || computed.clipPath !== "none") return null;
      const left = rect.left + node.clientLeft;
      const top = rect.top + node.clientTop;
      if (clips(computed.overflowX)) {
        const hidden =
          Math.max(0, box.right - (left + node.clientWidth)) +
          Math.max(0, left - box.left);
        if (hidden > x) {
          x = hidden;
          ellipsis = computed.textOverflow === "ellipsis";
          blocker =
            computed.whiteSpace === "nowrap" || computed.whiteSpace === "pre"
              ? "white-space: " + computed.whiteSpace
              : "width";
        }
      }
      if (clips(computed.overflowY)) {
        const hidden =
          Math.max(0, box.bottom - (top + node.clientHeight)) +
          Math.max(0, top - box.top);
        if (hidden > y) {
          y = hidden;
          if (computed.webkitLineClamp && computed.webkitLineClamp !== "none")
            ellipsis = true;
          blocker = "height";
        }
      }
      if (scrolls(computed.overflowX) || scrolls(computed.overflowY)) break;
    }
    return { x: Math.round(x), y: Math.round(y), ellipsis, blocker };
  };

  // One part of the page alone, such as its navigation (nav_preview.py).
  const scope =
    (options && options.within && document.querySelector(options.within)) ||
    document.body ||
    document.documentElement;
  const texts = [];
  const byElement = new Map();
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  const SKIP = new Set([
    "script",
    "style",
    "noscript",
    "template",
    "title",
    "option",
  ]);
  for (
    let node = walker.nextNode();
    node && texts.length < LIMIT;
    node = walker.nextNode()
  ) {
    const element = node.parentElement;
    if (!element || !node.textContent.trim() || SKIP.has(element.localName))
      continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const box = range.getBoundingClientRect();
    if (box.width < 1 || box.height < 1 || !visible(element)) continue;
    const known = byElement.get(element);
    const cut = clipped(element, box);
    if (known) {
      if (cut) {
        known.hidden_x = Math.max(known.hidden_x, cut.x);
        known.hidden_y = Math.max(known.hidden_y, cut.y);
      }
      continue;
    }
    const computed = style(element);
    const svg = element instanceof SVGElement;
    const fact = {
      selector: selector(element),
      owner: owner(element),
      colour: hex(svg ? computed.fill : computed.color, opacity(element)),
      ground: grounds(element),
      size: Number.parseFloat(computed.fontSize),
      weight: Number.parseInt(computed.fontWeight, 10) || 400,
      paragraph: Boolean(element.closest("p")),
      disabled: Boolean(
        element.closest(":disabled, [aria-disabled='true'], [disabled]"),
      ),
      hidden_x: cut ? cut.x : 0,
      hidden_y: cut ? cut.y : 0,
      ellipsis: cut ? cut.ellipsis : false,
      blocker: cut ? cut.blocker : null,
    };
    byElement.set(element, fact);
    texts.push(fact);
  }

  // A page wider than its window, and the outermost box past the edge.
  const scroller = document.scrollingElement || document.documentElement;
  const width = window.innerWidth;
  const overflow = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  let culprit = null;
  let culpritOwner = owner(null);
  if (overflow > 0) {
    for (const element of document.querySelectorAll("body *")) {
      const rect = element.getBoundingClientRect();
      if (rect.right <= width + 1 || !visible(element)) continue;
      const parent = element.parentElement;
      if (
        parent &&
        parent !== document.body &&
        parent.getBoundingClientRect().right > width + 1
      )
        continue;
      culprit = selector(element);
      culpritOwner = owner(element);
      break;
    }
  }

  // Charts: a kit chart, or an SVG or canvas of at least 120 by 80 outside a
  // button and not aria-hidden. An SVG or canvas inside a data-mb-chart or a
  // role="img" element is that element's drawing (under ARIA the children of
  // role="img" are presentational), so the chart is the holder: its name, its
  // summary and its series are read there.
  const textOf = (ids) =>
    (ids || "")
      .split(/\s+/)
      .map((id) => id && document.getElementById(id))
      .filter(
        (element) => element && visible(element) && element.textContent.trim(),
      );
  const named = (element) =>
    Boolean(
      (element.getAttribute("aria-label") || "").trim() ||
      textOf(element.getAttribute("aria-labelledby")).length ||
      (element.getAttribute("title") || "").trim() ||
      [...element.children].some(
        (child) => child.localName === "title" && child.textContent.trim(),
      ),
    );
  const CARD = ".mb-card, .panel, [data-block]";
  const alternative = (element) => {
    if (textOf(element.getAttribute("aria-describedby")).length) return true;
    if (textOf(element.getAttribute("aria-details")).length) return true;
    // The chart's own figure, else its card, else its parent. A caption or
    // table of another chart's figure in that scope is not this one's.
    const figure = element.closest("figure");
    const scope =
      figure || element.parentElement?.closest(CARD) || element.parentElement;
    if (!scope) return false;
    return [
      ...scope.querySelectorAll(
        "figcaption, [data-mb-summary], table, [role='table']",
      ),
    ].some(
      (found) =>
        found.closest("figure") === figure &&
        visible(found) &&
        found.textContent.trim(),
    );
  };
  const NEUTRAL = new Set(["none", "transparent"]);
  const declaredOf = (element) => {
    const value = Number.parseInt(
      (element && element.getAttribute("data-mb-series")) || "",
      10,
    );
    return Number.isFinite(value) ? value : null;
  };
  const series = (chart, drawn) => {
    // The chart's own data-mb-series first, as `mb help kit` says, then its
    // drawing's. A chart that declares one is not counted.
    const declared = declaredOf(chart) ?? declaredOf(drawn);
    if (declared !== null) return declared;
    if (chart.localName === "canvas") return null;
    // A series is a line colour: an unfilled stroke that moves both ways. A
    // rule, a grid line or a tick runs straight across or down and is not
    // one, and a fill is never counted, so bars coloured one by one and a
    // heatmap's cells are not series. The colours go back, so the neutral
    // roles (grid, axis, ink, grounds) can be left out.
    const lines = new Set();
    for (const mark of chart.querySelectorAll("path, polyline")) {
      if (lines.size >= 64) break;
      if (mark.closest("defs, clipPath, mask, marker, pattern")) continue;
      const computed = style(mark);
      const stroke = hex(computed.stroke);
      const fill = hex(computed.fill);
      const stroked =
        stroke && !stroke.endsWith("00") && !NEUTRAL.has(computed.stroke);
      const filled =
        fill && !fill.endsWith("00") && !NEUTRAL.has(computed.fill);
      if (!stroked || filled) continue;
      const box = mark.getBBox();
      if (box.width >= 1 && box.height >= 1) lines.add(stroke);
    }
    return { lines: [...lines] };
  };
  const HOLDER = "[data-mb-chart], [role='img']";
  const charts = [];
  const counted = new Set();
  const candidates = scope.querySelectorAll("[data-mb-chart], svg, canvas");
  for (const element of candidates) {
    if (charts.length >= 200) break;
    let chart = element;
    if (!element.hasAttribute("data-mb-chart")) {
      const holder = element.parentElement?.closest(HOLDER);
      if (holder) chart = holder;
      else if (element.parentElement?.closest("svg")) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 80) continue;
    }
    if (counted.has(chart)) continue;
    counted.add(chart);
    if (chart.closest("button, [role='button'], [aria-hidden='true']"))
      continue;
    if (!visible(chart)) continue;
    const drawn =
      chart === element ? element : chart.querySelector("svg, canvas") || chart;
    // A kit chart may name its drawing instead; inside role="img" only the
    // holder's own name counts.
    const kitName =
      chart.hasAttribute("data-mb-chart") &&
      chart.getAttribute("role") !== "img" &&
      drawn !== chart &&
      named(drawn);
    charts.push({
      selector: selector(chart),
      owner: owner(chart),
      named: named(chart) || Boolean(kitName),
      alternative: alternative(chart),
      series: series(chart, drawn),
    });
  }

  // Controls, for the 44 px target. A link inside a sentence is exempt
  // (WCAG 2.5.8, inline): its nearest paragraph, list item, cell, definition
  // or quote holds words of its own besides its links and controls. Text of a
  // nested holder, such as a sub-list, is that holder's, not this one's. Only
  // words a reader sees count: not text inside a box of a pixel or less or a
  // clip (a screen-reader label, at any depth), moved off the page, or inside
  // an SVG. Nothing in a navigation landmark is a sentence.
  const SENTENCE = "p, li, dd, td, blockquote";
  const readable = (text) => {
    const parent = text.parentElement;
    if (!visible(parent) || parent.closest("svg")) return false;
    const range = document.createRange();
    range.selectNodeContents(text);
    const box = range.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1) return false;
    if (box.right + window.scrollX <= 0 || box.bottom + window.scrollY <= 0)
      return false;
    return clipped(parent, box) !== null;
  };
  const inSentence = (link) => {
    const holder = link.parentElement?.closest(SENTENCE);
    if (!holder || holder.closest("nav, [role='navigation']")) return false;
    const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!/[\p{L}\p{N}]/u.test(text.data)) continue;
      const parent = text.parentElement;
      if (!parent || parent.closest(SENTENCE) !== holder) continue;
      const control = parent.closest(CONTROL);
      if (control && holder.contains(control)) continue;
      if (!readable(text)) continue;
      return true;
    }
    return false;
  };
  // A plain link only: an <a> that says it is a button or a tab is measured.
  const plainLink = (element) =>
    element.localName === "a" && !element.matches("[role]:not([role='link'])");
  // A stretched link (a tappable card) takes its tap on an absolute ::after
  // that covers the card, so the ::after's own box is the target when it is
  // larger. An ::after that covers less (an icon) leaves the link's own box,
  // and so does one that takes no pointer, is hidden, or sits on a control
  // that is not a link: only a link's ::after is a tap target.
  const targetOf = (element) => {
    const rect = element.getBoundingClientRect();
    const after = getComputedStyle(element, "::after");
    if (
      !element.matches("a[href], [role='link']") ||
      after.position !== "absolute" ||
      after.pointerEvents === "none" ||
      after.visibility !== "visible" ||
      after.content === "none" ||
      after.content === "normal"
    )
      return rect;
    const width = parseFloat(after.width) || 0;
    const height = parseFloat(after.height) || 0;
    if (width < rect.width || height < rect.height) return rect;
    return { width, height };
  };
  const controls = [];
  const CONTROL =
    "a[href], button, input:not([type='hidden']), select, textarea, summary, " +
    "[role='button'], [role='link'], [role='tab'], [role='checkbox'], " +
    "[role='switch'], [role='menuitem']";
  for (const element of scope.querySelectorAll(CONTROL)) {
    if (controls.length >= LIMIT) break;
    if (!visible(element)) continue;
    if (
      element.closest(":disabled, [aria-disabled='true'], [aria-hidden='true']")
    )
      continue;
    if (plainLink(element) && inSentence(element)) continue;
    // A customizable select's own <button> draws its value: the select is
    // the one control a finger hits, and it is measured itself.
    if (element.parentElement?.localName === "select") continue;
    const rect = targetOf(element);
    if (rect.width < 1 || rect.height < 1) continue;
    controls.push({
      selector: selector(element),
      owner: owner(element),
      width: Math.round(rect.width * 10) / 10,
      height: Math.round(rect.height * 10) / 10,
    });
  }

  // The room the rows of a layout take over the first block, from the first
  // row's top to the block's, and the block's size. Only a page whose block
  // fills the window has a figure for it (metrics_book.kit.render, top_band).
  const band = () => {
    const block = [...document.querySelectorAll("[data-block]")].find(visible);
    if (!block) return null;
    const body = block.getBoundingClientRect();
    const rows = [...document.querySelectorAll("[data-mb-row]")]
      .filter(visible)
      .map((row) => ({
        name: row.getAttribute("data-mb-row"),
        box: row.getBoundingClientRect(),
      }))
      .filter((row) => row.box.height >= 1 && row.box.top < body.top)
      .slice(0, 20);
    if (!rows.length) return null;
    return {
      root_px: Number.parseFloat(style(document.documentElement).fontSize),
      band: body.top - Math.min(...rows.map((row) => row.box.top)),
      body: { width: body.width, height: body.height },
      rows: rows.map((row) => ({
        name: NAME.test(row.name) ? row.name : "",
        height: row.box.height,
      })),
    };
  };

  return {
    band: band(),
    width,
    height: window.innerHeight,
    overflow,
    culprit,
    culprit_owner: culpritOwner,
    texts,
    charts,
    controls,
  };
};
