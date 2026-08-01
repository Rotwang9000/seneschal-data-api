// Ironwood migration history — snapshot writer/reader.
//
// A systemd timer (seneschal-ironwood-poller) appends one compact JSON
// line per tick to SENESCHAL_ZEC_HISTORY_PATH; the REST server streams
// it back for the migration chart on ironwood.seneschal.space. Same
// append-only JSONL discipline as income-history.js: lock-free reads,
// truncated mid-write lines skipped, thinner series preferred to a
// crash.
//
// We started recording BEFORE mainnet activation deliberately — the
// turnstile makes migration amounts public only from activation, but a
// continuous pre/post series (pool balances, shielded share) is the
// dataset every "how fast is the migration?" story will want, and it
// cannot be backfilled from a pruned node cheaply. Recording early is
// the whole edge.

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';

const DEFAULT_WINDOW_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const HARD_MAX_LINES = 50_000; // ~17 months at 15-min cadence
const DEFAULT_MAX_POINTS = 2_000; // plenty for a chart, kind to payloads

/**
 * Pure: reduce a qZecPools() result to the compact JSONL row we
 * persist. Keeps only what the chart needs — heights and ZEC-denominated
 * pool totals — so a year of history stays in the tens of kilobytes.
 */
export function ironwoodRowFromPools(pools, { nowMs = Date.now() } = {}) {
	if (!pools || typeof pools !== 'object') throw new Error('ironwoodRowFromPools: pools result required');
	const zecOf = (id) => {
		const v = pools.pools?.[id]?.zec;
		return typeof v === 'number' && Number.isFinite(v) ? v : null;
	};
	return {
		t_ms: nowMs,
		height: typeof pools.height === 'number' ? pools.height : null,
		network: pools.network ?? null,
		total_zec: numberOrNull(pools.total_supply_zec),
		shielded_zec: numberOrNull(pools.shielded_zec),
		shielded_pct: numberOrNull(pools.shielded_pct),
		transparent_zec: zecOf('transparent'),
		sprout_zec: zecOf('sprout'),
		sapling_zec: zecOf('sapling'),
		orchard_zec: zecOf('orchard'),
		ironwood_zec: zecOf('ironwood'),
		lockbox_zec: zecOf('lockbox'),
		ironwood_activated: Boolean(pools.ironwood?.activated),
		migration_pct: numberOrNull(pools.ironwood?.migration_pct)
	};
}

/**
 * Stream-parse the history JSONL. Rows older than `sinceMs` are
 * dropped; if more than `maxPoints` survive, the series is evenly
 * downsampled (first + last always kept) so chart payloads stay small
 * no matter how long the poller has been running.
 */
export async function readIronwoodHistory(path, { sinceMs = Date.now() - DEFAULT_WINDOW_MS, maxPoints = DEFAULT_MAX_POINTS, maxLines = HARD_MAX_LINES } = {}) {
	if (!path || !existsSync(path)) {
		return { enabled: false, reason: 'no snapshots yet', series: [] };
	}
	const stat = statSync(path);
	if (!stat.isFile()) {
		return { enabled: false, reason: 'history path is not a file', series: [] };
	}
	const rows = [];
	const stream = createReadStream(path, { encoding: 'utf8' });
	const rl = createInterface({ input: stream, crlfDelay: Infinity });
	for await (const line of rl) {
		if (!line || line.length === 0) continue;
		let row;
		try { row = JSON.parse(line); }
		catch { continue; }
		if (typeof row !== 'object' || row === null) continue;
		if (typeof row.t_ms !== 'number') continue;
		if (row.t_ms < sinceMs) continue;
		rows.push(row);
		if (rows.length > maxLines) rows.shift();
	}
	rl.close();
	stream.close();
	return {
		enabled: true,
		since_ms: sinceMs,
		mtime_ms: stat.mtimeMs,
		total_rows: rows.length,
		series: downsampleEven(rows, maxPoints)
	};
}

/**
 * Pure: evenly thin a series to at most `maxPoints`, always keeping
 * the first and last row so the chart's endpoints are exact.
 */
export function downsampleEven(rows, maxPoints) {
	if (!Array.isArray(rows)) return [];
	if (!Number.isFinite(maxPoints) || maxPoints < 2 || rows.length <= maxPoints) return rows;
	const out = [];
	const step = (rows.length - 1) / (maxPoints - 1);
	for (let i = 0; i < maxPoints; i++) {
		out.push(rows[Math.round(i * step)]);
	}
	// Rounding can duplicate neighbours; dedupe while preserving order.
	return out.filter((row, i) => i === 0 || row !== out[i - 1]);
}

function numberOrNull(v) {
	return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
