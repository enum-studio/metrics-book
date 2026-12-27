"""BigQuery's API as bigquery_support records it, with rows to list, routines and an
answer for a query that carries its rows."""

from collections.abc import Mapping, Sequence
from typing import Any
from uuid import UUID

from bigquery_support import RecordedBigQuery, RecordedWarehouse

from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation

RUN = str(UUID(int=71))


class SampledBigQuery(RecordedBigQuery):
    def __init__(self) -> None:
        super().__init__()
        self.stored: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self.routines: dict[str, tuple[str, ...]] = {}
        self.listed: list[Mapping[str, list[str]]] = []

    def store(
        self,
        dataset: str,
        name: str,
        fields: Sequence[Mapping[str, str]],
        rows: Sequence[dict[str, Any]],
    ) -> None:
        self.add_table(dataset, name, schema={"fields": list(fields)})
        self.stored[dataset, name] = list(rows)

    def view(
        self, dataset: str, name: str, fields: Sequence[Mapping[str, str]], sql: str
    ) -> None:
        self.add_table(
            dataset,
            name,
            type="VIEW",
            schema={"fields": list(fields)},
            view={"query": sql, "useLegacySql": False},
        )

    def answer(
        self, method: str, path: str, body: Any, query: Mapping[str, list[str]]
    ) -> tuple[int, Any]:
        match method, path.strip("/").split("/"):
            case "GET", ["datasets", dataset, "tables", name, "data"]:
                self.listed.append(query)
                wanted = query["selectedFields"][0].split(",")
                # BigQuery answers in the table's order, whatever the order asked.
                order = [
                    field["name"]
                    for field in self.tables[dataset, name]["schema"]["fields"]
                    if field["name"] in wanted
                ]
                rows = self.stored[dataset, name][: int(query["maxResults"][0])]
                return 200, {
                    "totalRows": str(len(self.stored[dataset, name])),
                    "rows": [{"f": [{"v": row[key]} for key in order]} for row in rows],
                }
            case "GET", ["datasets", dataset, "routines"]:
                return 200, {
                    "routines": [
                        {
                            "routineReference": {
                                "projectId": "test",
                                "datasetId": dataset,
                                "routineId": name,
                            }
                        }
                        for name in self.routines.get(dataset, ())
                    ]
                }
        return super().answer(method, path, body, query)

    def queries(self) -> list[Any]:
        """The queries that ran, not the dry runs."""
        return self.sent("POST", "/queries")


class SampledWarehouse(RecordedWarehouse):
    cloud: SampledBigQuery

    def __init__(self) -> None:
        super().__init__(RUN)
        self.cloud = SampledBigQuery()
        self.driver.client._http.mount("http://", self.cloud)


def model(
    *columns: str, schema: str = "staging", name: str = "stg_orders", **more: Any
) -> ModelPreviewRelation:
    return ModelPreviewRelation(name, schema, name, columns, RUN, False, False, **more)
