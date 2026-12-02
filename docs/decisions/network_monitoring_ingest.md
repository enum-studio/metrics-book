# Separate job telemetry from monitoring control routes

Recorded 20 November 2026 from the existing Compose implementation.

`monitoring_ingest` joins jobs, VictoriaMetrics and Gatus only. It is
internal. Jobs pushes metrics and heartbeats without joining `monitoring`,
so it cannot directly reach Alertmanager or the exporters on that network.

`stack/compose.yml:335`, line 540 and line 742 declare the members;
line 780 declares the internal network. VictoriaMetrics and Gatus also join
`monitoring` so the API and monitors can reach them.

This does not make the jobs credential write-only. Its VictoriaMetrics
password allows reads and writes, and its Gatus token can forge job status.
The [monitoring decision](monitoring.md) records the accepted exposure,
authentication, cardinality limits and revisit conditions. Gatus's internal
read-only UI is also named in [the infrastructure decision](infra_boundaries.md).

This stops being right when jobs needs a monitoring control endpoint, the
membership grows, or untrusted jobs can no longer share the telemetry
credentials. Review that exposure before adding connectivity or credentials.
