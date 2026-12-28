import { metricOfAddress, namedReferences } from "@metrics-book/charts";
import type { ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import { ExternalLink } from "lucide-react";
import remarkGfm from "remark-gfm";

type Hast = {
  type: string;
  tagName?: string;
  value?: string;
  children?: Hast[];
};

/** True when a list item holds one link and nothing else, bare or in its one paragraph. */
function linkOnly(node: Hast | undefined): boolean {
  const content = (node?.children ?? []).filter(
    (child) => child.type !== "text" || (child.value ?? "").trim() !== "",
  );
  const [only] = content;
  if (content.length !== 1 || only === undefined) return false;
  if (only.tagName === "a") return true;
  return only.tagName === "p" && linkOnly(only);
}

type Node = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: Node[];
};
/** A name as a `[[key]]` writes it, where the brackets could also be a link's. */
const KEY = /^[a-z][\w.]*$/i;

export function MarkdownContent<T extends { to?: string }>({
  text,
  lookup,
  label,
  internalLink,
  names = false,
  look = "compact",
}: {
  /**
   * `prose` reads inside a `.prose` column (a guide): the shared reading
   * look draws its links, lists and tables, so none of this component's own
   * utilities apply. `compact` is every other place, such as a metric card.
   */
  look?: "prose" | "compact";
  /**
   * A bare snake_case name that `lookup` knows, such as total_net_sales,
   * reads as its label and links like [[total_net_sales]]. Off by default,
   * since in other text a word with an underscore may be meant literally.
   */
  names?: boolean;
  internalLink?: (
    reference: T | undefined,
    href: string,
    children: ReactNode,
  ) => ReactNode;
  text: string;
  /** What a key reads as; one that `lookup` has no page for is not a link, nor is a metric's address. */
  label?: (key: string) => string | undefined;
  lookup: (key: string) => T | undefined;
}) {
  const plugin = () => (tree: Node) => {
    const link = (key: string, children: Node[]): Node => ({
      type: "link",
      url: key,
      children,
    });
    // A `[[key]]` never shows its brackets: a link where the key has a page,
    // else plain words by the rule short text uses (namedReferences).
    const referred = (key: string): Node =>
      lookup(key)
        ? link(key, [{ type: "text", value: label?.(key) ?? key }])
        : { type: "text", value: namedReferences(`[[${key}]]`, label) };
    const visit = (node: Node) => {
      if (
        !node.children ||
        ["link", "linkReference", "code", "html"].includes(node.type)
      )
        return;
      // CommonMark can parse [[key]] as a shortcut reference inside brackets.
      // Resolve it before a document's link definition can choose its URL.
      for (let index = 1; index < node.children.length - 1; index++) {
        const before = node.children[index - 1];
        const child = node.children[index];
        const after = node.children[index + 1];
        if (
          child?.type === "linkReference" &&
          child.identifier &&
          KEY.test(child.identifier) &&
          before?.type === "text" &&
          before.value?.endsWith("[") &&
          after?.type === "text" &&
          after.value?.startsWith("]")
        ) {
          before.value = before.value.slice(0, -1);
          after.value = after.value.slice(1);
          node.children[index] = referred(child.identifier);
        }
      }
      node.children = node.children.flatMap((child) => {
        if (child.type === "inlineCode" && child.value && lookup(child.value))
          return [
            link(child.value, [
              // A named thing reads as its name; without one, the code stays.
              ...(label?.(child.value) === undefined
                ? [child]
                : [{ type: "text", value: label(child.value) }]),
            ]),
          ];
        if (child.type !== "text" || child.value === undefined) {
          visit(child);
          return [child];
        }
        const result: Node[] = [];
        let start = 0;
        for (const match of child.value.matchAll(
          names
            ? /\[\[([^[\]\n]*)\]\]|\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/gi
            : /\[\[([^[\]\n]*)\]\]/g,
        )) {
          result.push({
            type: "text",
            value: child.value.slice(start, match.index),
          });
          const [written, key, bare] = match;
          result.push(
            key !== undefined
              ? referred(key)
              : bare !== undefined && lookup(bare)
                ? referred(bare)
                : { type: "text", value: written },
          );
          start = match.index + match[0].length;
        }
        return [...result, { type: "text", value: child.value.slice(start) }];
      });
    };
    visit(tree);
  };
  return (
    <div
      data-markdown-look={look}
      className={
        look === "prose"
          ? "min-w-0 max-w-full break-words [&_pre]:overflow-x-auto"
          : "min-w-0 max-w-full space-y-3 break-words [&_a]:text-accent [&_a]:underline [&_li]:ml-5 [&_ol]:list-decimal [&_ul]:list-disc [&_pre]:overflow-x-auto"
      }
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, plugin]}
        urlTransform={(url) =>
          /^[a-z][a-z0-9+.-]*:/i.test(url) && !/^(https?:|mailto:)/i.test(url)
            ? ""
            : defaultUrlTransform(url)
        }
        skipHtml
        disallowedElements={["img"]}
        components={{
          a: ({ href, children }) => {
            if (!href) return <>{children}</>;
            const reference = lookup(href);
            // A metric that AML hides, or that this reader's list lacks, has
            // no page: its words stand as text.
            if (reference === undefined && metricOfAddress(href) !== undefined)
              return <>{children}</>;
            const address = URL.canParse(href, window.location.href)
              ? new URL(href, window.location.href)
              : undefined;
            if (address && address.origin !== window.location.origin)
              return (
                <a href={address.href} rel="noreferrer noopener">
                  {children}{" "}
                  <span className="text-ui">
                    ({address.hostname || address.href})
                  </span>{" "}
                  <ExternalLink
                    className="inline"
                    size={14}
                    aria-label="External link"
                  />
                </a>
              );
            return internalLink === undefined ? (
              <a href={reference?.to ?? href}>{children}</a>
            ) : (
              internalLink(reference, href, children)
            );
          },
          // Keeps what the item came with: a footnote's id is where its link jumps.
          li: ({ node, ...props }) => (
            <li {...props} data-link-only={linkOnly(node) ? "" : undefined} />
          ),
          table: ({ children }) =>
            look === "prose" ? (
              // The prose table is a card that scrolls inside itself.
              <table>{children}</table>
            ) : (
              <div
                role="region"
                aria-label="Scrollable table"
                tabIndex={0}
                className="max-w-full overflow-x-auto rounded border border-border"
              >
                <table className="w-full min-w-max border-collapse text-ui [&_td]:border-b [&_td]:border-border [&_td]:px-3 [&_td]:py-3 [&_td]:align-top [&_th]:border-b [&_th]:border-border [&_th]:bg-sunken [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:font-semibold">
                  {children}
                </table>
              </div>
            ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
