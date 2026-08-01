// Route-level tests for the private relay surface ("Shovel B"): the free
// info + inspect endpoints and the x402-gated POST relay (503 when the paywall
// is off; relays via an INJECTED fake fetch when configured — no real builder
// is ever contacted, and the public mempool is never touched).

import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import { privateKeyToAccount } from 'viem/accounts';
import { openTestDb } from '../src/db.js';
import { buildApp } from '../src/rest-server.js';

const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

let db;
let account;
let RAW;
let appFree;
let appPaid;
let relayCalls;

function fakeRelayFetch() {
	relayCalls = [];
	return async (url, init) => {
		relayCalls.push({ url, init });
		return { ok: true, status: 200, json: async () => ({ result: '0xbundlehash' }) };
	};
}

beforeAll(async () => {
	db = openTestDb();
	account = privateKeyToAccount(TEST_KEY);
	RAW = await account.signTransaction({
		to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
		value: 1n, nonce: 3, gas: 21000n,
		maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
		chainId: 1, type: 'eip1559'
	});

	const base = { db, rateLimit: false, logger: false, installX402: false, incomeCfg: { enabled: false, reason: 'test' }, relayFetch: fakeRelayFetch() };

	appFree = await buildApp({ ...base, x402Cfg: { enabled: false, reason: 'no recipient' } });
	appPaid = await buildApp({
		...base,
		x402Cfg: {
			enabled: true,
			recipient: '0x1234567890abcdef1234567890abcdef12345678',
			network: 'eip155:8453',
			facilitatorUrl: 'https://x402.org/facilitator',
			routes: {}
		}
	});
});

afterAll(async () => {
	await appFree?.close?.();
	await appPaid?.close?.();
	db?.close?.();
});

describe('GET /v1/private-relay/info (free)', () => {
	test('advertises the invariant, builders and premium endpoint', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/private-relay/info' });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.public_mempool).toBe(false);
		expect(body.premium_endpoint).toBe('/v1/premium/private-relay');
		expect(Array.isArray(body.builders)).toBe(true);
		expect(body.builders.length).toBeGreaterThanOrEqual(3);
		expect(body.builders.some((b) => b.ours)).toBe(true);
		expect(typeof body.price).toBe('string');
	});
});

describe('GET /v1/private-relay/inspect (free)', () => {
	test('decodes a valid signed tx and previews target builders without relaying', async () => {
		const before = relayCalls.length;
		const r = await appFree.inject({ method: 'GET', url: `/v1/private-relay/inspect?raw_tx=${RAW}` });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.ok).toBe(true);
		expect(body.from).toBe(account.address.toLowerCase());
		expect(body.public_mempool).toBe(false);
		expect(body.would_submit_to.length).toBeGreaterThanOrEqual(3);
		// inspect must NOT relay
		expect(relayCalls.length).toBe(before);
	});

	test('400 invalid_request when raw_tx is missing', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/private-relay/inspect' });
		expect(r.statusCode).toBe(400);
		expect(r.json().error.code).toBe('invalid_request');
	});

	test('returns ok:false for an undecodable blob (still 200, no relay)', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/private-relay/inspect?raw_tx=0xdeadbeef' });
		expect(r.statusCode).toBe(200);
		expect(r.json().ok).toBe(false);
	});
});

describe('POST /v1/premium/private-relay (x402)', () => {
	test('503 paywall_not_configured when the paywall is off', async () => {
		const r = await appFree.inject({ method: 'POST', url: '/v1/premium/private-relay', payload: { raw_tx: RAW } });
		expect(r.statusCode).toBe(503);
		expect(r.json().error.code).toBe('paywall_not_configured');
	});

	test('relays privately when configured (middleware uninstalled), never the public mempool', async () => {
		const before = relayCalls.length;
		const r = await appPaid.inject({ method: 'POST', url: '/v1/premium/private-relay', payload: { raw_tx: RAW } });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.ok).toBe(true);
		expect(body.public_mempool).toBe(false);
		expect(body.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
		expect(body.accepted.length).toBeGreaterThanOrEqual(3);
		// the relay actually fanned out (via the injected fake fetch)
		expect(relayCalls.length).toBeGreaterThan(before);
	});

	test('400 invalid_request when raw_tx is missing or not hex', async () => {
		const r1 = await appPaid.inject({ method: 'POST', url: '/v1/premium/private-relay', payload: {} });
		expect(r1.statusCode).toBe(400);
		expect(r1.json().error.code).toBe('invalid_request');

		const r2 = await appPaid.inject({ method: 'POST', url: '/v1/premium/private-relay', payload: { raw_tx: 'nope' } });
		expect(r2.statusCode).toBe(400);
		expect(r2.json().error.code).toBe('invalid_request');
	});
});

describe('GET / lists the new routes', () => {
	test('descriptor advertises the private-relay endpoints', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/' });
		const joined = r.json().endpoints.join('\n');
		expect(joined).toMatch(/\/v1\/private-relay\/info/);
		expect(joined).toMatch(/\/v1\/private-relay\/inspect/);
		expect(joined).toMatch(/POST \/v1\/premium\/private-relay/);
	});
});
