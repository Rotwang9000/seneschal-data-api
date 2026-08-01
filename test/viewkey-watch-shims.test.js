// What the src/*.js viewkey-watch shims are actually responsible for.
//
// The private-watch implementation lives in the open-source `viewkey-watch`
// package and is tested there, against the real code, by a suite that is a
// strict superset of what this service used to re-test. This file replaces
// nine frozen copies of that suite (~2,800 lines) which asserted the
// LIBRARY's internal behaviour through our re-export shims. They caught
// nothing the package's own tests did not, and every deliberate change
// upstream broke them: bumping 0.1.2 -> 0.5.1 failed four of them purely
// because over-payments now credit what was actually sent, a settled quote
// stays matchable inside the grace window, and startOrchardJob reports its
// queue position.
//
// So this suite tests the two things that ARE ours:
//
//  1. The CONTRACT — every symbol scripts/*.mjs and src/*.js import from a
//     shim still resolves. That is the real value the duplicates provided:
//     a bad version bump fails here rather than at 03:00 in a poller tick.
//     It does not pin behaviour, so upstream stays free to change.
//
//  2. The BRANDING the shims bind. Seneschal's webhook headers and service
//     strings are OUR wire contract with receivers who already verify
//     x-seneschal-signature; the package defaults to vendor-neutral names.

import { describe, test, expect } from '@jest/globals';

import * as store from '../src/private-watch-store.js';
import * as crypto_ from '../src/private-watch-crypto.js';
import * as nfpt from '../src/private-watch-nfpt.js';
import * as topup from '../src/crypto-topup-store.js';
import * as recv from '../src/crypto-recv-poller.js';
import * as poller from '../src/private-watch-poller.js';
import {
	buildPrivateInfo,
	buildSeneschalNoticeBoards,
	SENESCHAL_SERVICE_NAME,
	SENESCHAL_SIGNATURE_HEADER,
	SENESCHAL_WEBHOOK_HEADER_PREFIX,
	SENESCHAL_WEBHOOK_USER_AGENT
} from '../src/private-watch.js';

// Exactly the names scripts/private-watch-poller.mjs and
// scripts/crypto-recv-poller.mjs import. Keep in step with those files.
const CONTRACT = {
	'private-watch-store': [store, ['openWatchDb', 'getWatch']],
	'private-watch-crypto': [crypto_, ['parseMasterKey', 'decryptViewKey', 'signWebhookBody']],
	'private-watch-nfpt': [nfpt, ['createNfptClient', 'scanReceiving', 'startOrchardJob', 'scanHistorical']],
	'crypto-topup-store': [topup, ['ensureCryptoTopupSchema', 'listMatchable', 'claimPayment']],
	'crypto-recv-poller': [recv, ['runCryptoRecvTick', 'makeWatchCreditApplier', 'creditCentsFor']],
	'private-watch-poller': [poller, ['runPollerTick', 'deliverWebhook', 'POLLER_CONSTANTS']]
};

describe('shim contract — a bad viewkey-watch bump fails here, not in a poller tick', () => {
	for (const [name, [mod, symbols]] of Object.entries(CONTRACT)) {
		test(`${name} re-exports what our scripts import`, () => {
			for (const s of symbols) {
				expect(`${name}.${s}: ${typeof mod[s]}`).not.toBe(`${name}.${s}: undefined`);
			}
		});
	}
});

describe('Seneschal branding bound by the shims', () => {
	test('deliverWebhook signs with x-seneschal headers, not the package defaults', async () => {
		// Receivers already verify these exact names; the package would
		// otherwise send x-viewkey-*.
		let captured = null;
		const fetchImpl = async (url, init) => {
			captured = { url, init };
			return { status: 200, text: async () => 'ok' };
		};
		const body = JSON.stringify({ hello: 'world' });
		const secret = '3a'.repeat(32);

		const r = await poller.deliverWebhook({
			url: 'https://example.com/hook',
			body,
			secret,
			watchId: 'w1',
			fetchImpl
		});

		expect(r.ok).toBe(true);
		expect(captured.init.headers['x-seneschal-watch-id']).toBe('w1');
		const sig = captured.init.headers['x-seneschal-signature'];
		expect(sig).toBe(`sha256=${crypto_.signWebhookBody(body, secret)}`);
		expect(captured.init.headers['user-agent']).toBe(SENESCHAL_WEBHOOK_USER_AGENT);
	});

	test('a per-call override still wins over the bound default', async () => {
		let captured = null;
		const fetchImpl = async (url, init) => {
			captured = { url, init };
			return { status: 200, text: async () => 'ok' };
		};
		await poller.deliverWebhook({
			url: 'https://example.com/hook',
			body: '{}',
			secret: '00'.repeat(32),
			watchId: 'w1',
			headerPrefix: 'x-other',
			fetchImpl
		});
		expect(captured.init.headers['x-other-watch-id']).toBe('w1');
		expect(captured.init.headers['x-seneschal-watch-id']).toBeUndefined();
	});

	test('buildPrivateInfo carries the Seneschal service name and signature header', () => {
		const info = buildPrivateInfo();
		const flat = JSON.stringify(info);
		expect(flat).toContain(SENESCHAL_SERVICE_NAME);
		expect(flat).toContain(SENESCHAL_SIGNATURE_HEADER);
		expect(SENESCHAL_SIGNATURE_HEADER.toLowerCase())
			.toBe(`${SENESCHAL_WEBHOOK_HEADER_PREFIX}-signature`);
	});

	test('caller options still override the bound branding', () => {
		const info = buildPrivateInfo({ serviceName: 'Something Else' });
		expect(JSON.stringify(info)).toContain('Something Else');
	});

	test('notice boards are a fresh unshared copy each call', () => {
		// Callers hand these straight to the gateway, which may mutate them.
		const a = buildSeneschalNoticeBoards();
		const b = buildSeneschalNoticeBoards();
		expect(a).toEqual(b);
		expect(a).not.toBe(b);
		a[0].title = 'mutated';
		expect(buildSeneschalNoticeBoards()[0].title).not.toBe('mutated');
		expect(new Set(a.map(x => x.id)).size).toBe(a.length);
	});
});
