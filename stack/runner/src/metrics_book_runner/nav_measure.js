// What mb shell preview asks of the navigation (packages/parts/nav.yml). The
// kit_preview job reads this file from the image and runs it in an isolated world
// (jobs/kit_preview, Worlds), in the drawing's frame or, for our own navigation, in
// the app's. It returns the addresses and names of what is drawn, places and marks.
// metrics_book.kit.nav_render decides the findings.
/* global document, window, getComputedStyle */
(options) => {
  const scope = options.within
    ? document.querySelector(options.within)
    : document.body;
  if (!scope) return null;
  const wanted = options.wanted || [];

  const visible = (element) =>
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility === "visible";
  const nameOf = (element) =>
    (
      element.getAttribute("aria-label") ||
      element.textContent.trim() ||
      element.getAttribute("title") ||
      element.querySelector("img[alt]")?.getAttribute("alt") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
  const STOPS =
    "a[href], button, input, select, textarea, summary, [tabindex], " +
    "[role='link'], [role='button'], [role='tab'], [role='menuitem']";
  const shown = [...scope.querySelectorAll(`[data-mb-entry], ${STOPS}`)].filter(
    visible,
  );

  // The first controls that carry a label: as their name, at its start, or in it.
  const labelled = (controls, label) => {
    for (const same of [
      (name) => name === label,
      (name) => name.startsWith(label),
      (name) => name.includes(label),
    ]) {
      const found = controls.filter((element) => same(nameOf(element)));
      if (found.length) return found;
    }
    return [];
  };

  // The elements that stand for an entry or a tool: marked with its id, a link to
  // its address, or else a control that carries its label. For a closed folder, a
  // control that carries its label and opens no address, or else every entry in it.
  const find = ({ kind, id, href, label, inside }) => {
    if (kind === "folder") {
      const folds = shown.filter(
        (element) =>
          !element.hasAttribute("data-mb-entry") && element.localName !== "a",
      );
      const control = label ? labelled(folds, label) : [];
      const drawn = control.length ? [control] : inside.map(find);
      return drawn.every((found) => found.length) ? drawn.flat() : [];
    }
    const exact = shown.filter(
      (element) =>
        (kind === "entry" && element.getAttribute("data-mb-entry") === id) ||
        (href &&
          element.localName === "a" &&
          element.getAttribute("href") === href),
    );
    if (exact.length || !label) return exact;
    const controls = shown.filter(
      (element) =>
        !element.hasAttribute("data-mb-entry") &&
        !element.hasAttribute("aria-expanded"),
    );
    return labelled(controls, label);
  };

  switch (options.op) {
    // Our own navigation is given no object to read, so its links are what it has.
    case "links": {
      const seen = new Map();
      for (const element of shown) {
        const href = element.localName === "a" && element.getAttribute("href");
        if (!href || !href.startsWith("/") || seen.has(href)) continue;
        // The account button is the host's in every navigation.
        if (element.hasAttribute("data-settings-link")) continue;
        seen.set(href, {
          kind: "entry",
          id: href,
          href,
          label: nameOf(element),
          current: href === window.location.pathname ? "page" : null,
        });
      }
      return [...seen.values()];
    }
    case "standing":
      return wanted.map((each) => {
        const found = find(each);
        const marked = found
          .map(
            (element) =>
              element.closest("[aria-current]") ??
              element.querySelector("[aria-current]"),
          )
          .filter(Boolean);
        return {
          found: found.length > 0,
          current: marked[0]?.getAttribute("aria-current") ?? null,
          count: found.some((element) =>
            /12\D?000/.test(element.textContent || ""),
          ),
        };
      });
    // Whether the focus is in a frame of this document. Asked of the documents
    // around a drawing: its own keeps activeElement after the focus has left, and
    // document.hasFocus() there follows the window, which only the page's own
    // process is told to take as focused.
    case "holds": {
      const element = document.activeElement;
      return element?.localName === "iframe" && scope.contains(element);
    }
    // Whether targets are drawn as for a finger.
    case "touch":
      return window.matchMedia("(pointer: coarse)").matches;
    case "active": {
      const element = document.activeElement;
      if (
        !element ||
        element === document.body ||
        element.localName === "iframe" ||
        !scope.contains(element)
      )
        return { inside: false };
      const all = [...scope.querySelectorAll("*")];
      // Where each stands with nothing scrolled.
      const placed = (each) => {
        let x = window.scrollX;
        let y = window.scrollY;
        for (
          let node = each.parentElement;
          node && node !== document.scrollingElement;
          node = node.parentElement
        ) {
          x += node.scrollLeft;
          y += node.scrollTop;
        }
        const box = each.getBoundingClientRect();
        return {
          at: all.indexOf(each),
          left: box.left + x,
          top: box.top + y,
          right: box.right + x,
          bottom: box.bottom + y,
        };
      };
      // The lists it scrolls in, the outer one first: what is beside a list is read
      // against the list, not against how far down in it an entry is.
      const lists = [];
      for (
        let node = element.parentElement;
        node && node !== scope && scope.contains(node);
        node = node.parentElement
      ) {
        const { overflowX, overflowY } = getComputedStyle(node);
        if (
          (node.scrollHeight > node.clientHeight && overflowY !== "visible") ||
          (node.scrollWidth > node.clientWidth && overflowX !== "visible")
        )
          lists.unshift(placed(node));
      }
      return {
        inside: true,
        stands: wanted.flatMap((each, index) =>
          find(each).includes(element) ? [index] : [],
        ),
        lists,
        ...placed(element),
      };
    }
    case "focus": {
      for (const element of find(options.item)) {
        element.focus();
        if (document.activeElement === element) return true;
      }
      return false;
    }
  }
  return null;
};
