---
title: Kubernetes
description: Kubernetes is not built. What a future Helm chart must provide before it can run Metrics Book.
---

Kubernetes deployment is not built.
A Helm chart comes when someone needs one; there are no supported Helm commands or manifests today.
Use [Docker Compose on a VM](/docs/deploy/vm/) for a working path.
See [the changelog](/docs/changelog/) for shipped features.
The operator runs every step on a production host or in a production account. The agent prepares the project and its pull request, then checks production read-only.

1. **Describe the need.** [Open an issue](https://github.com/enum-studio/metrics-book/issues/new/choose) with the cluster, warehouse and storage requirements.
   Expect agreement on a supported layout before installing anything; an unreviewed Compose conversion is not a supported chart.

2. **Plan storage and initialization.** The chart would need Postgres persistence, the role and pgvector initialization, migrations before workers, and a successful serve_init job before anfra.
   DuckDB requires shared marts storage with the same atomic publish and read-only serving behavior as the VM.
   Postgres avoids that file hand-off but still needs its separate warehouse roles.
   Expect a tested storage contract; pods starting with empty or inconsistent marts would fail it.

3. **Preserve the boundaries.** The chart would need NetworkPolicies matching the Compose networks, an ingress exposing only api, TLS, narrow proxy trust, non-root users, read-only roots and dropped capabilities.
   It would need current project images, Cerbos policies and configuration, per-service secret injection through `env` or scoped sops key mounts, resource limits and health probes.
   Expect authorization and isolation tests against the deployed chart; running pods alone would not prove these controls.

4. **Prove deployment and recovery.** A supported chart would need the first governed-query check, repeatable upgrades, backups and restore tests on its supported warehouses.
   Until that work exists, keep the project on a documented VM target.
