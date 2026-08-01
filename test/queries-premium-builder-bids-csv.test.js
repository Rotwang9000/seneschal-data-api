// Tests for the premium builder-bid CSV export. The pure serialiser
// (buildBuilderBidsCsv) is exercised directly; the streaming wrapper
// (getBuilderBidsExport) runs against a temp shadow-blocks.jsonl fixture.

import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	BUILDER_BIDS_CSV_COLUMNS,
	buildBuilderBidsCsv,
	buildBuilderBidsJsonl,
	getBuilderBidsExport
} from '../src/queries-premium.js';

const HEADER = BUILDER_BIDS_CSV_COLUMNS.join(',');

describe('buildBuilderBidsCsv (pure)', () => {
	test('empty rows → header line only, trailing newline', () => {
		const csv = buildBuilderBidsCsv({ rows: [] });
		expect(csv).toBe(HEADER + '\n');
	});

	test('rejects non-array rows', () => {
		expect(() => buildBuilderBidsCsv({ rows: null })).toThrow(/array/);
	});

	test('maps a row, converting wei→ETH and naming the builder', () => {
		const csv = buildBuilderBidsCsv({ rows: [{
			block: 100,
			ts_ms: 1000,
			miner: '0xabc',
			extra_data: 'beaverbuild.org',
			actual_total_wei: '40000000000000000',   // 0.04
			actual_priority_wei: '1000000000000000',  // 0.001
			actual_coinbase_wei: '39000000000000000', // 0.039
			shadow_bid_eth: 0.05,
			would_have_won: true,
			tx_count: 120
		}] });
		const lines = csv.trimEnd().split('\n');
		expect(lines[0]).toBe(HEADER);
		expect(lines[1]).toBe([
			'100', '1000', new Date(1000).toISOString(), '0xabc', 'beaverbuild',
			'0.040000000', '0.001000000', '0.039000000', '0.050000000', 'true', '120'
		].join(','));
	});

	test('prefers pre-computed *_eth fields and renders empty wins as blank', () => {
		const csv = buildBuilderBidsCsv({ rows: [{
			block: 7, ts_ms: 2000, miner: '0xdef', extra_data: 'titanbuilder',
			actual_total_eth: 0.123456789, shadow_bid_wei: '5000000000000000', // 0.005
			would_have_won: null, tx_count: 0
		}] });
		const cells = csv.trimEnd().split('\n')[1].split(',');
		expect(cells[5]).toBe('0.123456789'); // actual_total_eth used directly
		expect(cells[8]).toBe('0.005000000'); // shadow_bid_wei → ETH
		expect(cells[9]).toBe('');             // would_have_won null → blank
		expect(cells[4]).toBe('titan');
	});

	test('RFC-4180 quotes a cell containing a comma', () => {
		const csv = buildBuilderBidsCsv({ rows: [{
			block: 1, ts_ms: 0, miner: '0x1', extra_data: 'weird, builder',
			actual_total_wei: '0', would_have_won: false, tx_count: 1
		}] });
		expect(csv).toContain('"weird, builder"');
	});
});

describe('buildBuilderBidsJsonl (pure)', () => {
	test('empty rows → empty string', () => {
		expect(buildBuilderBidsJsonl({ rows: [] })).toBe('');
	});

	test('rejects non-array rows', () => {
		expect(() => buildBuilderBidsJsonl({ rows: null })).toThrow(/array/);
	});

	test('one JSON object per line with the same projection as the CSV', () => {
		const jsonl = buildBuilderBidsJsonl({ rows: [{
			block: 100,
			ts_ms: 1000,
			miner: '0xabc',
			extra_data: 'beaverbuild.org',
			actual_total_wei: '40000000000000000',
			actual_priority_wei: '1000000000000000',
			actual_coinbase_wei: '39000000000000000',
			shadow_bid_eth: 0.05,
			would_have_won: true,
			tx_count: 120
		}] });
		const lines = jsonl.trimEnd().split('\n');
		expect(lines).toHaveLength(1);
		const row = JSON.parse(lines[0]);
		expect(row).toEqual({
			block: 100,
			ts_ms: 1000,
			iso_time: new Date(1000).toISOString(),
			miner: '0xabc',
			builder: 'beaverbuild',
			actual_total_eth: 0.04,
			actual_priority_eth: 0.001,
			actual_coinbase_eth: 0.039,
			shadow_bid_eth: 0.05,
			would_have_won: true,
			tx_count: 120
		});
		expect(Object.keys(row)).toEqual([...BUILDER_BIDS_CSV_COLUMNS]);
	});

	test('missing fields serialise as nulls, not blanks', () => {
		const row = JSON.parse(buildBuilderBidsJsonl({ rows: [{ block: 7 }] }).trimEnd());
		expect(row.block).toBe(7);
		expect(row.ts_ms).toBeNull();
		expect(row.actual_total_eth).toBeNull();
		expect(row.would_have_won).toBeNull();
	});
});

describe('getBuilderBidsExport (streaming)', () => {
	let tmpRoot;
	let shadowPath;

	beforeAll(() => {
		tmpRoot = mkdtempSync(join(tmpdir(), 'builder-bids-csv-'));
		shadowPath = join(tmpRoot, 'shadow-blocks.jsonl');
		const lines = [
			JSON.stringify({ block: 100, ts_ms: 10, miner: '0xa', extra_data: 'beaverbuild.org', actual_total_wei: '10000000000000000', shadow_bid_eth: 0.01 }),
			// duplicate block 100 with a LARGER shadow bid — de-dup must keep this one
			JSON.stringify({ block: 100, ts_ms: 11, miner: '0xa', extra_data: 'beaverbuild.org', actual_total_wei: '50000000000000000', shadow_bid_eth: 0.05 }),
			JSON.stringify({ block: 101, ts_ms: 12, miner: '0xb', extra_data: 'rsync-builder', actual_total_wei: '20000000000000000', shadow_bid_eth: 0.02 }),
			// out of the requested block range
			JSON.stringify({ block: 200, ts_ms: 13, miner: '0xc', extra_data: 'titanbuilder', actual_total_wei: '30000000000000000', shadow_bid_eth: 0.03 })
		];
		writeFileSync(shadowPath, lines.join('\n') + '\n', 'utf8');
	});

	afterAll(() => {
		if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
	});

	test('block-range filter de-dups by block (largest shadow wins) and sorts ascending', async () => {
		const { body, meta } = await getBuilderBidsExport({ from_block: 100, to_block: 101, _shadowPath: shadowPath });
		expect(meta.filter).toBe('block_range');
		expect(meta.from_block).toBe(100);
		expect(meta.to_block).toBe(101);
		expect(meta.format).toBe('csv');
		expect(meta.row_count).toBe(2);
		const rows = body.trimEnd().split('\n').slice(1);
		expect(rows).toHaveLength(2);
		expect(rows[0].startsWith('100,11,')).toBe(true); // kept the ts_ms=11 dup
		expect(rows[1].startsWith('101,')).toBe(true);
		// kept the 0.05-shadow / 0.05-total dup, dropped the 0.01 one
		expect(rows[0]).toContain('0.050000000');
		expect(rows[0]).not.toContain('0.010000000');
	});

	test('jsonl format emits the same rows as JSON lines', async () => {
		const { body, meta } = await getBuilderBidsExport({ from_block: 100, to_block: 101, format: 'jsonl', _shadowPath: shadowPath });
		expect(meta.format).toBe('jsonl');
		expect(meta.row_count).toBe(2);
		const rows = body.trimEnd().split('\n').map((l) => JSON.parse(l));
		expect(rows[0].block).toBe(100);
		expect(rows[0].shadow_bid_eth).toBe(0.05); // de-dup kept the larger bid
		expect(rows[1].block).toBe(101);
		expect(rows[1].builder).toBe('rsync');
	});

	test('unknown format rejects with TypeError', async () => {
		await expect(getBuilderBidsExport({ from_block: 100, to_block: 101, format: 'xml', _shadowPath: shadowPath }))
			.rejects.toThrow(/csv\|jsonl/);
	});

	test('window filter is used when no block range is given', async () => {
		const now = Date.now();
		const recent = join(tmpRoot, 'recent.jsonl');
		writeFileSync(recent, [
			JSON.stringify({ block: 900, ts_ms: now - 60_000, miner: '0xa', extra_data: 'beaverbuild.org', actual_total_wei: '10000000000000000', shadow_bid_eth: 0.01 }),
			JSON.stringify({ block: 901, ts_ms: now - 1000 * 60 * 60 * 24 * 10, miner: '0xb', extra_data: 'rsync-builder', actual_total_wei: '20000000000000000', shadow_bid_eth: 0.02 })
		].join('\n') + '\n', 'utf8');
		const { meta } = await getBuilderBidsExport({ window_ms: 60 * 60 * 1000, _shadowPath: recent });
		expect(meta.filter).toBe('window');
		expect(meta.row_count).toBe(1); // only the 60s-old row falls in a 1h window
	});

	test('absent shadow file → header-only CSV, zero rows', async () => {
		const { body, meta } = await getBuilderBidsExport({ from_block: 1, to_block: 2, _shadowPath: '/no/such/file.jsonl' });
		expect(body).toBe(HEADER + '\n');
		expect(meta.row_count).toBe(0);
	});

	test('absent shadow file with jsonl → empty body, zero rows', async () => {
		const { body, meta } = await getBuilderBidsExport({ from_block: 1, to_block: 2, format: 'jsonl', _shadowPath: '/no/such/file.jsonl' });
		expect(body).toBe('');
		expect(meta.row_count).toBe(0);
	});

	test('validation: missing/invalid block range rejects with TypeError', async () => {
		await expect(getBuilderBidsExport({ from_block: 100, _shadowPath: shadowPath })).rejects.toThrow(/to_block is required/);
		await expect(getBuilderBidsExport({ from_block: 100, to_block: 50, _shadowPath: shadowPath })).rejects.toThrow(/>=/);
		await expect(getBuilderBidsExport({ from_block: 0, to_block: 200_000, _shadowPath: shadowPath })).rejects.toThrow(/span too large/);
	});
});
