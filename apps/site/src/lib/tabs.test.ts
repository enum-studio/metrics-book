// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setUpTabs } from "./tabs";

// The tour's markup in small: two tabs, each with its caption, two panels and
// the caption paragraph the tabs write into.
const MARKUP = `
<div data-tabs>
  <div role="tablist" data-rotate="1000">
    <button role="tab" id="t-a" aria-controls="p-a" aria-selected="true" data-key="a" data-tab-caption="First caption.">Alpha</button>
    <button role="tab" id="t-b" aria-controls="p-b" aria-selected="false" data-key="b" data-tab-caption="Second caption.">Beta</button>
  </div>
  <p data-caption>First caption.</p>
  <div role="tabpanel" id="p-a">A</div>
  <div role="tabpanel" id="p-b" hidden>B</div>
</div>`;

let seen: (entries: { isIntersecting: boolean }[]) => void = () => undefined;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = MARKUP;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof seen) {
        seen = callback;
      }
      observe() {
        return undefined;
      }
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const root = () =>
  document.querySelector<HTMLElement>("[data-tabs]") as HTMLElement;
const byId = (id: string) => document.getElementById(id) as HTMLElement;
const caption = () => document.querySelector("p[data-caption]") as HTMLElement;

describe("tabs", () => {
  it("writes the picked tab's caption into the caption, not into a tab", () => {
    setUpTabs(root(), { still: false });
    byId("t-b").click();
    expect(caption().textContent).toBe("Second caption.");
    expect(byId("t-a").textContent).toBe("Alpha");
    expect(byId("t-b").textContent).toBe("Beta");
    expect(byId("p-b").hidden).toBe(false);
    expect(byId("p-a").hidden).toBe(true);
  });

  it("keeps the tab labels when the tabs turn by themselves", () => {
    setUpTabs(root(), { still: false });
    seen([{ isIntersecting: true }]);
    vi.advanceTimersByTime(1000);
    expect(byId("t-b").getAttribute("aria-selected")).toBe("true");
    expect(caption().textContent).toBe("Second caption.");
    expect(byId("t-a").textContent).toBe("Alpha");
  });

  it("announces the caption only after a person picks a tab", () => {
    setUpTabs(root(), { still: false });
    expect(caption().getAttribute("aria-live")).toBe("off");
    byId("t-b").click();
    expect(caption().getAttribute("aria-live")).toBe("polite");
  });

  it("stops turning once a tab is picked, and never turns when still", () => {
    setUpTabs(root(), { still: false });
    seen([{ isIntersecting: true }]);
    byId("t-a").click();
    vi.advanceTimersByTime(5000);
    expect(byId("t-a").getAttribute("aria-selected")).toBe("true");

    document.body.innerHTML = MARKUP;
    setUpTabs(root(), { still: true });
    seen([{ isIntersecting: true }]);
    vi.advanceTimersByTime(5000);
    expect(byId("t-a").getAttribute("aria-selected")).toBe("true");
  });

  it("waits while the page is hidden", () => {
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    setUpTabs(root(), { still: false });
    seen([{ isIntersecting: true }]);
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(5000);
    expect(byId("t-a").getAttribute("aria-selected")).toBe("true");
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(1000);
    expect(byId("t-b").getAttribute("aria-selected")).toBe("true");
  });

  it("moves with the arrow keys, Home and End", () => {
    setUpTabs(root(), { still: false });
    const key = (id: string, name: string) =>
      byId(id).dispatchEvent(new KeyboardEvent("keydown", { key: name }));
    key("t-a", "ArrowRight");
    expect(byId("t-b").getAttribute("aria-selected")).toBe("true");
    key("t-b", "Home");
    expect(byId("t-a").getAttribute("aria-selected")).toBe("true");
    expect(byId("t-b").tabIndex).toBe(-1);
    key("t-a", "End");
    expect(byId("t-b").getAttribute("aria-selected")).toBe("true");
  });

  it("keeps a panel shared by every tab shown and names the tab on the root", () => {
    document.body.innerHTML = `
<div data-tabs data-selected="b">
  <div role="tablist" aria-orientation="vertical">
    <button role="tab" id="s-a" aria-controls="shared" aria-selected="false" tabindex="-1" data-key="a">One</button>
    <button role="tab" id="s-b" aria-controls="shared" aria-selected="true" data-key="b">Two</button>
  </div>
  <div role="tabpanel" id="shared">Drawing</div>
</div>`;
    setUpTabs(root(), { still: true });
    byId("s-a").click();
    expect(byId("shared").hidden).toBe(false);
    expect(root().dataset.selected).toBe("a");
    byId("s-a").dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown" }),
    );
    expect(root().dataset.selected).toBe("b");
    expect(document.activeElement).toBe(byId("s-b"));
    expect(byId("shared").hidden).toBe(false);
  });
});
