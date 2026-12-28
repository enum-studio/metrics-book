import { Link, type LinkOptions } from "@tanstack/react-router";
import { METRIC_LINK, metricLinks } from "@metrics-book/charts";
import type { ReactNode } from "react";
import { spelled } from "../../shell/text";

export type Operand = { label: string; link?: LinkOptions };
export class UnsupportedAql extends Error {}

type Expression = { value: string; args: Expression[]; call?: true };
const PRECEDENCE: Record<string, number> = {
  "|": 1,
  ":": 2,
  or: 3,
  and: 4,
  "==": 5,
  "!=": 5,
  ">": 5,
  "<": 5,
  ">=": 5,
  "<=": 5,
  is: 5,
  "is not": 5,
  "+": 6,
  "-": 6,
  "*": 7,
  "/": 7,
};
export const words = (key: string) =>
  spelled(key.slice(key.lastIndexOf(".") + 1));

export function parse(aql: string): Expression {
  const tokens =
    aql.match(
      /(?:[a-z_]\w*\.)?another metric|is\s+not\b|[a-z_][\w.]*\b|\d+(?:\.\d+)?|'(?:[^']|'')*'|==|!=|>=|<=|[+*/(),|:<>-]|\S/gi,
    ) ?? [];
  let index = 0;
  const take = () => {
    const token = tokens[index++];
    if (token === undefined)
      throw new UnsupportedAql("Unsupported AQL: missing operand");
    return token;
  };
  const close = () => {
    if (take() !== ")")
      throw new UnsupportedAql("Unsupported AQL: expected parenthesis");
  };
  const expression = (minimum: number): Expression => {
    const value = take();
    let left: Expression;
    if (value === "(") {
      left = expression(0);
      close();
    } else if (value === "-")
      left = { value: "negative", args: [expression(8)] };
    else if (
      /^(?:[a-z_][\w.]*|(?:[a-z_]\w*\.)?another metric|\d+(?:\.\d+)?|'(?:[^']|'')*')$/i.test(
        value,
      )
    ) {
      const args: Expression[] = [];
      const call = tokens[index] === "(";
      if (call) {
        if (
          ![
            "safe_divide",
            "case",
            "coalesce",
            "sum",
            "abs",
            "percent_of_total",
            "where",
            "of_all",
            "with_relationships",
          ].includes(value)
        )
          throw new UnsupportedAql(`Unsupported AQL function: ${value}`);
        index++;
        if (tokens[index] !== ")") {
          while (tokens[index] !== ")") {
            args.push(expression(0));
            if (tokens[index] !== ",") break;
            index++;
          }
        }
        close();
      }
      left = {
        value: value === "safe_divide" && args.length === 2 ? "/" : value,
        args,
        ...(call && (value !== "safe_divide" || args.length !== 2)
          ? { call: true }
          : {}),
      };
    } else throw new UnsupportedAql(`Unsupported AQL: ${value}`);
    while (tokens[index] !== undefined) {
      const operator = tokens[index] ?? "";
      const precedence = PRECEDENCE[operator];
      if (precedence === undefined || precedence < minimum) break;
      index++;
      left = { value: operator, args: [left, expression(precedence + 1)] };
    }
    return left;
  };
  const result = expression(0);
  if (index !== tokens.length)
    throw new UnsupportedAql("Unsupported AQL: trailing tokens");
  return result;
}

const field = (node: Expression) =>
  !node.call &&
  node.args.length === 0 &&
  /^[a-z_]\w*\.[a-z_]\w*$/i.test(node.value);
function prepare(node: Expression): Expression {
  const { value, args, call } = node;
  const unsupported = () => {
    throw new UnsupportedAql("Unsupported AQL shape");
  };
  if (!call && args.length === 0) return node;
  if (value === "|" && args.length === 2) {
    const [left, right] = args;
    if (!left || !right?.call) return unsupported();
    if (right.value === "with_relationships") {
      if (
        !right.args.length ||
        !right.args.every(
          (join) =>
            join.value === ">" &&
            join.args.length === 2 &&
            join.args.every(field),
        )
      )
        return unsupported();
      return prepare(left);
    }
    if (right.value === "sum") {
      if (right.args.length !== 1 || !right.args.every(field))
        return unsupported();
      // A piped aggregate changes the value, but retains the source's filters.
      const filters: Expression[] = [];
      let source = prepare(left);
      while (source.value === "|" && source.args[1]?.value === "where") {
        const filter = source.args[1],
          previous = source.args[0];
        if (!previous) return unsupported();
        filters.unshift(filter);
        source = previous;
      }
      if (
        source.call ||
        source.args.length ||
        !/^[a-z_]\w*$/i.test(source.value)
      )
        return unsupported();
      return filters.reduce(
        (sum, filter) => ({ value: "|", args: [sum, filter] }),
        prepare(right),
      );
    }
    if (right.value === "where") {
      if (right.args.length !== 1) return unsupported();
    } else if (right.value === "of_all") {
      const fields = right.args.filter((argument) => argument.value !== ":");
      const options = right.args.filter((argument) => argument.value === ":");
      if (
        !fields.length ||
        !fields.every(field) ||
        options.length > 1 ||
        options.some(
          (option) =>
            option.args[0]?.value !== "keep_filters" ||
            option.args[1]?.value !== "true",
        )
      )
        return unsupported();
      return { ...node, args: [prepare(left), right] };
    } else return unsupported();
    return {
      ...node,
      args: [prepare(left), { ...right, args: right.args.map(prepare) }],
    };
  }
  if (value === "case") {
    // case(when: condition, then: value), with an optional else: value.
    const names = args.map((argument) =>
      argument.value === ":" &&
      argument.args.length === 2 &&
      argument.args[0]?.args.length === 0
        ? argument.args[0].value
        : undefined,
    );
    if (
      !names.includes("when") ||
      !names.includes("then") ||
      new Set(names).size !== names.length ||
      names.some((name) => !["when", "then", "else"].includes(name ?? ""))
    )
      return unsupported();
    return {
      ...node,
      args: args.map((argument) => ({
        ...argument,
        args: [
          argument.args[0] as Expression,
          prepare(argument.args[1] as Expression),
        ],
      })),
    };
  }
  if (value === "percent_of_total") {
    if (args.length !== 2 || args[1]?.value !== "'grand_total'")
      return unsupported();
  } else if (value === "sum") {
    if (args.length !== 1 || !args.every(field)) return unsupported();
  } else if (value === "abs" || value === "negative") {
    if (args.length !== 1) return unsupported();
  } else if (value === "coalesce") {
    if (args.length !== 2) return unsupported();
  } else if (
    PRECEDENCE[value] === undefined ||
    value === ":" ||
    call ||
    args.length !== 2
  )
    return unsupported();
  return { ...node, args: args.map(prepare) };
}

export function Formula({
  aql,
  resolve,
}: {
  aql: string;
  resolve: (key: string) => Operand | undefined;
}) {
  let expression: Expression;
  try {
    expression = prepare(parse(aql));
  } catch (error) {
    if (!(error instanceof UnsupportedAql)) throw error;
    return <p>The formula cannot be typeset. Read its AQL below.</p>;
  }
  const render = (node: Expression, minimum = 0): ReactNode => {
    const { value, args } = node;
    if (args.length === 0) {
      if (/^(?:\d|')/.test(value)) return value;
      const operand = resolve(value);
      return operand?.link ? (
        <Link {...operand.link} className="text-accent underline">
          {operand.label}
        </Link>
      ) : (
        (operand?.label ?? words(value))
      );
    }
    const left = args[0],
      right = args[1];
    const literal = (argument: Expression | undefined, number: number) =>
      argument !== undefined &&
      argument.args.length === 0 &&
      Number(argument.value) === number;
    if (value === "coalesce" && left && literal(right, 0))
      return render(left, minimum);
    if (
      value === "*" &&
      left &&
      right &&
      (literal(left, 1) || literal(right, 1))
    )
      return render(literal(left, 1) ? right : left, minimum);
    if (value === "|" && left && right) {
      if (
        right.value === "where" &&
        left.value === "|" &&
        left.args[1]?.value === "where"
      ) {
        const base = left.args[0],
          first = left.args[1].args[0],
          next = right.args[0];
        if (base && first && next)
          return render(
            {
              value: "|",
              args: [
                base,
                {
                  value: "where",
                  args: [{ value: "and", args: [first, next] }],
                },
              ],
            },
            minimum,
          );
      }
      const fields = right.args.filter((argument) => argument.value !== ":");
      const content = (
        <>
          {render(left, 8)}
          {right.value === "where" ? " where " : " across all values of "}
          {fields.map((field, index) => (
            <span key={index}>
              {index > 0 && " and "}
              {render(field)}
            </span>
          ))}
          {right.args.some(
            (argument) =>
              argument.value === ":" &&
              argument.args[0]?.value === "keep_filters" &&
              argument.args[1]?.value === "true",
          ) && ", keeping other filters"}
        </>
      );
      return minimum > 1 ? <>({content})</> : content;
    }
    if (value === "case") {
      const named = (name: string) =>
        args.find((argument) => argument.args[0]?.value === name)?.args[1];
      const when = named("when"),
        then = named("then"),
        otherwise = named("else");
      if (!when || !then)
        throw new UnsupportedAql("Unsupported AQL: case needs when and then");
      const content = (
        <>
          {render(then, 3)} when {render(when, 3)}
          {otherwise && <>, otherwise {render(otherwise, 3)}</>}
        </>
      );
      return minimum > 0 ? <>({content})</> : content;
    }
    const leaf = (argument: Expression | undefined, word: string) =>
      argument !== undefined &&
      argument.args.length === 0 &&
      argument.value.toLowerCase() === word;
    if ((value === "is" || value === "is not") && left && leaf(right, "null")) {
      const content = (
        <>
          {render(left, 5)} {value === "is" ? "has no value" : "has a value"}
        </>
      );
      return minimum > 5 ? <>({content})</> : content;
    }
    if (value === "percent_of_total" && left)
      return render({
        value: "/",
        args: [left, { value: "total", args: [left] }],
      });
    if (value === "/" && left && right)
      return (
        <span
          data-fraction
          className="inline-flex max-w-full flex-col items-stretch text-center align-middle"
        >
          <span data-numerator className="border-b border-ink px-2 pb-1">
            <span className="inline-block text-left">{render(left)}</span>
          </span>
          <span data-denominator className="px-2 pt-1">
            {render(right)}
          </span>
        </span>
      );
    const precedence = PRECEDENCE[value];
    if (precedence !== undefined && left && right) {
      const content = (
        <>
          {render(left, precedence)}
          {` ${{ "-": "−", "*": "×", "==": "=", "!=": "≠", ">=": "≥", "<=": "≤" }[value] ?? value} `}
          {render(right, precedence + (value === "-" ? 1 : 0))}
        </>
      );
      return precedence < minimum ? <>({content})</> : content;
    }
    if (value === "negative" && left) return <>−{render(left, 8)}</>;
    if (value === "abs" && left) return <>|{render(left)}|</>;
    if (value === "sum" && left) return <>Total {render(left)}</>;
    if (value === "total" && left)
      return <>{render(left, 8)} across all groups</>;
    if (value === "coalesce")
      return (
        <>
          First available of{" "}
          {args.map((argument, index) => (
            <span key={index}>
              {index > 0 && " or "}
              {render(argument)}
            </span>
          ))}
        </>
      );
    throw new UnsupportedAql(`Unsupported AQL function: ${value}`);
  };
  return (
    <div
      data-formula="typeset"
      className="max-w-full overflow-x-auto py-2 leading-loose"
    >
      {render(expression)}
    </div>
  );
}

/** The AQL of a formula written as arithmetic over metric links, or null when it is not. */
export function arithmetic(formula: string) {
  const written = formula
    // A link is the metric it opens, whatever its words are.
    .replace(new RegExp(METRIC_LINK, "gu"), (link) => {
      const [metric] = metricLinks(link);
      return `[[${metric?.metric ?? ""}]]`;
    })
    .trim()
    .replace(/\.$/, "")
    .replace(/\s+divided by\s+/gi, " / ")
    .replace(/\s+plus\s+/gi, " + ")
    .replace(/\s+(?:less|minus)\s+/gi, " - ")
    .replace(/\s+(?:times|multiplied by)\s+/gi, " * ");
  const links = /\[\[([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?)\]\]/g;
  if (
    !links.test(written) ||
    !/^[\d.\s()+*/-]+$/.test(written.replace(links, "1"))
  )
    return null;
  const expression = written.replace(links, "$1");
  try {
    parse(expression);
    return expression;
  } catch (error) {
    if (error instanceof UnsupportedAql) return null;
    throw error;
  }
}
