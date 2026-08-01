// Route-level tests for the puzzle-risk surface: the free summary + lookup,
// the x402-gated premium feed (503 when unconfigured, data when enabled with
// the middleware uninstalled). Uses a temp snapshot file so the live one is
// never touched.

import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDb } from '../src/db.js';
import { buildApp } from '../src/rest-server.js';

const AEC7 = '0xaec7e8c221c3fd24e75c996e32289235fd899ebf';
const D7C6 = '0xd7c6d542f3dcdceda845112b8fd567b8f8655805';

const SNAPSHOT = {
	generated_at_ms: 1765532000000,
	chain: 'ethereum',
	head_block: 25375095,
	entries: [
		{ address: AEC7, label: 'TeikhosBounty (~1 ETH)', contract_name: 'TeikhosBounty', funded: true, balance_wei: '1000012026000000000', balance_eth: 1.000012, classification: 'locked_no_payout', has_payout_path: false, pays_solver: false, frontrun_exposed: false, source_analysed: true, payout_kinds: [], notes: ['Funded but no payout path — locked.'] },
		{ address: D7C6, label: 'TeikhosBounty (~0.5 ETH)', contract_name: 'TeikhosBounty', funded: true, balance_wei: '500002026000000000', balance_eth: 0.500002, classification: 'frontrun_bait', has_payout_path: true, pays_solver: true, frontrun_exposed: true, source_analysed: true, payout_kinds: ['selfdestruct'], notes: ['Pays the caller — submit privately.'] }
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
	tmpRoot = join(tmpdir(), `seneschal-puzzle-test-${Date.now()}-${process.pid}`);
	mkdirSync(tmpRoot, { recursive: true });
	snapshotPath = join(tmpRoot, 'puzzle-risk.json');
	missingPath = join(tmpRoot, 'does-not-exist.json');
	writeFileSync(snapshotPath, JSON.stringify(SNAPSHOT));

	const base = { db, rateLimit: false, logger: false, installX402: false, incomeCfg: { enabled: false, reason: 'test' } };

	appFree = await buildApp({ ...base, puzzleRiskSnapshotPath: snapshotPath, x402Cfg: { enabled: false, reason: 'no recipient' } });

	appPaid = await buildApp({
		...base,
		puzzleRiskSnapshotPath: snapshotPath,
		x402Cfg: {
			enabled: true,
			recipient: '0x1234567890abcdef1234567890abcdef12345678',
			network: 'eip155:8453',
			facilitatorUrl: 'https://x402.org/facilitator',
			routes: {
				'GET /v1/premium/puzzle-risk': {
					accepts: { scheme: 'exact', payTo: '0x1234567890abcdef1234567890abcdef12345678', price: '$0.05', network: 'eip155:8453', maxTimeoutSeconds: 120 },
					description: 'puzzle-risk feed',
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

describe('GET /v1/puzzle-risk/summary (free)', () => {
	test('returns the summary when a snapshot is present', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/puzzle-risk/summary' });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.present).toBe(true);
		expect(body.totals.watched).toBe(2);
		expect(body.totals.funded).toBe(2);
		expect(body.totals.eth_locked_no_payout).toBeCloseTo(1.000012, 6);
		expect(body.totals.eth_at_frontrun_risk).toBeCloseTo(0.500002, 6);
		expect(body.top[0].address).toBe(AEC7);
		// the free teaser must not leak the full annotated evidence
		expect(body.top[0].notes).toBeUndefined();
		expect(body.premium_endpoint).toBe('/v1/premium/puzzle-risk');
	});

	test('degrades to an empty stub when the snapshot is missing', async () => {
		const appMissing = await buildApp({
			db, rateLimit: false, logger: false, installX402: false,
			incomeCfg: { enabled: false, reason: 'test' },
			puzzleRiskSnapshotPath: missingPath,
			x402Cfg: { enabled: false, reason: 'no recipient' }
		});
		const r = await appMissing.inject({ method: 'GET', url: '/v1/puzzle-risk/summary' });
		expect(r.statusCode).toBe(200);
		expect(r.json().present).toBe(false);
		await appMissing.close();
	});
});

describe('GET /v1/puzzle-risk/lookup (free)', () => {
	test('returns the verdict for a watched contract', async () => {
		const r = await appFree.inject({ method: 'GET', url: `/v1/puzzle-risk/lookup?address=${D7C6}` });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.watched).toBe(true);
		expect(body.entry.classification).toBe('frontrun_bait');
	});

	test('400 invalid_request for a malformed address', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/puzzle-risk/lookup?address=nope' });
		expect(r.statusCode).toBe(400);
		expect(r.json().error.code).toBe('invalid_request');
	});
});

describe('GET /v1/premium/puzzle-risk (x402)', () => {
	test('503 paywall_not_configured when the paywall is off', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/v1/premium/puzzle-risk' });
		expect(r.statusCode).toBe(503);
		expect(r.json().error.code).toBe('paywall_not_configured');
	});

	test('returns the full annotated feed when configured (middleware uninstalled)', async () => {
		const r = await appPaid.inject({ method: 'GET', url: '/v1/premium/puzzle-risk' });
		expect(r.statusCode).toBe(200);
		const body = r.json();
		expect(body.present).toBe(true);
		expect(Array.isArray(body.entries)).toBe(true);
		expect(body.entries[0].notes).toBeDefined();
		expect(body.methodology).toBeDefined();
		expect(body.freshness.stale_after_s).toBeGreaterThan(0);
	});

	test('honours the classification filter', async () => {
		const r = await appPaid.inject({ method: 'GET', url: '/v1/premium/puzzle-risk?classification=locked_no_payout' });
		const body = r.json();
		expect(body.entries.length).toBe(1);
		expect(body.entries[0].address).toBe(AEC7);
	});

	test('rejects a bad classification with 400', async () => {
		const r = await appPaid.inject({ method: 'GET', url: '/v1/premium/puzzle-risk?classification=bogus' });
		expect(r.statusCode).toBe(400);
		expect(r.json().error.code).toBe('invalid_request');
	});
});

describe('GET / lists the new routes', () => {
	test('descriptor advertises puzzle-risk endpoints', async () => {
		const r = await appFree.inject({ method: 'GET', url: '/' });
		const joined = r.json().endpoints.join('\n');
		expect(joined).toMatch(/\/v1\/puzzle-risk\/summary/);
		expect(joined).toMatch(/\/v1\/premium\/puzzle-risk/);
	});
});
