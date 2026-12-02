# Railway cloud image checks

Light: `uv run pytest stack/tests/test_railway_cloud_images.py --confcutdir=stack/tests -p no:xdist -q -k 'image_canary_scan or test_railway_cloud_image_plan'`.
Collect: `uv run pytest stack/tests/test_railway_cloud_images.py --confcutdir=stack/tests -p no:xdist --collect-only -q`.
These commands exclude the root conftest's Docker teardown. The plan cases validate both projects and their credential names without Docker.
For the heavy track: `uv run pytest stack/tests/test_railway_cloud_images.py -q -k 'test_railway_cloud_image and not plan'`.
The heavy cases build `stack/project/anfra.Dockerfile --target railway` for BigQuery and Snowflake.
BigQuery and Snowflake are planned, not supported; real-account runs remain unproven.
The CLI's `mb build --target railway` still requires Postgres.
Each build plants a random canary in the reader credential environment and a project file.
The test uses `project_build_commands`, the planner `mb build` runs, to supply `ANFRA_ENV_NAMES`.
This planner path was chosen while preserving the CLI restriction. A real Postgres CLI case is a follow-up.
The scan checks history, image metadata and every saved layer, including deleted files and gzip or zstd layers, without extracting files to disk.
The tests check the reader marker, credential-free template, runtime-only credential path, image environment and startup refusal `output=not_private_tmpfs` without a private tmpfs.
The BigQuery build timed out under load. No cloud image was built or proven.

On 20 November 2026, Railway's [volume reference](https://docs.railway.com/volumes/reference) describes persistent storage, one volume per service and non-root permission issues.
Its [volume guide](https://docs.railway.com/volumes) says mounts arrive at startup, owned by root.
Neither page documents a private tmpfs option. This does not prove that Railway cannot supply one.
A maintainer must confirm an anfra-only tmpfs at `/run/anfra_credentials`, owned by uid 1000 with mode 0700.
Until that mount is proven, cloud images refuse startup. Do not substitute a persistent volume.
