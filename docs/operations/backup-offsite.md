# Copy encrypted backups off the VM

Copy the age-encrypted backups in `BACKUP_PATH` to separate storage every hour.
This host job sends ciphertext and its metadata one way. It never holds the age identity.
A person with both storage access and the identity can restore.
The public demo needs none of this: its sample data is made again from nothing.

## Install the host binary and credentials

A person runs this procedure on the Linux VM. It authorizes no agent production writes.
Before enabling off-VM backups, run the installed `prove_host_unit.py` as described in [the host installation checklist](../decisions/monitoring.md#check-on-the-real-vm).
Require its Yama check to report `ptrace_scope >= 1` and retain the evidence in `docs/decisions/evidence/host_unit_linux.md`.
Use the host's absolute `BACKUP_PATH` from `stack/compose.yml`, which jobs mounts at `/data/backups`.
Keep its uid 1001 ownership, 0700 directory mode and 0600 file modes.
Replace angle-bracket placeholders before installing the units. Keep these paths outside home directories.

On Linux amd64, run this in an empty scratch directory. Version 1.75.2 was the stable release on 2026-11-03.
The checksum below comes from that version's published [SHA256SUMS](https://downloads.rclone.org/v1.75.2/SHA256SUMS), fetched on 2026-11-03.

```bash
set -eu
curl -fSLO https://downloads.rclone.org/v1.75.2/SHA256SUMS
curl -fSLO https://downloads.rclone.org/v1.75.2/rclone-v1.75.2-linux-amd64.zip
rclone_sha=349ac8fba6ff65d6247043f1750cdcb518ec5d500ef91463a10d37c0ccdf3702
grep -Fx "$rclone_sha  rclone-v1.75.2-linux-amd64.zip" SHA256SUMS
printf '%s  %s\n' "$rclone_sha" rclone-v1.75.2-linux-amd64.zip | sha256sum --check
unzip rclone-v1.75.2-linux-amd64.zip
sudo install -o root -g root -m 0755 rclone-v1.75.2-linux-amd64/rclone /usr/local/bin/rclone
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin mb-offsite
```

The checksum check must print `rclone-v1.75.2-linux-amd64.zip: OK` before installation.
This release's binary is static; the isolated service needs no host library directories.
Keep `mb-offsite` dedicated, with a unique uid and no Docker group membership.
Running the unit through Docker is refused because Docker access gives it host authority.
The pinned image is used only for the local flag proof, never for this service.

A person sets the bucket credentials privately in `/etc/metrics-book/rclone.conf`.
No agent reads them. Keep the config outside projects and containers, owned by root, mode 0640, group `mb-offsite`:

```bash
sudo chown root:mb-offsite /etc/metrics-book/rclone.conf
sudo chmod 0640 /etc/metrics-book/rclone.conf
```

Use a static bucket credential scoped to this bucket and project prefix, with list, read and upload access but no deletes or policy changes.
Configure retention through the provider's lifecycle rule under a separate administrator credential.

- [Backblaze B2](https://www.backblaze.com/docs/cloud-storage-application-keys) supports `listFiles`, `readFiles` and `writeFiles` without `deleteFiles`; retain old versions.
- [Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html) supports `ListBucket`, `GetObject` and `PutObject` while denying `DeleteObject` and `DeleteObjectVersion`; enable versioning and retention.
- [Google Cloud Storage](https://docs.cloud.google.com/storage/docs/access-control/iam-permissions) supports `storage.objects.create`, `.get` and `.list` without `.delete`; replacing an object requires delete permission too.

`--immutable` prevents this copy job from replacing a changed remote file.
No-delete credentials enforce the deletion boundary even if the job is changed.
They do not alone prevent S3 `PutObject` overwrites or B2 uploads of another version.
Use provider versioning and locked retention to preserve earlier versions against a compromised VM that bypasses the flag.
Choose a remote with a checksum in common with local files: `--checksum` falls back to size alone without one.

## Install the service and hourly timer

Save this as `/etc/systemd/system/metrics-book-backup.service`:

```ini
[Unit]
Description=Copy encrypted Metrics Book backups off the VM
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
User=mb-offsite
Group=mb-offsite
UMask=0077
AmbientCapabilities=CAP_DAC_READ_SEARCH
CapabilityBoundingSet=CAP_DAC_READ_SEARCH
NoNewPrivileges=yes
TemporaryFileSystem=/:ro
BindReadOnlyPaths=<BACKUP_PATH>:/backups
BindReadOnlyPaths=/usr/local/bin/rclone
BindReadOnlyPaths=/etc/metrics-book/rclone.conf
BindReadOnlyPaths=/etc/ssl/certs
BindReadOnlyPaths=/etc/resolv.conf
Environment=RCLONE_CONFIG=/etc/metrics-book/rclone.conf
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
InaccessiblePaths=-/proc -/sys
SystemCallArchitectures=native
SystemCallFilter=~open_by_handle_at name_to_handle_at
RestrictAddressFamilies=AF_INET AF_INET6
PrivateNetwork=no
MemoryMax=512M
CPUQuota=10%
TimeoutStartSec=45min
ExecStart=/usr/local/bin/rclone copy --immutable --transfers 2 --checksum /backups <remote>:<bucket>/<project>
```

`Description` names the job; `Wants` and `After` wait for host networking. `Type=oneshot` records each run's exit.
`User` and `Group` select the dedicated account. `UMask` makes any temporary files private.
`AmbientCapabilities` permits reading the existing 0700/0600 backups; `CapabilityBoundingSet` permits only that capability.
`NoNewPrivileges` prevents gaining privileges through another executable.
Without the restricted filesystem view, this capability could read anything on the host.
`TemporaryFileSystem` hides the host tree. Each `BindReadOnlyPaths` exposes only backups, the binary, config, TLS trust or DNS configuration.
The age identity is never bound in, so this service copies only ciphertext and metadata.
`RCLONE_CONFIG` selects the protected config without putting credentials in arguments.
`ProtectSystem` prevents host writes; `ProtectHome` hides homes; `PrivateTmp` isolates scratch space.
`PrivateDevices` hides host devices. The three kernel protection directives protect tunables, modules and cgroups.
`InaccessiblePaths` hides process and kernel filesystems, including alternate paths into host files.
The native syscall filter blocks [file-handle access](https://man7.org/linux/man-pages/man2/open_by_handle_at.2.html), which this capability would otherwise permit beyond the bind paths.
`RestrictAddressFamilies` permits only IP sockets. `PrivateNetwork=no` retains access to the store.
`MemoryMax` caps memory at 512 MiB; `CPUQuota` caps CPU at 10%; `TimeoutStartSec` fails a copy after 45 minutes.
`ExecStart` limits transfers to two. [Copy](https://rclone.org/commands/rclone_copy/) leaves remote files when local files disappear.
[Immutable](https://rclone.org/docs/#immutable) refuses changed existing files; checksums detect equal-size changes when supported.
The mount and sandbox directives require a system service with Linux namespace and seccomp support.

Save this as `/etc/systemd/system/metrics-book-backup.timer`:

```ini
[Unit]
Description=Copy encrypted Metrics Book backups hourly

[Timer]
OnCalendar=hourly
Persistent=yes
Unit=metrics-book-backup.service

[Install]
WantedBy=timers.target
```

The timer names its service, runs hourly, catches a missed run after boot and joins the host's timers when enabled.

## NOT PROVEN: check on the installing Linux host

The unit cannot run on the macOS development host. Complete these checks before enabling the timer.
Choose an existing `<id>.dump.age`. `sudo stat -c '%a %u' '<BACKUP_PATH>/<id>.dump.age'` must print `600 1001`.
Use a temporary override to test the actual service's filesystem and capability settings:

```bash
sudo install -d /run/systemd/system/metrics-book-backup.service.d
sudo install -d -m 0700 /var/lib/mb-offsite-canary
sudo tee /run/systemd/system/metrics-book-backup.service.d/probe.conf >/dev/null <<'UNIT'
[Service]
ExecStart=
ExecStart=/usr/local/bin/rclone md5sum /backups/<id>.dump.age
ExecStart=/usr/local/bin/rclone lsf /var/lib/mb-offsite-canary
UNIT
sudo systemctl daemon-reload
sudo systemctl start metrics-book-backup.service
```

- [ ] Capability reads a 0600 file: `sudo journalctl -u metrics-book-backup.service -n 30 --no-pager` must show a checksum and `<id>.dump.age`, matching `sudo /usr/local/bin/rclone md5sum '<BACKUP_PATH>/<id>.dump.age'`.
- [ ] Filesystem view hides the host: the same journal must report `directory not found` for the canary, although it exists on the host. `systemctl show metrics-book-backup.service -p ExecMainStatus` must print `ExecMainStatus=3`; the probe's failed start is expected. Do not widen the binds to fix a failed check.

Remove only this probe override and empty canary, then start the real copy:

```bash
sudo rm /run/systemd/system/metrics-book-backup.service.d/probe.conf
sudo rmdir /var/lib/mb-offsite-canary
sudo systemctl daemon-reload
sudo systemctl reset-failed metrics-book-backup.service
sudo systemctl start metrics-book-backup.service
systemctl show metrics-book-backup.service -p Result -p ExecMainStatus
```

- [ ] Unit starts and reaches storage: the command must print `Result=success` and `ExecMainStatus=0`.

After all three checks, run `sudo systemctl enable --now metrics-book-backup.timer`.

## Check freshness and restore a remote copy

Run `systemctl show metrics-book-backup.service -p Result -p ExecMainExitTimestamp` and `systemctl list-timers metrics-book-backup.timer`.
Expect a successful copy within about an hour and another scheduled run within an hour.
As the operator, list the remote with `sudo /usr/local/bin/rclone lsl --config /etc/metrics-book/rclone.conf '<remote>:<bucket>/<project>'`.
Check the newest complete backup id against the local backup and the nightly schedule; an hourly successful copy can still copy stale backups.
On an isolated recovery host, a person supplies a read-only remote config and creates an empty mode-0700 scratch directory owned by the recovery operator.
Pull the selected ciphertext and both companion files as that operator:

```bash
rclone copy --immutable --checksum --config <recovery-rclone.conf> '<remote>:<bucket>/<project>' <scratch> --include '<id>.dump.age' --include '<id>.json' --include '<id>.complete'
chmod 0600 <scratch>/<id>.dump.age <scratch>/<id>.json <scratch>/<id>.complete
```

For the [sandbox restore test](backup-restore.md#test-a-backup-in-the-isolated-sandbox), copy all three downloaded members to an isolated deployment's `BACKUP_PATH`, owned by uid 1001 with directory mode 0700 and file modes 0600.
As a person with ops/rollback, run `mb ops restore-test <id> --url <isolated-api-url> --wait 300 --json`; expect a passed restore, not just an accepted request.
For full recovery, follow [backup recovery](backup-restore.md) with `BACKUP_ROOT=<scratch>` and `BACKUP_ID=<id>`.
Keep the identity with the recovery operator; never give it to this copy service.
Verify all three members and the ciphertext hash before trusting a `.complete` marker.

On failure, inspect `sudo journalctl -u metrics-book-backup.service -n 50 --no-pager` privately.
Check DNS, TLS, permissions, quota and credential expiry; a person rotates credentials without exposing them to an agent.
For an immutable mismatch, preserve the remote version and investigate local corruption; never remove the flag or delete the good remote file to retry.
After fixing the cause, run `sudo systemctl start metrics-book-backup.service` and repeat freshness and restore checks.
Stop scheduling with `sudo systemctl disable --now metrics-book-backup.timer`; stop an active copy with `sudo systemctl stop metrics-book-backup.service`.
