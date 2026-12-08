import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { LINK_CARD_TARGET, LinkCard } from "./link-card";

// What a click lands on is the browser's to say (link-card-browser.test.tsx);
// here, the element and classes the stylesheet reads.
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

it("draws the card as the element asked for, with its classes and data, around its title's link", () => {
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("ul")));
    root.render(
      <LinkCard as="li" className="grid gap-2" data-source="orders">
        <a href="/catalog/data-sources/orders" className={LINK_CARD_TARGET}>
          Orders
        </a>
        <p>What was sold.</p>
      </LinkCard>,
    );
  });
  const card = document.querySelector("li");
  expect(card?.className).toBe("link-card grid gap-2");
  expect(card?.getAttribute("data-source")).toBe("orders");
  expect(card?.querySelectorAll(`a.${LINK_CARD_TARGET}`)).toHaveLength(1);
});

it("is a plain div by default", () => {
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <LinkCard>
        <a href="/" className={LINK_CARD_TARGET}>
          Home
        </a>
      </LinkCard>,
    );
  });
  expect(document.querySelector("div > div")?.className).toBe("link-card");
});
