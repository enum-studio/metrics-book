// The Privacy page's switch. Umami's own script counts nothing while this value
// is stored, on every page of the site and the docs.
const KEY = "umami.disabled";
const button = document.querySelector<HTMLButtonElement>(
  "[data-counter-switch]",
);
const state = document.querySelector<HTMLElement>("[data-counter-state]");

function show(off: boolean): void {
  if (!button || !state) return;
  button.setAttribute("aria-pressed", String(off));
  state.textContent = off
    ? "Off. Visits from this browser are not counted."
    : "On. Visits from this browser are counted.";
}

try {
  show(localStorage.getItem(KEY) !== null);
  button?.addEventListener("click", () => {
    if (localStorage.getItem(KEY) === null) localStorage.setItem(KEY, "1");
    else localStorage.removeItem(KEY);
    show(localStorage.getItem(KEY) !== null);
  });
  if (button) button.hidden = false;
} catch {
  // Storage is blocked, so the choice cannot be kept in this browser.
  if (state)
    state.textContent =
      "This browser blocks stored settings, so the switch cannot work here.";
}

// A module, so its names are its own.
export {};
