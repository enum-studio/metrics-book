import { cutOutsideLinks } from "@metrics-book/charts";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { treeQuery } from "../api/catalog";
import { Breadcrumbs, catalogCrumb } from "../shell/page";
import { DataRow, DataTable } from "../shell/data-table";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { datasetQuery } from "./dataset/queries";
import { shortText, treeLabels } from "./short-text";

const HEAD = ["Dataset", "Models", "Metrics", "What it covers"] as const;

/** A description's first sentence: the list says what a dataset covers, its page says the rest. */
export const firstSentence = (text: string) =>
  cutOutsideLinks(
    text.trim(),
    (plain) => /^.*?[.!?](?=\s|$)/su.exec(plain)?.[0] ?? plain,
  );

/** Every dataset the viewer may describe, with how many models and metrics it holds. */
export default function DatasetList() {
  const tree = useQuery(treeQuery);
  const named = treeLabels(tree.data);
  const datasets = tree.data?.datasets ?? [];
  const details = useQueries({
    queries: datasets.map((dataset) => datasetQuery(dataset.name)),
  });
  if (tree.isPending) return <Loading what="datasets" />;
  if (tree.error) return <ErrorState error={tree.error} />;
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">Datasets</h1>
      <p className="page-note">
        The semantic layer: each dataset joins models into the fields and
        metrics people query.
      </p>
      {datasets.length === 0 ? (
        <EmptyState title="No datasets yet">
          There are no datasets you can see. Ask your admin about access, or add
          a dataset file to the project through a pull request.
        </EmptyState>
      ) : (
        <div className="mt-4">
          <DataTable label="Datasets" head={HEAD}>
            {datasets.map((dataset, index) => {
              const detail = details[index]?.data;
              return (
                <DataRow
                  key={dataset.id}
                  linked
                  cells={[
                    <Link
                      key="name"
                      to="/catalog/datasets/$name"
                      params={{ name: dataset.name }}
                      className="row-link font-medium"
                    >
                      {dataset.label ?? sentence(dataset.name)}
                    </Link>,
                    detail?.models.length,
                    detail?.metrics.length,
                    detail?.description == null ? undefined : (
                      <span
                        key="covers"
                        className="line-clamp-2"
                        title={shortText(detail.description, named)}
                      >
                        {shortText(firstSentence(detail.description), named)}
                      </span>
                    ),
                  ]}
                />
              );
            })}
          </DataTable>
        </div>
      )}
    </>
  );
}
