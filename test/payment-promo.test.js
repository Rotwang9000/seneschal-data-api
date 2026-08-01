// Unit tests for the 402 promo enrichment (pure helpers). The onSend hook in
// rest-server.js is a thin wrapper over augment402Body, so testing these pure
// functions covers the behaviour without booting the paywall.

import { describe, test, expect } from '@jest/globals';

import { buildPaymentPromo, promoLiveFromLeaderboard, augment402Body } from '../src/payment-promo.js';

describe('buildPaymentPromo', () => {
	test('returns free tiers, products and a board CTA; omits live when none given', () => {
		const p = buildPaymentPromo({ nowMs: 1000 });
		expect(p.free_to_try.builder_leaderboard).toMatch(/\/v1\/builders\/leaderboard$/);
		expect(p.products.map((x) => x.name)).toEqual(['Private Watch', 'Builder data', 'Penny Oracle']);
		expect(p.board_cta).toMatch(/\/v1\/board\/data-requests/);
		expect(p.discover.openapi).toMatch(/\/openapi\.json$/);
		expect(p.live).toBeUndefined();
	});

	test('folds in the live snapshot with as_of_ms when provided', () => {
		const p = buildPaymentPromo({ live: { top_builder_24h: { builder: 'titan' } }, nowMs: 2000 });
		expect(p.live).toEqual({ as_of_ms: 2000, top_builder_24h: { builder: 'titan' } });
	});
});

describe('promoLiveFromLeaderboard', () => {
	test('extracts the top builder', () => {
		const live = promoLiveFromLeaderboard({ builders: [
			{ builder: 'titan', share_pct: 28.6, slots_won: 412 },
			{ builder: 'beaver', share_pct: 20.1, slots_won: 290 }
		] });
		expect(live.top_builder_24h).toEqual({ builder: 'titan', share_pct: 28.6, slots_won: 412 });
		expect(typeof live.note).toBe('string');
	});

	test('returns null on empty / malformed leaderboard', () => {
		expect(promoLiveFromLeaderboard({ builders: [] })).toBeNull();
		expect(promoLiveFromLeaderboard({})).toBeNull();
		expect(promoLiveFromLeaderboard(null)).toBeNull();
		expect(promoLiveFromLeaderboard({ builders: [{ slots_won: 1 }] })).toBeNull(); // no name
	});
});

describe('augment402Body', () => {
	const promo = { note: 'hi', products: [] };

	test('adds seneschal to a JSON-object 402 body', () => {
		const { changed, body } = augment402Body({ statusCode: 402, contentType: 'application/json', payload: '{"x402Version":2,"accepts":[]}', promo });
		expect(changed).toBe(true);
		const obj = JSON.parse(body);
		expect(obj.x402Version).toBe(2);
		expect(obj.seneschal).toEqual(promo);
	});

	test('treats an empty body as {} and injects the promo', () => {
		const { changed, body } = augment402Body({ statusCode: 402, contentType: 'application/json', payload: '', promo });
		expect(changed).toBe(true);
		expect(JSON.parse(body)).toEqual({ seneschal: promo });
	});

	test('augments a Buffer payload', () => {
		const { changed, body } = augment402Body({ statusCode: 402, contentType: 'application/json', payload: Buffer.from('{"a":1}'), promo });
		expect(changed).toBe(true);
		expect(JSON.parse(body).a).toBe(1);
		expect(JSON.parse(body).seneschal).toEqual(promo);
	});

	test('leaves non-402, non-JSON, arrays, and already-tagged bodies untouched', () => {
		expect(augment402Body({ statusCode: 200, contentType: 'application/json', payload: '{}', promo }).changed).toBe(false);
		expect(augment402Body({ statusCode: 402, contentType: 'text/html', payload: '<html>', promo }).changed).toBe(false);
		expect(augment402Body({ statusCode: 402, contentType: 'application/json', payload: '[1,2,3]', promo }).changed).toBe(false);
		expect(augment402Body({ statusCode: 402, contentType: 'application/json', payload: '{"seneschal":{}}', promo }).changed).toBe(false);
		expect(augment402Body({ statusCode: 402, contentType: 'application/json', payload: 'not json', promo }).changed).toBe(false);
		expect(augment402Body({ statusCode: 402, contentType: 'application/json', payload: '{}', promo: null }).changed).toBe(false);
	});
});
