import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Explained } from "./explained";

// When a name's text opens and what the click still does. Where it lies and
// that nothing moves: hint-browser.test.ts.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | undefined;
const sorted = vi.fn();
const MEANING = {
  name: "Net sales excl. VAT",
  text: "What customers paid after returns.",
};

beforeEach(() => {
  vi.useFakeTimers();
  sorted.mockClear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root?.render(
      <>
        <button id="sort" onClick={sorted}>
          <Explained meaning={MEANING} note="North only">
            Sales
          </Explained>
        </button>
        <button id="plain" onClick={sorted}>
          <Explained meaning={undefined}>Orders</Explained>
        </button>
        <button id="on" aria-pressed="true" onClick={sorted}>
          <Explained opens meaning={MEANING}>
            Sales
          </Explained>
        </button>
        <p id="card" aria-hidden="true">
          <Explained alone meaning={MEANING}>
            Sales
          </Explained>
        </p>
      </>,
    ),
  );
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

const at = (selector: string) => {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
};
const shown = () => document.querySelector("[data-explained]")?.textContent;
const pointer = (target: Element, type: string, pointerType: string) => {
  act(() => {
    target.dispatchEvent(
      Object.assign(new MouseEvent(type, { bubbles: true }), { pointerType }),
    );
  });
};
const wait = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

it("says the governed name and its sentence to a pointer that rests on it, and the click still sorts", () => {
  const name = at("#sort .explained");
  pointer(name, "pointerover", "mouse");
  expect(shown()).toBeUndefined();
  wait(150);
  expect(shown()).toBe(
    "Net sales excl. VATWhat customers paid after returns.North only",
  );
  act(() => {
    at("#sort").click();
  });
  expect(sorted).toHaveBeenCalledTimes(1);
  // Pressing on the text is no click on the heading.
  act(() => {
    at("[data-explained]").click();
  });
  expect(sorted).toHaveBeenCalledTimes(1);
  // Off the name it closes at once, so it never stands over the rows.
  pointer(name, "pointerout", "mouse");
  expect(shown()).toBeUndefined();
});

it("opens while a finger holds a heading, without sorting, and a tap sorts without opening", () => {
  const heading = at("#sort");
  pointer(heading, "pointerdown", "touch");
  wait(499);
  expect(shown()).toBeUndefined();
  wait(1);
  expect(shown()).toContain("What customers paid");
  pointer(heading, "pointerup", "touch");
  act(() => {
    heading.click();
  });
  expect(sorted).not.toHaveBeenCalled();
  expect(shown()).toContain("What customers paid");
  pointer(document.body, "pointerdown", "touch");
  expect(shown()).toBeUndefined();

  pointer(heading, "pointerdown", "touch");
  pointer(heading, "pointerup", "touch");
  act(() => {
    heading.click();
  });
  wait(600);
  expect(sorted).toHaveBeenCalledTimes(1);
  expect(shown()).toBeUndefined();
});

it("sorts on the next press when a browser sends no click after a hold", () => {
  const heading = at("#sort");
  pointer(heading, "pointerdown", "touch");
  wait(500);
  pointer(heading, "pointercancel", "touch");
  wait(500);
  act(() => {
    heading.click();
  });
  expect(sorted).toHaveBeenCalledTimes(1);
});

it("opens the choice that is on by its click, and closes it by the next", () => {
  act(() => {
    at("#on").click();
  });
  expect(shown()).toContain("What customers paid after returns.");
  act(() => {
    at("#on").click();
  });
  expect(shown()).toBeUndefined();
});

it("opens a name that stands alone on a tap, and closes it on Escape", () => {
  // This one repeats a heading a screen reader has heard: the keyboard skips it.
  expect(at("#card button").tabIndex).toBe(-1);
  act(() => {
    at("#card button").click();
  });
  expect(shown()).toContain("What customers paid");
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(shown()).toBeUndefined();
});

it("describes the control in words and leaves a name without a meaning as it is", () => {
  const said = (selector: string) =>
    at(selector).getAttribute("aria-description");
  expect(said("#sort")).toBe(
    "Net sales excl. VAT: What customers paid after returns. North only",
  );
  expect(said("#card button")).toBe(
    "Net sales excl. VAT: What customers paid after returns.",
  );
  expect(at("#plain").innerHTML).toBe("Orders");
});
