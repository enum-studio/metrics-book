// Tabs on the front page, after the WAI-ARIA tabs pattern: arrow keys, Home
// and End move along the tabs, the selected tab is the only one in the tab
// order, and its panel is the only one shown. The HTML already shows the first
// tab, so the page reads the same without JavaScript.
//
// A tab list with data-rotate="<ms>" moves on to the next tab by itself while
// it is in view and the page is visible, until someone picks a tab. It waits
// while the pointer or the focus is inside it, and never moves when `still`
// (prefers-reduced-motion). The selected tab carries .auto while it rotates,
// so CSS can draw its timer.
//
// Several tabs may control one panel, which then stays shown and changes with
// the tab: the root's data-selected names the selected tab's data-key, for CSS.
//
// A tab's data-tab-caption, if any, is written into the root's caption, the
// one element there with data-caption. The caption is announced only once a
// person has picked a tab, never while the tabs turn by themselves.

type Step = (at: number, count: number) => number;
const next: Step = (at, count) => (at + 1) % count;
const back: Step = (at, count) => (at - 1 + count) % count;
const STEPS = new Map<string, Step>([
  ["ArrowRight", next],
  ["ArrowDown", next],
  ["ArrowLeft", back],
  ["ArrowUp", back],
  ["Home", () => 0],
  ["End", (_, count) => count - 1],
]);

export function setUpTabs(root: HTMLElement, { still }: { still: boolean }) {
  const list = root.querySelector<HTMLElement>('[role="tablist"]');
  if (!list) return;
  const tabs = [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const caption = root.querySelector<HTMLElement>(
    '[data-caption]:not([role="tab"])',
  );
  const every = Number(list.dataset.rotate ?? 0);
  let rotating = every > 0 && !still;
  let timer = 0;
  let visible = false;
  let held = false;
  if (caption) caption.setAttribute("aria-live", rotating ? "off" : "polite");

  const select = (chosen: HTMLButtonElement) => {
    for (const tab of tabs) {
      const selected = tab === chosen;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      tab.classList.remove("auto");
      const panel = root.ownerDocument.getElementById(
        tab.getAttribute("aria-controls") ?? "",
      );
      if (panel) panel.hidden = !selected;
    }
    const shown = root.ownerDocument.getElementById(
      chosen.getAttribute("aria-controls") ?? "",
    );
    if (shown) shown.hidden = false;
    if (chosen.dataset.key) root.dataset.selected = chosen.dataset.key;
    if (caption && chosen.dataset.tabCaption)
      caption.textContent = chosen.dataset.tabCaption;
    if (rotating) {
      // Restart the timer's drawing on the newly selected tab.
      chosen.getBoundingClientRect();
      chosen.classList.add("auto");
    }
  };
  const selected = () =>
    tabs.find((tab) => tab.getAttribute("aria-selected") === "true") ?? tabs[0];

  const stop = () => {
    rotating = false;
    window.clearTimeout(timer);
    for (const tab of tabs) tab.classList.remove("auto");
    caption?.setAttribute("aria-live", "polite");
  };
  const schedule = () => {
    window.clearTimeout(timer);
    if (!rotating || !visible || held || root.ownerDocument.hidden) return;
    timer = window.setTimeout(() => {
      const at = tabs.indexOf(selected());
      select(tabs[(at + 1) % tabs.length]);
      schedule();
    }, every);
  };

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => {
      stop();
      select(tab);
    });
    tab.addEventListener("keydown", (event) => {
      const step = STEPS.get(event.key);
      if (!step) return;
      event.preventDefault();
      stop();
      const to = tabs[step(index, tabs.length)];
      select(to);
      to.focus();
    });
  });

  root.ownerDocument.addEventListener("pick-tab", (event) => {
    const key = (event as CustomEvent<string>).detail;
    const tab = tabs.find((t) => t.dataset.key === key);
    if (!tab) return;
    stop();
    select(tab);
  });

  if (!rotating) return;
  // While something inside is hovered or focused, the rotation waits, and
  // the timer starts over when it resumes.
  const hold = (on: boolean) => {
    held = on;
    if (on) {
      window.clearTimeout(timer);
      for (const tab of tabs) tab.classList.remove("auto");
    } else if (rotating) {
      select(selected());
      schedule();
    }
  };
  root.addEventListener("pointerenter", () => {
    hold(true);
  });
  root.addEventListener("pointerleave", () => {
    hold(false);
  });
  root.addEventListener("focusin", () => {
    hold(true);
  });
  root.addEventListener("focusout", (event) => {
    if (!root.contains(event.relatedTarget as Node | null)) hold(false);
  });
  // A hidden page stops the timer; showing it again starts the tab over.
  root.ownerDocument.addEventListener("visibilitychange", () => {
    if (root.ownerDocument.hidden) window.clearTimeout(timer);
    else if (rotating && visible && !held) {
      select(selected());
      schedule();
    }
  });
  new IntersectionObserver(
    (entries) => {
      visible = entries.some((e) => e.isIntersecting);
      if (visible && rotating && !held) select(selected());
      schedule();
    },
    { threshold: 0.4 },
  ).observe(root);
}
