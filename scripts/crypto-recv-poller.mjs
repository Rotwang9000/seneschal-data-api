#!/usr/bin/env node
// Privacy-coin receive-poller driver.
//
// On each run it:
//   1. Scans OUR receiving wallet(s) through NFPT, matches incoming
//      Monero/Zcash payments to open top-up quotes, counts
//      confirmations, and credits the matching watch at the quote's
//      locked rate.
//   2. Runs the merchant-checkout tick: scans MERCHANT wallets that
//      have open checkout invoices (bounded from each watch's last
//      scanned height), matches invoice payments, settles them, debits
//      the flat settlement fee and fires invoice_* webhooks.
// Designed to be driven by a systemd .timer every ~60s.
//
// We hold ONLY view keys — never spend keys — so this process can see
// payments but can never move funds. That's the same no-custody
// posture the product sells.
//
// Configuration is via env, mirroring the REST server. A chain is only
// polled for top-ups when BOTH its receive address and view key are set:
//   SENESCHAL_XMR_RECV_ADDRESS + SENESCHAL_XMR_RECV_VIEW_KEY
//   SENESCHAL_ZEC_RECV_ADDRESS + SENESCHAL_ZEC_RECV_UFVK
// The checkout tick additionally needs PRIVATE_WATCH_ENCRYPTION_KEY to
// decrypt merchant view keys (skipped, with a log line, when unset).
// Optional: SENESCHAL_ZEC_RECV_BIRTHDAY_HEIGHT, SENESCHAL_XMR_RECV_FROM_HEIGHT,
//           CRYPTO_TOPUP_XMR_CONFIRMATIONS, CRYPTO_TOPUP_ZEC_CONFIRMATIONS,
//           CHECKOUT_SETTLE_FEE_ATOMIC, CHECKOUT_MAX_WATCHES_PER_TICK,
//           PRIVATE_WATCH_DB, NFPT_BASE_URL, NFPT_API_KEY.

import config from '../src/config.js';
import gatewayConfig from 'payments-gateway/config';
import { openWatchDb } from '../src/private-watch-store.js';
import { ensureCryptoTopupSchema } from '../src/crypto-topup-store.js';
import { createNfptClient, scanReceiving } from '../src/private-watch-nfpt.js';
import { runCryptoRecvTick, makeWatchCreditApplier } from '../src/crypto-recv-poller.js';
import { parseMasterKey, decryptViewKey } from '../src/private-watch-crypto.js';
import { deliverWebhook } from '../src/private-watch-poller.js';
import { ensureCheckoutSchema } from 'payments-gateway/merchant-checkout-store';
import { runCheckoutTick, makeWalletScanner } from 'payments-gateway/merchant-checkout-poller';
import { ensureDonationOverlaySchema } from 'payments-gateway/donation-overlay-store';
import {
	runOverlayTick,
	makeOverlayScanner,
	makeOverlayCreditApplier
} from 'payments-gateway/donation-overlay-poller';

// NU6 activation height — a safe default Zcash birthday so an
// unconfigured birthday never triggers a multi-hour autoDetect walk.
const ZEC_NU6_BIRTHDAY = 3_042_000;

// Poll NFPT scan-job status every 4 s rather than the 1.5 s library default.
// This poller only runs every ~60 s, so sub-second granularity buys nothing,
// and the slower cadence keeps two chains' continuous polling comfortably
// under NFPT's per-IP job-status budget (was exhausting it → HTTP 429).
const NFPT_POLL_INTERVAL_MS = 4_000;

function logJson(level, obj) {
	process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), level, ...obj })}\n`);
}

function configuredChains() {
	const chains = [];
	if (config.xmrRecvAddress && config.xmrRecvViewKey) chains.push('monero');
	if (config.zecRecvAddress && config.zecRecvUfvk) chains.push('zcash');
	return chains;
}

function makeScan(nfptClient) {
	return async (chain) => {
		if (chain === 'monero') {
			return scanReceiving(nfptClient, {
				chain: 'monero',
				address: config.xmrRecvAddress,
				viewKey: config.xmrRecvViewKey,
				fromHeight: config.xmrRecvFromHeight > 0 ? config.xmrRecvFromHeight : undefined,
				pollIntervalMs: NFPT_POLL_INTERVAL_MS
			});
		}
		return scanReceiving(nfptClient, {
			chain: 'zcash',
			address: config.zecRecvAddress,
			viewKey: config.zecRecvUfvk,
			birthdayHeight: config.zecRecvBirthdayHeight > 0 ? config.zecRecvBirthdayHeight : ZEC_NU6_BIRTHDAY,
			pollIntervalMs: NFPT_POLL_INTERVAL_MS
		});
	};
}

async function runCheckout(db, nfptClient, logger) {
	if (!config.privateWatchEncryptionKey) {
		logJson('info', { event: 'checkout_tick_skipped', reason: 'PRIVATE_WATCH_ENCRYPTION_KEY not set' });
		return;
	}
	let masterKey;
	try { masterKey = parseMasterKey(config.privateWatchEncryptionKey); }
	catch (err) {
		logJson('error', { event: 'checkout_tick_skipped', reason: `parseMasterKey: ${err?.message ?? err}` });
		return;
	}
	ensureCheckoutSchema(db);
	try {
		const summary = await runCheckoutTick({
			db,
			decryptViewKey: (ct) => decryptViewKey(ct, masterKey),
			scanWallet: makeWalletScanner(nfptClient, { pollIntervalMs: NFPT_POLL_INTERVAL_MS }),
			deliverWebhookImpl: (opts) => deliverWebhook(opts),
			confirmations: {
				monero: config.cryptoTopupXmrConfirmations,
				zcash: config.cryptoTopupZecConfirmations
			},
			settleFeeAtomic: gatewayConfig.checkoutSettleFeeAtomic,
			maxWatchesPerTick: gatewayConfig.checkoutMaxWatchesPerTick,
			logger
		});
		logJson('info', { event: 'checkout_tick', ...summary });
	}
	catch (err) {
		logJson('error', { event: 'checkout_tick_failed', message: err?.message ?? String(err), stack: err?.stack });
	}
}

async function runOverlays(db, nfptClient, logger) {
	if (!config.privateWatchEncryptionKey) {
		logJson('info', { event: 'overlay_tick_skipped', reason: 'PRIVATE_WATCH_ENCRYPTION_KEY not set' });
		return;
	}
	let masterKey;
	try { masterKey = parseMasterKey(config.privateWatchEncryptionKey); }
	catch (err) {
		logJson('error', { event: 'overlay_tick_skipped', reason: `parseMasterKey: ${err?.message ?? err}` });
		return;
	}
	try {
		const summary = await runOverlayTick({
			db,
			decryptViewKey: (ct) => decryptViewKey(ct, masterKey),
			scanWallet: makeOverlayScanner(nfptClient, { pollIntervalMs: NFPT_POLL_INTERVAL_MS }),
			maxOverlaysPerTick: gatewayConfig.overlayMaxPerTick,
			logger
		});
		logJson('info', { event: 'overlay_tick', ...summary });
	}
	catch (err) {
		logJson('error', { event: 'overlay_tick_failed', message: err?.message ?? String(err), stack: err?.stack });
	}
}

async function main() {
	const chains = configuredChains();
	const db = openWatchDb(config.privateWatchDbPath);
	ensureCryptoTopupSchema(db);
	ensureDonationOverlaySchema(db);
	const nfptClient = createNfptClient({
		baseUrl: config.nfptBaseUrl,
		apiKey: config.nfptApiKey,
		timeoutMs: config.nfptTimeoutMs,
		fetchImpl: globalThis.fetch
	});
	const logger = {
		info: (obj, msg) => logJson('info', { msg, ...flatten(obj) }),
		warn: (obj, msg) => logJson('warn', { msg, ...flatten(obj) }),
		error: (obj, msg) => logJson('error', { msg, ...flatten(obj) })
	};

	let exitCode = 0;
	if (chains.length === 0) {
		logJson('info', { event: 'crypto_recv_tick_skipped', reason: 'no XMR/ZEC receiving wallet configured' });
	}
	else {
		// Credit applier: watches first, then donation overlays (their
		// funding quotes share crypto_topup_quotes with the overlay id
		// in the watch_id column).
		const watchApplier = makeWatchCreditApplier(db);
		const overlayApplier = makeOverlayCreditApplier(db);
		const applyCredit = (args) => {
			const res = watchApplier(args);
			if (res.ok || res.reason !== 'not_found') return res;
			return overlayApplier(args);
		};
		try {
			const summary = await runCryptoRecvTick({
				db,
				chains,
				scan: makeScan(nfptClient),
				applyCredit,
				confirmations: {
					monero: config.cryptoTopupXmrConfirmations,
					zcash: config.cryptoTopupZecConfirmations
				},
				logger
			});
			logJson('info', { event: 'crypto_recv_tick', chains, ...summary });
		}
		catch (err) {
			logJson('error', { event: 'crypto_recv_tick_failed', message: err?.message ?? String(err), stack: err?.stack });
			exitCode = 2;
		}
	}

	// Merchant-checkout invoices ride the same timer: even when our own
	// receiving wallet is unconfigured, merchant wallets still get scanned.
	await runCheckout(db, nfptClient, logger);
	// Donation overlays: scan streamer wallets for new incoming notes.
	await runOverlays(db, nfptClient, logger);
	process.exit(exitCode);
}

function flatten(obj) {
	if (!obj || typeof obj !== 'object') return {};
	return obj;
}

main().catch((err) => {
	logJson('error', { event: 'crypto_recv_poller_fatal', message: err?.message ?? String(err), stack: err?.stack });
	process.exit(3);
});
