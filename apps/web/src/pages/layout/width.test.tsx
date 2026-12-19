import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import { afterEach, expect, it, vi } from "vitest";
import { movable } from "./typing";
import { useLayoutWidth } from "./width";

const mounted: (() => void)[] = [];

afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Width() {
  return <output>{useLayoutWidth()}</output>;
}

it("reads the window as phone under 640, tablet under 1024, else desktop, and follows a resize", () => {
  let wide = 1280;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: wide < Number(/width < (\d+)px/u.exec(query)?.[1]),
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => {
    root.render(<Width />);
  });
  const at = (next: number) => {
    wide = next;
    act(() => {
      dispatchEvent(new Event("resize"));
    });
    return host.textContent;
  };
  expect([1280, 1024, 1023, 640, 639, 375].map(at)).toEqual([
    "desktop",
    "desktop",
    "tablet",
    "tablet",
    "phone",
    "phone",
  ]);
  act(() => {
    root.unmount();
  });
});

/** A part that stands in another element below desktop, so it is mounted again. */
function Moves({ part, still }: { part: ReactNode; still?: ReactNode }) {
  const moved = <div {...movable}>{part}</div>;
  return (
    <>
      {useLayoutWidth() === "desktop" ? (
        <div>{moved}</div>
      ) : (
        <section>{moved}</section>
      )}
      {still}
    </>
  );
}

/** The window at 1280 with `part` on it; `gone` says it has been moved. */
function draw(part: ReactNode, still?: ReactNode) {
  vi.useFakeTimers();
  let wide = 1280;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: wide < Number(/width < (\d+)px/u.exec(query)?.[1]),
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (next: ReactNode) => {
    act(() => {
      root.render(<Moves part={next} still={still} />);
    });
  };
  render(part);
  mounted.push(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });
  const wait = () => {
    act(() => {
      vi.advanceTimersByTime(300);
    });
  };
  return {
    render,
    wait,
    narrow: () => {
      wide = 375;
      act(() => {
        dispatchEvent(new Event("resize"));
      });
    },
    moved: () => host.querySelector("section") !== null,
  };
}

const field = (name = "Question") => {
  const found = document.querySelector<HTMLTextAreaElement>(
    `[aria-label="${name}"]`,
  );
  if (found === null) throw new Error(`no field ${name}`);
  return found;
};
const focus = (element: HTMLElement) => {
  act(() => {
    element.focus();
  });
};
const leave = () => {
  act(() => {
    (document.activeElement as HTMLElement).blur();
  });
};
const type = (text: string, name?: string) => {
  focus(field(name));
  act(() => {
    field(name).value = text;
    field(name).dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const question = <textarea aria-label="Question" />;

it("keeps a field, its text and its focus through a resize until both are let go", () => {
  const page = draw(question);
  const first = field();
  focus(first);
  page.narrow();
  expect(field()).toBe(first);
  type("Why did sales");
  page.wait();
  expect(field()).toBe(first);
  expect(document.activeElement).toBe(first);
  expect(first.value).toBe("Why did sales");

  // Left, with the text still unsent.
  leave();
  page.wait();
  expect(field()).toBe(first);

  type("");
  leave();
  page.wait();
  expect(page.moved()).toBe(true);
});

it("follows the window after text is cleared by code", () => {
  const page = draw(question);
  type("Why");
  leave();
  page.narrow();
  field().value = "";
  page.wait();
  expect(page.moved()).toBe(true);
});

it("follows the window after a field holding text is taken away", () => {
  const page = draw(question);
  type("Why");
  page.narrow();
  expect(page.moved()).toBe(false);
  page.render(null);
  page.wait();
  expect(page.moved()).toBe(true);
});

it("holds nothing for a field in a part that stays where it is", () => {
  const page = draw(null, <textarea aria-label="Search the map" />);
  type("Harbour", "Search the map");
  page.narrow();
  expect(page.moved()).toBe(true);
});

it("holds nothing for text nobody typed, nor for text the address keeps", () => {
  const page = draw(
    <>
      <textarea aria-label="Question" defaultValue="Filled in" />
      <input aria-label="Currency" data-kept-in-address="" />
    </>,
  );
  focus(field());
  leave();
  type("EUR", "Currency");
  leave();
  page.narrow();
  expect(page.moved()).toBe(true);
});

it("holds for a field of a popover drawn under body", () => {
  const page = draw(createPortal(question, document.body));
  type("Why");
  leave();
  page.narrow();
  expect(page.moved()).toBe(false);
});

it("holds while a popover of the part has the focus", () => {
  const page = draw(
    <div role="dialog">
      <button type="button" aria-label="Question" />
    </div>,
  );
  focus(field());
  page.narrow();
  expect(page.moved()).toBe(false);
  leave();
  page.wait();
  expect(page.moved()).toBe(true);
});

it("holds under an open menu's button and lets go when the menu shuts", () => {
  const page = draw(
    <button type="button" aria-label="Question" aria-expanded="true" />,
  );
  focus(field());
  page.narrow();
  expect(page.moved()).toBe(false);
  act(() => {
    field().setAttribute("aria-expanded", "false");
  });
  page.wait();
  expect(page.moved()).toBe(true);
});

it("waits for a press to be released, so its click lands", () => {
  const page = draw(
    <>
      {question}
      <button type="button">Ask</button>
    </>,
  );
  focus(field());
  page.narrow();
  const button = document.querySelector("button");
  if (button === null) throw new Error("no button");
  act(() => {
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  focus(button);
  page.wait();
  expect(button.isConnected).toBe(true);
  act(() => {
    button.dispatchEvent(new Event("pointerup", { bubbles: true }));
  });
  page.wait();
  expect(page.moved()).toBe(true);
});
