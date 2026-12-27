"""BigQuery's API as bigquery_support records it, with rows to list, routines and the
short-lived table of a sample."""

import json
from collections.abc import Mapping, Sequence
from typing import Any
from uuid import UUID

from bigquery_support import (
    INSTALLATION,
    OWNER_EMAIL,
    RecordedBigQuery,
    RecordedWarehouse,
)
from requests import PreparedRequest, Response

from metrics_book_runner.warehouses.bigquery_sample import Allowance
from metrics_book_runner.warehouses.cloud_sql import definition_digest
from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation
from metrics_book_runner.warehouses.run_schemas import run_schema

RUN = str(UUID(int=71))


class SampledBigQuery(RecordedBigQuery):
    def __init__(self) -> None:
        super().__init__()
        self.stored: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self.routines: dict[str, tuple[str, ...]] = {}
        self.listed: list[Mapping[str, list[str]]] = []
        # The rows of each load, and the state of the table each was made for.
        self.loaded: list[list[dict[str, Any]]] = []
        self.made: list[Any] = []
        self.dropped: list[str] = []

    def store(
        self,
        dataset: str,
        name: str,
        fields: Sequence[Mapping[str, Any]],
        rows: Sequence[dict[str, Any]],
    ) -> None:
        self.add_table(dataset, name, schema={"fields": list(fields)})
        self.stored[dataset, name] = list(rows)

    def view(
        self, dataset: str, name: str, fields: Sequence[Mapping[str, Any]], sql: str
    ) -> None:
        self.add_table(
            dataset,
            name,
            type="VIEW",
            schema={"fields": list(fields)},
            view={"query": sql, "useLegacySql": False},
        )

    def send(self, request: PreparedRequest, *args: Any, **kwargs: Any) -> Response:
        if "/upload/" not in str(request.url):
            return super().send(request, *args, **kwargs)
        sent = request.body if isinstance(request.body, bytes) else b""
        # Two parts, each after its own headers: the job, and the rows by line.
        parts = [part.split(b"\r\n\r\n", 1)[-1] for part in sent.split(b"--")]
        lines = [
            line for part in parts for line in part.splitlines() if line[:1] == b"{"
        ]
        job, *rows = [json.loads(line) for line in lines]
        self.loaded.append(rows)
        job["status"] = {"state": "DONE"}
        self.requests.append(("POST", "/upload", job))
        response = Response()
        response.status_code, response.request = 200, request
        response.url = str(request.url)
        response.headers["Content-Type"] = "application/json"
        response._content = json.dumps(job).encode()
        return response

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
            case "POST", ["datasets", dataset, "tables"]:
                self.made.append(body)
                return 200, body
            case "DELETE", ["datasets", dataset, "tables", name]:
                self.dropped.append(name)
                return 200, {}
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
        self.driver.maximum_bytes_billed = 10**12
        # What an administrator allows for one profile, and what was taken of it.
        self.allowed = 0
        self.taken: list[int] = []
        self.cloud.add_dataset(
            run_schema(RUN),
            {"mb_run": "true", "mb_run_id": RUN, "mb_installation": INSTALLATION},
            [{"role": "OWNER", "userByEmail": OWNER_EMAIL}],
        )

    def _allowance(self) -> Allowance:
        return Allowance(self.allowed, self.taken.append)


def model(
    *columns: str,
    schema: str = "staging",
    name: str = "stg_orders",
    mart: bool = False,
    sql: str = "",
    **more: Any,
) -> ModelPreviewRelation:
    if sql:
        digest = definition_digest(sql, "bigquery")
        more["views"] = {f"{schema}.{name}": digest, **more.get("views", {})}
    return ModelPreviewRelation(name, schema, name, columns, RUN, mart, False, **more)
