// Tests for src/ironwood-history.js — row shaping from qZecPools
// output, JSONL streaming reads and the downsampler. Tempfile-driven
// so the live history stream is never touched.

import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ironwoodRowFromPools, readIronwoodHistory, downsampleEven } from '../src/ironwood-history.js';

let tmpDir;
let path;

beforeEach(() => {
	tmpDir = mkdtempSync(join(tmpdir(), 'seneschal-zec-hist-'));
	path = join(tmpDir, 'zec-pools.jsonl');
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

const HOUR = 60 * 60 * 1000;

function poolsFixture({ ironwoodZec = null, orchardZec = 2_000_000, activated = false, migrationPct = null } = {}) {
	const pools = {
		transparent: { zec: 4_000_000, zat: 4_000_000e8 },
		sprout: { zec: 60_000, zat: 60_000e8 },
		sapling: { zec: 400_000, zat: 400_000e8 },
		orchard: { zec: orchardZec, zat: orchardZec * 1e8 },
		lockbox: { zec: 120_000, zat: 120_000e8 }
	};
	if (ironwoodZec !== null) pools.ironwood = { zec: ironwoodZec, zat: ironwoodZec * 1e8 };
	return {
		as_of_ms: 1_700_000_000_000,
		chain: 'zcash',
		network: 'main',
		height: 3_200_000,
		total_supply_zec: 16_500_000,
		pools,
		shielded_zec: 60_000 + 400_000 + orchardZec + (ironwoodZec ?? 0),
		shielded_pct: 15.2,
		ironwood: {
			activated,
			node_aware: ironwoodZec !== null,
			upgrade_status: activated ? 'active' : null,
			activation_height: activated ? 3_150_000 : null,
			pool_zec: ironwoodZec,
			orchard_pool_zec: orchardZec,
			migration_pct: migrationPct
		}
	};
}

describe('ironwoodRowFromPools', () => {
	test('shapes a compact row from a pre-activation pools result', () => {
		const row = ironwoodRowFromPools(poolsFixture(), { nowMs: 123 });
		expect(row.t_ms).toBe(123);
		expect(row.height).toBe(3_200_000);
		expect(row.network).toBe('main');
		expect(row.orchard_zec).toBe(2_000_000);
		expect(row.ironwood_zec).toBeNull();
		expect(row.ironwood_activated).toBe(false);
		expect(row.migration_pct).toBeNull();
		expect(row.lockbox_zec).toBe(120_000);
	});

	test('captures migration numbers post-activation', () => {
		const row = ironwoodRowFromPools(
			poolsFixture({ ironwoodZec: 500_000, orchardZec: 1_500_000, activated: true, migrationPct: 25 }),
			{ nowMs: 456 }
		);
		expect(row.ironwood_zec).toBe(500_000);
		expect(row.orchard_zec).toBe(1_500_000);
		expect(row.ironwood_activated).toBe(true);
		expect(row.migration_pct).toBe(25);
	});

	test('throws on missing input', () => {
		expect(() => ironwoodRowFromPools(null)).toThrow(/pools result required/);
	});
});

describe('readIronwoodHistory', () => {
	test('enabled:false when file missing', async () => {
		const r = await readIronwoodHistory('/no/such/zec.jsonl');
		expect(r.enabled).toBe(false);
		expect(r.series).toEqual([]);
	});

	test('filters by sinceMs and skips malformed lines', async () => {
		const now = Date.now();
		writeFileSync(path, [
			'garbage-line\n',
			JSON.stringify({ t_ms: now - 3 * HOUR, orchard_zec: 100 }) + '\n',
			JSON.stringify({ t_ms: now - 1 * HOUR, orchard_zec: 90, ironwood_zec: 10 }) + '\n'
		].join(''));
		const r = await readIronwoodHistory(path, { sinceMs: now - 2 * HOUR });
		expect(r.enabled).toBe(true);
		expect(r.series).toHaveLength(1);
		expect(r.series[0].ironwood_zec).toBe(10);
	});

	test('downsamples long series but keeps endpoints', async () => {
		const now = Date.now();
		const lines = [];
		for (let i = 0; i < 500; i++) {
			lines.push(JSON.stringify({ t_ms: now - (500 - i) * 60_000, height: i }) + '\n');
		}
		writeFileSync(path, lines.join(''));
		const r = await readIronwoodHistory(path, { sinceMs: 0, maxPoints: 50 });
		expect(r.total_rows).toBe(500);
		expect(r.series.length).toBeLessThanOrEqual(50);
		expect(r.series[0].height).toBe(0);
		expect(r.series[r.series.length - 1].height).toBe(499);
	});
});

describe('downsampleEven', () => {
	test('returns input unchanged when short enough', () => {
		const rows = [{ a: 1 }, { a: 2 }];
		expect(downsampleEven(rows, 10)).toEqual(rows);
	});

	test('thins evenly and keeps first + last', () => {
		const rows = Array.from({ length: 100 }, (_, i) => ({ i }));
		const out = downsampleEven(rows, 10);
		expect(out.length).toBeLessThanOrEqual(10);
		expect(out[0].i).toBe(0);
		expect(out[out.length - 1].i).toBe(99);
	});

	test('handles non-array input', () => {
		expect(downsampleEven(null, 10)).toEqual([]);
	});
});
