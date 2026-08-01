// Tests for the data-api x402 client PAYER. The x402 client, the viem
// account, and fetch are all injected, so these exercise the probe → cap →
// settle logic without a key, a network, or real EIP-3009 signing.

import { describe, it, expect, jest } from '@jest/globals';
import {
	createX402Payer,
	pickAccept,
	acceptAmountAtomic,
	decodeChallengeHeader
} from '../src/x402-payer.js';

const NETWORK = 'eip155:8453';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

/** Build a minimal fetch Response stand-in with case-insensitive headers. */
function makeRes({ status = 200, headers = {}, body = '' } = {}) {
	const lower = {};
	for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
	return {
		status,
		headers: { get: (k) => lower[String(k).toLowerCase()] ?? null },
		text: async () => body
	};
}

function challengeHeader(accepts) {
	return JSON.stringify({ accepts });
}

const exactAccept = (over = {}) => ({
	scheme: 'exact', network: NETWORK, maxAmountRequired: '2000', asset: USDC, payTo: '0xmerchant', ...over
});

/**
 * Assemble a payer with injected deps. `probe` is the unpaid first fetch;
 * `settle` is what the wrapped fetch-with-payment returns.
 */
function makePayer({ probe, settle, usdcAsset = '' } = {}) {
	const settleFn = jest.fn(async () => settle ?? makeRes({
		status: 200,
		headers: { 'payment-response': JSON.stringify({ success: true, transaction: '0xtx' }), 'content-type': 'application/json' },
		body: '{"ok":1}'
	}));
	const payer = createX402Payer({
		privateKey: '0x' + '1'.repeat(64),
		network: NETWORK,
		usdcAsset,
		deps: {
			fetchImpl: jest.fn(async () => probe ?? makeRes({ status: 402, headers: { 'payment-required': challengeHeader([exactAccept()]) } })),
			privateKeyToAccount: () => ({ address: '0xPayerFloat' }),
			makeFetchWithPayment: () => settleFn,
			decodeChallenge: (h) => (h ? JSON.parse(h) : null),
			decodeSettlement: (h) => (h ? JSON.parse(h) : null)
		}
	});
	return { payer, settleFn };
}

describe('pure helpers', () => {
	it('pickAccept matches the network', () => {
		const ch = { accepts: [{ network: 'solana' }, exactAccept()] };
		expect(pickAccept(ch, NETWORK).network).toBe(NETWORK);
		expect(pickAccept(ch, 'eip155:1')).toBeNull();
	});
	it('acceptAmountAtomic reads amount or maxAmountRequired', () => {
		expect(acceptAmountAtomic({ maxAmountRequired: '2000' })).toBe(2000n);
		expect(acceptAmountAtomic({ amount: '7' })).toBe(7n);
		expect(acceptAmountAtomic({})).toBeNull();
	});
	it('decodeChallengeHeader decodes base64 JSON and tolerates garbage', () => {
		const enc = Buffer.from(JSON.stringify({ accepts: [] }), 'utf8').toString('base64');
		expect(decodeChallengeHeader(enc)).toEqual({ accepts: [] });
		expect(decodeChallengeHeader('!!notbase64json')).toBeNull();
		expect(decodeChallengeHeader(null)).toBeNull();
	});
});

describe('createX402Payer — disabled', () => {
	it('is inert without a key', async () => {
		const payer = createX402Payer({ privateKey: '' });
		expect(payer.enabled).toBe(false);
		expect(payer.address).toBeNull();
		expect(await payer.pay({ url: 'https://x', maxAtomic: 1000 })).toEqual({ ok: false, reason: 'not_configured' });
	});
});

describe('createX402Payer — pay', () => {
	it('settles when the price is within the cap', async () => {
		const { payer, settleFn } = makePayer();
		expect(payer.enabled).toBe(true);
		expect(payer.address).toBe('0xPayerFloat');
		const out = await payer.pay({ url: 'https://api.example.com/q', maxAtomic: 10_000 });
		expect(out.ok).toBe(true);
		expect(out.paidAtomic).toBe(2000);
		expect(out.quotedAtomic).toBe(2000);
		expect(out.txHash).toBe('0xtx');
		expect(out.response.status).toBe(200);
		expect(settleFn).toHaveBeenCalledTimes(1);
	});

	it('does not settle a non-x402 (200) target', async () => {
		const { payer, settleFn } = makePayer({ probe: makeRes({ status: 200, body: 'free' }) });
		const out = await payer.pay({ url: 'https://api.example.com/free', maxAtomic: 10_000 });
		expect(out.ok).toBe(false);
		expect(out.reason).toBe('not_x402');
		expect(settleFn).not.toHaveBeenCalled();
	});

	it('rejects when no accept matches the network', async () => {
		const { payer } = makePayer({ probe: makeRes({ status: 402, headers: { 'payment-required': challengeHeader([{ network: 'solana', maxAmountRequired: '5' }]) } }) });
		const out = await payer.pay({ url: 'https://api.example.com/q', maxAtomic: 10_000 });
		expect(out.reason).toBe('no_accept_for_network');
	});

	it('rejects when the price exceeds the cap (without settling)', async () => {
		const { payer, settleFn } = makePayer({ probe: makeRes({ status: 402, headers: { 'payment-required': challengeHeader([exactAccept({ maxAmountRequired: '500000' })]) } }) });
		const out = await payer.pay({ url: 'https://api.example.com/q', maxAtomic: 10_000 });
		expect(out.ok).toBe(false);
		expect(out.reason).toBe('price_exceeds_max');
		expect(out.quotedAtomic).toBe(500000);
		expect(settleFn).not.toHaveBeenCalled();
	});

	it('rejects a mismatched settlement asset', async () => {
		const { payer } = makePayer({
			usdcAsset: USDC,
			probe: makeRes({ status: 402, headers: { 'payment-required': challengeHeader([exactAccept({ asset: '0xdeadbeef' })]) } })
		});
		const out = await payer.pay({ url: 'https://api.example.com/q', maxAtomic: 10_000 });
		expect(out.reason).toBe('asset_not_accepted');
	});

	it('reports settlement_failed when the upstream errors after paying', async () => {
		const { payer } = makePayer({ settle: makeRes({ status: 502, headers: { 'payment-response': JSON.stringify({ success: false }) }, body: 'bad gateway' }) });
		const out = await payer.pay({ url: 'https://api.example.com/q', maxAtomic: 10_000 });
		expect(out.ok).toBe(false);
		expect(out.reason).toBe('settlement_failed');
		expect(out.quotedAtomic).toBe(2000);
	});

	it('surfaces a probe network failure', async () => {
		const payer = createX402Payer({
			privateKey: '0x' + '1'.repeat(64),
			network: NETWORK,
			deps: {
				fetchImpl: async () => { throw new Error('dns fail'); },
				privateKeyToAccount: () => ({ address: '0xp' }),
				makeFetchWithPayment: () => async () => makeRes({})
			}
		});
		const out = await payer.pay({ url: 'https://api.example.com/q', maxAtomic: 10_000 });
		expect(out.reason).toBe('probe_failed');
	});
});
