import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactElement, ReactNode } from "react";
import {
  DEFAULT_UI,
  LINK_KINDS,
  type LinkKind,
  SECTIONS,
  type Section,
  type Ui,
} from "../../../api/src/services/ui";
import { shellQuery } from "../pages/data";

export type { LinkKind, Section, Ui };

/** What the stack serves: everything on until the shell says otherwise. */
export function useUi(): Ui {
  return uiOf(useQuery(shellQuery).data);
}

/** The shell's `ui`, or everything on for a shell that has none. */
export function uiOf(shell: { ui?: unknown } | undefined): Ui {
  return (shell?.ui as Ui | undefined) ?? DEFAULT_UI;
}

export function sectionOn(ui: Ui, section: Section) {
  return ui.enabled && !ui.sections.off.includes(section);
}

export const useSectionOn = (section: Section) => sectionOn(useUi(), section);

/** The section a path belongs to: its first segment, and the home for "/". */
export function sectionOfPath(path: string): Section | undefined {
  const first = path.split(/[?#]/u)[0]?.split("/")[1] ?? "";
  if (first === "") return "home";
  return SECTIONS.find((section) => section === first);
}

/** Whether a path may be shown: a path in no known section is not gated. */
export function pathOn(ui: Ui, path: string) {
  const section = sectionOfPath(path);
  return section === undefined ? ui.enabled : sectionOn(ui, section);
}

/** A template with its placeholders filled by encoded values; none when a value is missing. */
function fill(template: string, values: Record<string, string>) {
  const names = [...template.matchAll(/\{(\w+)\}/gu)].map((match) => match[1]);
  if (names.some((name) => name === undefined || !(name in values)))
    return undefined;
  return template.replace(/\{(\w+)\}/gu, (_whole, name: string) =>
    encodeURIComponent(values[name] ?? ""),
  );
}

export type Target =
  { kind: "internal" } | { kind: "external"; href: string } | { kind: "none" };

/**
 * Where a link of one kind goes: in the app while its section is on, else the
 * project's own template for the kind, else nowhere.
 */
export function targetOf(
  ui: Ui,
  kind: LinkKind,
  values: Record<string, string>,
): Target {
  if (sectionOn(ui, LINK_KINDS[kind].section)) return { kind: "internal" };
  const template = ui.links[kind];
  const href =
    typeof template === "string" ? fill(template, values) : undefined;
  return href === undefined ? { kind: "none" } : { kind: "external", href };
}

/**
 * A link to a definition. `render` draws the in-app link around `children`;
 * when the kind's section is off the same content is an external link to the
 * project's template, or plain text when there is none.
 */
export function KindLink({
  kind,
  values,
  className,
  render,
  children,
}: {
  kind: LinkKind;
  values: Record<string, string>;
  className?: string;
  render: (content: ReactNode) => ReactElement;
  children: ReactNode;
}) {
  const target = targetOf(useUi(), kind, values);
  if (target.kind === "internal") return render(children);
  if (target.kind === "external")
    return (
      <a href={target.href} className={className}>
        {children}
      </a>
    );
  return <span className={className}>{children}</span>;
}

/** The kind and values a stored in-app address stands for, as pins and alerts keep them. */
export function kindOfHref(
  href: string,
): { kind: LinkKind; values: Record<string, string> } | undefined {
  const parts = href.split(/[?#]/u)[0]?.split("/").slice(1) ?? [];
  const [area, group, first, second] = parts.map(decodeURIComponent);
  if (area === "catalog" && group === "metrics" && first && second)
    return { kind: "metric", values: { dataset: first, name: second } };
  if (area === "catalog" && group === "datasets" && first)
    return { kind: "dataset", values: { name: first } };
  if (area === "catalog" && group === "terms" && first)
    return { kind: "term", values: { name: first } };
  if (area === "catalog" && group === "models" && first)
    return { kind: "model", values: { name: first } };
  if (area === "reports" && group)
    return { kind: "report", values: { path: parts.slice(1).join("/") } };
  if (area === "pages" && group)
    return { kind: "page", values: { path: parts.slice(1).join("/") } };
  if (area === "questions" && group)
    return { kind: "question", values: { id: group } };
  return undefined;
}

/** A link to a stored in-app address: as `KindLink` for a definition, else gated by its section. */
export function HrefLink({
  href,
  className,
  render = (content) => (
    <Link to={href} className={className}>
      {content}
    </Link>
  ),
  children,
}: {
  href: string;
  className?: string;
  render?: (content: ReactNode) => ReactElement;
  children: ReactNode;
}) {
  const ui = useUi();
  const known = kindOfHref(href);
  if (known !== undefined)
    return (
      <KindLink
        kind={known.kind}
        values={known.values}
        className={className}
        render={render}
      >
        {children}
      </KindLink>
    );
  return pathOn(ui, href) ? (
    render(children)
  ) : (
    <span className={className}>{children}</span>
  );
}

/** Shows its children only while the section is on: a link to a section has no template to fall back on. */
export function SectionOnly({
  section,
  children,
}: {
  section: Section;
  children: ReactNode;
}) {
  return useSectionOn(section) ? children : null;
}
