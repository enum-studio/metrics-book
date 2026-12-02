// PostgreSQL deparses IN lists as ANY arrays and adds type casts/parentheses.
// Keep literal contents intact while normalizing that catalog spelling.
export function expression(value: string, keepParentheses = false): string {
  const literals: string[] = [];
  return value
    .replace(/interval\s*('[^']+')/gi, "$1::interval")
    .replace(/timestamptz\s*('[^']+')/gi, "$1::timestamp with time zone")
    .replaceAll("'1 hour'", "'01:00:00'")
    .replaceAll("'24 hours'", "'24:00:00'")
    .replaceAll("'15 minutes'", "'00:15:00'")
    .replaceAll("'5 minutes'::interval", "'00:05:00'::interval")
    .replaceAll("'20 minutes'::interval", "'00:20:00'::interval")
    .replaceAll("'900 seconds'", "'00:15:00'")
    .replaceAll("'2 seconds'::interval", "'00:00:02'::interval")
    .replaceAll("'150 seconds'::interval", "'00:02:30'::interval")
    .replaceAll("'300 seconds'::interval", "'00:05:00'::interval")
    .replaceAll("'600 seconds'::interval", "'00:10:00'::interval")
    .replace(
      /('(?:''|[^'])*')(\s*::\s*name\b(?!\s*\[))?/gi,
      (_match, literal: string, cast: string | undefined) => {
        literals.push(literal);
        // convert_to deparses its encoding argument as 'UTF8'::name. Only
        // this fixed short literal is safe; a column cast can truncate data.
        return `literal${String(literals.length - 1)}${literal === "'UTF8'" ? "" : (cast ?? "")}`;
      },
    )
    .toLowerCase()
    .replaceAll("!=", "<>")
    .replaceAll('"', "")
    .replace(/\b[a-z_][a-z0-9_]*\./g, "")
    .replace(/::(?:text|numeric|jsonb|boolean|integer)(?:\[\])?/g, "")
    .replace(
      /\b(\w+(?:\(\w+\))?) between (\d+) and (\d+)\b/g,
      "$1 >= $2 and $1 <= $3",
    )
    .replace(/\bnot\s+like\b/g, "!~~")
    .replace(/\blike\b/g, "~~")
    .replace(/\bnot\s+in\s*\(/g, "<>all(array(")
    .replace(/\bin\s*\(/g, "=any(array(")
    .replace(keepParentheses ? /\s/g : /[\s()[\]]/g, "")
    .replace(/literal([0-9]+)/g, (_, index: string) => {
      const literal = literals[Number(index)];
      if (literal === undefined)
        throw new Error("Unknown SQL literal placeholder");
      return literal;
    });
}
