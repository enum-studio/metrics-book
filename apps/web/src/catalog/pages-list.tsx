import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { pagesOf } from "../apps/contract";
import { shellQuery } from "../pages/data";
import { Breadcrumbs, catalogCrumb } from "../shell/page";
import { DataGroup, DataRow, DataTable } from "../shell/data-table";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { entryOn, uiOf } from "../shell/ui";

const HEAD = ["Page", "Teams"] as const;

/**
 * Every page the reader may open, by its sidebar group, whichever team the
 * sidebar shows: the sidebar follows one team or Your space, so this is where
 * every page stays in reach (docs/specs/2026-12-10-your-space.md, Y5).
 */
export default function PageList() {
  const shell = useQuery(shellQuery);
  if (shell.isPending) return <Loading what="pages" />;
  if (shell.error) return <ErrorState error={shell.error} />;
  const ui = uiOf(shell.data);
  const groups = shell.data.groups
    .map((group) => ({
      ...group,
      pages: pagesOf(group.pages).filter(
        (page) =>
          page.app === undefined && (group.book === true || entryOn(ui, page)),
      ),
    }))
    .filter((group) => group.pages.length > 0);
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">Pages</h1>
      {groups.length === 0 ? (
        <EmptyState title="No pages yet">
          There are no pages you can open.
        </EmptyState>
      ) : (
        <div className="mt-4">
          <DataTable label="Pages" head={HEAD} grouped>
            {groups.map((group) => (
              <DataGroup key={group.name} label={group.name}>
                {group.pages.map((page) => (
                  <DataRow
                    key={page.path}
                    linked
                    cells={[
                      <Link
                        key="page"
                        to="/pages/$"
                        params={{ _splat: page.path }}
                        className="row-link font-medium"
                      >
                        {page.title}
                      </Link>,
                      group.teams === undefined
                        ? "Everyone"
                        : group.teams.map((team) => sentence(team)).join(", "),
                    ]}
                  />
                ))}
              </DataGroup>
            ))}
          </DataTable>
        </div>
      )}
    </>
  );
}
