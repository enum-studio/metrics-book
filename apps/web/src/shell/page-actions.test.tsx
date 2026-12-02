import { Plus } from "lucide-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PageActions, type PageAction, TopBarActions } from "./page-actions";

// Wider than a phone: the popover is a panel, as in the top bar from 640 px.
vi.stubGlobal("matchMedia", () => ({ matches: false }));

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function mount(actions: readonly PageAction[] | null) {
  const element = document.createElement("div");
  document.body.append(element);
  root ??= createRoot(element);
  act(() => {
    root?.render(
      <>
        <header data-testid="bar">
          <TopBarActions className="icon" />
        </header>
        {actions !== null && <PageActions actions={actions} />}
      </>,
    );
  });
}

const bar = () => document.querySelector("[data-testid=bar]");

it("puts Save into the top bar as an icon and the rest under More", () => {
  const save = vi.fn();
  const add = vi.fn();
  mount([
    { kind: "save", label: "Save", pinned: false, onSelect: save },
    { label: "Add to page", icon: Plus, onSelect: add },
  ]);
  const inline = [
    ...document.querySelectorAll("[data-page-actions] button"),
  ].map((button) => button.textContent);
  expect(inline).toEqual(["Save", "Add to page"]);
  const saveIcon = bar()?.querySelector<HTMLButtonElement>(
    "[data-topbar-action=save]",
  );
  expect(saveIcon?.getAttribute("aria-label")).toBe("Save");
  expect(saveIcon?.getAttribute("aria-pressed")).toBe("false");
  act(() => saveIcon?.click());
  expect(save).toHaveBeenCalledOnce();

  const more = bar()?.querySelector<HTMLButtonElement>(
    "[data-topbar-action=more]",
  );
  expect(more?.getAttribute("aria-label")).toBe("More actions");
  act(() => more?.click());
  const rows = [...document.querySelectorAll(".pop .opt-row")];
  expect(rows.map((row) => row.textContent)).toEqual(["Add to page"]);
  act(() => {
    (rows[0] as HTMLButtonElement).click();
  });
  expect(add).toHaveBeenCalledOnce();
  expect(document.querySelector(".pop")).toBeNull();
});

it("shows a pinned resource as pressed and leaves the bar empty when the page goes", () => {
  mount([{ kind: "save", label: "Saved", pinned: true, onSelect: vi.fn() }]);
  expect(
    bar()
      ?.querySelector("[data-topbar-action=save]")
      ?.getAttribute("aria-pressed"),
  ).toBe("true");
  expect(bar()?.querySelector("[data-topbar-action=more]")).toBeNull();
  mount(null);
  expect(bar()?.querySelector("button")).toBeNull();
});
