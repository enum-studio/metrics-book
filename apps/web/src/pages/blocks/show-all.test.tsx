import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { HintsDrawn } from "../hint";
import { ShowAll } from "./show-all";

it("opens the rest of a list on screen, and says how much a file shows", () => {
  const list = (
    <ShowAll
      show={3}
      total={13}
      expanded={false}
      onChange={() => {
        throw new Error("Nobody pressed it");
      }}
    />
  );
  expect(renderToStaticMarkup(list)).toMatch(
    /<button.*>Show all 13<\/button>/u,
  );
  const file = renderToStaticMarkup(
    <HintsDrawn.Provider value={false}>{list}</HintsDrawn.Provider>,
  );
  expect(file).toContain("3 of 13 metrics");
  expect(file).not.toContain("<button");
});
