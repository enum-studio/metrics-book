import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Grip, type Stand } from "./sheet";

const BLOCK = 600;
let root: Root;
let host: HTMLElement;
const onDrag = vi.fn<(height: number) => void>();
const onStand = vi.fn<(stand: Stand) => void>();

const draw = (stand: Stand) => {
  act(() => {
    root.render(
      <Grip
        stand={stand}
        block={BLOCK}
        open={false}
        onDrag={onDrag}
        onStand={onStand}
      />,
    );
  });
  const grip = host.querySelector("button");
  if (grip === null) throw new Error("no grip");
  grip.setPointerCapture = () => undefined;
  return grip;
};
const send = (grip: HTMLElement, type: string, y: number, at: number) => {
  const event = new PointerEvent(type, {
    bubbles: true,
    button: 0,
    clientY: y,
    pointerId: 1,
  });
  Object.defineProperty(event, "timeStamp", { value: at });
  act(() => {
    grip.dispatchEvent(event);
  });
};
const click = (grip: HTMLElement, detail: number) => {
  act(() => {
    grip.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  });
};

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  onDrag.mockClear();
  onStand.mockClear();
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
});

it("follows the finger and comes to rest where it is let go", () => {
  const grip = draw("half");
  send(grip, "pointerdown", 400, 0);
  send(grip, "pointermove", 398, 50);
  expect(onDrag).not.toHaveBeenCalled();
  send(grip, "pointermove", 200, 1000);
  expect(onDrag).toHaveBeenLastCalledWith(500);
  send(grip, "pointerup", 200, 1200);
  expect(onStand.mock.calls).toEqual([["full"]]);
  // A mouse sends a click after its drag, which is no tap.
  click(grip, 1);
  expect(onStand).toHaveBeenCalledTimes(1);
  click(grip, 1);
  expect(onStand).toHaveBeenLastCalledWith("peek");
});

it("takes the keyboard's first press after a finger's drag", () => {
  const grip = draw("half");
  send(grip, "pointerdown", 400, 0);
  send(grip, "pointermove", 590, 1000);
  send(grip, "pointerup", 590, 1200);
  expect(onStand.mock.calls).toEqual([["peek"]]);
  click(draw("peek"), 0);
  expect(onStand).toHaveBeenLastCalledWith("half");
});

it("moves one stand for each arrow key", () => {
  const press = (stand: Stand, key: string) => {
    const grip = draw(stand);
    act(() => {
      grip.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
  };
  press("half", "ArrowUp");
  press("half", "ArrowDown");
  press("full", "ArrowUp");
  expect(onStand.mock.calls).toEqual([["full"], ["peek"]]);
});
