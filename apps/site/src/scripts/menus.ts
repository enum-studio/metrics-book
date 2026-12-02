// The header's menus. Each is a <details>, which opens and closes without
// JavaScript. This adds what a mouse and a keyboard expect: hovering opens a
// menu, one menu is open at a time, Escape closes it and returns focus to its
// button, and a click outside closes it. A link with data-tab-link also picks
// that tab in the tour (src/scripts/tabs.ts listens for the event).
//
// Below 960px the phone menu is one more <details>. While it is open, Tab
// and Shift+Tab stay inside it, Escape closes it and returns focus to its
// button, and following a link or clicking outside closes it.

const menus = [...document.querySelectorAll<HTMLDetailsElement>("[data-menu]")];
const header = document.querySelector<HTMLElement>("[data-menus]");
const hover = matchMedia("(hover: hover) and (pointer: fine)");

const closeAll = (except?: HTMLDetailsElement) => {
  for (const menu of menus) if (menu !== except) menu.open = false;
};

for (const menu of menus) {
  menu.addEventListener("toggle", () => {
    if (menu.open) closeAll(menu);
  });
  const summary = menu.querySelector("summary");
  // A menu that hovering opened stays open when its button is then clicked.
  let byHover = false;
  summary?.addEventListener("mouseenter", () => {
    if (!hover.matches || menu.open) return;
    menu.open = true;
    byHover = true;
  });
  summary?.addEventListener("click", (event) => {
    if (byHover) event.preventDefault();
    byHover = false;
  });
  menu.addEventListener("mouseleave", () => {
    byHover = false;
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    menu.open = false;
    menu.querySelector("summary")?.focus();
  });
  menu.addEventListener("focusout", (event) => {
    if (!menu.contains(event.relatedTarget as Node | null)) menu.open = false;
  });
}

for (const link of document.querySelectorAll<HTMLElement>(
  "nav a.plain, .end a",
)) {
  link.addEventListener("mouseenter", () => {
    if (hover.matches) closeAll();
  });
}

header?.addEventListener("mouseleave", () => {
  if (hover.matches) closeAll();
});

document.addEventListener("click", (event) => {
  if (!header?.contains(event.target as Node)) closeAll();
});

for (const link of document.querySelectorAll<HTMLAnchorElement>(
  "[data-tab-link]",
)) {
  link.addEventListener("click", () => {
    closeAll();
    document.dispatchEvent(
      new CustomEvent("pick-tab", { detail: link.dataset.tabLink }),
    );
  });
}

const phone = document.querySelector<HTMLDetailsElement>("[data-phone-menu]");
const phoneButton = phone?.querySelector<HTMLElement>(":scope > summary");

if (phone && phoneButton) {
  const focusable = () =>
    [
      phoneButton,
      ...phone.querySelectorAll<HTMLElement>(
        ".sheet a, .sheet summary, .sheet button",
      ),
    ].filter((element) => element.getClientRects().length > 0);

  phone.addEventListener("keydown", (event) => {
    if (!phone.open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      phone.open = false;
      phoneButton.focus();
      return;
    }
    if (event.key !== "Tab") return;
    // The button itself is always in the list, so it is never empty.
    const items = focusable();
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (phone.open && !phone.contains(event.target as Node)) phone.open = false;
  });
  for (const link of phone.querySelectorAll("a")) {
    link.addEventListener("click", () => {
      phone.open = false;
    });
  }
  matchMedia("(min-width: 960px)").addEventListener("change", (event) => {
    if (event.matches) phone.open = false;
  });
}

export {};
