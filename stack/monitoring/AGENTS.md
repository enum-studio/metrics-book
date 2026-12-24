# Monitoring

Read `../AGENTS.md`, `docs/decisions/monitoring.md` and threat boundaries B6,
B7 and B10 before changing this area. Names follow `docs/standards/naming.md`;
Python follows `docs/standards/python.md`. This is a sensitive surface.

- Keep the six native images and `restarts_only` mode pinned to wave 0 in
  `pins.json` and `exporter-evidence.md`. Raise an image and record both again
  with `probe.py` in one pull request: most tests here start the images
  `pins.json` names. Health success is not cgroup evidence.
  No cAdvisor, Docker socket, host PID, privilege or host-root mounts.
- Only Alertmanager has monitoring_egress. Keep native receivers, no API relay,
  no wrapper image. Telegram stays refused. Receiver error bodies can expose
  paths; use controlled endpoints and preserve the measured residual.
- Gatus alone has the scratch-image native health exemption. Its VM up scrape
  and alert are required. It reads only public API health and reviewed
  authenticated heartbeats. It never joins query or holds an API credential.
- Export no SQL or unbounded labels. Stock pg_monitor sees activity internally;
  confine its DSN to postgres_exporter. The shared VictoriaMetrics password
  permits reads and forged observations; its admin key belongs only to VM.
- Runtime config comes from reviewed project format data and budgets, never
  shell public settings. Renderers refuse expansion, unsafe paths and drift.
  `config.py --check` requires a named destination. Checks run installed code
  with Python isolated mode. Unknown observations never become healthy zeros.
- Host scripts and units ship as examples. Phase 10 installs root-owned wheel
  copies and proves Linux collection. Host Docker group access is root authority.
  Read only bounded image metadata and explicit label/start fields, never env.
- Run the issue's named checks. Native failure and memory measurements are
  heavy, coordinated runs. Do not infer measured RAM from caps or wave 0 idle.
  Copy changes with `uv run python apps/cli/scripts/sync_assets.py`; verify
  `--check`. No saved execution report means execution evidence is incomplete.
