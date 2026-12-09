"""Send one SQL or AQL query to anfra's core API and print the answer.

Runs in a helper container on anfra's network, so anfra needs no published port:
  docker run --rm --init --pids-limit 64 --network <net> \
    --volume "$PWD/stack/probe/ducklake/anfra_query.py:/q.py:ro" \
    python:3.12-alpine python /q.py <anfra host> sql <data source> "<sql>"
  ... python /q.py <anfra host> aql <dataset> "<aql>"
"""

import json
import sys
import urllib.error
import urllib.request

host, lang, target, *queries = sys.argv[1:]
for query in queries:
    body = (
        {"lang": "sql", "data_source": target, "query": query}
        if lang == "sql"
        else {"dataset": target, "query": query}
    )
    request = urllib.request.Request(
        f"http://{host}:7878/api/core.query",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            status, answer = response.status, json.load(response)
    except urllib.error.HTTPError as error:
        status, answer = error.code, json.load(error)
    if status == 200:
        print(
            "OK ", query[:90], "->", json.dumps(answer["result"].get("records"))[:900]
        )
    else:
        print("ERR", query[:90], "->", json.dumps(answer.get("error"))[:900])
