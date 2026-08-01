// Unit tests for the counter-MEV read-side engine (pure scoring + aggregation
// + the thin snapshot-reader seam). Literal snapshots in, shaped views out.

import { describe, test, expect } from '@jest/globals';
import {
	scoreToken,
	scoreSpender,
	scoreDanglingApproval,
	riskBand,
	normaliseSnapshot,
	summariseCounterMevSnapshot,
	detailCounterMevSnapshot,
	lookupAddressRisk,
	readCounterMevSnapshot,
	assessFreshness,
	COUNTER_MEV_STALE_AFTER_S
} from '../src/counter-mev.js';

const BAD1 = '0x' + '1'.repeat(40);
const BAD2 = '0x' + '2'.repeat(40);
const F00 = '0x' + 'f'.repeat(40);
const F01 = '0x' + 'e'.repeat(40);

const SNAP = Object.freeze({
	generated_at_ms: 1765532000000,
	chain: 'ethereum',
	block_window: { from_block: 100, to_block: 199, blocks: 100 },
	bleeding_bots: [
		{ addr: '0xbot1', reverts: 9, gas_burned_eth: 0.5, gas_burned_usd: 1500, dominant_reason: 'TRANSFER_FROM_FAILED', sample_tx: '0xs1' },
		{ addr: '0xbot2', reverts: 3, gas_burned_eth: 0.1, gas_burned_usd: 300, dominant_reason: 'InsufficientOutputAmount()', sample_tx: '0xs2' }
	],
	malicious_spenders: [
		// Router-shaped: harvests + sweeps bluechips from many users, but is a
		// verified contract with no malice tell — MUST stay low (the LI.FI /
		// Across / Relay false-positive guard).
		{ address: BAD2, approvals_received: 30, distinct_owners: 22, distinct_victims: 12, transferfrom_sweeps: 10, drained_tokens: ['WETH', 'USDC'], flags: ['mass_approvals', 'transferfrom_sweeps', 'drains_bluechips'] },
		// Real drainer: an UNVERIFIED contract harvesting + sweeping from many
		// distinct victims — the genuine approval-drain pattern.
		{ address: BAD1, approvals_received: 40, distinct_owners: 31, distinct_victims: 28, transferfrom_sweeps: 25, drained_tokens: ['WETH', 'USDC'], flags: ['mass_approvals', 'transferfrom_sweeps', 'drains_bluechips', 'unverified_source'] }
	],
	risky_tokens: [
		{ address: F01, symbol: 'PEPE', flags: ['unverified_source'] },
		{ address: F00, symbol: 'fWETH', flags: ['lookalike_symbol', 'event_balance_mismatch'] }
	],
	dangling_approvals: [
		{ owner: '0xo1', spender: BAD1, token: 'weth', allowance: '999', flags: ['spender_flagged', 'unlimited_allowance', 'bluechip_token'] }
	]
});

describe('scoring', () => {
	test('riskBand thresholds', () => {
		expect(riskBand(85)).toBe('critical');
		expect(riskBand(70)).toBe('high');
		expect(riskBand(40)).toBe('medium');
		expect(riskBand(10)).toBe('low');
		expect(riskBand(0)).toBe('low');
	});

	test('scoreToken sums flag weights + records factors', () => {
		const t = scoreToken({ address: F00, flags: ['lookalike_symbol', 'event_balance_mismatch'] });
		expect(t.risk_score).toBe(55); // 20 + 35
		expect(t.risk_band).toBe('medium');
		expect(t.risk_factors).toEqual(expect.arrayContaining([{ flag: 'lookalike_symbol', weight: 20 }, { flag: 'event_balance_mismatch', weight: 35 }]));
	});

	test('scoreToken ignores unknown flags', () => {
		const t = scoreToken({ flags: ['totally_made_up', 'fee_on_transfer'] });
		expect(t.risk_score).toBe(25);
	});

	test('scoreSpender: a real drainer (malice flag) escalates with victim+sweep volume, clamps to 100', () => {
		const s = scoreSpender({ flags: ['mass_approvals', 'transferfrom_sweeps', 'drains_bluechips', 'eoa_spender'], distinct_victims: 28, transferfrom_sweeps: 25 });
		// 8 + 14 + 10 + 55 = 87, + min(30, 42) + min(20, 25) = 137 → clamp 100
		expect(s.risk_score).toBe(100);
		expect(s.risk_band).toBe('critical');
		expect(s.risk_factors.find(f => f.flag === 'distinct_victims')).toBeTruthy();
	});

	test('scoreSpender: router-shaped behaviour (no malice flag) stays LOW even with heavy volume', () => {
		// This is the LI.FI / Across / Relay guard: a legitimate router harvests
		// mass approvals and transferFrom-sweeps bluechips by design. Without a
		// malice tell it earns no volume bonus and must never reach medium+.
		const s = scoreSpender({ flags: ['mass_approvals', 'transferfrom_sweeps', 'drains_bluechips'], distinct_victims: 5000, transferfrom_sweeps: 5000 });
		expect(s.risk_score).toBe(32); // 8 + 14 + 10, no bonus
		expect(s.risk_band).toBe('low');
		expect(s.risk_factors.some(f => f.flag === 'distinct_victims')).toBe(false);
		expect(s.risk_factors.some(f => f.flag === 'sweep_volume')).toBe(false);
	});

	test('scoreSpender: an unverified contract harvesting mass approvals is medium even before sweeping', () => {
		const s = scoreSpender({ flags: ['mass_approvals', 'unverified_source'], distinct_victims: 0, transferfrom_sweeps: 0 });
		expect(s.risk_score).toBe(43); // 8 + 35
		expect(s.risk_band).toBe('medium');
	});

	test('scoreSpender: approvals granted to a plain EOA are high on their own', () => {
		const s = scoreSpender({ flags: ['mass_approvals', 'eoa_spender'], distinct_victims: 0, transferfrom_sweeps: 0 });
		expect(s.risk_score).toBe(63); // 8 + 55
		expect(s.risk_band).toBe('high');
	});

	test('scoreDanglingApproval', () => {
		const a = scoreDanglingApproval({ flags: ['spender_flagged', 'unlimited_allowance', 'bluechip_token'] });
		expect(a.risk_score).toBe(75); // 45 + 20 + 10
		expect(a.risk_band).toBe('high');
	});
});

describe('assessFreshness', () => {
	const GEN = 1_000_000_000;
	test('fresh snapshot is not stale and reports its age', () => {
		const f = assessFreshness(GEN, GEN + 60_000); // 60s old
		expect(f.age_s).toBe(60);
		expect(f.stale).toBe(false);
		expect(f.stale_after_s).toBe(COUNTER_MEV_STALE_AFTER_S);
	});
	test('a snapshot past the budget is stale', () => {
		const f = assessFreshness(GEN, GEN + (COUNTER_MEV_STALE_AFTER_S + 1) * 1000);
		expect(f.stale).toBe(true);
	});
	test('custom threshold is honoured', () => {
		expect(assessFreshness(GEN, GEN + 120_000, { staleAfterS: 60 }).stale).toBe(true);
		expect(assessFreshness(GEN, GEN + 30_000, { staleAfterS: 60 }).stale).toBe(false);
	});
	test('missing timestamp -> null age, not stale (no crying wolf)', () => {
		const f = assessFreshness(null, 5_000);
		expect(f.age_s).toBeNull();
		expect(f.stale).toBe(false);
	});
	test('clock skew (now before generated_at) clamps age to 0', () => {
		expect(assessFreshness(2_000, 1_000).age_s).toBe(0);
	});
});

describe('normaliseSnapshot', () => {
	test('scores + sorts each category descending, empties default to []', () => {
		const n = normaliseSnapshot(SNAP);
		expect(n.malicious_spenders[0].address).toBe(BAD1); // 100 sorts before 20
		expect(n.malicious_spenders[0].risk_score).toBe(100);
		expect(n.risky_tokens[0].address).toBe(F00);        // 55 before 10
		expect(n.bleeding_bots[0].addr).toBe('0xbot1');     // highest gas first
		const empty = normaliseSnapshot({});
		expect(empty.malicious_spenders).toEqual([]);
		expect(empty.risky_tokens).toEqual([]);
		expect(empty.bleeding_bots).toEqual([]);
	});
});

describe('summariseCounterMevSnapshot', () => {
	const sum = summariseCounterMevSnapshot(SNAP, { asOfMs: 999 });
	test('totals + gas bleed', () => {
		expect(sum.totals).toMatchObject({ risky_tokens: 2, malicious_spenders: 2, dangling_approvals: 1, bleeding_bots: 2 });
		expect(sum.totals.gas_bleed_eth).toBeCloseTo(0.6, 6);
		expect(sum.totals.gas_bleed_usd).toBeCloseTo(1800, 2);
	});
	test('risk distribution histogram', () => {
		expect(sum.risk_distribution.malicious_spenders).toMatchObject({ critical: 1, low: 1 });
	});
	test('teasers + premium pointer, no full detail leaked', () => {
		expect(sum.top.malicious_spenders[0]).toMatchObject({ address: BAD1, risk_band: 'critical' });
		expect(sum.top.malicious_spenders[0].distinct_victims).toBe(28);
		// teaser must not carry the full flag list / allowances
		expect(sum.top.malicious_spenders[0].flags).toBeUndefined();
		expect(sum.premium_endpoint).toBe('/v1/premium/counter-mev');
	});
	test('carries a freshness verdict driven by generated_at_ms', () => {
		const fresh = summariseCounterMevSnapshot(SNAP, { asOfMs: SNAP.generated_at_ms + 60_000 });
		expect(fresh.freshness.stale).toBe(false);
		expect(fresh.freshness.age_s).toBe(60);
		const old = summariseCounterMevSnapshot(SNAP, { asOfMs: SNAP.generated_at_ms + (COUNTER_MEV_STALE_AFTER_S + 5) * 1000 });
		expect(old.freshness.stale).toBe(true);
	});
});

describe('detailCounterMevSnapshot', () => {
	test('full detail with methodology', () => {
		const d = detailCounterMevSnapshot(SNAP);
		expect(d.malicious_spenders).toHaveLength(2);
		expect(d.malicious_spenders[0].flags).toContain('transferfrom_sweeps');
		expect(d.methodology.spender_weights.transferfrom_sweeps).toBe(14);
		expect(d.methodology.spender_weights.eoa_spender).toBe(55);
	});
	test('detail carries a freshness verdict', () => {
		const d = detailCounterMevSnapshot(SNAP);
		expect(d.freshness).toBeDefined();
		expect(typeof d.freshness.stale).toBe('boolean');
		expect(d.freshness.stale_after_s).toBe(COUNTER_MEV_STALE_AFTER_S);
	});
	test('category filter restricts to one family', () => {
		const d = detailCounterMevSnapshot(SNAP, { category: 'spenders' });
		expect(d.malicious_spenders).toHaveLength(2);
		expect(d.risky_tokens).toBeUndefined();
		expect(d.dangling_approvals).toBeUndefined();
	});
	test('min_score drops low-scoring rows', () => {
		const d = detailCounterMevSnapshot(SNAP, { category: 'spenders', min_score: 50 });
		expect(d.malicious_spenders).toHaveLength(1);
		expect(d.malicious_spenders[0].address).toBe(BAD1);
	});
	test('limit caps rows', () => {
		const d = detailCounterMevSnapshot(SNAP, { category: 'spenders', limit: 1 });
		expect(d.malicious_spenders).toHaveLength(1);
	});
	test('invalid category throws TypeError', () => {
		expect(() => detailCounterMevSnapshot(SNAP, { category: 'nope' })).toThrow(TypeError);
	});
	test('invalid min_score throws', () => {
		expect(() => detailCounterMevSnapshot(SNAP, { min_score: 200 })).toThrow(TypeError);
	});
});

describe('lookupAddressRisk', () => {
	test('finds a flagged spender', () => {
		const r = lookupAddressRisk(SNAP, BAD1);
		expect(r.flagged).toBe(true);
		expect(r.as).toBe('malicious_spender');
		expect(r.risk_score).toBe(100);
	});
	test('finds a honeypot token', () => {
		const r = lookupAddressRisk(SNAP, F00);
		expect(r.flagged).toBe(true);
		expect(r.as).toBe('honeypot_token');
	});
	test('clean address is not flagged', () => {
		const r = lookupAddressRisk(SNAP, '0x' + '9'.repeat(40));
		expect(r.flagged).toBe(false);
		expect(r.as).toBeNull();
	});
	test('rejects a malformed address', () => {
		expect(() => lookupAddressRisk(SNAP, 'not-an-address')).toThrow(TypeError);
	});
});

describe('readCounterMevSnapshot', () => {
	test('present snapshot with freshness', () => {
		const r = readCounterMevSnapshot('/x.json', { _readJsonCached: () => SNAP, _fileMtimeMs: () => 1000, nowMs: 6000 });
		expect(r.present).toBe(true);
		expect(r.source_freshness_s).toBe(5);
		expect(r.snapshot).toBe(SNAP);
	});
	test('missing file degrades gracefully', () => {
		const r = readCounterMevSnapshot('/x.json', { _readJsonCached: () => null });
		expect(r.present).toBe(false);
		expect(r.snapshot).toBeNull();
	});
	test('read error is caught', () => {
		const r = readCounterMevSnapshot('/x.json', { _readJsonCached: () => { throw new Error('boom'); } });
		expect(r.present).toBe(false);
		expect(r.reason).toMatch(/boom/);
	});
	test('no path configured', () => {
		const r = readCounterMevSnapshot('');
		expect(r.present).toBe(false);
	});
});
