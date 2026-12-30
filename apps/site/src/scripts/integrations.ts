// The integrations page's live filter. Without JavaScript the chips are plain
// anchors to each group and the search box stays hidden; with it, a chip shows
// one group, the search narrows every card by name, category and line, and a
// polite live region says how many match. The URL's hash keeps the group. On a
// phone a long category is folded until its button or a search opens it.
import { matches } from "../lib/integrations";

const root = document.querySelector<HTMLElement>("[data-integrations]");
if (root) {
  const search = root.querySelector<HTMLElement>("[data-search]");
  const input = root.querySelector<HTMLInputElement>("input[type=search]");
  const chips = [...root.querySelectorAll<HTMLAnchorElement>("[data-filter]")];
  const cards = [...root.querySelectorAll<HTMLElement>("[data-card]")];
  const blocks = [...root.querySelectorAll<HTMLElement>("[data-block]")];
  const groups = [...root.querySelectorAll<HTMLElement>("[data-group]")];
  const count = root.querySelector<HTMLElement>("[data-count]");
  const empty = root.querySelector<HTMLElement>("[data-empty]");
  const context = root.querySelector<HTMLElement>("[data-context]");
  const ids = new Set(groups.map((group) => group.id));
  let group = ids.has(location.hash.slice(1)) ? location.hash.slice(1) : "all";

  const apply = () => {
    const query = input?.value ?? "";
    let shown = 0;
    for (const card of cards) {
      const show = matches(
        { group: card.dataset.card ?? "", text: card.dataset.text ?? "" },
        group,
        query,
      );
      card.hidden = !show;
      if (show) shown += 1;
    }
    // A category or a group with nothing left in it goes too, heading and all.
    for (const block of [...blocks, ...groups])
      block.hidden = !block.querySelector("[data-card]:not([hidden])");
    for (const chip of chips) {
      if (chip.dataset.filter === group)
        chip.setAttribute("aria-current", "true");
      else chip.removeAttribute("aria-current");
    }
    // dltHub Context leads the full list; a search is after one card.
    if (context) context.hidden = query.trim() !== "";
    root.toggleAttribute("data-searching", query.trim() !== "");
    if (empty) empty.hidden = shown > 0;
    if (count)
      count.textContent = `${String(shown)} ${shown === 1 ? "integration" : "integrations"}`;
  };

  for (const chip of chips) {
    chip.addEventListener("click", (event) => {
      event.preventDefault();
      group = chip.dataset.filter ?? "all";
      history.replaceState(
        null,
        "",
        group === "all" ? location.pathname : `#${group}`,
      );
      apply();
    });
  }
  root.setAttribute("data-fold", "");
  for (const more of root.querySelectorAll<HTMLButtonElement>("[data-more]")) {
    more.hidden = false;
    more.addEventListener("click", () => {
      const block = more.closest("[data-block]");
      block?.setAttribute("data-open", "");
      // The button goes, so the reader's place moves to the first card it showed.
      block?.querySelector<HTMLElement>("li:nth-child(4) a.name")?.focus();
    });
  }
  input?.addEventListener("input", apply);
  search?.removeAttribute("hidden");
  search?.querySelector("form")?.addEventListener("submit", (event) => {
    event.preventDefault();
  });
  apply();
}
