# fin4 backup & recovery

How **fin4** (Seneschal data-api + the MEV-bot host) is backed up, how to
restore it, and how to rebuild the whole box from nothing if it dies.

fin4 holds three classes of thing, and only one of them needs backing up:

| Class | Examples | Backup strategy |
| --- | --- | --- |
| **Code** | `services/data-api` → `/opt/seneschal-data-api`, the MEV bot → `/opt/mevbot` | In git (this monorepo). Re-deploy. Not backed up here. |
| **Chains** | reth datadir `/data` (~640 G) | Reproducible — resync from genesis/snapshot. Deliberately **not** backed up. |
| **Data** | small SQLite state + **secrets** | **Irreplaceable. This is what `seneschal-backup` protects.** |

> History: until 2026-06 the backup only snapshotted the (currently empty)
> Private Watch DB, leaving the secrets and income metrics with **no off-box
> copy** — a full fin4 loss would have been unrecoverable. It now captures the
> whole "Data" class below.

## What gets backed up

`services/data-api/scripts/seneschal-backup.sh` (installed as
`/usr/local/bin/seneschal-backup.sh`) produces one encrypted, integrity-checked,
rotated bundle per run in `/var/backups/seneschal/`:
`seneschal-<YYYYMMDD>.tar.enc` + a cleartext `seneschal-<YYYYMMDD>.manifest`.

| Source | Why it matters |
| --- | --- |
| `/var/lib/seneschal-data-api/*.db` | State: `private-watches.db` (relay watches/top-ups), `x402-metrics.db` (income metrics), `notice-board.db` (frozen pre-merge snapshot; the live board moved to fin1). Consistent `sqlite3 .backup`, each verified with `PRAGMA integrity_check`. |
| `/var/lib/seneschal-income/*.db` | `income.db` accounting. |
| `/etc/seneschal/` | **Secrets**: `data-api.env` (incl. `PRIVATE_WATCH_ENCRYPTION_KEY`, API/admin keys), `backup.env` + `backup.key` (storagebox creds + the backup passphrase), `ops-monitor.env`. Perms preserved. |
| `/opt/mevbot/.env` | **MEV-bot secrets**: wallet private key(s), RPC + exchange API creds. |
| `/etc/systemd/system/seneschal* + mevbot*` | Unit files + drop-ins — captures live overrides (e.g. the hyperliquid live params) so the box is rebuildable byte-for-byte. |
| `MANIFEST` + `SHA256SUMS` | Verify the archive on restore. |

Schedule: `seneschal-backup.timer` → daily **03:35 UTC** (`Persistent=true`, so a
missed run catches up). The bundle is AES-256-CBC/PBKDF2(100k) encrypted with the
passphrase in `/etc/seneschal/backup.key` **before** it leaves the box, then
rsync'd over SSH to the Hetzner storagebox (`SENESCHAL_BACKUP_REMOTE`). Local
retention: `SENESCHAL_BACKUP_KEEP_DAYS` (default 30). Run on demand with
`sudo systemctl start seneschal-backup.service`; inspect with
`journalctl -u seneschal-backup.service`. `seneschal-ops-monitor` alerts if the
timer stops firing.

### ⚠ The one key you must keep OFF fin4

The bundle is encrypted with `/etc/seneschal/backup.key`, and a copy of that key
is **inside** the bundle. So to decrypt a backup onto a *new* box you must
already hold the passphrase from somewhere **other than fin4**. If the
passphrase only ever lived on fin4, a full-box loss leaves every backup
undecryptable.

**Store these in an off-fin4 secret store** (password manager / Vultisig vault /
the fin1 box): the contents of `/etc/seneschal/backup.key`, and the storagebox
host + SSH key (`SENESCHAL_BACKUP_REMOTE`, `/root/.ssh/id_ed25519`). They're tiny
and they almost never change.

## Restore a single bundle

```sh
# 1. Pull the latest bundle from the storagebox (or read from /var/backups/seneschal).
# 2. Verify integrity without decrypting (compare against the manifest):
sha256sum seneschal-<stamp>.tar.enc            # == ciphertext_sha256 in the .manifest

# 3. Decrypt + extract (needs the passphrase from your off-box store):
mkdir -p /restore && \
openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 \
  -in seneschal-<stamp>.tar.enc -pass file:/path/to/backup.key | tar -xzf - -C /restore

# 4. Inspect, then put back what you need:
cd /restore/seneschal-<stamp>
sha256sum -c SHA256SUMS                          # verify every file
#   db/seneschal-data-api__*.db   → /var/lib/seneschal-data-api/
#   db/seneschal-income__*.db     → /var/lib/seneschal-income/
#   etc-seneschal/                → /etc/seneschal/        (chown root, chmod 600)
#   extra/opt__mevbot__.env       → /opt/mevbot/.env       (chown mevbot)
#   systemd/                      → /etc/systemd/system/    (then daemon-reload)
```

## Rebuild fin4 from nothing

1. **Base OS + packages.** Debian/Ubuntu + `node` (v20+), `caddy`, `sqlite3`,
   `openssl`, `rsync`, `git`, `build-essential` (for `better-sqlite3`), and
   `reth` if running the node.
2. **Restore secrets first** (you need them before services start) — decrypt the
   latest bundle (above) and put back `/etc/seneschal/` and `/opt/mevbot/.env`.
   Re-create the `mevbot` service user and `chown` accordingly.
3. **Deploy code from git** (this repo is the source of truth):
   - `services/data-api` → `/opt/seneschal-data-api` (then `npm ci`).
   - the MEV bot → `/opt/mevbot` (then `npm ci`).
4. **Install systemd units + Caddy from the repo** (NOT from the backup —
   git is canonical; the backup's `systemd/` copy is only for diffing live
   overrides): `ops/systemd/*` → `/etc/systemd/system/`, then
   `systemctl daemon-reload`; `ops/caddy/Caddyfile` → `/etc/caddy/Caddyfile`,
   `caddy validate` then reload. Enable the timers
   (`seneschal-backup.timer`, the pollers, counter-mev/puzzle-risk scans).
5. **Restore the small DBs** from the bundle into `/var/lib/seneschal-*`
   (`chown` to the API user). `private-watches.db` can instead be rebuilt by a
   view-key rescan (below).
6. **Re-authorise the storagebox key** so backups resume:
   `ssh-copy-id -p <port> -i /root/.ssh/id_ed25519.pub <storagebox-user>@<host>`.
   Run `sudo systemctl start seneschal-backup.service` and confirm `remote=ok`.
7. **Resync chains** (reth on `/data`) — slow but fully reproducible; no restore.

## Not backed up — and why that's fine

| Skipped | Size | Why |
| --- | --- | --- |
| `/data` (reth) | ~640 G | Public chain; resync from genesis/snapshot. |
| `/opt/mevbot/data/mev-logs-1.db` | ~307 G | Mainnet scan log — operational telemetry, re-derivable; never state we'd restore. |
| `/opt/mevbot/data/mev-logs-hyperliquid.db` | ~12 G | Hyperliquid shadow oracle ticks — expendable research log. |
| other `/opt/mevbot/data/*.db` | small | Backtests + per-chain scan logs; reproducible. |

If you ever *want* the rujira / hyperliquid trade history off-box (it's the only
record of those experiments — see `docs/analysis/disabled-services-profitability-2026-06.md`),
archive it once by hand; it isn't operational state, so it's out of the daily job.

## Reconstructing state from chain

Same principle as the fin1 gateway (`services/payments-gateway/docs/OPS_BACKUP_RECOVERY.md`):
the receiving secrets are the linchpin. `x402-metrics.db` is a roll-up of the
gateway's on-chain USDC receipts and can be rebuilt from the recipient address;
`private-watches.db` can be rebuilt by replaying the configured view keys from
their birthday heights via the normal `crypto-recv-poller` once `/etc/seneschal`
is restored. So even total loss of the DBs is recoverable as long as the
**secrets** in `/etc/seneschal` survive — which is exactly what this backup now
guarantees.
