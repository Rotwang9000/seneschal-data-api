// Unit tests for src/x402-metrics.js — the x402 demand-funnel counter.
// Covers the pure classifier, the pure summariser (windowing,
// conversion, sorting) and a round-trip through an in-memory store.

import { describe, test, expect } from '@jest/globals';
import {
	classifyX402Event,
	summariseMetrics,
	createX402MetricsStore,
	dayKey
} from '../src/x402-metrics.js';

const PAID = new Set([
	'GET /v1/q/xmr/height',
	'GET /v1/premium/builder-stats',
	'POST /v1/private/watch'
]);

describe('classifyX402Event', () => {
	test('402 on a paid route is a challenge', () => {
		expect(classifyX402Event({
			method: 'GET', path: '/v1/q/xmr/height', statusCode: 402,
			hasPaymentReceipt: false, paidRouteKeys: PAID
		})).toBe('challenge');
	});

	test('200 + receipt on a paid route is a settlement', () => {
		expect(classifyX402Event({
			method: 'GET', path: '/v1/q/xmr/height', statusCode: 200,
			hasPaymentReceipt: true, paidRouteKeys: PAID
		})).toBe('settlement');
	});

	test('200 WITHOUT a receipt is never counted (freebie guard)', () => {
		expect(classifyX402Event({
			method: 'GET', path: '/v1/q/xmr/height', statusCode: 200,
			hasPaymentReceipt: false, paidRouteKeys: PAID
		})).toBeNull();
	});

	test('lower-case method still matches the route key', () => {
		expect(classifyX402Event({
			method: 'post', path: '/v1/private/watch', statusCode: 402,
			hasPaymentReceipt: false, paidRouteKeys: PAID
		})).toBe('challenge');
	});

	test('free / unknown routes are ignored', () => {
		expect(classifyX402Event({
			method: 'GET', path: '/v1/health', statusCode: 200,
			hasPaymentReceipt: false, paidRouteKeys: PAID
		})).toBeNull();
		expect(classifyX402Event({
			method: 'GET', path: '/v1/q', statusCode: 402,
			hasPaymentReceipt: false, paidRouteKeys: PAID
		})).toBeNull();
	});

	test('other status codes on a paid route are ignored', () => {
		for (const code of [400, 404, 429, 500, 502, 503]) {
			expect(classifyX402Event({
				method: 'GET', path: '/v1/q/xmr/height', statusCode: code,
				hasPaymentReceipt: false, paidRouteKeys: PAID
			})).toBeNull();
		}
	});

	test('empty / missing key set classifies nothing', () => {
		expect(classifyX402Event({
			method: 'GET', path: '/v1/q/xmr/height', statusCode: 402,
			hasPaymentReceipt: false, paidRouteKeys: new Set()
		})).toBeNull();
		expect(classifyX402Event({
			method: 'GET', path: '/v1/q/xmr/height', statusCode: 402,
			hasPaymentReceipt: false
		})).toBeNull();
	});
});

describe('summariseMetrics', () => {
	const now = Date.parse('2026-06-13T12:00:00Z');

	test('totals, conversion and per-route/day shaping', () => {
		const rows = [
			{ day: '2026-06-13', route: '/v1/q/xmr/height', challenges: 100, settlements: 2 },
			{ day: '2026-06-13', route: '/v1/premium/builder-stats', challenges: 40, settlements: 0 },
			{ day: '2026-06-12', route: '/v1/q/xmr/height', challenges: 10, settlements: 1 }
		];
		const s = summariseMetrics(rows, { nowMs: now, windowDays: 30 });
		expect(s.totals.challenges).toBe(150);
		expect(s.totals.settlements).toBe(3);
		// 3 / 150 = 2.0%
		expect(s.totals.conversion_pct).toBe(2);
		// busiest route first
		expect(s.by_route[0].route).toBe('/v1/q/xmr/height');
		expect(s.by_route[0].challenges).toBe(110);
		expect(s.by_route[0].settlements).toBe(3);
		// builder-stats: 0 settlements but non-zero challenges → 0%, not null
		const bs = s.by_route.find((r) => r.route === '/v1/premium/builder-stats');
		expect(bs.conversion_pct).toBe(0);
		// daily ascending
		expect(s.daily.map((d) => d.day)).toEqual(['2026-06-12', '2026-06-13']);
	});

	test('conversion_pct is null when there are no challenges', () => {
		const s = summariseMetrics([], { nowMs: now });
		expect(s.totals.challenges).toBe(0);
		expect(s.totals.conversion_pct).toBeNull();
		expect(s.by_route).toEqual([]);
		expect(s.daily).toEqual([]);
	});

	test('rows outside the window are excluded', () => {
		const rows = [
			{ day: '2026-06-13', route: '/v1/q/xmr/height', challenges: 5, settlements: 1 },
			{ day: '2026-01-01', route: '/v1/q/xmr/height', challenges: 999, settlements: 999 }
		];
		const s = summariseMetrics(rows, { nowMs: now, windowDays: 30 });
		expect(s.totals.challenges).toBe(5);
		expect(s.totals.settlements).toBe(1);
	});
});

describe('createX402MetricsStore (in-memory)', () => {
	test('records challenges + settlements and summarises them', () => {
		const fixedNow = Date.parse('2026-06-13T09:00:00Z');
		const store = createX402MetricsStore({ path: ':memory:', nowMs: () => fixedNow });
		try {
			store.recordChallenge('/v1/q/xmr/height');
			store.recordChallenge('/v1/q/xmr/height');
			store.recordChallenge('/v1/premium/builder-stats');
			store.recordSettlement('/v1/q/xmr/height');

			const today = dayKey(fixedNow);
			const rows = store._rows();
			const xmr = rows.find((r) => r.route === '/v1/q/xmr/height');
			expect(xmr).toMatchObject({ day: today, challenges: 2, settlements: 1 });

			const s = store.summary();
			expect(s.totals.challenges).toBe(3);
			expect(s.totals.settlements).toBe(1);
			expect(s.by_route[0].route).toBe('/v1/q/xmr/height');
		} finally {
			store.close();
		}
	});

	test('UPSERT accumulates across calls without duplicate rows', () => {
		const fixedNow = Date.parse('2026-06-13T09:00:00Z');
		const store = createX402MetricsStore({ path: ':memory:', nowMs: () => fixedNow });
		try {
			for (let i = 0; i < 5; i++) store.recordChallenge('/v1/private/watch');
			const rows = store._rows();
			expect(rows).toHaveLength(1);
			expect(rows[0].challenges).toBe(5);
		} finally {
			store.close();
		}
	});

	test('throws without a path', () => {
		expect(() => createX402MetricsStore({})).toThrow(/path is required/);
	});
});
