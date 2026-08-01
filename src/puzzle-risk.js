// Puzzle / bounty contract risk — read-side engine.
//
// Companion to counter-mev.js: where that feed productises approval-drainers,
// this one productises the lesson from the TeikhosBounty rabbit hole — that
// "funded bounty" contracts split into ones that CANNOT pay the solver at all
// (funds locked) and ones that DO pay the solver but get the winning tx
// front-run out of the public mempool.
//
// The producer (`scripts/puzzle-risk-scan.js` in the bot repo) does the actual
// classification (bytecode value-exit scan + verified-source payout analysis)
// and writes a snapshot of already-classified records. This module is the pure,
// read-side engine the REST/MCP surface consumes: it aggregates the records and
// shapes the free-vs-paid views. The single I/O seam is readPuzzleRiskSnapshot.

import { readJsonCached, fileMtimeMs } from './db.js';
import { assessFreshness } from './counter-mev.js';

// Classification vocabulary — must match src/puzzle-risk.js in the bot repo.
export const PUZZLE_CLASS = Object.freeze({
	UNFUNDED: 'unfunded',
	LOCKED_NO_PAYOUT: 'locked_no_payout',
	FRONTRUN_BAIT: 'frontrun_bait',
	OWNER_ONLY_PAYOUT: 'owner_only_payout',
	CLAIMABLE: 'claimable',
	INDETERMINATE: 'indeterminate'
});

// This feed changes slowly (balances + classifications are stable), and the
// producer runs less often than the counter-MEV scan, so the staleness window
// is generous. Three missed hourly runs ⇒ stale. Tunable via the env at the
// route layer if needed.
export const PUZZLE_RISK_STALE_AFTER_S = 6 * 60 * 60;

const FREE_TEASER = 5;
const DETAIL_MAX_LIMIT = 1000;

const ADDR_RE = /^0x[0-9a-f]{40}$/u;

function toNum(v) {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
}

// Sort: funded first, then by ETH at stake desc — the entries a solver most
// needs to see (real money, real decision) float to the top.
function byStakeDesc(a, b) {
	if (Boolean(b.funded) !== Boolean(a.funded)) return b.funded ? 1 : -1;
	return toNum(b.balance_eth) - toNum(a.balance_eth);
}

/**
 * Normalise a raw producer snapshot into a stable, sorted shape. Pure.
 * Missing/oddly-shaped fields default safely so a partial snapshot never throws.
 */
export function normalisePuzzleSnapshot(raw = {}) {
	const entries = (Array.isArray(raw.entries) ? raw.entries : [])
		.filter((e) => e && typeof e === 'object')
		.map((e) => ({
			address: String(e.address ?? '').toLowerCase() || null,
			label: e.label ?? null,
			contract_name: e.contract_name ?? null,
			source_url: e.source_url ?? null,
			funded: Boolean(e.funded),
			balance_wei: String(e.balance_wei ?? '0'),
			balance_eth: toNum(e.balance_eth),
			classification: e.classification ?? PUZZLE_CLASS.INDETERMINATE,
			has_payout_path: e.has_payout_path ?? null,
			pays_solver: Boolean(e.pays_solver),
			frontrun_exposed: Boolean(e.frontrun_exposed),
			source_analysed: Boolean(e.source_analysed),
			payout_kinds: Array.isArray(e.payout_kinds) ? e.payout_kinds : [],
			bytecode: e.bytecode ?? null,
			risk_factors: Array.isArray(e.risk_factors) ? e.risk_factors : [],
			notes: Array.isArray(e.notes) ? e.notes : []
		}))
		.sort(byStakeDesc);

	return {
		generated_at_ms: Number(raw.generated_at_ms) || null,
		chain: raw.chain ?? 'ethereum',
		head_block: Number(raw.head_block) || null,
		entries
	};
}

function emptyClassCounts() {
	const out = {};
	for (const c of Object.values(PUZZLE_CLASS)) out[c] = 0;
	return out;
}

// Aggregate counts + ETH-at-stake rollups from normalised entries. Pure.
export function aggregatePuzzleEntries(entries = []) {
	const by_class = emptyClassCounts();
	let funded = 0;
	let eth_locked_no_payout = 0;
	let eth_at_frontrun_risk = 0;
	let eth_claimable = 0;
	for (const e of entries) {
		by_class[e.classification] = (by_class[e.classification] ?? 0) + 1;
		if (e.funded) {
			funded++;
			if (e.classification === PUZZLE_CLASS.LOCKED_NO_PAYOUT) eth_locked_no_payout += toNum(e.balance_eth);
			else if (e.classification === PUZZLE_CLASS.FRONTRUN_BAIT) eth_at_frontrun_risk += toNum(e.balance_eth);
			else if (e.classification === PUZZLE_CLASS.CLAIMABLE) eth_claimable += toNum(e.balance_eth);
		}
	}
	return {
		watched: entries.length,
		funded,
		by_class,
		eth_locked_no_payout: Number(eth_locked_no_payout.toFixed(6)),
		eth_at_frontrun_risk: Number(eth_at_frontrun_risk.toFixed(6)),
		eth_claimable: Number(eth_claimable.toFixed(6))
	};
}

// Free teaser: enough to prove the feed is real + actionable (the class verdict
// and the money at stake), without the full annotated set + per-entry evidence.
function entryTeaser(e) {
	return {
		address: e.address,
		label: e.label,
		classification: e.classification,
		balance_eth: e.balance_eth,
		frontrun_exposed: e.frontrun_exposed
	};
}

/**
 * Free summary view: counts by class, ETH-at-stake rollups, freshness and a
 * small teaser. Safe to serve unauthenticated. Pure.
 */
export function summarisePuzzleSnapshot(raw = {}, { asOfMs = Date.now(), teaser = FREE_TEASER } = {}) {
	const snap = normalisePuzzleSnapshot(raw);
	const totals = aggregatePuzzleEntries(snap.entries);
	return {
		as_of_ms: asOfMs,
		generated_at_ms: snap.generated_at_ms,
		freshness: assessFreshness(snap.generated_at_ms, asOfMs, { staleAfterS: PUZZLE_RISK_STALE_AFTER_S }),
		chain: snap.chain,
		head_block: snap.head_block,
		totals,
		top: snap.entries.slice(0, teaser).map(entryTeaser),
		note: 'Free tier: per-class counts, ETH-at-stake rollups and a small teaser. The full annotated watchlist — every contract with its payout-path evidence, front-run verdict and claim guidance — is the x402 premium feed at GET /v1/premium/puzzle-risk.',
		premium_endpoint: '/v1/premium/puzzle-risk'
	};
}

function clampLimit(raw) {
	if (raw === undefined || raw === null || raw === '') return DETAIL_MAX_LIMIT;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 1) throw new TypeError(`limit: ${raw} must be a positive number`);
	return Math.min(Math.floor(n), DETAIL_MAX_LIMIT);
}

const VALID_CLASS_FILTERS = Object.freeze(['all', ...Object.values(PUZZLE_CLASS)]);

/**
 * Premium detail view: the full, annotated entry set with optional filters.
 *   classification  one of VALID_CLASS_FILTERS (default 'all')
 *   funded_only     '1'/'true' to drop unfunded entries
 *   limit           row cap (default/max 1000)
 * Pure.
 */
export function detailPuzzleSnapshot(raw = {}, params = {}) {
	const cls = params.classification ?? 'all';
	if (!VALID_CLASS_FILTERS.includes(cls)) {
		throw new TypeError(`classification: ${cls} must be one of ${VALID_CLASS_FILTERS.join(', ')}`);
	}
	const fundedOnly = params.funded_only === '1' || params.funded_only === 'true' || params.funded_only === true;
	const limit = clampLimit(params.limit);
	const snap = normalisePuzzleSnapshot(raw);
	const asOf = Date.now();

	let entries = snap.entries;
	if (cls !== 'all') entries = entries.filter((e) => e.classification === cls);
	if (fundedOnly) entries = entries.filter((e) => e.funded);
	entries = entries.slice(0, limit);

	return {
		as_of_ms: asOf,
		generated_at_ms: snap.generated_at_ms,
		freshness: assessFreshness(snap.generated_at_ms, asOf, { staleAfterS: PUZZLE_RISK_STALE_AFTER_S }),
		chain: snap.chain,
		head_block: snap.head_block,
		filters: { classification: cls, funded_only: fundedOnly, limit },
		totals: aggregatePuzzleEntries(snap.entries),
		entries,
		methodology: {
			classes: Object.values(PUZZLE_CLASS),
			note: 'Per contract: funded? has any value-exit path (else funds locked)? pays msg.sender/tx.origin on calldata (front-run exposed → submit privately)? Verified-source analysis is authoritative; bytecode opcode scan is the fallback. Heuristic — verify on-chain before acting.'
		}
	};
}

/**
 * Single-address lookup against the watchlist. Pure.
 * Returns the entry's verdict, or { watched: false } if not in the set.
 */
export function lookupPuzzleAddress(raw = {}, address) {
	const addr = String(address ?? '').toLowerCase();
	if (!ADDR_RE.test(addr)) {
		throw new TypeError(`address: ${address} must be a 0x-prefixed 20-byte hex string`);
	}
	const snap = normalisePuzzleSnapshot(raw);
	const entry = snap.entries.find((e) => e.address === addr) ?? null;
	return {
		address: addr,
		watched: Boolean(entry),
		generated_at_ms: snap.generated_at_ms,
		freshness: assessFreshness(snap.generated_at_ms, Date.now(), { staleAfterS: PUZZLE_RISK_STALE_AFTER_S }),
		entry
	};
}

const EMPTY_NOTE = 'No puzzle-risk snapshot present. Run scripts/puzzle-risk-scan.js (bot repo) to produce one.';

/**
 * Read the raw snapshot JSON the producer writes, with stat-based caching.
 * The one I/O seam. Returns { present, snapshot, source_freshness_s, reason }.
 * Never throws on a missing/corrupt file — callers degrade to an empty feed.
 */
export function readPuzzleRiskSnapshot(path, { _readJsonCached = readJsonCached, _fileMtimeMs = fileMtimeMs, nowMs = Date.now() } = {}) {
	if (!path) return { present: false, snapshot: null, source_freshness_s: null, reason: 'no snapshot path configured' };
	let raw = null;
	try {
		raw = _readJsonCached(path);
	} catch (err) {
		return { present: false, snapshot: null, source_freshness_s: null, reason: `snapshot read failed: ${err?.message ?? String(err)}` };
	}
	if (!raw) return { present: false, snapshot: null, source_freshness_s: null, reason: EMPTY_NOTE };
	const mtime = _fileMtimeMs(path);
	return {
		present: true,
		snapshot: raw,
		source_freshness_s: mtime ? Math.round((nowMs - mtime) / 1000) : null
	};
}
