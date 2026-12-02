import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ThemeChoice } from "./theme-choice";

it("hides theme choices for one offered mode and offers switching for both", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const change = vi.fn();
  for (const mode of ["light", "dark"] as const) {
    act(() => {
      root.render(
        <ThemeChoice
          modes={[mode]}
          dark={false}
          disabled={false}
          onChange={change}
        />,
      );
    });
    expect(container.querySelector("button")).toBeNull();
  }
  act(() => {
    root.render(
      <ThemeChoice
        modes={["light", "dark"]}
        dark={false}
        disabled={false}
        onChange={change}
      />,
    );
  });
  const button = container.querySelector("button");
  expect(button?.getAttribute("aria-label")).toBe("Switch to dark mode");
  act(() => button?.click());
  expect(change).toHaveBeenCalledWith("dark");
  act(() => {
    root.unmount();
  });
});
