#!/usr/bin/env bash
# Seneschal (fin4) — encrypted daily backup of everything irreplaceable
# to a Hetzner storagebox (or any SSH-accessible target).
#
# fin4 holds three classes of thing:
#   * CODE   — lives in git (the monorepo); not backed up here.
#   * CHAINS — reth datadir under /data (~640G); reproducible by resync,
#              deliberately NOT backed up here.
#   * DATA   — small SQLite state + SECRETS that can NOT be regenerated.
#              THIS is what we protect.
#
# Earlier this script only snapshotted the (currently empty) Private
# Watch DB. That left the genuinely unrecoverable bits — the service
# secrets in /etc/seneschal (incl. PRIVATE_WATCH_ENCRYPTION_KEY and the
# storagebox creds), the MEV-bot wallet/exchange keys in /opt/mevbot/.env,
# and the x402 income metrics — with no off-box copy at all. A full fin4
# loss would have been unrecoverable. This now captures all of that in
# one encrypted, integrity-checked, rotated bundle.
#
# What it backs up (a single seneschal-<stamp>.tar.enc per run):
#   1. Consistent SQLite snapshots of every *.db in each SENESCHAL_BACKUP_DB_DIRS
#      (engine ".backup", never a raw copy of a live WAL DB), each verified
#      with PRAGMA integrity_check. Defaults: the data-api + income state.
#   2. The secrets/config dir SENESCHAL_BACKUP_ENV_DIR (/etc/seneschal) with
#      perms preserved — view keys, encryption key, admin keys, storagebox creds.
#   3. SENESCHAL_BACKUP_EXTRA_FILES (default /opt/mevbot/.env) — the bot's
#      wallet + RPC/exchange secrets.
#   4. The seneschal*/mevbot* systemd unit files + drop-ins (captures live
#      overrides, e.g. the hyperliquid live params, so the box is rebuildable).
#   5. MANIFEST + SHA256SUMS so the archive can be verified on restore.
#   Then: tar → AES-256-CBC/PBKDF2(100k) encrypt with the passphrase in
#   $SENESCHAL_BACKUP_KEY_FILE → rsync over SSH to $SENESCHAL_BACKUP_REMOTE →
#   rotate local copies (keep the last $SENESCHAL_BACKUP_KEEP_DAYS days).
#
# NOT backed up (reproducible — see services/data-api/docs/OPS_BACKUP_RECOVERY.md):
#   * /data            reth chain datadir — resync from genesis/snapshot.
#   * /opt/mevbot/data  MEV scan/trade logs incl. the 307G mev-logs-1.db and
#                       the 12G hyperliquid shadow log — operational logs, not
#                       state needed to rebuild the box.
#
# CHICKEN-AND-EGG: this bundle is encrypted with $SENESCHAL_BACKUP_KEY_FILE,
# and a copy of that key file is itself inside the bundle (in /etc/seneschal).
# So to restore onto a NEW box you MUST already have the passphrase from an
# OFF-fin4 store (password manager / Vultisig / the other host). Storing the
# passphrase only on fin4 means a full-box loss leaves every backup
# undecryptable. The recovery doc says this loudly; do not skip it.
#
# Idempotent: re-running the same day overwrites that day's file. Local
# snapshot+encrypt MUST succeed (non-zero exit on failure). Remote push is
# best-effort by default (set SENESCHAL_BACKUP_REMOTE_REQUIRED=1 to make a
# push failure fatal once the storagebox key is authorised).
#
# Required env:
#   SENESCHAL_BACKUP_KEY_FILE  — file containing the AES passphrase (600, root).
#   SENESCHAL_BACKUP_REMOTE    — rsync target, e.g.
#                                u470163@u470163.your-storagebox.de:/home/seneschal
# Optional env (sensible fin4 defaults):
#   SENESCHAL_BACKUP_DB_DIRS    — space-sep dirs of *.db to snapshot
#                                 (default "/var/lib/seneschal-data-api /var/lib/seneschal-income")
#   SENESCHAL_BACKUP_ENV_DIR    — secrets/config dir (default /etc/seneschal)
#   SENESCHAL_BACKUP_EXTRA_FILES— space-sep extra files (default "/opt/mevbot/.env")
#   SENESCHAL_BACKUP_UNIT_GLOBS — space-sep unit globs
#                                 (default "/etc/systemd/system/seneschal* /etc/systemd/system/mevbot*")
#   SENESCHAL_WATCH_DB          — watch DB for the active-watches stat line
#                                 (default /var/lib/seneschal-data-api/private-watches.db)
#   SENESCHAL_BACKUP_SSH_PORT   — default 22
#   SENESCHAL_BACKUP_SSH_KEY    — default /root/.ssh/id_ed25519
#   SENESCHAL_BACKUP_LOCAL_DIR  — local staging/keep dir (default /var/backups/seneschal)
#   SENESCHAL_BACKUP_KEEP_DAYS  — local retention in days (default 30)
#   SENESCHAL_BACKUP_DRY_RUN    — non-empty: snapshot+encrypt locally, no remote push
#   SENESCHAL_BACKUP_REMOTE_REQUIRED — non-empty: a failed push exits non-zero

set -euo pipefail
umask 077

log() { printf '%s  %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die() { log "FATAL: $*"; exit 1; }

# ── Config + sanity ──────────────────────────────────────────────
DB_DIRS="${SENESCHAL_BACKUP_DB_DIRS:-/var/lib/seneschal-data-api /var/lib/seneschal-income}"
ENV_DIR="${SENESCHAL_BACKUP_ENV_DIR:-/etc/seneschal}"
EXTRA_FILES="${SENESCHAL_BACKUP_EXTRA_FILES:-/opt/mevbot/.env}"
UNIT_GLOBS="${SENESCHAL_BACKUP_UNIT_GLOBS:-/etc/systemd/system/seneschal* /etc/systemd/system/mevbot*}"
WATCH_DB="${SENESCHAL_WATCH_DB:-/var/lib/seneschal-data-api/private-watches.db}"
LOCAL_DIR="${SENESCHAL_BACKUP_LOCAL_DIR:-/var/backups/seneschal}"
KEEP_DAYS="${SENESCHAL_BACKUP_KEEP_DAYS:-30}"
SSH_PORT="${SENESCHAL_BACKUP_SSH_PORT:-22}"
SSH_KEY="${SENESCHAL_BACKUP_SSH_KEY:-/root/.ssh/id_ed25519}"
DRY_RUN="${SENESCHAL_BACKUP_DRY_RUN:-}"

[[ -n "${SENESCHAL_BACKUP_KEY_FILE:-}" ]] || die "SENESCHAL_BACKUP_KEY_FILE not set"
[[ -f "$SENESCHAL_BACKUP_KEY_FILE" ]] || die "key file does not exist: $SENESCHAL_BACKUP_KEY_FILE"
[[ -r "$SENESCHAL_BACKUP_KEY_FILE" ]] || die "key file not readable: $SENESCHAL_BACKUP_KEY_FILE"
if [[ -z "${SENESCHAL_BACKUP_REMOTE:-}" && -z "$DRY_RUN" ]]; then
	log "WARN: SENESCHAL_BACKUP_REMOTE not set — encrypting locally only (no remote push)."
fi
command -v sqlite3 >/dev/null 2>&1 || die "sqlite3 not installed"
command -v openssl >/dev/null 2>&1 || die "openssl not installed"
command -v tar     >/dev/null 2>&1 || die "tar not installed"

mkdir -p "$LOCAL_DIR"
chmod 700 "$LOCAL_DIR"

STAMP="$(date -u +%Y%m%d)"
TIME_STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

STAGE="$TMPDIR/seneschal-$STAMP"
mkdir -p "$STAGE/db" "$STAGE/etc-seneschal" "$STAGE/systemd" "$STAGE/extra"
TARBALL="$TMPDIR/seneschal-$STAMP.tar.gz"
ENCRYPTED="$LOCAL_DIR/seneschal-$STAMP.tar.enc"
MANIFEST="$LOCAL_DIR/seneschal-$STAMP.manifest"

# ── 1. Online SQLite snapshots (consistent, integrity-checked) ───
shopt -s nullglob
db_count=0
for dir in $DB_DIRS; do
	[[ -d "$dir" ]] || { log "WARN: db dir missing: $dir"; continue; }
	for db in "$dir"/*.db; do
		name="$(basename "$db")"
		# Disambiguate same-named DBs across dirs by prefixing the dir leaf.
		out="$STAGE/db/$(basename "$dir")__$name"
		log "stage=snapshot src=$db"
		sqlite3 "$db" ".backup '$out'"
		integrity="$(sqlite3 "$out" 'PRAGMA integrity_check;' 2>/dev/null | head -1 || true)"
		[[ "$integrity" == "ok" ]] || die "integrity_check failed on $db: $integrity"
		log "stage=snapshot ok name=$name bytes=$(stat -c%s "$out")"
		db_count=$((db_count + 1))
	done
done
[[ "$db_count" -gt 0 ]] || log "WARN: no .db files found across: $DB_DIRS"

# Active-watches stat line — kept for journal/monitor parity with v1.
watch_stats="n/a"
if [[ -f "$WATCH_DB" ]]; then
	watch_stats="$(sqlite3 "$WATCH_DB" \
		"SELECT COUNT(*) || '|' || COALESCE(SUM(credit_atomic),0) FROM private_watches WHERE cancelled=0 AND dead=0;" 2>/dev/null || echo 'n/a')"
fi
log "stage=snapshot active_watches+credit_atomic=$watch_stats stamp=$TIME_STAMP"

# ── 2. Secrets / config dir (perms preserved) ────────────────────
if [[ -d "$ENV_DIR" ]]; then
	cp -a "$ENV_DIR"/. "$STAGE/etc-seneschal/"
	log "stage=capture env_dir=$ENV_DIR files=$(find "$STAGE/etc-seneschal" -type f | wc -l)"
else
	log "WARN: ENV_DIR missing: $ENV_DIR"
fi

# ── 3. Extra secret files (e.g. the MEV-bot .env) ────────────────
extra_count=0
for f in $EXTRA_FILES; do
	if [[ -f "$f" ]]; then
		# Flatten the path so /opt/mevbot/.env -> extra/opt__mevbot__.env.
		dest="$STAGE/extra/$(echo "$f" | sed 's#^/##; s#/#__#g')"
		cp -a "$f" "$dest"
		extra_count=$((extra_count + 1))
	else
		log "WARN: extra file missing: $f"
	fi
done
log "stage=capture extra_files=$extra_count"

# ── 4. systemd units + drop-ins (config/drift capture) ───────────
unit_count=0
for path in $UNIT_GLOBS; do
	for u in $path; do
		[[ -e "$u" ]] || continue
		cp -a "$u" "$STAGE/systemd/" 2>/dev/null || true
		unit_count=$((unit_count + 1))
	done
done
log "stage=capture systemd_units=$unit_count"

# ── 5. Manifest + checksums ──────────────────────────────────────
( cd "$STAGE" && find . -type f ! -name SHA256SUMS -exec sha256sum {} + | sort -k2 > SHA256SUMS )
cat > "$STAGE/MANIFEST" <<EOF
seneschal_backup_version: 2
created_at_utc: $TIME_STAMP
host: $(hostname)
db_dirs: $DB_DIRS
db_count: $db_count
env_dir: $ENV_DIR
extra_files: $EXTRA_FILES
systemd_units: $unit_count
active_watches_credit_atomic: $watch_stats
contents: db/ etc-seneschal/ extra/ systemd/ SHA256SUMS MANIFEST
encryption: aes-256-cbc/pbkdf2-100000/salted
restore: openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -in seneschal-$STAMP.tar.enc -pass file:/etc/seneschal/backup.key | tar -xzf - -C /restore
EOF

# ── 6. Archive + encrypt ─────────────────────────────────────────
tar -czf "$TARBALL" -C "$TMPDIR" "seneschal-$STAMP"
log "stage=archive bytes=$(stat -c%s "$TARBALL")"
openssl enc -aes-256-cbc -pbkdf2 -iter 100000 -salt \
	-in "$TARBALL" \
	-out "$ENCRYPTED" \
	-pass file:"$SENESCHAL_BACKUP_KEY_FILE"
chmod 600 "$ENCRYPTED"

ENC_SHA256="$(sha256sum "$ENCRYPTED" | awk '{print $1}')"
ENC_SIZE="$(stat -c%s "$ENCRYPTED")"
# Append integrity info to the (cleartext) manifest that ships alongside.
{
	echo "ciphertext_sha256: $ENC_SHA256"
	echo "ciphertext_size_bytes: $ENC_SIZE"
} >> "$STAGE/MANIFEST"
cp -a "$STAGE/MANIFEST" "$MANIFEST"
chmod 600 "$MANIFEST"
log "stage=encrypt out=$ENCRYPTED sha256=$ENC_SHA256 bytes=$ENC_SIZE"

# ── 7. Push to remote (best-effort by default) ───────────────────
PUSH_FATAL="${SENESCHAL_BACKUP_REMOTE_REQUIRED:-}"
push_exit=0
if [[ -n "${SENESCHAL_BACKUP_REMOTE:-}" ]]; then
	RSYNC_SSH=(ssh -p "$SSH_PORT" -i "$SSH_KEY" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
	if [[ -n "$DRY_RUN" ]]; then
		log "stage=push DRY_RUN target=$SENESCHAL_BACKUP_REMOTE (no push)"
	else
		log "stage=push target=$SENESCHAL_BACKUP_REMOTE fatal_on_fail=${PUSH_FATAL:-no}"
		if rsync -av -e "${RSYNC_SSH[*]}" "$ENCRYPTED" "$MANIFEST" "$SENESCHAL_BACKUP_REMOTE/" >&2; then
			log "stage=push status=ok"
		else
			push_exit=$?
			log "WARN: stage=push status=failed exit=$push_exit — local snapshot intact at $ENCRYPTED. Authorise the host pubkey: ssh-copy-id -p $SSH_PORT -i ${SSH_KEY}.pub $(echo "$SENESCHAL_BACKUP_REMOTE" | cut -d: -f1)"
		fi
	fi
fi

# ── 8. Rotate local (keep last KEEP_DAYS days) ───────────────────
log "stage=rotate keep=$KEEP_DAYS dir=$LOCAL_DIR"
find "$LOCAL_DIR" -maxdepth 1 -type f \
	\( -name 'seneschal-*.tar.enc' -o -name 'seneschal-*.manifest' \
	   -o -name 'watch-*.db.enc' -o -name 'watch-*.manifest' \) \
	-mtime "+$KEEP_DAYS" -print -delete >&2 || true

# ── Exit policy ──────────────────────────────────────────────────
if [[ "$push_exit" -ne 0 && -n "$PUSH_FATAL" ]]; then
	log "stage=done file=$ENCRYPTED remote=FAILED (required)"; exit "$push_exit"
fi
if [[ "$push_exit" -ne 0 ]]; then
	log "stage=done file=$ENCRYPTED remote=warn (best-effort)"
else
	log "stage=done file=$ENCRYPTED remote=$([[ -n "${SENESCHAL_BACKUP_REMOTE:-}" ]] && echo ok || echo none)"
fi
exit 0
