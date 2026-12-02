import json
import subprocess
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[3]


@pytest.mark.parametrize("page_size", [None, 1])
def test_sample_order_body_passes_the_query_route_schema(
    page_size: int | None,
) -> None:
    result = subprocess.run(
        [
            "node",
            "--import",
            "./apps/api/node_modules/tsx/dist/loader.mjs",
            "--input-type=module",
            "--eval",
            'import {sampleOrderQuery} from "./apps/web/scripts/records-sample.ts";'
            "const body=sampleOrderQuery();"
            "if(process.argv[1]!==undefined)body.page_size=Number(process.argv[1]);"
            "console.log(JSON.stringify(body));",
            *([] if page_size is None else [str(page_size)]),
        ],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    document = json.loads((ROOT / "apps/api/openapi.json").read_text())
    validator = Draft202012Validator(
        {
            **document,
            "$ref": (
                "#/paths/~1api~1v1~1query/post/requestBody"
                "/content/application~1json/schema"
            ),
        }
    )
    validator.validate(json.loads(result.stdout))
