/*
 * What the host gives a template beside the navigation object
 * (docs/specs/2026-12-23-parts-and-templates.md, D3). A template links by entry
 * and folds by id: the host decides the address, the current mark and what a
 * press does.
 */
import type { LucideIcon } from "lucide-react";
import type { ComponentProps, ComponentType, ReactNode } from "react";
import type { NavEntry, NavTool } from "../nav-contract/types";

/** What a link of a navigation leads to: an entry, a tool or the brand's home. */
export type NavTarget = NavEntry | NavTool | "home";

export type NavLinkProps = Omit<
  ComponentProps<"a">,
  "href" | "aria-current"
> & {
  to: NavTarget;
};

export type NavHost = {
  Link: ComponentType<NavLinkProps>;
  /** Unfolds or folds a group, a section or a page's tabs, and remembers it. */
  fold: (id: string, open: boolean) => void;
  /** Chooses a team, or "" for none, and opens what it leads to. */
  team: (id: string) => void;
  /** Whether the ground under the navigation is dark. */
  dark: boolean;
  /** The drawing of an icon the object names. */
  icon: (name: string) => LucideIcon;
  /** The kit's select. */
  Select: ComponentType<ComponentProps<"select"> & { triggerIcon?: ReactNode }>;
  /** The button that makes a section of the person's own space. */
  NewSection: ComponentType<{
    label: string;
    className: string;
    icon: LucideIcon;
  }>;
};
