import { describe, expect, it } from "vitest";
import { describedQuery } from "./described-query.js";

const one = "explore { dimensions { k: o.k } measures { z: o.n } }";
const other = "o | group(o.k) | select(k: o.k, z: o.hidden)";

describe("the columns anfra describes", () => {
  it.each([
    [one, []],
    [`${one};`, []],
    [`${one} // by country`, []],
    [`// by country\n${one}`, []],
    [
      `explore { measures { z: o.n } filters { o.k == '}; explore {', o.d >= @2026-08-01 } }`,
      [],
    ],
    [
      `dimension o.page_segment_K = coalesce(o.k, '');\nmetric m = o.n; ${one}`,
      ["page_segment_k", "m"],
    ],
    [`explore { filters { o.k == 'O\\'Brien; $' } }`.replace("$", ""), []],
    [`${one} | select(k)`, []],
    [other, []],
    [`${one.slice(0, -2)} }\n  limit: 10\n;`, []],
    [`o | filter(o.k in (${one} | select(k))) | select(o.k)`, []],
  ])("takes the description of %s", (aql, declared) => {
    expect([...(describedQuery(aql) ?? ["none"])]).toEqual(declared);
  });
  it.each([
    `${one}; ${other}`,
    `${one}\n${other}`,
    `${other}; ${one}`,
    `${other}; ${other}`,
    `(${one}); ${other}`,
    `${one} | select(k); (${one}); ${other}`,
    // anfra ends this string at its first line's last quote.
    `explore { measures { z: o.n } filters { o.k == 'x\\' } }; ${other}\n// ' } }`,
    `explore { measures { z: o.n } filters { o.k == "x\\" } }; ${other}\n// " } }`,
    // anfra takes the rest of a limit's line out of the text.
    `explore { measures { z: o.n } limit: 1 }; ${other}`,
    `explore { filters { a } limit: 1\n } limit: { }; ${other}`,
    `${other}\n${one}`,
    `${one}; ${one}`,
    `${one} ${one}`,
    `${one} | select(k); ${one}`,
    `${one} // ; ${other}`,
    `${one} /* by country */`,
    `metric m = ${other} ${one}`,
    `${one}; EXPLORE { measures { z: o.n } }`,
    `metric m = o.n ${other}; ${one}; ${other}`,
    `function f(o: model) = o.n; ${one}`,
    `metric f(o) = o.n; ${one}`,
    `explore { measures { z: o.n } filters { o.k == '\${o.k}' } }`,
    `explore { measures { z: o.n } `,
    "explore { measures { z: `o.n` } }",
  ])("takes no description of %s", (aql) => {
    expect(describedQuery(aql)).toBeUndefined();
  });
});
