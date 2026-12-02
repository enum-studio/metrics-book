// A code sample's lines as blocks with a hanging indent, so a narrow card
// shows whole lines: a long line wraps under its own text, two characters
// further in, instead of being clipped. A line breaks only at a space, so a
// word or number is never split. The one exception is a name longer than a
// phone's line (LONG characters), which may break after an underscore (<wbr>,
// which copying leaves out). Takes the sample's HTML, whose markup opens and
// closes within a line; leading spaces become the indent.
export const LONG = 36;

const longName = new RegExp(`[\\w.]{${String(LONG + 1)},}`, "g");

export function hangingLines(html: string): string {
  return html
    .split("\n")
    .map((line) => {
      const text = line.replace(/^ +/, "");
      const indent = line.length - text.length;
      const body = text
        ? text
            .split(/(<[^>]*>)/)
            .map((part) =>
              part.startsWith("<")
                ? part
                : part.replace(longName, (name) =>
                    name.replaceAll("_", "_<wbr>"),
                  ),
            )
            .join("")
        : "\u200b";
      return `<span class="ln" style="--in: ${String(indent)}">${body}</span>`;
    })
    .join("");
}
