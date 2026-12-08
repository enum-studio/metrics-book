import type { ReactNode } from "react";
import "./link-card.css";

/**
 * The class of the one link that opens a `LinkCard`: put it on the title's
 * `Link`. Its box stretches over the card (link-card.css), so a click
 * anywhere on the card follows it, and middle-click and cmd-click open a new
 * tab because it is a real anchor. A screen reader hears one link, named by
 * the title.
 */
export const LINK_CARD_TARGET = "link-card-target";

/**
 * A card, list item or row that opens as a whole, as `DataRow` does with
 * `linked`. Hold exactly one `LINK_CARD_TARGET` link, in the title. Any
 * other link or button in it keeps its own click, drawn above the card's
 * link; text in the card is not selectable by dragging across it.
 */
export function LinkCard({
  as: Tag = "div",
  className,
  children,
  ...data
}: {
  as?: "div" | "li" | "article" | "section";
  className?: string;
  children: ReactNode;
} & { [name: `data-${string}`]: string | undefined }) {
  return (
    <Tag
      className={className ? `link-card ${className}` : "link-card"}
      {...data}
    >
      {children}
    </Tag>
  );
}
