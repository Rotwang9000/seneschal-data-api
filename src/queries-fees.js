// Ethereum fee facts — the answer to the top-boosted request on the
// data-requests board ("Per-block base-fee + blob-fee feed").
//
// Two products, one upstream call:
//   GET /v1/q/base-fee               — penny fact: current + next-block
//                                      base fee and blob base fee.
//   GET /v1/premium/fee-history.csv  — up to 1024 blocks of per-block
//                                      base fee / blob base fee / gas
//                                      used ratio, as CSV or JSON lines.
//
// Everything rides a single `eth_feeHistory` JSON-RPC call (one call
// returns up to 1024 blocks including the protocol's own next-block
// projection), so serving cost is one upstream request per export and
// one per cache window for the fact. No state, no DB.

import { csvCell } from './queries-premium.js';

export const FEE_HISTORY_MAX_BLOCKS = 1024; // eth_feeHistory hard cap per call
export const FEE_HISTORY_DEFAULT_BLOCKS = 300; // ~1 hour of mainnet blocks
export const BASE_FEE_CACHE_TTL_MS = 6_000; // half a slot — fresh enough for a fee fact
export const FEE_RPC_TIMEOUT_MS = 4_000;
const WEI_PER_GWEI = 1e9;
const SUPPORTED_FORMATS = Object.freeze(['csv', 'jsonl']);

export const FEE_HISTORY_CSV_COLUMNS = Object.freeze([
	'block',
	'base_fee_wei',
	'base_fee_gwei',
	'gas_used_ratio',
	'blob_base_fee_wei',
	'blob_base_fee_gwei',
	'blob_gas_used_ratio'
]);

// ── validators ───────────────────────────────────────────────────

export function requireBlockCount(value) {
	if (value === undefined || value === null || value === '') return FEE_HISTORY_DEFAULT_BLOCKS;
	const n = Number(value);
	if (!Number.isInteger(n) || n < 1 || n > FEE_HISTORY_MAX_BLOCKS) {
		throw new TypeError(`blocks: '${value}' must be an integer 1..${FEE_HISTORY_MAX_BLOCKS}`);
	}
	return n;
}

export function requireNewestBlock(value) {
	if (value === undefined || value === null || value === '' || value === 'latest') return 'latest';
	const n = Number(value);
	if (!Number.isInteger(n) || n < 0) {
		throw new TypeError(`newest: '${value}' must be 'latest' or a non-negative block number`);
	}
	return n;
}

export function requireFeeFormat(value) {
	const v = (value ?? 'csv').toString().toLowerCase();
	if (!SUPPORTED_FORMATS.includes(v)) {
		throw new TypeError(`format: '${value}' must be one of ${SUPPORTED_FORMATS.join('|')}`);
	}
	return v;
}

// ── RPC + parsing ────────────────────────────────────────────────

function hexToBigInt(value) {
	if (value === undefined || value === null) return null;
	try { return BigInt(value); } catch { return null; }
}

function weiToGwei(wei) {
	if (wei === null) return null;
	return Number((Number(wei) / WEI_PER_GWEI).toFixed(9));
}

function ratioOrNull(value) {
	return typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(6)) : null;
}

/**
 * One eth_feeHistory call. `newestBlock` is 'latest' or an integer;
 * reward percentiles are deliberately empty (we sell fees, not tips).
 * Throws on transport, HTTP, JSON-RPC or shape errors — callers map
 * that to a 502-style response.
 */
export async function rpcFeeHistory({ rpcUrl, blockCount, newestBlock = 'latest', timeoutMs = FEE_RPC_TIMEOUT_MS, _fetch = fetch } = {}) {
	if (!rpcUrl) throw new Error('eth_rpc_not_configured');
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await _fetch(rpcUrl, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'eth_feeHistory',
				params: [
					'0x' + blockCount.toString(16),
					newestBlock === 'latest' ? 'latest' : '0x' + newestBlock.toString(16),
					[]
				]
			}),
			signal: controller.signal
		});
		if (!res.ok) throw new Error(`eth_feeHistory: upstream HTTP ${res.status}`);
		const json = await res.json();
		if (json.error) throw new Error(`eth_feeHistory: ${json.error.message ?? JSON.stringify(json.error)}`);
		if (!json.result || !Array.isArray(json.result.baseFeePerGas)) {
			throw new Error('eth_feeHistory: malformed result');
		}
		return json.result;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Normalise an eth_feeHistory result into per-block rows plus the
 * protocol's next-block projection (the arrays carry n+1 base fees for
 * n blocks — the extra entry IS the next block's fee, computed by
 * consensus rules, not a guess).
 *
 * Blob fields are null when the RPC predates Dencun or omits them —
 * the shape stays identical so CSV columns never shift.
 */
export function parseFeeHistory(result) {
	const oldest = hexToBigInt(result.oldestBlock);
	if (oldest === null) throw new Error('eth_feeHistory: missing oldestBlock');
	const baseFees = result.baseFeePerGas.map(hexToBigInt);
	const ratios = Array.isArray(result.gasUsedRatio) ? result.gasUsedRatio : [];
	const blobFees = Array.isArray(result.baseFeePerBlobGas) ? result.baseFeePerBlobGas.map(hexToBigInt) : null;
	const blobRatios = Array.isArray(result.blobGasUsedRatio) ? result.blobGasUsedRatio : null;

	// Blocks actually covered: the ratio array is authoritative (near
	// genesis or on a lagging node the RPC may return fewer than asked).
	const n = Math.min(ratios.length, Math.max(baseFees.length - 1, 0));
	const rows = [];
	for (let i = 0; i < n; i++) {
		const wei = baseFees[i];
		const blobWei = blobFees ? (blobFees[i] ?? null) : null;
		rows.push({
			block: Number(oldest + BigInt(i)),
			base_fee_wei: wei === null ? null : wei.toString(),
			base_fee_gwei: weiToGwei(wei),
			gas_used_ratio: ratioOrNull(ratios[i]),
			blob_base_fee_wei: blobWei === null ? null : blobWei.toString(),
			blob_base_fee_gwei: weiToGwei(blobWei),
			blob_gas_used_ratio: blobRatios ? ratioOrNull(blobRatios[i]) : null
		});
	}

	const nextWei = baseFees.length > n ? baseFees[n] : null;
	const nextBlobWei = blobFees && blobFees.length > n ? blobFees[n] : null;
	const next = {
		block: Number(oldest + BigInt(n)),
		base_fee_wei: nextWei === null ? null : nextWei.toString(),
		base_fee_gwei: weiToGwei(nextWei),
		blob_base_fee_wei: nextBlobWei === null ? null : nextBlobWei.toString(),
		blob_base_fee_gwei: weiToGwei(nextBlobWei)
	};
	return { rows, next };
}

// ── penny fact: /v1/q/base-fee ───────────────────────────────────

// Module-private fact cache, keyed by RPC URL. Injectable for tests.
const factCache = new Map();

/**
 * Single-fact: what does mainnet gas cost RIGHT NOW? Returns the
 * latest block's base fee + blob base fee and the consensus-computed
 * next-block projection. Cached briefly so an agent polling in a
 * tight loop cannot hammer the upstream RPC.
 */
export async function qBaseFee(params = {}, {
	rpcUrl,
	timeoutMs = FEE_RPC_TIMEOUT_MS,
	nowMs = Date.now(),
	cacheTtlMs = BASE_FEE_CACHE_TTL_MS,
	_fetch = fetch,
	_cache = factCache
} = {}) {
	const cached = _cache.get(rpcUrl);
	if (cached && (nowMs - cached.at) < cacheTtlMs) {
		return { ...cached.fact, cache_hit: true };
	}
	const result = await rpcFeeHistory({ rpcUrl, blockCount: 1, newestBlock: 'latest', timeoutMs, _fetch });
	const { rows, next } = parseFeeHistory(result);
	const latest = rows[rows.length - 1] ?? null;
	if (!latest) throw new Error('eth_feeHistory: empty result');
	const fact = {
		as_of_ms: nowMs,
		block: latest.block,
		base_fee_wei: latest.base_fee_wei,
		base_fee_gwei: latest.base_fee_gwei,
		gas_used_ratio: latest.gas_used_ratio,
		blob_base_fee_wei: latest.blob_base_fee_wei,
		blob_base_fee_gwei: latest.blob_base_fee_gwei,
		blob_gas_used_ratio: latest.blob_gas_used_ratio,
		next_block: next.block,
		next_base_fee_wei: next.base_fee_wei,
		next_base_fee_gwei: next.base_fee_gwei,
		next_blob_base_fee_wei: next.blob_base_fee_wei,
		next_blob_base_fee_gwei: next.blob_base_fee_gwei,
		source: 'eth_feeHistory',
		cache_hit: false,
		history_endpoint: '/v1/premium/fee-history.csv'
	};
	_cache.set(rpcUrl, { at: nowMs, fact });
	return fact;
}

// ── paid export: /v1/premium/fee-history.csv ─────────────────────

function buildFeeCsv(rows) {
	const lines = [FEE_HISTORY_CSV_COLUMNS.join(',')];
	for (const r of rows) {
		lines.push(FEE_HISTORY_CSV_COLUMNS.map((c) => csvCell(r[c])).join(','));
	}
	return lines.join('\n') + '\n';
}

function buildFeeJsonl(rows) {
	return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

/**
 * Export up to FEE_HISTORY_MAX_BLOCKS of per-block fee history in one
 * response. `?blocks=` (default 300), `?newest=` ('latest' or a block
 * number — page backwards by passing `oldest_block - 1` of the previous
 * page), `?format=csv|jsonl`.
 *
 * Returns `{ body, meta }` so the route can stamp headers and tests can
 * assert counts without parsing the body.
 */
export async function getFeeHistoryExport(params = {}, {
	rpcUrl,
	timeoutMs = FEE_RPC_TIMEOUT_MS,
	nowMs = Date.now(),
	_fetch = fetch
} = {}) {
	const blocks = requireBlockCount(params.blocks);
	const newest = requireNewestBlock(params.newest);
	const format = requireFeeFormat(params.format);

	const result = await rpcFeeHistory({ rpcUrl, blockCount: blocks, newestBlock: newest, timeoutMs, _fetch });
	const { rows, next } = parseFeeHistory(result);

	const meta = {
		as_of_ms: nowMs,
		format,
		row_count: rows.length,
		oldest_block: rows.length ? rows[0].block : null,
		newest_block: rows.length ? rows[rows.length - 1].block : null,
		next_block: next.block,
		next_base_fee_wei: next.base_fee_wei,
		next_base_fee_gwei: next.base_fee_gwei,
		has_blob_data: rows.some((r) => r.blob_base_fee_wei !== null)
	};
	const body = format === 'csv' ? buildFeeCsv(rows) : buildFeeJsonl(rows);
	return { body, meta };
}
