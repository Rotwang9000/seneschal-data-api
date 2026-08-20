// Tests for the Ethereum fee facts — /v1/q/base-fee (penny fact) and
// /v1/premium/fee-history.csv (paid export). Everything runs against a
// mocked fetch so no live RPC is touched; the mock mirrors the real
// eth_feeHistory response shape (n+1 base fees for n blocks, blob
// arrays optional).

import { describe, test, expect } from '@jest/globals';

import {
	FEE_HISTORY_MAX_BLOCKS,
	FEE_HISTORY_DEFAULT_BLOCKS,
	FEE_HISTORY_CSV_COLUMNS,
	requireBlockCount,
	requireNewestBlock,
	requireFeeFormat,
	rpcFeeHistory,
	parseFeeHistory,
	qBaseFee,
	getFeeHistoryExport
} from '../src/queries-fees.js';

// ── helpers ──────────────────────────────────────────────────────

// Canned eth_feeHistory result: 3 blocks from 0x100 (256), with blob
// data. baseFeePerGas carries 4 entries — the last is the NEXT block's
// consensus projection.
function cannedResult({ withBlobs = true } = {}) {
	const result = {
		oldestBlock: '0x100',
		baseFeePerGas: ['0x3b9aca00', '0x3f5476a0', '0x39387000', '0x3a000000'], // 1 / 1.062 / 0.96 / 0.973 gwei
		gasUsedRatio: [0.5, 0.9241, 0.1102]
	};
	if (withBlobs) {
		result.baseFeePerBlobGas = ['0x1', '0x1', '0x2', '0x3'];
		result.blobGasUsedRatio = [0.25, 0.5, 1];
	}
	return result;
}

function mockFetch(result, { status = 200, error = null } = {}) {
	const calls = [];
	const fn = async (url, opts) => {
		calls.push({ url, body: JSON.parse(opts.body) });
		return {
			ok: status === 200,
			status,
			json: async () => (error ? { error } : { result })
		};
	};
	fn.calls = calls;
	return fn;
}

// ── validators ───────────────────────────────────────────────────

describe('fee validators', () => {
	test('blocks: default, bounds, rejects junk', () => {
		expect(requireBlockCount(undefined)).toBe(FEE_HISTORY_DEFAULT_BLOCKS);
		expect(requireBlockCount('')).toBe(FEE_HISTORY_DEFAULT_BLOCKS);
		expect(requireBlockCount('12')).toBe(12);
		expect(requireBlockCount(FEE_HISTORY_MAX_BLOCKS)).toBe(FEE_HISTORY_MAX_BLOCKS);
		expect(() => requireBlockCount(0)).toThrow(TypeError);
		expect(() => requireBlockCount(FEE_HISTORY_MAX_BLOCKS + 1)).toThrow(TypeError);
		expect(() => requireBlockCount(1.5)).toThrow(TypeError);
		expect(() => requireBlockCount('abc')).toThrow(TypeError);
	});

	test('newest: latest default, integer accepted (decimal or hex), junk rejected', () => {
		expect(requireNewestBlock(undefined)).toBe('latest');
		expect(requireNewestBlock('latest')).toBe('latest');
		expect(requireNewestBlock('23012001')).toBe(23012001);
		expect(requireNewestBlock('0x10')).toBe(16); // Number() parses hex — fine
		expect(() => requireNewestBlock(-1)).toThrow(TypeError);
		expect(() => requireNewestBlock('soon')).toThrow(TypeError);
	});

	test('format: csv default, jsonl accepted, junk rejected', () => {
		expect(requireFeeFormat(undefined)).toBe('csv');
		expect(requireFeeFormat('JSONL')).toBe('jsonl');
		expect(() => requireFeeFormat('xml')).toThrow(TypeError);
	});
});

// ── RPC call shape ───────────────────────────────────────────────

describe('rpcFeeHistory', () => {
	test('sends a correct eth_feeHistory request and returns the result', async () => {
		const _fetch = mockFetch(cannedResult());
		const result = await rpcFeeHistory({ rpcUrl: 'http://rpc', blockCount: 3, newestBlock: 'latest', _fetch });
		expect(result.oldestBlock).toBe('0x100');
		expect(_fetch.calls).toHaveLength(1);
		const { body } = _fetch.calls[0];
		expect(body.method).toBe('eth_feeHistory');
		expect(body.params).toEqual(['0x3', 'latest', []]);
	});

	test('numeric newest block is hex-encoded', async () => {
		const _fetch = mockFetch(cannedResult());
		await rpcFeeHistory({ rpcUrl: 'http://rpc', blockCount: 1, newestBlock: 256, _fetch });
		expect(_fetch.calls[0].body.params[1]).toBe('0x100');
	});

	test('throws on missing rpcUrl, HTTP error, JSON-RPC error, malformed result', async () => {
		await expect(rpcFeeHistory({ blockCount: 1 })).rejects.toThrow(/eth_rpc_not_configured/);
		await expect(rpcFeeHistory({ rpcUrl: 'http://rpc', blockCount: 1, _fetch: mockFetch(null, { status: 503 }) }))
			.rejects.toThrow(/HTTP 503/);
		await expect(rpcFeeHistory({ rpcUrl: 'http://rpc', blockCount: 1, _fetch: mockFetch(null, { error: { message: 'rate limited' } }) }))
			.rejects.toThrow(/rate limited/);
		await expect(rpcFeeHistory({ rpcUrl: 'http://rpc', blockCount: 1, _fetch: mockFetch({ nope: true }) }))
			.rejects.toThrow(/malformed/);
	});
});

// ── parsing ──────────────────────────────────────────────────────

describe('parseFeeHistory', () => {
	test('maps rows with block numbers, wei strings, gwei numbers and ratios', () => {
		const { rows, next } = parseFeeHistory(cannedResult());
		expect(rows).toHaveLength(3);
		expect(rows[0]).toEqual({
			block: 256,
			base_fee_wei: '1000000000',
			base_fee_gwei: 1,
			gas_used_ratio: 0.5,
			blob_base_fee_wei: '1',
			blob_base_fee_gwei: 1e-9,
			blob_gas_used_ratio: 0.25
		});
		expect(rows[2].block).toBe(258);
		// The 4th baseFee entry is the consensus projection for block 259.
		expect(next.block).toBe(259);
		expect(next.base_fee_wei).toBe('973078528');
		expect(next.blob_base_fee_wei).toBe('3');
	});

	test('blob-less RPC yields null blob fields, same shape', () => {
		const { rows, next } = parseFeeHistory(cannedResult({ withBlobs: false }));
		expect(rows[0].blob_base_fee_wei).toBeNull();
		expect(rows[0].blob_base_fee_gwei).toBeNull();
		expect(rows[0].blob_gas_used_ratio).toBeNull();
		expect(next.blob_base_fee_wei).toBeNull();
	});

	test('derives row count from gasUsedRatio when the node returns fewer blocks', () => {
		const short = {
			oldestBlock: '0x0',
			baseFeePerGas: ['0x1', '0x2'],
			gasUsedRatio: [0.4]
		};
		const { rows, next } = parseFeeHistory(short);
		expect(rows).toHaveLength(1);
		expect(rows[0].block).toBe(0);
		expect(next.block).toBe(1);
	});

	test('throws on a result without oldestBlock', () => {
		expect(() => parseFeeHistory({ baseFeePerGas: [], gasUsedRatio: [] })).toThrow(/oldestBlock/);
	});
});

// ── penny fact ───────────────────────────────────────────────────

describe('qBaseFee', () => {
	test('returns the latest block plus the next-block projection', async () => {
		const _fetch = mockFetch(cannedResult());
		const fact = await qBaseFee({}, { rpcUrl: 'http://rpc', nowMs: 1000, _cache: new Map(), _fetch });
		expect(fact.as_of_ms).toBe(1000);
		expect(fact.block).toBe(258);
		expect(fact.source).toBe('eth_feeHistory');
		expect(fact.base_fee_wei).toBe('960000000');
		expect(fact.base_fee_gwei).toBeCloseTo(0.96, 6);
		expect(fact.next_block).toBe(259);
		expect(fact.next_base_fee_gwei).toBeCloseTo(0.973078528, 6);
		expect(fact.blob_base_fee_wei).toBe('2');
		expect(fact.cache_hit).toBe(false);
		expect(fact.history_endpoint).toBe('/v1/premium/fee-history.csv');
		// The fact asks for exactly one block.
		expect(_fetch.calls[0].body.params[0]).toBe('0x1');
	});

	test('blob-less RPC still returns typed as_of_ms, block, source', async () => {
		const _fetch = mockFetch(cannedResult({ withBlobs: false }));
		const fact = await qBaseFee({}, { rpcUrl: 'http://rpc', nowMs: 1000, _cache: new Map(), _fetch });
		expect(fact.as_of_ms).toBe(1000);
		expect(Number.isInteger(fact.as_of_ms)).toBe(true);
		expect(fact.block).toBe(258);
		expect(Number.isInteger(fact.block)).toBe(true);
		expect(fact.source).toBe('eth_feeHistory');
		expect(typeof fact.source).toBe('string');
		expect(fact.blob_base_fee_wei).toBeNull();
		expect(fact.blob_base_fee_gwei).toBeNull();
		expect(fact.blob_gas_used_ratio).toBeNull();
		expect(fact.next_blob_base_fee_wei).toBeNull();
		expect(fact.next_blob_base_fee_gwei).toBeNull();
	});

	test('serves from cache inside the TTL, refetches after it', async () => {
		const _fetch = mockFetch(cannedResult());
		const _cache = new Map();
		const first = await qBaseFee({}, { rpcUrl: 'http://rpc', nowMs: 1000, cacheTtlMs: 6000, _cache, _fetch });
		const second = await qBaseFee({}, { rpcUrl: 'http://rpc', nowMs: 2000, cacheTtlMs: 6000, _cache, _fetch });
		expect(first.cache_hit).toBe(false);
		expect(second.cache_hit).toBe(true);
		expect(second.block).toBe(first.block);
		expect(_fetch.calls).toHaveLength(1);
		const third = await qBaseFee({}, { rpcUrl: 'http://rpc', nowMs: 8000, cacheTtlMs: 6000, _cache, _fetch });
		expect(third.cache_hit).toBe(false);
		expect(_fetch.calls).toHaveLength(2);
	});

	test('propagates upstream failures', async () => {
		await expect(qBaseFee({}, { rpcUrl: 'http://rpc', _cache: new Map(), _fetch: mockFetch(null, { status: 500 }) }))
			.rejects.toThrow(/HTTP 500/);
	});
});

// ── paid export ──────────────────────────────────────────────────

describe('getFeeHistoryExport', () => {
	test('CSV: header + one row per block, meta counts and projection', async () => {
		const _fetch = mockFetch(cannedResult());
		const { body, meta } = await getFeeHistoryExport({ blocks: '3' }, { rpcUrl: 'http://rpc', nowMs: 5, _fetch });
		const lines = body.trimEnd().split('\n');
		expect(lines[0]).toBe(FEE_HISTORY_CSV_COLUMNS.join(','));
		expect(lines).toHaveLength(4);
		expect(lines[1]).toBe('256,1000000000,1,0.5,1,1e-9,0.25');
		expect(meta).toMatchObject({
			format: 'csv',
			row_count: 3,
			oldest_block: 256,
			newest_block: 258,
			next_block: 259,
			has_blob_data: true
		});
		expect(meta.next_base_fee_wei).toBe('973078528');
	});

	test('JSONL: one parseable object per line', async () => {
		const _fetch = mockFetch(cannedResult());
		const { body, meta } = await getFeeHistoryExport({ blocks: 3, format: 'jsonl' }, { rpcUrl: 'http://rpc', _fetch });
		const rows = body.trimEnd().split('\n').map((l) => JSON.parse(l));
		expect(rows).toHaveLength(3);
		expect(rows[1]).toMatchObject({ block: 257, base_fee_wei: '1062500000', gas_used_ratio: 0.9241 });
		expect(meta.format).toBe('jsonl');
	});

	test('defaults request FEE_HISTORY_DEFAULT_BLOCKS from latest', async () => {
		const _fetch = mockFetch(cannedResult());
		await getFeeHistoryExport({}, { rpcUrl: 'http://rpc', _fetch });
		expect(_fetch.calls[0].body.params).toEqual(['0x' + FEE_HISTORY_DEFAULT_BLOCKS.toString(16), 'latest', []]);
	});

	test('validation errors are TypeErrors (→ HTTP 400), upstream failures are not', async () => {
		await expect(getFeeHistoryExport({ blocks: 'lots' }, { rpcUrl: 'http://rpc', _fetch: mockFetch(cannedResult()) }))
			.rejects.toThrow(TypeError);
		await expect(getFeeHistoryExport({}, { rpcUrl: 'http://rpc', _fetch: mockFetch(null, { status: 429 }) }))
			.rejects.toThrow(/HTTP 429/);
	});

	test('blob-less node → empty blob cells in CSV, has_blob_data false', async () => {
		const _fetch = mockFetch(cannedResult({ withBlobs: false }));
		const { body, meta } = await getFeeHistoryExport({ blocks: 3 }, { rpcUrl: 'http://rpc', _fetch });
		const lines = body.trimEnd().split('\n');
		expect(lines[1]).toBe('256,1000000000,1,0.5,,,');
		expect(meta.has_blob_data).toBe(false);
	});
});
