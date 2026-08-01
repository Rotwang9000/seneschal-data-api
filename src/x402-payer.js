// Concrete x402 client-side PAYER for the relay.
//
// Wraps a funded Base signer (L2_PRIVATE_KEY) with an x402 client so the relay
// can pay arbitrary x402 endpoints on a user's behalf. This is the same flow
// the self-bootstrap script proved end-to-end (probe the 402 challenge →
// enforce a price cap → settle gaslessly via EIP-3009, the facilitator pays
// gas → read back the settlement tx), generalised to an arbitrary target URL.
//
// The heavy dependencies (the x402 client factory, the viem account, the
// global fetch) are injectable so the pay() logic unit-tests without a key,
// a network, or the @x402 packages being exercised. The relay (in the
// brand-neutral payments-gateway package) consumes this through the small
// { enabled, address, network, pay } contract and never sees the key.

import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm';
import { privateKeyToAccount } from 'viem/accounts';

const DEFAULT_NETWORK = 'eip155:8453';
const DEFAULT_RESPONSE_MAX_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

// ── pure header/challenge helpers (exported for tests) ──────────────

/** Decode the base64-JSON x402 `payment-required` challenge header. */
export function decodeChallengeHeader(headerVal) {
	if (!headerVal) return null;
	try { return JSON.parse(Buffer.from(headerVal, 'base64').toString('utf8')); }
	catch { return null; }
}

/** Pick the `accepts` entry matching `network` (null if none). */
export function pickAccept(challenge, network) {
	const accepts = Array.isArray(challenge?.accepts) ? challenge.accepts : [];
	return accepts.find((a) => a?.network === network) ?? null;
}

/** Atomic price from an accept entry, as BigInt (null when absent). */
export function acceptAmountAtomic(accept) {
	const raw = accept?.amount ?? accept?.maxAmountRequired;
	if (raw == null) return null;
	try { return BigInt(raw); }
	catch { return null; }
}

/** Decode the settlement header; tolerate absence/garbage (→ null). */
export function decodeSettlementHeader(headerVal) {
	if (!headerVal) return null;
	try { return decodePaymentResponseHeader(headerVal); }
	catch { return null; }
}

function buildInit(method, body, signal) {
	const init = { method, redirect: 'error', signal };
	if (body !== undefined && body !== null && method !== 'GET' && method !== 'DELETE') {
		init.headers = { 'content-type': 'application/json' };
		init.body = typeof body === 'string' ? body : JSON.stringify(body);
	}
	return init;
}

function timeoutSignal(timeoutMs) {
	try { return AbortSignal.timeout(timeoutMs); }
	catch { return undefined; } // very old runtimes: no timeout rather than crash
}

async function readBody(res, maxBytes) {
	const contentType = res.headers.get('content-type');
	let text = '';
	try { text = await res.text(); }
	catch { text = ''; }
	let truncated = false;
	if (text.length > maxBytes) { text = text.slice(0, maxBytes); truncated = true; }
	return { status: res.status, contentType: contentType ?? null, body: text, truncated };
}

function disabledPayer(network, reason) {
	return {
		enabled: false,
		address: null,
		network,
		reason: reason ?? 'L2_PRIVATE_KEY not configured',
		async pay() { return { ok: false, reason: 'not_configured' }; }
	};
}

/**
 * Build the payer.
 *
 * @param {object} o
 * @param {string} o.privateKey   funded Base signer key (the float). '' → disabled.
 * @param {string} [o.network]    x402 network id (default Base mainnet).
 * @param {string} [o.usdcAsset]  expected settlement asset address (optional check).
 * @param {number} [o.responseMaxBytes]
 * @param {number} [o.timeoutMs]
 * @param {object} [o.deps]       injection: fetchImpl, privateKeyToAccount,
 *                                makeFetchWithPayment, decodeChallenge, decodeSettlement
 */
export function createX402Payer({
	privateKey,
	network = DEFAULT_NETWORK,
	usdcAsset = '',
	responseMaxBytes = DEFAULT_RESPONSE_MAX_BYTES,
	timeoutMs = DEFAULT_TIMEOUT_MS,
	deps = {}
} = {}) {
	const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
	const toAccount = deps.privateKeyToAccount ?? privateKeyToAccount;
	const decodeChallenge = deps.decodeChallenge ?? decodeChallengeHeader;
	const decodeSettlement = deps.decodeSettlement ?? decodeSettlementHeader;
	const makeFetchWithPayment = deps.makeFetchWithPayment
		?? ((account) => wrapFetchWithPaymentFromConfig(fetchImpl, {
			schemes: [{ network, client: new ExactEvmScheme(account) }]
		}));

	if (!privateKey) return disabledPayer(network);

	let account;
	let fetchWithPayment;
	try {
		account = toAccount(privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`);
		fetchWithPayment = makeFetchWithPayment(account, network);
	} catch (err) {
		return disabledPayer(network, `payer init failed: ${err?.message ?? String(err)}`);
	}

	/**
	 * Pay an x402 endpoint, capped. Resolves to a structured result (never
	 * throws for expected failures):
	 *   { ok:true, paidAtomic, quotedAtomic, txHash, asset, response }
	 *   { ok:false, reason, quotedAtomic?, response? }
	 */
	async function pay({ url, method = 'GET', body, maxAtomic, network: net = network }) {
		// 1. Probe (unpaid) to read the price and enforce the cap before paying.
		let probeRes;
		try { probeRes = await fetchImpl(url, buildInit(method, body, timeoutSignal(timeoutMs))); }
		catch (err) { return { ok: false, reason: 'probe_failed', detail: err?.message ?? String(err) }; }

		const challenge = decodeChallenge(probeRes.headers.get('payment-required'));
		if (probeRes.status !== 402 || !challenge) {
			return { ok: false, reason: 'not_x402', response: { status: probeRes.status, contentType: probeRes.headers.get('content-type') ?? null, body: '', truncated: false } };
		}

		const accept = pickAccept(challenge, net);
		if (!accept) return { ok: false, reason: 'no_accept_for_network' };

		const atomicBig = acceptAmountAtomic(accept);
		if (atomicBig == null) return { ok: false, reason: 'not_x402' };
		const quotedAtomic = Number(atomicBig);

		if (usdcAsset && accept.asset && String(accept.asset).toLowerCase() !== usdcAsset.toLowerCase()) {
			return { ok: false, reason: 'asset_not_accepted', quotedAtomic };
		}
		if (quotedAtomic > Number(maxAtomic)) {
			return { ok: false, reason: 'price_exceeds_max', quotedAtomic };
		}

		// 2. Settle (the x402 client probes again, pays, and re-requests).
		let res;
		try { res = await fetchWithPayment(url, buildInit(method, body, timeoutSignal(timeoutMs))); }
		catch (err) { return { ok: false, reason: 'settlement_failed', quotedAtomic, detail: err?.message ?? String(err) }; }

		const settlement = decodeSettlement(res.headers.get('payment-response') ?? res.headers.get('x-payment-response'));
		const httpOk = res.status >= 200 && res.status < 300;
		const responsePayload = await readBody(res, responseMaxBytes);
		if (!httpOk || settlement?.success === false) {
			return { ok: false, reason: 'settlement_failed', quotedAtomic, response: responsePayload };
		}

		const txHash = settlement?.transaction ?? settlement?.txHash ?? settlement?.transactionHash ?? null;
		return {
			ok: true,
			paidAtomic: quotedAtomic,
			quotedAtomic,
			txHash,
			asset: accept.asset ?? null,
			response: responsePayload
		};
	}

	return { enabled: true, address: account.address, network, pay };
}

export default createX402Payer;
