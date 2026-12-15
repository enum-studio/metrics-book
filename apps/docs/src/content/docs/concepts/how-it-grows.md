---
title: How it grows
description: Start on one VM and move the part under pressure when measured load calls for it.
---

Start on one VM. When it runs short, move the part under pressure rather than replacing the whole stack. These are growth paths to investigate, not tested deployment modes.

## The boundaries that make a move possible

Containers share Postgres, HTTP APIs and the marts store. The API and jobs containers share no runtime volume. Project definitions are baked into images from the same commit.

Locations come from configuration: `MARTS_URI`, `ANFRA_URL`, `CERBOS_URL` and each process's `DATABASE_URL`. Jobs coordinate through a Postgres queue and advisory lock. The API keeps sessions and rate-limit state in Postgres. Warehouse-specific work stays in the warehouse modules.

## Move in response to a measured limit

| Pressure             | First move to investigate                      | Later option                                |
| -------------------- | ---------------------------------------------- | ------------------------------------------- |
| Query load           | More anfra replicas behind `ANFRA_URL`         | A larger or different warehouse             |
| Build time or memory | A bigger VM and warehouse resource limits      | Separate jobs host and remote marts storage |
| API load             | More API replicas with the same Postgres state | Size Postgres for the added connections     |
| Catalog search       | An HNSW index on catalog embeddings            | A separate Postgres for the catalog         |
| Postgres capacity    | A larger VM                                    | Managed Postgres                            |

DuckDB and Postgres are the implemented warehouse choices. DuckDB builds marts in a local DuckLake and serves each run from DuckDB tables written from its sealed Parquet copies; Postgres serves views over a schema per run. Changing the warehouse must preserve the project's business definitions and tested numbers.

Object storage for marts, distributed jobs, BigQuery and Snowflake are not implemented yet.

Use [the operating commands](/docs/guides/operating/) to measure the limit before making a move. Keep the credential checks, authorization, audit and internal network boundaries from [Security](/docs/concepts/security/) when splitting the stack.
