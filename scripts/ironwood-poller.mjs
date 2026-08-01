#!/usr/bin/env node
// Ironwood migration time-series poller.
//
// Runs on a 15-minute systemd timer (seneschal-ironwood-poller.timer)
// and appends one compact JSON line per tick to
// SENESCHAL_ZEC_HISTORY (default /var/lib/seneschal-income/zec-pools.jsonl).
// The REST server reads it via /v1/zec/ironwood/history to power the
// migration chart on ironwood.seneschal.space.
//
// Why record from BEFORE mainnet activation: the migration series
// cannot be backfilled cheaply once blocks pass (you'd need to replay
// getblockchaininfo at historic heights, which zebra doesn't offer).
// A tick every 15 min is one RPC call and ~200 bytes — a year is
// ~7 MB. The pre-activation baseline (orchard pool ceiling) is what
// makes the post-activation migration % chart honest.

import { mkdir, appendFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import config from '../src/config.js';
import { qZecPools } from 'payments-gateway';
import { ironwoodRowFromPools } from '../src/ironwood-history.js';

function logJson(obj) {
	process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...obj })}\n`);
}

async function main() {
	if (!config.zcashRpcUrl) {
		logJson({ event: 'zec_snapshot_skipped', reason: 'ZCASH_RPC_URL not set' });
		return;
	}
	const pools = await qZecPools(config.zcashRpcUrl, {
		fetchImpl: globalThis.fetch,
		timeoutMs: config.chainRpcTimeoutMs
	});
	const row = ironwoodRowFromPools(pools);
	await mkdir(dirname(config.zecHistoryPath), { recursive: true });
	await appendFile(config.zecHistoryPath, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o644 });
	logJson({
		event: 'zec_snapshot',
		height: row.height,
		shielded_zec: row.shielded_zec,
		orchard_zec: row.orchard_zec,
		ironwood_zec: row.ironwood_zec,
		migration_pct: row.migration_pct
	});
}

main().catch((err) => {
	// Exit 0 on failure: a transient RPC blip (tunnel restart, zebra
	// restart) should leave a journal breadcrumb, not a failed unit.
	logJson({ event: 'zec_snapshot_failed', error: err?.message ?? String(err) });
	process.exit(0);
});
