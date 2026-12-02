// A group of buttons of which one is pressed (aria-pressed), such as the
// Build page's palettes or the Govern page's people. Each button is a plain
// button in the tab order, so Tab, Enter and Space work as everywhere. The
// HTML already marks the first state pressed, so the page reads the same
// without JavaScript.
//
// With `every` (ms), the group presses the next button by itself while it is
// in view and the page is visible, until someone picks one. It waits while the
// pointer or the focus is inside, and never moves when `still`
// (prefers-reduced-motion).

export interface PressedOptions {
  /** Called with the pressed button's index, after a pick or a turn. */
  onPress: (index: number, picked: boolean) => void;
  every?: number;
  still?: boolean;
}

export function setUpPressed(
  group: HTMLElement,
  { onPress, every = 0, still = false }: PressedOptions,
) {
  const buttons = [
    ...group.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
  ];
  let rotating = every > 0 && !still;
  let timer = 0;
  let visible = false;
  let held = false;
  const doc = group.ownerDocument;

  const press = (at: number, picked: boolean) => {
    buttons.forEach((button, index) => {
      button.setAttribute("aria-pressed", String(index === at));
    });
    onPress(at, picked);
  };
  const current = () =>
    Math.max(
      0,
      buttons.findIndex((b) => b.getAttribute("aria-pressed") === "true"),
    );

  const schedule = () => {
    window.clearTimeout(timer);
    if (!rotating || !visible || held || doc.hidden) return;
    timer = window.setTimeout(() => {
      press((current() + 1) % buttons.length, false);
      schedule();
    }, every);
  };

  buttons.forEach((button, index) => {
    button.addEventListener("click", () => {
      rotating = false;
      window.clearTimeout(timer);
      press(index, true);
    });
  });

  if (!rotating) return;
  const hold = (on: boolean) => {
    held = on;
    schedule();
  };
  group.addEventListener("pointerenter", () => {
    hold(true);
  });
  group.addEventListener("pointerleave", () => {
    hold(false);
  });
  group.addEventListener("focusin", () => {
    hold(true);
  });
  group.addEventListener("focusout", (event) => {
    if (!group.contains(event.relatedTarget as Node | null)) hold(false);
  });
  doc.addEventListener("visibilitychange", schedule);
  new IntersectionObserver(
    (entries) => {
      visible = entries.some((e) => e.isIntersecting);
      schedule();
    },
    { threshold: 0.4 },
  ).observe(group);
}
