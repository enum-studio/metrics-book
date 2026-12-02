// Match REST's refusal echo cap without serializing an unbounded input first.
const ECHO_LIMIT = 120;
const DEPTH_LIMIT = 32;
type Frame =
  | { kind: "value"; value: unknown; depth: number }
  | {
      kind: "children";
      entries: Iterator<[string | undefined, unknown]>;
      depth: number;
      first: boolean;
      close: string;
    };

function* children(value: object): Generator<[string | undefined, unknown]> {
  if (Array.isArray(value)) {
    for (const item of value) yield [undefined, item];
  } else {
    for (const key in value) {
      if (Object.hasOwn(value, key)) yield [key, Reflect.get(value, key)];
    }
  }
}

export function inputEcho(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value.slice(0, ECHO_LIMIT);
  let echo = "";
  const append = (text: string) => {
    echo += text.slice(0, ECHO_LIMIT - echo.length);
  };
  const quoted = (text: string) => {
    append('"');
    for (const character of text) {
      if (echo.length === ECHO_LIMIT) return;
      // A single code point has bounded escaping work, including surrogate pairs.
      append(JSON.stringify(character).slice(1, -1));
    }
    append('"');
  };
  const stack: Frame[] = [{ kind: "value", value, depth: 0 }];
  while (stack.length > 0 && echo.length < ECHO_LIMIT) {
    const frame = stack.pop();
    if (frame === undefined) break;
    if (frame.kind === "children") {
      const next = frame.entries.next();
      if (next.done) append(frame.close);
      else {
        if (!frame.first) append(",");
        if (echo.length === ECHO_LIMIT) break;
        const [key, child] = next.value;
        if (key !== undefined) {
          quoted(key);
          append(":");
        }
        stack.push(
          { ...frame, first: false },
          { kind: "value", value: child, depth: frame.depth },
        );
      }
    } else if (typeof frame.value === "string") quoted(frame.value);
    else if (typeof frame.value === "object" && frame.value !== null) {
      if (frame.depth === DEPTH_LIMIT) {
        append("...");
        break;
      }
      const array = Array.isArray(frame.value);
      append(array ? "[" : "{");
      stack.push({
        kind: "children",
        entries: children(frame.value),
        depth: frame.depth + 1,
        first: true,
        close: array ? "]" : "}",
      });
    } else
      append(
        typeof frame.value === "number" && !Number.isFinite(frame.value)
          ? "null"
          : String(frame.value),
      );
  }
  return echo;
}
