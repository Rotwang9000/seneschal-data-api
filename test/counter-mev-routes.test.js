// Route-level tests for the counter-MEV surface: the free summary, the
// x402-gated premium feed (503 when unconfigured, data when enabled with the
// middleware uninstalled), and the overview fold-in. Uses a temp snapshot
// file so we never touch the live one.

import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDb } from '../src/db.js';
import { buildApp } from '../src/rest-server.js';

const BAD1 = '0x' + '1'.repeat(40);
const F00 = '0x' + 'f'.repeat(40);

const SNAPSHOT = {
	generated_at_ms: 1765532000000,
	chain: 'ethereum',
	block_window: { from_block: 100, to_block: 399, blocks: 300 },
	bleeding_bots: [
		{ addr: '0xbot1', reverts: 9, gas_burned_eth: 0.5, gas_burned_usd: 1500, dominant_reason: 'TRANSFER_FROM_FAILED', sample_tx: '0xs1' }
	],
	malicious_spenders: [
		// Unverified contract harvesting + sweeping from many victims — a real
		// drainer (the malice flag is what lets it score critical; a verified
		// router with the same behavioural flags would stay low).
		{ address: BAD1, approvals_received: 40, distinct_owners: 31, distinct_victims: 28, transferfrom_sweeps: 25, drained_tokens: ['WETH', 'USDC'], flags: ['mass_approvals', 'transferfrom_sweeps', 'drains_bluechips', 'unverified_source'], sample_tx: '0xsweep' }
	],
	risky_tokens: [
		{ address: F00, symbol: 'fWETH', flags: ['lookalike_symbol', 'event_balance_mismatch'] }
	],
	dangling_approvals: [
		{ owner: '0xo1', spender: BAD1, token: 'weth', allowance: '999', flags: ['spender_flagged', 'unlimited_allowance', 'bluechip_token'] }
	]
};

let db;
let tmpRoot;
let snapshotPath;
let missingPath;
let appFree;
let appPaid;

beforeAll(async () => {
	db = openTestDb();
	tmpRoot = join(tmpdir(), `seneschal-cmev-test-${Date.now()}-${process.pid}`);
	mkdirSync(tmpRoot, { recursive: true });
	snapshotPath = join(tmpRoot, 'counter-mev.json');
	missingPath = join(tmpRoot, 'does-not-exist.json');
	writeFileSync(snapshotPath, JSON.stringify(SNAPSHOT));

	const base = { db, rateLimit: false, logger: false, installX402: false, incomeCfg: { enabled: false, reason: 'test' } };

	appFree = await buildApp({
		...base,
		counterMevSnapshotPath: snapshotPath,
		x402Cfg: { enabled: false, reason: 'no recipient' }
	});

	appPaid = await buildApp({
		...base,
		counterMevSnapshotPath: snapshotPath,
		x402Cfg: {
			enabled: true,
			recipient: '0x1234567890abcdef1234567890abcdef12345678',
			network: 'eip155:8453',
			facilitatorUrl: 'https://x402.org/facilitator',
			routes: {
				'GET /v1/premium/counter-mev': {
					accepts: { scheme: 'exact', payTo: '0x1234567890abcdef1234567890abcdef12345678', price: '$0.05', network: 'eip155:8453', maxTimeoutSeconds: 120 },
					description: 'counter-mev feed',
					mimeType: 'application/json'
				}
			}
		}
	});
});

afterAll(async () => {
	await appFree?.close?.();
	await appPaid?.close?.();
	db?.close?.();
	if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe('GET /v1/counter-mev/summary (free)', () => {
	test('returns the summary when a snapshot is present', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/counter-mev/summary' });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.present).toBe(true);
		expect(body.totals.malicious_spenders).toBe(1);
		expect(body.totals.risky_tokens).toBe(1);
		expect(body.top.malicious_spenders[0].address).toBe(BAD1);
		expect(body.top.malicious_spenders[0].risk_band).toBe('critical');
		expect(body.premium_endpoint).toBe('/v1/premium/counter-mev');
		// free tier must not leak the full flag list in the teaser
		expect(body.top.malicious_spenders[0].flags).toBeUndefined();
	});

	test('reports a freshness verdict (the past-dated fixture is flagged stale)', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/counter-mev/summary' });
		const body = r.json();
		expect(body.freshness).toBeDefined();
		expect(typeof body.freshness.age_s).toBe('number');
		expect(body.freshness.stale).toBe(true); // fixture generated_at_ms is well in the past
	});

	test('degrades to an empty stub when the snapshot is missing', async () => {
		const appMissing = await buildApp({
			db, rateLimit: false, logger: false, installX402: false,
			incomeCfg: { enabled: false, reason: 'test' },
			counterMevSnapshotPath: missingPath,
			x402Cfg: { enabled: false, reason: 'no recipient' }
		});
		const r = await appMissing.inject({ method: 'GET', url: '/v1/counter-mev/summary' });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.present).toBe(false);
		expect(body.totals.malicious_spenders).toBe(0);
		await appMissing.close();
	});
});

describe('GET /v1/premium/counter-mev (x402)', () => {
	test('503 paywall_not_configured when the paywall is off', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/premium/counter-mev' });
		expect(r.statusCode).toBe(503);
		expect(r.json().error.code).toBe('paywall_not_configured');
	});

	test('returns the full feed when configured (middleware uninstalled)', async () => {
		const r = await appPaid.inject({ method: 'GET', url: '/v1/premium/counter-mev' });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.present).toBe(true);
		expect(Array.isArray(body.malicious_spenders)).toBe(true);
		expect(body.malicious_spenders[0].risk_score).toBe(100);
		expect(body.malicious_spenders[0].flags).toContain('transferfrom_sweeps');
		expect(body.methodology).toBeDefined();
		expect(body.freshness).toBeDefined();
		expect(body.freshness.stale_after_s).toBeGreaterThan(0);
	});

	test('honours the category filter', async () => {
		const r = await appPaid.inject({ method: 'GET', url: '/v1/premium/counter-mev?category=tokens' });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(Array.isArray(body.risky_tokens)).toBe(true);
		expect(body.malicious_spenders).toBeUndefined();
	});

	test('rejects a bad category with 400', async () => {
		const r = await appPaid.inject({ method: 'GET', url: '/v1/premium/counter-mev?category=bogus' });
		expect(r.statusCode).toBe(400);
		expect(r.json().error.code).toBe('invalid_request');
	});
});

describe('GET /v1/q/address-risk (penny fact, same scorer as the paid feed)', () => {
	test('503 paywall_not_configured when the paywall is off', async () => {
		const r = await appFree.inject({ method: 'GET', url: `/v1/q/address-risk?addr=${BAD1}` });
		expect(r.statusCode).toBe(503);
		expect(r.json().error.code).toBe('paywall_not_configured');
	});

	test('flags the fixture drainer with the same critical band as the premium feed', async () => {
		const r = await appPaid.inject({ method: 'GET', url: `/v1/q/address-risk?addr=${BAD1}` });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.present).toBe(true);
		expect(body.flagged).toBe(true);
		expect(body.as).toBe('malicious_spender');
		expect(body.risk_score).toBe(100);
		expect(body.risk_band).toBe('critical');
		expect(body.top_flags).toContain('unverified_source');
		expect(body.detail_endpoint).toBe('/v1/premium/counter-mev');
	});

	test('flags the fixture honeypot token', async () => {
		const r = await appPaid.inject({ method: 'GET', url: `/v1/q/address-risk?addr=${F00}` });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.flagged).toBe(true);
		expect(body.as).toBe('honeypot_token');
	});

	test('a clean address answers flagged:false with a 200 (agents branch, not catch)', async () => {
		const clean = '0x' + '9'.repeat(40);
		const r = await appPaid.inject({ method: 'GET', url: `/v1/q/address-risk?addr=${clean}` });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.flagged).toBe(false);
		expect(body.risk_score).toBe(0);
		expect(body.risk_band).toBe('low');
	});

	test('malformed addr → 400 invalid_request', async () => {
		const r = await appPaid.inject({ method: 'GET', url: '/v1/q/address-risk?addr=nope' });
		expect(r.statusCode).toBe(400);
		expect(r.json().error.code).toBe('invalid_request');
	});
});

describe('overview fold-in', () => {
	test('GET /v1/stats/overview embeds the counter_mev summary', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/stats/overview' });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.counter_mev).toBeDefined();
		expect(body.counter_mev.enabled).toBe(true);
		expect(body.counter_mev.totals.malicious_spenders).toBe(1);
	});
});

describe('GET / lists the new routes', () => {
	test('descriptor advertises counter-mev endpoints', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/' });
		const body = r.json();
		const joined = body.endpoints.join('\n');
		expect(joined).toMatch(/\/v1\/counter-mev\/summary/);
		expect(joined).toMatch(/\/v1\/premium\/counter-mev/);
	});
});
