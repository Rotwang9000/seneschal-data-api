// Tests for the compact trust/status rollup composer. Pure function —
// the route's I/O (file read, income cache, metric summary) is covered
// by the rest-server integration test.

import { describe, test, expect } from '@jest/globals';
import { buildStatusReport, USDC_BASE_ADDRESS } from '../src/status.js';

const RECIP = '0x46Ba634261566CF242c853d1f49511f9268ba674';

function healthyInputs(overrides = {}) {
	return {
		service: 'seneschal-data-api',
		version: '0.1.0',
		nowMs: 1_780_000_000_000,
		ops: { overall: 'ok', units_ok: 3, units_total: 3, scripts_ok: 2, scripts_total: 2, age_ms: 5000 },
		income: { enabled: true, recipient: { address: RECIP, usdc_balance: 12.34 }, treasury_usd: 100, eth_usd: 3000 },
		x402: { window_days: 7, totals: { challenges: 200, settlements: 10 } },
		privateWatch: { enabled: true, stats: { active: 5, total_deliveries: 20 } },
		noticeBoard: { enabled: true, totals: { live: 8, paid: 3, weight_usd: 4.5 } },
		chains: { monero: true, zcash: true },
		freshness: { shadow_age_s: 30 },
		...overrides
	};
}

function component(report, name) {
	return report.components.find((c) => c.name === name);
}

describe('buildStatusReport', () => {
	test('all green → overall ok with every component healthy', () => {
		const r = buildStatusReport(healthyInputs());
		expect(r.overall).toBe('ok');
		expect(component(r, 'api').ok).toBe(true);
		expect(component(r, 'ops').ok).toBe(true);
		expect(component(r, 'monero_rpc').ok).toBe(true);
		expect(component(r, 'zcash_rpc').ok).toBe(true);
		expect(component(r, 'builder_data').ok).toBe(true);
	});

	test('treasury exposes verifiable on-chain receipt links', () => {
		const r = buildStatusReport(healthyInputs());
		expect(r.treasury.recipient).toBe(RECIP);
		expect(r.treasury.receipts_url).toBe(`https://basescan.org/token/${USDC_BASE_ADDRESS}?a=${RECIP}`);
		expect(r.treasury.address_url).toBe(`https://basescan.org/address/${RECIP}`);
	});

	test('x402 funnel computes conversion percent', () => {
		const r = buildStatusReport(healthyInputs());
		expect(r.x402.challenges).toBe(200);
		expect(r.x402.settlements).toBe(10);
		expect(r.x402.conversion_pct).toBe(5);
	});

	test('zero challenges → conversion 0, never NaN', () => {
		const r = buildStatusReport(healthyInputs({ x402: { window_days: 7, totals: { challenges: 0, settlements: 0 } } }));
		expect(r.x402.conversion_pct).toBe(0);
	});

	test('ops degraded → overall degraded (hard component)', () => {
		const r = buildStatusReport(healthyInputs({ ops: { overall: 'degraded', units_ok: 2, units_total: 3, scripts_ok: 2, scripts_total: 2 } }));
		expect(r.overall).toBe('degraded');
		expect(component(r, 'ops').ok).toBe(false);
	});

	test('unconfigured privacy chain → partial, not degraded (soft component)', () => {
		const r = buildStatusReport(healthyInputs({ chains: { monero: true, zcash: false } }));
		expect(r.overall).toBe('partial');
		expect(component(r, 'zcash_rpc').ok).toBe(false);
	});

	test('stale builder data → partial', () => {
		const r = buildStatusReport(healthyInputs({ freshness: { shadow_age_s: 7200 } }));
		expect(r.overall).toBe('partial');
		expect(component(r, 'builder_data').ok).toBe(false);
	});

	test('missing optional inputs degrade gracefully (no throw, sections null)', () => {
		const r = buildStatusReport({ service: 's', version: '0', nowMs: 1 });
		expect(r.overall).toBe('ok'); // only the api component, which is always ok
		expect(r.treasury).toBeNull();
		expect(r.x402).toBeNull();
		expect(r.private_watch).toBeNull();
		expect(r.notice_board).toBeNull();
		expect(component(r, 'api').ok).toBe(true);
	});

	test('reports private-watch + notice-board counters when enabled', () => {
		const r = buildStatusReport(healthyInputs());
		expect(r.private_watch).toEqual({ active: 5, deliveries: 20 });
		expect(r.notice_board).toEqual({ live: 8, paid: 3, weight_usd: 4.5 });
	});
});
