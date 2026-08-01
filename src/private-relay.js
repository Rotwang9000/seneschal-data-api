// Private transaction relay — "Shovel B".
//
// The general product the puzzle/bounty feed pointed at: a way to land a
// signed transaction WITHOUT ever touching the public mempool, so a generalised
// front-runner can't copy your calldata, bid higher gas, and steal the outcome
// (the exact risk @rebel0x0 warned puzzle-solvers about — but it applies to any
// sensitive tx: a bounty/CTF claim, a large approval revoke, an NFT mint, a
// liquidation, a first-touch interaction).
//
// Trust model — the user keeps custody:
//   • The user signs the tx LOCALLY and hands us only the signed raw bytes.
//     We never see a private key and cannot alter the tx (any change breaks the
//     signature). We validate it, recover the sender, and forward the exact
//     bytes to private block-builder endpoints + our own rbuilder.
//   • Invariant: we NEVER call eth_sendRawTransaction against a PUBLIC node /
//     public mempool. PUBLIC_MEMPOOL is hard-coded false and asserted in tests.
//   • We do not simulate or endorse the tx; we relay it privately. Inclusion is
//     best-effort across builders (return value lists who accepted it).
//
// Everything here is pure except relayPrivateRawTx (the one I/O seam: fetch +
// optional auth signing are injected, so the parse/build logic is unit-tested
// offline with a fake fetch).

import { parseTransaction, keccak256, recoverTransactionAddress, isHex, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

// HARD INVARIANT. This module exists precisely to keep a tx out of the public
// mempool; nothing here may ever broadcast publicly. Asserted in tests.
export const PUBLIC_MEMPOOL = false;

// How a builder accepts a PRE-SIGNED raw tx privately:
//   eth_sendPrivateTransaction  Flashbots-style: params [{ tx, maxBlockNumber? }]
//   eth_sendRawTransaction      plain raw bytes (our rbuilder accepts this)
//   eth_sendBundle              single-tx bundle: params [{ txs:[raw], blockNumber }]
export const RELAY_METHOD = Object.freeze({
	PRIVATE_TX: 'eth_sendPrivateTransaction',
	RAW: 'eth_sendRawTransaction',
	BUNDLE: 'eth_sendBundle'
});

// Default private builder set. Our own rbuilder is always first (we control it,
// it never gossips to the public mempool); then the two big builders that
// reliably accept a PRE-SIGNED private tx via eth_sendPrivateTransaction
// (matches supportsPrivateTx in the bot's BUILDER_RELAYS registry). Extend via
// the TX_RELAY_BUILDERS env / buildOpts.builders. URLs are public.
export const DEFAULT_PRIVATE_BUILDERS = Object.freeze([
	{ key: 'seneschal-rbuilder', name: 'Seneschal rbuilder', url: 'http://127.0.0.1:8647', method: RELAY_METHOD.RAW, auth: false, ours: true },
	{ key: 'flashbots', name: 'Flashbots', url: 'https://relay.flashbots.net', method: RELAY_METHOD.PRIVATE_TX, auth: true },
	{ key: 'titan', name: 'Titan', url: 'https://rpc.titanbuilder.xyz', method: RELAY_METHOD.PRIVATE_TX, auth: true }
]);

// Relays valid for ~this many blocks if the caller doesn't say otherwise.
const DEFAULT_MAX_BLOCKS = 25;
const DEFAULT_TIMEOUT_MS = 8_000;
const ADDR0 = '0x0000000000000000000000000000000000000000';

/**
 * Validate + decode a signed raw transaction. Async (sender recovery is async).
 * Pure w.r.t. its input — no network, no clock.
 * @returns {Promise<{ok:boolean, error?:string, hash?:string, from?:string,
 *   to?:string, nonce?:number, chain_id?:number, type?:string,
 *   value_wei?:string, gas?:string}>}
 */
export async function inspectRawTx(rawTx) {
	if (!isHex(rawTx)) return { ok: false, error: 'raw_tx must be 0x-prefixed hex' };
	if (rawTx.length < 4) return { ok: false, error: 'raw_tx too short' };
	let parsed;
	try {
		parsed = parseTransaction(rawTx);
	} catch (err) {
		return { ok: false, error: `undecodable raw tx: ${err?.shortMessage ?? err?.message ?? String(err)}` };
	}
	// A signed tx must carry a signature. parseTransaction surfaces it as r/s
	// (+ v or yParity); without it we'd be relaying an unsigned envelope.
	const signed = parsed.r !== undefined && parsed.s !== undefined &&
		(parsed.v !== undefined || parsed.yParity !== undefined);
	if (!signed) return { ok: false, error: 'raw_tx is not signed (no r/s/v)' };

	let from;
	try {
		from = await recoverTransactionAddress({ serializedTransaction: rawTx });
	} catch (err) {
		return { ok: false, error: `signature does not recover a sender: ${err?.shortMessage ?? err?.message ?? String(err)}` };
	}

	return {
		ok: true,
		hash: keccak256(rawTx),
		from: String(from).toLowerCase(),
		to: parsed.to ? String(parsed.to).toLowerCase() : null,
		nonce: typeof parsed.nonce === 'number' ? parsed.nonce : null,
		chain_id: parsed.chainId ?? null,
		type: parsed.type ?? 'legacy',
		value_wei: parsed.value !== undefined ? parsed.value.toString() : '0',
		gas: parsed.gas !== undefined ? parsed.gas.toString() : null
	};
}

function hexBlock(n) {
	return '0x' + Number(n).toString(16);
}

/**
 * Build the per-builder JSON-RPC payloads for a signed raw tx. Pure.
 * @param {object} opts
 *   rawTx       0x signed tx
 *   builders    builder descriptors (default DEFAULT_PRIVATE_BUILDERS)
 *   headBlock   current head (optional) — enables maxBlockNumber / bundle block
 *   maxBlocks   validity window in blocks (default 25)
 * @returns {Array<{key,name,url,method,auth,body}>}
 */
export function buildPrivateSubmissions({ rawTx, builders = DEFAULT_PRIVATE_BUILDERS, headBlock = null, maxBlocks = DEFAULT_MAX_BLOCKS } = {}) {
	if (!isHex(rawTx)) throw new TypeError('rawTx must be 0x-prefixed hex');
	const head = Number.isInteger(headBlock) && headBlock > 0 ? headBlock : null;
	const out = [];
	for (const b of builders) {
		let params;
		if (b.method === RELAY_METHOD.RAW) {
			params = [rawTx];
		} else if (b.method === RELAY_METHOD.PRIVATE_TX) {
			const tx = { tx: rawTx };
			if (head) tx.maxBlockNumber = hexBlock(head + maxBlocks);
			params = [tx];
		} else if (b.method === RELAY_METHOD.BUNDLE) {
			// eth_sendBundle needs an explicit target block; only emit it when we
			// know the head (otherwise the builder would reject blockNumber 0).
			if (!head) continue;
			params = [{ txs: [rawTx], blockNumber: hexBlock(head + 1) }];
		} else {
			continue; // unknown method — skip rather than emit a malformed call
		}
		out.push({
			key: b.key,
			name: b.name ?? b.key,
			url: b.url,
			method: b.method,
			auth: Boolean(b.auth),
			ours: Boolean(b.ours),
			body: { jsonrpc: '2.0', id: 1, method: b.method, params }
		});
	}
	return out;
}

async function postOne(sub, { fetchImpl, authSigner, timeoutMs }) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const headers = { 'content-type': 'application/json' };
		// Flashbots-family builders read X-Flashbots-Signature for reputation
		// (address:sig over keccak of the body). Optional — without it the tx is
		// still accepted, just at lower priority. We sign with OUR relay key, not
		// the user's; it only identifies the relay, never the payload's owner.
		const raw = JSON.stringify(sub.body);
		if (sub.auth && typeof authSigner === 'function') {
			try {
				const sig = await authSigner(raw);
				if (sig) headers['X-Flashbots-Signature'] = sig;
			} catch { /* unsigned fallback */ }
		}
		const res = await fetchImpl(sub.url, { method: 'POST', headers, body: raw, signal: ctrl.signal });
		if (!res || !res.ok) return { builder: sub.key, name: sub.name, ours: sub.ours, ok: false, error: `http ${res?.status ?? 'error'}` };
		let json = null;
		try { json = await res.json(); } catch { /* some builders return empty 200 */ }
		if (json && json.error) return { builder: sub.key, name: sub.name, ours: sub.ours, ok: false, error: json.error?.message ?? String(json.error) };
		return { builder: sub.key, name: sub.name, ours: sub.ours, ok: true, result: json?.result ?? null };
	} catch (err) {
		return { builder: sub.key, name: sub.name, ours: sub.ours, ok: false, error: err?.name === 'AbortError' ? 'timeout' : (err?.message ?? String(err)) };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Relay a signed raw tx privately: validate, fan out to private builders + our
 * rbuilder, NEVER the public mempool. The one I/O seam (fetch + authSigner
 * injected). Never throws — returns a structured result.
 */
export async function relayPrivateRawTx(rawTx, {
	fetchImpl = (typeof fetch !== 'undefined' ? fetch : null),
	builders = DEFAULT_PRIVATE_BUILDERS,
	headBlock = null,
	maxBlocks = DEFAULT_MAX_BLOCKS,
	authSigner = null,
	timeoutMs = DEFAULT_TIMEOUT_MS,
	now = Date.now
} = {}) {
	const info = await inspectRawTx(rawTx);
	if (!info.ok) {
		return { ok: false, public_mempool: PUBLIC_MEMPOOL, error: info.error, accepted: [], results: [] };
	}
	if (!fetchImpl) {
		return { ok: false, public_mempool: PUBLIC_MEMPOOL, error: 'no fetch implementation', tx_hash: info.hash, accepted: [], results: [] };
	}
	const subs = buildPrivateSubmissions({ rawTx, builders, headBlock, maxBlocks });
	const results = await Promise.all(subs.map((s) => postOne(s, { fetchImpl, authSigner, timeoutMs })));
	const accepted = results.filter((r) => r.ok).map((r) => r.builder);
	const rejected = results.filter((r) => !r.ok).map((r) => r.builder);
	return {
		ok: accepted.length > 0,
		public_mempool: PUBLIC_MEMPOOL,        // always false — the whole point
		submitted_at_ms: now(),
		tx_hash: info.hash,
		from: info.from,
		to: info.to,
		chain_id: info.chain_id,
		type: info.type,
		value_wei: info.value_wei,
		nonce: info.nonce,
		target_blocks: Number.isInteger(headBlock) && headBlock > 0 ? { from: headBlock + 1, to: headBlock + maxBlocks } : null,
		builders_tried: subs.length,
		accepted,
		rejected,
		results,
		note: accepted.length > 0
			? 'Submitted privately to the builders above; it never entered the public mempool. Watch tx_hash for inclusion (a private tx only lands if a block one of these builders wins includes it).'
			: 'No builder accepted the tx — check it is correctly signed, funded and nonce-valid. It was NOT broadcast publicly.'
	};
}

/**
 * Build an optional X-Flashbots-Signature signer from a relay-owned private
 * key. The header is `address:sig` where sig is an EIP-191 personal-sign of
 * keccak256(body) — matching the bot's FlashbotsBundleSender.signFlashbotsPayload
 * scheme. This key signs ONLY the relay's reputation header, never the user's
 * payload (which is already signed and immutable). Returns null when no key is
 * configured, in which case txs go out unauthenticated (still accepted, lower
 * priority). Never throws on a bad key — returns null.
 */
export function makeFlashbotsAuthSigner(privateKey) {
	if (!privateKey || !isHex(privateKey) || privateKey.length !== 66) return null;
	let account;
	try { account = privateKeyToAccount(privateKey); } catch { return null; }
	return async function authSigner(body) {
		const digest = keccak256(toBytes(body));
		const sig = await account.signMessage({ message: digest });
		return `${account.address}:${sig}`;
	};
}

/**
 * Free metadata describing the relay (no payment). Pure.
 */
export function describeRelay({ builders = DEFAULT_PRIVATE_BUILDERS, price = null } = {}) {
	return {
		service: 'Seneschal private transaction relay',
		public_mempool: PUBLIC_MEMPOOL,
		what: 'POST a locally-signed raw transaction; we forward it only to private block builders (+ our own rbuilder), never the public mempool, so it cannot be front-run. You keep custody — we never see your key.',
		premium_endpoint: '/v1/premium/private-relay',
		request: { method: 'POST', body: { raw_tx: '0x<your locally-signed transaction>' } },
		builders: builders.map((b) => ({ key: b.key, name: b.name ?? b.key, method: b.method, ours: Boolean(b.ours) })),
		price,
		caveats: [
			'We do not simulate or endorse the transaction — we relay it privately, as signed.',
			'Inclusion is best-effort: a private tx only lands if one of these builders wins the block.',
			'Sign locally; never share a private key. Only the signed raw bytes are sent.'
		]
	};
}
