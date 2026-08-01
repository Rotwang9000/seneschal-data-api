// Unit tests for the private transaction relay engine ("Shovel B").
//
// We mint a REAL signed raw tx with viem so the decode + sender-recovery path
// is exercised against genuine bytes, then inject a fake fetch to prove the
// fan-out (a) only ever hits the configured private builders, (b) never a
// public node, and (c) reports per-builder accept/reject honestly.

import { describe, test, expect, beforeAll } from '@jest/globals';
import { privateKeyToAccount } from 'viem/accounts';
import { keccak256 } from 'viem';
import {
	PUBLIC_MEMPOOL,
	RELAY_METHOD,
	DEFAULT_PRIVATE_BUILDERS,
	inspectRawTx,
	buildPrivateSubmissions,
	relayPrivateRawTx,
	describeRelay,
	makeFlashbotsAuthSigner
} from '../src/private-relay.js';

// Well-known throwaway test key (Hardhat account #1). NEVER used for value.
const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const TEST_TO = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

let account;
let RAW;

beforeAll(async () => {
	account = privateKeyToAccount(TEST_KEY);
	RAW = await account.signTransaction({
		to: TEST_TO,
		value: 1n,
		nonce: 7,
		gas: 21000n,
		maxFeePerGas: 2_000_000_000n,
		maxPriorityFeePerGas: 1_000_000_000n,
		chainId: 1,
		type: 'eip1559'
	});
});

describe('the public-mempool invariant', () => {
	test('PUBLIC_MEMPOOL is hard-coded false', () => {
		expect(PUBLIC_MEMPOOL).toBe(false);
	});
	test('no default builder points at a public/full-node mempool RPC', () => {
		// Every default endpoint is a builder/our-rbuilder, not eth_sendRawTransaction
		// to a public node. (Our rbuilder uses RAW but is private — ours:true.)
		for (const b of DEFAULT_PRIVATE_BUILDERS) {
			if (b.method === RELAY_METHOD.RAW) expect(b.ours).toBe(true);
		}
	});
});

describe('inspectRawTx', () => {
	test('decodes a valid signed tx and recovers the sender', async () => {
		const info = await inspectRawTx(RAW);
		expect(info.ok).toBe(true);
		expect(info.from).toBe(account.address.toLowerCase());
		expect(info.to).toBe(TEST_TO.toLowerCase());
		expect(info.hash).toBe(keccak256(RAW));
		expect(info.nonce).toBe(7);
		expect(info.chain_id).toBe(1);
		expect(info.type).toBe('eip1559');
		expect(info.value_wei).toBe('1');
	});

	test('rejects non-hex input', async () => {
		const info = await inspectRawTx('not-a-hex-string');
		expect(info.ok).toBe(false);
		expect(info.error).toMatch(/hex/i);
	});

	test('rejects an undecodable blob', async () => {
		const info = await inspectRawTx('0xdeadbeef');
		expect(info.ok).toBe(false);
	});

	test('rejects an unsigned tx envelope', async () => {
		// A serialized-but-unsigned EIP-1559 envelope has no r/s/v.
		const info = await inspectRawTx('0x02');
		expect(info.ok).toBe(false);
	});
});

describe('buildPrivateSubmissions (pure)', () => {
	test('builds one JSON-RPC payload per default builder with the right method', () => {
		const subs = buildPrivateSubmissions({ rawTx: RAW });
		expect(subs.length).toBe(DEFAULT_PRIVATE_BUILDERS.length);

		const rb = subs.find((s) => s.key === 'seneschal-rbuilder');
		expect(rb.method).toBe(RELAY_METHOD.RAW);
		expect(rb.body.method).toBe('eth_sendRawTransaction');
		expect(rb.body.params).toEqual([RAW]);

		const fb = subs.find((s) => s.key === 'flashbots');
		expect(fb.method).toBe(RELAY_METHOD.PRIVATE_TX);
		expect(fb.body.method).toBe('eth_sendPrivateTransaction');
		expect(fb.body.params[0].tx).toBe(RAW);
		// no head block ⇒ no maxBlockNumber (let the relay default the window)
		expect(fb.body.params[0].maxBlockNumber).toBeUndefined();
	});

	test('adds maxBlockNumber when a head block is known', () => {
		const subs = buildPrivateSubmissions({ rawTx: RAW, headBlock: 100, maxBlocks: 25 });
		const fb = subs.find((s) => s.key === 'flashbots');
		expect(fb.body.params[0].maxBlockNumber).toBe('0x' + (125).toString(16));
	});

	test('emits a bundle target block only when head is known', () => {
		const builders = [{ key: 'b', name: 'B', url: 'https://b.example', method: RELAY_METHOD.BUNDLE, auth: false }];
		expect(buildPrivateSubmissions({ rawTx: RAW, builders }).length).toBe(0); // skipped, no head
		const withHead = buildPrivateSubmissions({ rawTx: RAW, builders, headBlock: 50 });
		expect(withHead[0].body.params[0].blockNumber).toBe('0x' + (51).toString(16));
		expect(withHead[0].body.params[0].txs).toEqual([RAW]);
	});

	test('throws TypeError on non-hex rawTx', () => {
		expect(() => buildPrivateSubmissions({ rawTx: 'nope' })).toThrow(TypeError);
	});
});

describe('relayPrivateRawTx (fan-out)', () => {
	function fakeFetch(behaviour) {
		const calls = [];
		const fn = async (url, init) => {
			calls.push({ url, init });
			const verdict = behaviour(url);
			if (verdict === 'error') return { ok: false, status: 500, json: async () => ({}) };
			if (verdict === 'rpc-error') return { ok: true, status: 200, json: async () => ({ error: { message: 'nonce too low' } }) };
			return { ok: true, status: 200, json: async () => ({ result: '0xbundlehash' }) };
		};
		fn.calls = calls;
		return fn;
	}

	test('fans out to every builder, splits accepted/rejected, never broadcasts publicly', async () => {
		const fetchImpl = fakeFetch((url) => url.includes('titanbuilder') ? 'rpc-error' : 'ok');
		const res = await relayPrivateRawTx(RAW, { fetchImpl, now: () => 123 });

		expect(res.ok).toBe(true);
		expect(res.public_mempool).toBe(false);
		expect(res.tx_hash).toBe(keccak256(RAW));
		expect(res.from).toBe(account.address.toLowerCase());
		expect(res.accepted.sort()).toEqual(['flashbots', 'seneschal-rbuilder']);
		expect(res.rejected).toEqual(['titan']);
		expect(res.submitted_at_ms).toBe(123);

		// every URL hit is one of our configured builders — never a public node
		const allowed = new Set(DEFAULT_PRIVATE_BUILDERS.map((b) => b.url));
		for (const c of fetchImpl.calls) expect(allowed.has(c.url)).toBe(true);
	});

	test('reports ok:false (not throw) when every builder rejects, still no public broadcast', async () => {
		const fetchImpl = fakeFetch(() => 'error');
		const res = await relayPrivateRawTx(RAW, { fetchImpl });
		expect(res.ok).toBe(false);
		expect(res.public_mempool).toBe(false);
		expect(res.accepted).toEqual([]);
		expect(res.note).toMatch(/NOT broadcast publicly/i);
	});

	test('invalid raw tx returns ok:false without any fetch', async () => {
		const fetchImpl = fakeFetch(() => 'ok');
		const res = await relayPrivateRawTx('0xnotatx', { fetchImpl });
		expect(res.ok).toBe(false);
		expect(res.public_mempool).toBe(false);
		expect(fetchImpl.calls.length).toBe(0);
	});

	test('attaches X-Flashbots-Signature only to auth builders when a signer is given', async () => {
		const fetchImpl = fakeFetch(() => 'ok');
		const authSigner = makeFlashbotsAuthSigner(TEST_KEY);
		expect(typeof authSigner).toBe('function');
		await relayPrivateRawTx(RAW, { fetchImpl, authSigner });

		for (const c of fetchImpl.calls) {
			const builder = DEFAULT_PRIVATE_BUILDERS.find((b) => b.url === c.url);
			const hdr = c.init.headers['X-Flashbots-Signature'];
			if (builder.auth) {
				expect(typeof hdr).toBe('string');
				expect(hdr.startsWith(account.address)).toBe(true);
			} else {
				expect(hdr).toBeUndefined();
			}
		}
	});
});

describe('makeFlashbotsAuthSigner', () => {
	test('returns null without a valid key', () => {
		expect(makeFlashbotsAuthSigner('')).toBeNull();
		expect(makeFlashbotsAuthSigner('0x1234')).toBeNull();
		expect(makeFlashbotsAuthSigner(null)).toBeNull();
	});

	test('signs as address:sig over keccak256(body)', async () => {
		const signer = makeFlashbotsAuthSigner(TEST_KEY);
		const header = await signer('{"jsonrpc":"2.0"}');
		const [addr, sig] = header.split(':');
		expect(addr.toLowerCase()).toBe(account.address.toLowerCase());
		expect(sig.startsWith('0x')).toBe(true);
		expect(sig.length).toBe(132); // 65-byte ECDSA sig
	});
});

describe('describeRelay (free metadata)', () => {
	test('advertises the invariant, builders and premium endpoint', () => {
		const d = describeRelay({ price: '$0.50' });
		expect(d.public_mempool).toBe(false);
		expect(d.premium_endpoint).toBe('/v1/premium/private-relay');
		expect(d.builders.length).toBe(DEFAULT_PRIVATE_BUILDERS.length);
		expect(d.builders.find((b) => b.ours)).toBeTruthy();
		expect(d.price).toBe('$0.50');
		expect(d.request.method).toBe('POST');
	});
});
