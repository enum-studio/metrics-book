import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Breadcrumbs, catalogCrumb } from "../shell/page";
import { EmptyState } from "../shell/states";
import type { Domain } from "../shell/tree";
import { DefinitionRows } from "./definition-rows";
import { ListFilter, matches } from "./list-filter";
import { counted, folderOf } from "./metrics";

type ListPage = "/catalog/metrics" | "/catalog/terms";
type Folder<Item> = {
  key: string;
  trail: string[];
  /** The heading its box goes under, or none. */
  group: string;
  items: Item[];
};

/** The folder of everything that names no folder of its own. */
const REST = "domain:";

const countOf = <Item,>(domain: Domain<Item>): number =>
  domain.domains.reduce(
    (count, inner) => count + countOf(inner),
    domain.items.length,
  );

/** Every folder that holds items itself, with the names on the way to it. */
const folders = <Item,>(
  domains: Domain<Item>[],
  above: string[] = [],
): Folder<Item>[] =>
  domains.flatMap((domain) => {
    const trail = [...above, domain.label];
    return [
      {
        key: domain.key,
        trail,
        // What sits in a folder beside its subfolders goes under its heading too.
        group: (domain.domains.length > 0 ? trail : above).join(" / "),
        items: domain.items,
      },
      ...folders(domain.domains, trail),
    ];
  });

/** One level's folders as a switch, each with how many items it holds. */
function Choices<Item>({
  to,
  label,
  within,
  domains,
  open,
}: {
  to: ListPage;
  label: string;
  /** The folder the choices are in, or none for the areas. */
  within?: string;
  domains: Domain<Item>[];
  open: string | undefined;
}) {
  const choices = [
    { area: within, label: "All", count: undefined },
    ...domains.map((domain) => ({
      area: folderOf(domain),
      label: domain.label,
      count: countOf(domain),
    })),
  ];
  return (
    <nav aria-label={label} className="mb-segmented max-w-full flex-wrap">
      {choices.map((choice) => (
        <Link
          key={choice.label}
          to={to}
          search={(previous) => ({ ...previous, area: choice.area })}
          replace
          resetScroll={false}
          activeOptions={{ explicitUndefined: true }}
          activeProps={{}}
          aria-current={open === choice.area ? "page" : undefined}
        >
          {choice.label}
          {choice.count !== undefined && (
            <span className="ml-1.5 font-normal text-ink-muted tabular-nums">
              {choice.count}
            </span>
          )}
        </Link>
      ))}
    </nav>
  );
}

/**
 * A catalog list by folder: a search over every row, a switch for the areas and
 * the open area's folders, and one titled box per folder. The Metrics and the
 * Terms pages are this one page, so they stay alike. When nothing names a
 * folder, it is one plain box.
 */
export function FolderList<Item>({
  to,
  title,
  what,
  domains,
  search: { area, q },
  texts,
  order = (items) => items,
  empty,
  truncated,
  children,
}: {
  to: ListPage;
  title: string;
  /** One row in words, such as `metric`. */
  what: string;
  domains: Domain<Item>[];
  search: { area?: string; q?: string };
  /** What the words typed are looked for in, beside the folder's names. */
  texts: (item: Item) => readonly (string | null | undefined)[];
  order?: (items: Item[]) => Item[];
  /** What the page says when there is no row at all. */
  empty: ReactNode;
  truncated: boolean;
  children: (item: Item) => ReactNode;
}) {
  const plain = domains.length === 1 && domains[0]?.key === REST;
  // The folder the address names, with every folder around it.
  const path: Domain<Item>[] = [];
  for (let level = domains; ;) {
    const next = level.find(
      (domain) =>
        area === folderOf(domain) || area?.startsWith(`${folderOf(domain)}.`),
    );
    if (next === undefined) break;
    path.push(next);
    level = next.domains;
  }
  const open = path.at(-1);
  const found = folders(domains)
    .filter(
      ({ key }) =>
        open === undefined ||
        key === open.key ||
        key.startsWith(`${open.key}.`),
    )
    .map((folder) => ({
      ...folder,
      items: order(
        folder.items.filter((item) =>
          matches(q, [...texts(item), ...(plain ? [] : folder.trail)]),
        ),
      ),
    }))
    .filter(({ items }) => items.length > 0);
  // A group's heading names it once, over the boxes of the folders in it. What
  // names no folder comes last, apart from the areas that have no heading.
  const groups = Map.groupBy(found, ({ key, group }) =>
    key === REST ? REST : group,
  );
  const shown = found.reduce((count, { items }) => count + items.length, 0);
  const total = domains.reduce((count, domain) => count + countOf(domain), 0);
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">{title}</h1>
      {total === 0 ? (
        empty
      ) : (
        <>
          <p className="page-note" role="status">
            {shown < total
              ? `${String(shown)} of ${counted(total, what)}`
              : plain
                ? counted(total, what)
                : `${counted(total, what)} in ${counted(found.length, "folder")}`}
          </p>
          <div className="mt-4 mb-4 flex flex-col items-start gap-2.5">
            <ListFilter to={to} q={q} label={`Find a ${what}`} />
            {domains.length > 1 && (
              <Choices
                to={to}
                label="Area"
                domains={domains}
                open={path[0] && folderOf(path[0])}
              />
            )}
            {path[0] !== undefined && path[0].domains.length > 1 && (
              <Choices
                to={to}
                label={`Folders in ${path[0].label}`}
                within={folderOf(path[0])}
                domains={path[0].domains}
                open={folderOf(path[1] ?? path[0])}
              />
            )}
          </div>
          {shown === 0 ? (
            <EmptyState title={`No ${what} matches`}>
              {plain ? "Try another word." : "Try another word, or choose All."}
            </EmptyState>
          ) : (
            <div className="flex flex-col gap-9">
              {[...groups].map(([key, boxes]) => {
                const group = key === REST ? "" : key;
                return (
                  <section
                    key={key}
                    aria-label={group || title}
                    className="flex flex-col gap-4"
                  >
                    {group !== "" && (
                      <h2 className="section-title flex items-baseline gap-2 text-heading">
                        {group}
                        <span className="font-sans text-meta font-normal text-ink-muted tabular-nums">
                          {boxes.reduce(
                            (count, { items }) => count + items.length,
                            0,
                          )}
                        </span>
                      </h2>
                    )}
                    {boxes.map((folder) => (
                      <DefinitionRows
                        key={folder.key}
                        {...(plain
                          ? { label: title }
                          : {
                              title: folder.trail.at(-1),
                              count: folder.items.length,
                            })}
                      >
                        {folder.items.map(children)}
                      </DefinitionRows>
                    ))}
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}
      {truncated && (
        <p className="mt-4 text-ink-muted">
          Not every {what} is listed here. Use search to find the rest.
        </p>
      )}
    </>
  );
}
