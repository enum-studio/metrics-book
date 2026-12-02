---
title: API
description: REST routes under /api/v1 for queries, metrics, datasets, search and lineage, described by an OpenAPI document. A script signs in as a service account declared in git.
---

## Query the governed metrics over HTTP

The API uses the same services, access check and audit log as the MCP connector, so a route and the tool beside it return the same answer. A query is AQL against a named dataset, and raw SQL is refused. No route writes or deletes a metric, term, report, policy or pipeline.

## Sign a script in

- Declare the script's service account in `access/service_accounts.yml`. Its key pair trades for a 10-minute token.
- An API key lasts at most 90 days, and the server keeps only its SHA-256 digest.
- A refusal carries a stable code, listed in the API refusal codes.

## Learn more

- [The API on metricsbook.io](https://metricsbook.io/ask/api/)
- [API and MCP](/docs/reference/api-and-mcp/)
- [API refusal codes](/docs/reference/api/refusal-codes/)
- [Service accounts](/docs/guides/service-accounts/)
