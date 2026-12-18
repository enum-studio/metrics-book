import { isObject } from "../../api/src/semantic/object.ts";

/** The declarations stay authoritative when a control disappears from the screen. */
export function declaredDimensions(shell: unknown, page: unknown): string[] {
  if (
    !isObject(shell) ||
    !Array.isArray(shell.filters) ||
    !isObject(page) ||
    !Array.isArray(page.filters)
  )
    throw new Error(
      "The screenshot needs the shell and page filter declarations",
    );
  const shown: unknown[] = page.filters;
  return shell.filters.flatMap((filter: unknown) => {
    if (
      !isObject(filter) ||
      typeof filter.name !== "string" ||
      typeof filter.kind !== "string"
    )
      throw new Error("The shell answered an invalid filter declaration");
    return filter.kind === "dimension" && shown.includes(filter.name)
      ? [filter.name]
      : [];
  });
}

export function shotFileProblems(
  expected: ReadonlySet<string>,
  actual: readonly string[],
): string[] {
  const found = new Set(actual);
  return [
    ...[...expected]
      .filter((file) => !found.has(file))
      .map((file) => `Missing screenshot: ${file}`),
    ...actual
      .filter((file) => !expected.has(file))
      .map((file) => `Unexpected screenshot: ${file}`),
  ];
}

/** One area card's right edge and the right edge of each element inside it. */
export interface CardEdges {
  name: string;
  right: number;
  inner: { text: string; right: number }[];
}

/** The elements that end past their card's right edge; a pixel of rounding is allowed. */
export function cardOverflows(cards: readonly CardEdges[]): string[] {
  return cards.flatMap((card) =>
    card.inner
      .filter((item) => item.right > card.right + 1)
      .map(
        (item) =>
          `area card ${card.name}: "${item.text}" ends ${String(Math.round(item.right - card.right))}px past the card`,
      ),
  );
}
