// Engine tests for the puzzle / bounty risk read-side (src/puzzle-risk.js).
// Pure functions of literal snapshot objects — no I/O, no RPC.

import { describe, test, expect } from '@jest/globals';
import {
	PUZZLE_CLASS,
	normalisePuzzleSnapshot,
	aggregatePuzzleEntries,
	summarisePuzzleSnapshot,
	detailPuzzleSnapshot,
	lookupPuzzleAddress
} from '../src/puzzle-risk.js';

const AEC7 = '0xaec7e8c221c3fd24e75c996e32289235fd899ebf';
const D7C6 = '0xd7c6d542f3dcdceda845112b8fd567b8f8655805';
const VAULT = '0x896b14165dacfa284f4005e366b5576c7454d7fb';

// Mirrors what scripts/puzzle-risk-scan.js writes (already classified records).
const SNAPSHOT = {
	generated_at_ms: 1765532000000,
	chain: 'ethereum',
	head_block: 25375095,
	entries: [
		{ address: AEC7, label: 'TeikhosBounty (~1 ETH)', contract_name: 'TeikhosBounty', funded: true, balance_wei: '1000012026000000000', balance_eth: 1.000012, classification: PUZZLE_CLASS.LOCKED_NO_PAYOUT, has_payout_path: false, pays_solver: false, frontrun_exposed: false, source_analysed: true, payout_kinds: [], bytecode: { bytes: 911, value_exit_opcodes: 2, definitely_locked: false }, risk_factors: ['source:no_payout_path'], notes: ['Funded but no code path can move value out.'] },
		{ address: D7C6, label: 'TeikhosBounty (~0.5 ETH)', contract_name: 'TeikhosBounty', funded: true, balance_wei: '500002026000000000', balance_eth: 0.500002, classification: PUZZLE_CLASS.FRONTRUN_BAIT, has_payout_path: true, pays_solver: true, frontrun_exposed: true, source_analysed: true, payout_kinds: ['selfdestruct'], risk_factors: ['pays_solver'], notes: ['Pays the caller — submit privately.'] },
		{ address: VAULT, label: 'Teikhos vault (drained)', funded: false, balance_wei: '0', balance_eth: 0, classification: PUZZLE_CLASS.UNFUNDED, has_payout_path: null, pays_solver: false, frontrun_exposed: false, source_analysed: true, payout_kinds: [], notes: [] }
	]
};

describe('normalisePuzzleSnapshot', () => {
	test('sorts funded-first then by ETH at stake desc; lower-cases addresses', () => {
		const snap = normalisePuzzleSnapshot(SNAPSHOT);
		expect(snap.entries.map((e) => e.address)).toEqual([AEC7, D7C6, VAULT]);
		expect(snap.chain).toBe('ethereum');
		expect(snap.head_block).toBe(25375095);
	});

	test('a partial / empty snapshot never throws', () => {
		expect(normalisePuzzleSnapshot({}).entries).toEqual([]);
		expect(normalisePuzzleSnapshot({ entries: [null, 7, {}] }).entries.length).toBe(1);
	});
});

describe('aggregatePuzzleEntries', () => {
	test('counts by class and rolls up ETH at stake', () => {
		const agg = aggregatePuzzleEntries(normalisePuzzleSnapshot(SNAPSHOT).entries);
		expect(agg.watched).toBe(3);
		expect(agg.funded).toBe(2);
		expect(agg.by_class.locked_no_payout).toBe(1);
		expect(agg.by_class.frontrun_bait).toBe(1);
		expect(agg.by_class.unfunded).toBe(1);
		expect(agg.eth_locked_no_payout).toBeCloseTo(1.000012, 6);
		expect(agg.eth_at_frontrun_risk).toBeCloseTo(0.500002, 6);
	});
});

describe('summarisePuzzleSnapshot (free)', () => {
	test('returns totals + a teaser, and the teaser omits the full evidence', () => {
		const s = summarisePuzzleSnapshot(SNAPSHOT, { asOfMs: 1765532000000 });
		expect(s.totals.watched).toBe(3);
		expect(s.totals.eth_locked_no_payout).toBeCloseTo(1.000012, 6);
		expect(s.top[0].address).toBe(AEC7);
		expect(s.top[0].classification).toBe(PUZZLE_CLASS.LOCKED_NO_PAYOUT);
		// teaser must not leak the full annotated evidence (the paid bit)
		expect(s.top[0].notes).toBeUndefined();
		expect(s.top[0].payout_kinds).toBeUndefined();
		expect(s.premium_endpoint).toBe('/v1/premium/puzzle-risk');
	});

	test('flags the past-dated fixture as stale', () => {
		const s = summarisePuzzleSnapshot(SNAPSHOT);
		expect(s.freshness.stale).toBe(true);
		expect(typeof s.freshness.age_s).toBe('number');
	});
});

describe('detailPuzzleSnapshot (premium)', () => {
	test('returns the full annotated entries with evidence + methodology', () => {
		const d = detailPuzzleSnapshot(SNAPSHOT, {});
		expect(d.entries.length).toBe(3);
		expect(d.entries[0].notes).toBeDefined();
		expect(d.entries[1].payout_kinds).toContain('selfdestruct');
		expect(d.methodology.classes).toContain('locked_no_payout');
	});

	test('classification filter narrows the set', () => {
		const d = detailPuzzleSnapshot(SNAPSHOT, { classification: 'frontrun_bait' });
		expect(d.entries.length).toBe(1);
		expect(d.entries[0].address).toBe(D7C6);
	});

	test('funded_only drops unfunded entries', () => {
		const d = detailPuzzleSnapshot(SNAPSHOT, { funded_only: '1' });
		expect(d.entries.every((e) => e.funded)).toBe(true);
		expect(d.entries.length).toBe(2);
	});

	test('rejects an unknown classification', () => {
		expect(() => detailPuzzleSnapshot(SNAPSHOT, { classification: 'bogus' })).toThrow(TypeError);
	});

	test('rejects a non-positive limit', () => {
		expect(() => detailPuzzleSnapshot(SNAPSHOT, { limit: '0' })).toThrow(TypeError);
	});
});

describe('lookupPuzzleAddress', () => {
	test('returns the verdict for a watched contract', () => {
		const r = lookupPuzzleAddress(SNAPSHOT, AEC7.toUpperCase());
		expect(r.watched).toBe(true);
		expect(r.entry.classification).toBe(PUZZLE_CLASS.LOCKED_NO_PAYOUT);
	});

	test('watched:false for an unknown address', () => {
		const r = lookupPuzzleAddress(SNAPSHOT, '0x' + '9'.repeat(40));
		expect(r.watched).toBe(false);
		expect(r.entry).toBeNull();
	});

	test('rejects a malformed address', () => {
		expect(() => lookupPuzzleAddress(SNAPSHOT, 'not-an-address')).toThrow(TypeError);
	});
});
