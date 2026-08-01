// Counter-MEV / approval-risk intelligence.
//
// Productises what the bot's own scanners already see on mainnet into a
// sellable feed: which automated bots are bleeding gas, which tokens are
// honeypots dressed up as profitable bait (fake fWETH/fUSDC wrappers,
// Salmonella-style fee-on-transfer traps), and which spender contracts are
// harvesting ERC-20 approvals to `transferFrom`-drain them later — the exact
// pattern that drained JaredFromSubway's bot for $7.5M (ERC-20 approvals,
// not a controller-gate bypass).
//
// The producer (`scripts/counter-mev-scan.js` in the bot repo) writes a raw
// JSON snapshot of on-chain *signals* (flags + counts, no scores). This module
// is the pure, read-side engine the REST/MCP surface consumes: it assigns the
// risk scores at read time from those signals (one tested scoring path, so the
// free summary and the paid detail can never disagree), aggregates them for the
// dashboard, and shapes the free-vs-paid views.
//
// Everything here is a pure function of its inputs except `readCounterMevSnapshot`,
// which is the single I/O seam (kept thin + injectable so the scoring/aggregation
// stays trivially unit-testable with literal snapshot objects).

import { readJsonCached, fileMtimeMs } from './db.js';

// ── Flag vocabulary ────────────────────────────────────────────────
// Shared, frozen vocabulary so the producer, this engine and the docs
// describe the same signals. The producer emits these strings; the
// scorers below weight them. Unknown flags are ignored (forward-compatible
// with a newer producer) but still surfaced verbatim in the detail view.

export const TOKEN_FLAGS = Object.freeze({
	FEE_ON_TRANSFER: 'fee_on_transfer',           // recipient receives less than the stated amount
	EVENT_BALANCE_MISMATCH: 'event_balance_mismatch', // Transfer event amount != real balance delta (Salmonella tell)
	LOOKALIKE_SYMBOL: 'lookalike_symbol',         // symbol mimics a bluechip (fWETH, USDС with Cyrillic C, …)
	COINBASE_DEPENDENT: 'coinbase_dependent',     // transfer behaviour changes with block.coinbase (sim evasion)
	SELL_REVERTS: 'sell_reverts',                 // buy simulates fine, sell reverts (classic honeypot)
	UNVERIFIED_SOURCE: 'unverified_source',       // no verified source on the explorer
	BLACKLIST_GATE: 'blacklist_gate',             // transfer gated by an owner-controlled allow/deny list
	DEPLOYER_HOLDS_SUPPLY: 'deployer_holds_supply' // deployer holds ~all supply (rug setup)
});

export const SPENDER_FLAGS = Object.freeze({
	MASS_APPROVALS: 'mass_approvals',             // named as spender across many distinct owners
	TRANSFERFROM_SWEEPS: 'transferfrom_sweeps',   // observed pulling funds via transferFrom
	DRAINS_BLUECHIPS: 'drains_bluechips',         // sweeps WETH/USDC/USDT/DAI/WBTC
	UNVERIFIED_SOURCE: 'unverified_source',       // no verified source on the explorer
	NEWLY_DEPLOYED: 'newly_deployed',             // contract deployed very recently
	EOA_SPENDER: 'eoa_spender'                    // approvals granted to a plain EOA (no code) — never legitimate
});

export const APPROVAL_FLAGS = Object.freeze({
	UNLIMITED: 'unlimited_allowance',             // allowance == 2^256-1 (or near it)
	SPENDER_UNVERIFIED: 'spender_unverified',     // the spender contract is unverified
	SPENDER_FLAGGED: 'spender_flagged',           // the spender is on our malicious-spender list
	BLUECHIP_TOKEN: 'bluechip_token',             // the at-risk token is WETH/USDC/USDT/DAI/WBTC
	STALE: 'stale_unused'                         // approval granted long ago and never consumed
});

// ── Scoring weights (sum, then clamp to 0..100) ────────────────────
// Deliberately additive + transparent: every score ships with the
// per-flag `factors` that produced it, so a paying searcher can audit
// why we flagged something rather than trusting a black box.

const TOKEN_WEIGHTS = Object.freeze({
	[TOKEN_FLAGS.EVENT_BALANCE_MISMATCH]: 35, // the strongest honeypot tell
	[TOKEN_FLAGS.SELL_REVERTS]: 35,
	[TOKEN_FLAGS.FEE_ON_TRANSFER]: 25,
	[TOKEN_FLAGS.COINBASE_DEPENDENT]: 25,
	[TOKEN_FLAGS.LOOKALIKE_SYMBOL]: 20,
	[TOKEN_FLAGS.BLACKLIST_GATE]: 15,
	[TOKEN_FLAGS.DEPLOYER_HOLDS_SUPPLY]: 10,
	[TOKEN_FLAGS.UNVERIFIED_SOURCE]: 10
});

// A legitimate router/bridge/aggregator (LI.FI, Across, Relay, Uniswap,
// 1inch, 0x …) harvests mass approvals and transferFrom-sweeps them — of
// bluechips — by design; on-chain that is INDISTINGUISHABLE from a drainer.
// So the router-shaped triplet (mass_approvals + transferfrom_sweeps +
// drains_bluechips) is weighted to top out in the "low" band (8+14+10 = 32 <
// 35), and only the true-malice signals a legitimate contract never has —
// approvals to a plain EOA, an unverified contract, or a freshly deployed one
// — carry the weight to reach high/critical.
const SPENDER_WEIGHTS = Object.freeze({
	[SPENDER_FLAGS.EOA_SPENDER]: 55,
	[SPENDER_FLAGS.UNVERIFIED_SOURCE]: 35,
	[SPENDER_FLAGS.NEWLY_DEPLOYED]: 25,
	[SPENDER_FLAGS.TRANSFERFROM_SWEEPS]: 14,
	[SPENDER_FLAGS.DRAINS_BLUECHIPS]: 10,
	[SPENDER_FLAGS.MASS_APPROVALS]: 8
});

// The flags that separate a real approval-drainer from a legitimate router
// (which also harvests + sweeps by design). The victim/sweep escalation bonus
// applies ONLY when one of these is present, so a popular router with
// thousands of "victims" (really users) can never be volume-inflated past a
// genuine drainer.
const SPENDER_MALICE_FLAGS = Object.freeze([
	SPENDER_FLAGS.EOA_SPENDER,
	SPENDER_FLAGS.UNVERIFIED_SOURCE,
	SPENDER_FLAGS.NEWLY_DEPLOYED
]);

const APPROVAL_WEIGHTS = Object.freeze({
	[APPROVAL_FLAGS.SPENDER_FLAGGED]: 45,
	[APPROVAL_FLAGS.SPENDER_UNVERIFIED]: 20,
	[APPROVAL_FLAGS.UNLIMITED]: 20,
	[APPROVAL_FLAGS.BLUECHIP_TOKEN]: 10,
	[APPROVAL_FLAGS.STALE]: 10
});

// Counts that escalate a spender beyond its flag set. A spender that has
// pulled from 40 distinct victims is categorically worse than one that hit
// two, even with identical flags — so distinct-victim and sweep volume add
// a bounded bonus on top of the flag weights.
const SPENDER_VICTIM_BONUS_PER = 1.5;   // per distinct victim
const SPENDER_VICTIM_BONUS_CAP = 30;
const SPENDER_SWEEP_BONUS_PER = 1.0;    // per observed sweep
const SPENDER_SWEEP_BONUS_CAP = 20;

export const RISK_BANDS = Object.freeze([
	{ name: 'critical', min: 80 },
	{ name: 'high', min: 60 },
	{ name: 'medium', min: 35 },
	{ name: 'low', min: 0 }
]);

// The producer cron runs ~every 15 min. A snapshot older than this means the
// producer has likely died (RPC down, node behind, cron removed) — and a feed
// sold per call must say so loudly, so buyers/agents can refuse to act on dead
// intel rather than silently trusting a stale set. Tunable via summarise/detail.
export const COUNTER_MEV_STALE_AFTER_S = 45 * 60;

/**
 * Judge snapshot freshness from the producer's `generated_at_ms`. Pure.
 * Returns { age_s, stale, stale_after_s }. `age_s` is null when the snapshot
 * has no usable timestamp (in which case `stale` defaults to false — we don't
 * cry wolf on a missing field, but the null age is itself visible).
 */
export function assessFreshness(generatedAtMs, nowMs = Date.now(), { staleAfterS = COUNTER_MEV_STALE_AFTER_S } = {}) {
	const gen = Number(generatedAtMs);
	const known = Number.isFinite(gen) && gen > 0;
	const age_s = known ? Math.max(0, Math.round((nowMs - gen) / 1000)) : null;
	return { age_s, stale_after_s: staleAfterS, stale: known ? age_s > staleAfterS : false };
}

// Default sizes — generous enough that the free summary is genuinely useful
// while the uncapped detail stays the reason to pay.
const FREE_TEASER_PER_CATEGORY = 3;
const DETAIL_DEFAULT_LIMIT = 200;
const DETAIL_MAX_LIMIT = 1000;

export function riskBand(score) {
	const s = Number(score) || 0;
	for (const band of RISK_BANDS) {
		if (s >= band.min) return band.name;
	}
	return 'low';
}

function clampScore(n) {
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.min(100, Math.round(n)));
}

// Sum the weights for the flags present, recording each contribution so the
// caller can show its working. Returns { score, factors }.
function scoreFromFlags(flags, weights) {
	const list = Array.isArray(flags) ? flags : [];
	const factors = [];
	let score = 0;
	for (const flag of list) {
		const w = weights[flag];
		if (w === undefined) continue; // unknown flag — surfaced elsewhere, not scored
		score += w;
		factors.push({ flag, weight: w });
	}
	return { score, factors };
}

/**
 * Score one honeypot/bait token candidate from its raw signal flags.
 * Pure. Returns the input shape enriched with `risk_score`, `risk_band`
 * and `risk_factors`.
 */
export function scoreToken(token = {}) {
	const { score, factors } = scoreFromFlags(token.flags, TOKEN_WEIGHTS);
	const risk_score = clampScore(score);
	return { ...token, risk_score, risk_band: riskBand(risk_score), risk_factors: factors };
}

/**
 * Score one approval-harvesting spender contract. Flag weights plus a
 * bounded bonus for how many distinct victims it has pulled from and how
 * many sweeps we observed. Pure.
 */
export function scoreSpender(spender = {}) {
	const { score, factors } = scoreFromFlags(spender.flags, SPENDER_WEIGHTS);
	const flags = Array.isArray(spender.flags) ? spender.flags : [];
	const hasMalice = flags.some((f) => SPENDER_MALICE_FLAGS.includes(f));
	const victims = Number(spender.distinct_victims) || 0;
	const sweeps = Number(spender.transferfrom_sweeps) || 0;
	// Volume only escalates a spender that has ALREADY shown a true-malice
	// signal; router-shaped behaviour (no malice flag) earns no bonus, so a
	// high-traffic legitimate router stays low however many users it touched.
	const victimBonus = hasMalice ? Math.min(SPENDER_VICTIM_BONUS_CAP, victims * SPENDER_VICTIM_BONUS_PER) : 0;
	const sweepBonus = hasMalice ? Math.min(SPENDER_SWEEP_BONUS_CAP, sweeps * SPENDER_SWEEP_BONUS_PER) : 0;
	const factorsOut = [...factors];
	if (victimBonus > 0) factorsOut.push({ flag: 'distinct_victims', weight: Math.round(victimBonus) });
	if (sweepBonus > 0) factorsOut.push({ flag: 'sweep_volume', weight: Math.round(sweepBonus) });
	const risk_score = clampScore(score + victimBonus + sweepBonus);
	return { ...spender, risk_score, risk_band: riskBand(risk_score), risk_factors: factorsOut };
}

/**
 * Score one live, at-risk approval (an owner that has approved a flagged or
 * unverified spender and not revoked it). Pure.
 */
export function scoreDanglingApproval(approval = {}) {
	const { score, factors } = scoreFromFlags(approval.flags, APPROVAL_WEIGHTS);
	const risk_score = clampScore(score);
	return { ...approval, risk_score, risk_band: riskBand(risk_score), risk_factors: factors };
}

// Enrich a bleeding-bot row. These are not "risk" (the bot is the victim/
// competitor, not a threat) — they're a customer + lead signal: who is
// burning gas, why, and how much. We pass them through with a stable shape.
function normaliseBleedingBot(bot = {}) {
	return {
		addr: bot.addr ?? null,
		reverts: Number(bot.reverts) || 0,
		gas_burned_eth: Number(bot.gas_burned_eth) || 0,
		gas_burned_usd: Number(bot.gas_burned_usd) || 0,
		dominant_reason: bot.dominant_reason ?? 'unknown',
		sample_tx: bot.sample_tx ?? null
	};
}

const byScoreDesc = (a, b) => (b.risk_score ?? 0) - (a.risk_score ?? 0);

/**
 * Take a raw producer snapshot and return a fully-scored, sorted view.
 * Pure. Missing arrays default to empty so a partial snapshot never throws.
 */
export function normaliseSnapshot(raw = {}) {
	const riskyTokens = (Array.isArray(raw.risky_tokens) ? raw.risky_tokens : [])
		.map(scoreToken).sort(byScoreDesc);
	const maliciousSpenders = (Array.isArray(raw.malicious_spenders) ? raw.malicious_spenders : [])
		.map(scoreSpender).sort(byScoreDesc);
	const danglingApprovals = (Array.isArray(raw.dangling_approvals) ? raw.dangling_approvals : [])
		.map(scoreDanglingApproval).sort(byScoreDesc);
	const bleedingBots = (Array.isArray(raw.bleeding_bots) ? raw.bleeding_bots : [])
		.map(normaliseBleedingBot)
		.sort((a, b) => b.gas_burned_eth - a.gas_burned_eth);

	return {
		generated_at_ms: Number(raw.generated_at_ms) || null,
		chain: raw.chain ?? 'ethereum',
		block_window: raw.block_window ?? null,
		risky_tokens: riskyTokens,
		malicious_spenders: maliciousSpenders,
		dangling_approvals: danglingApprovals,
		bleeding_bots: bleedingBots
	};
}

// Count entries into the named risk bands for the dashboard histogram.
function bandHistogram(scored) {
	const out = { critical: 0, high: 0, medium: 0, low: 0 };
	for (const e of scored) {
		const band = e.risk_band ?? riskBand(e.risk_score);
		out[band] = (out[band] ?? 0) + 1;
	}
	return out;
}

// Compact teaser of an entry: enough to prove the data is real and worth
// paying for, without handing over the full curated set.
function tokenTeaser(t) {
	return { address: t.address ?? null, symbol: t.symbol ?? null, risk_score: t.risk_score, risk_band: t.risk_band, top_flag: t.risk_factors?.[0]?.flag ?? null };
}
function spenderTeaser(s) {
	return { address: s.address ?? null, risk_score: s.risk_score, risk_band: s.risk_band, distinct_victims: Number(s.distinct_victims) || 0, top_flag: s.risk_factors?.[0]?.flag ?? null };
}

/**
 * Free summary view. Aggregates + a small teaser per category. Safe to serve
 * unauthenticated: it proves the feed is live and quantifies the threat
 * surface, but withholds the uncapped, fully-annotated detail (the paid bit).
 */
export function summariseCounterMevSnapshot(raw = {}, { asOfMs = Date.now(), teaser = FREE_TEASER_PER_CATEGORY } = {}) {
	const snap = normaliseSnapshot(raw);
	const totalGasBleedEth = snap.bleeding_bots.reduce((sum, b) => sum + b.gas_burned_eth, 0);
	const totalGasBleedUsd = snap.bleeding_bots.reduce((sum, b) => sum + b.gas_burned_usd, 0);

	return {
		as_of_ms: asOfMs,
		generated_at_ms: snap.generated_at_ms,
		freshness: assessFreshness(snap.generated_at_ms, asOfMs),
		chain: snap.chain,
		block_window: snap.block_window,
		totals: {
			risky_tokens: snap.risky_tokens.length,
			malicious_spenders: snap.malicious_spenders.length,
			dangling_approvals: snap.dangling_approvals.length,
			bleeding_bots: snap.bleeding_bots.length,
			gas_bleed_eth: Number(totalGasBleedEth.toFixed(6)),
			gas_bleed_usd: Number(totalGasBleedUsd.toFixed(2))
		},
		risk_distribution: {
			malicious_spenders: bandHistogram(snap.malicious_spenders),
			risky_tokens: bandHistogram(snap.risky_tokens),
			dangling_approvals: bandHistogram(snap.dangling_approvals)
		},
		top: {
			malicious_spenders: snap.malicious_spenders.slice(0, teaser).map(spenderTeaser),
			risky_tokens: snap.risky_tokens.slice(0, teaser).map(tokenTeaser),
			bleeding_bots: snap.bleeding_bots.slice(0, teaser).map((b) => ({
				addr: b.addr, gas_burned_usd: Number(b.gas_burned_usd.toFixed(2)), dominant_reason: b.dominant_reason
			}))
		},
		note: 'Free tier: counts, score distribution and a small teaser. The uncapped, fully-annotated list (allowances, victim sets, sample txs, flags) is the x402 premium feed at GET /v1/premium/counter-mev.',
		premium_endpoint: '/v1/premium/counter-mev'
	};
}

function clampLimit(raw) {
	if (raw === undefined || raw === null || raw === '') return DETAIL_DEFAULT_LIMIT;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 1) {
		throw new TypeError(`limit: ${raw} must be a positive number`);
	}
	return Math.min(Math.floor(n), DETAIL_MAX_LIMIT);
}

function clampMinScore(raw) {
	if (raw === undefined || raw === null || raw === '') return 0;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 0 || n > 100) {
		throw new TypeError(`min_score: ${raw} must be between 0 and 100`);
	}
	return n;
}

const VALID_CATEGORIES = Object.freeze(['all', 'spenders', 'tokens', 'approvals', 'bleeding_bots']);

/**
 * Premium detail view. Full, uncapped (to DETAIL_MAX_LIMIT) lists with every
 * flag, score factor and raw signal the producer recorded. Optional filters:
 *   category  one of VALID_CATEGORIES (default 'all')
 *   min_score drop entries below this risk score (default 0)
 *   limit     per-category row cap (default 200, max 1000)
 */
export function detailCounterMevSnapshot(raw = {}, params = {}) {
	const category = params.category ?? 'all';
	if (!VALID_CATEGORIES.includes(category)) {
		throw new TypeError(`category: ${category} must be one of ${VALID_CATEGORIES.join(', ')}`);
	}
	const minScore = clampMinScore(params.min_score);
	const limit = clampLimit(params.limit);
	const snap = normaliseSnapshot(raw);
	const asOf = Date.now();

	const wantTokens = category === 'all' || category === 'tokens';
	const wantSpenders = category === 'all' || category === 'spenders';
	const wantApprovals = category === 'all' || category === 'approvals';
	const wantBots = category === 'all' || category === 'bleeding_bots';

	const atOrAbove = (arr) => arr.filter((e) => (e.risk_score ?? 0) >= minScore).slice(0, limit);

	return {
		as_of_ms: asOf,
		generated_at_ms: snap.generated_at_ms,
		freshness: assessFreshness(snap.generated_at_ms, asOf),
		chain: snap.chain,
		block_window: snap.block_window,
		filters: { category, min_score: minScore, limit },
		malicious_spenders: wantSpenders ? atOrAbove(snap.malicious_spenders) : undefined,
		risky_tokens: wantTokens ? atOrAbove(snap.risky_tokens) : undefined,
		dangling_approvals: wantApprovals ? atOrAbove(snap.dangling_approvals) : undefined,
		bleeding_bots: wantBots ? snap.bleeding_bots.slice(0, limit) : undefined,
		methodology: {
			token_weights: TOKEN_WEIGHTS,
			spender_weights: SPENDER_WEIGHTS,
			approval_weights: APPROVAL_WEIGHTS,
			note: 'risk_score = clamp(0,100, Σ flag weights [+ bounded victim/sweep bonus for spenders]). Every entry ships its own risk_factors. Heuristic — verify on-chain before acting.'
		}
	};
}

/**
 * Single-fact lookup for one address (powers the Penny-Oracle style fact +
 * the MCP spender-risk tool). Returns whether the address is flagged as a
 * malicious spender or honeypot token, with its score. Pure.
 */
export function lookupAddressRisk(raw = {}, address) {
	const addr = String(address ?? '').toLowerCase();
	if (!/^0x[0-9a-f]{40}$/u.test(addr)) {
		throw new TypeError(`address: ${address} must be a 0x-prefixed 20-byte hex string`);
	}
	const snap = normaliseSnapshot(raw);
	const spender = snap.malicious_spenders.find((s) => String(s.address ?? '').toLowerCase() === addr);
	const token = snap.risky_tokens.find((t) => String(t.address ?? '').toLowerCase() === addr);
	const flagged = Boolean(spender || token);
	return {
		address: addr,
		flagged,
		as: spender ? 'malicious_spender' : token ? 'honeypot_token' : null,
		risk_score: spender?.risk_score ?? token?.risk_score ?? 0,
		risk_band: spender?.risk_band ?? token?.risk_band ?? 'low',
		risk_factors: spender?.risk_factors ?? token?.risk_factors ?? [],
		generated_at_ms: snap.generated_at_ms,
		freshness: assessFreshness(snap.generated_at_ms)
	};
}

const EMPTY_SUMMARY_NOTE = 'No counter-MEV snapshot present. Run scripts/counter-mev-scan.js (bot repo) to produce one.';

/**
 * Read the raw snapshot JSON the producer writes, with stat-based caching.
 * The one I/O seam in this module. Returns { present, snapshot, source_freshness_s }.
 * Never throws on a missing/corrupt file — callers degrade to an empty feed.
 */
export function readCounterMevSnapshot(path, { _readJsonCached = readJsonCached, _fileMtimeMs = fileMtimeMs, nowMs = Date.now() } = {}) {
	if (!path) return { present: false, snapshot: null, source_freshness_s: null, reason: 'no snapshot path configured' };
	let raw = null;
	try {
		raw = _readJsonCached(path);
	} catch (err) {
		return { present: false, snapshot: null, source_freshness_s: null, reason: `snapshot read failed: ${err?.message ?? String(err)}` };
	}
	if (!raw) return { present: false, snapshot: null, source_freshness_s: null, reason: EMPTY_SUMMARY_NOTE };
	const mtime = _fileMtimeMs(path);
	return {
		present: true,
		snapshot: raw,
		source_freshness_s: mtime ? Math.round((nowMs - mtime) / 1000) : null
	};
}
