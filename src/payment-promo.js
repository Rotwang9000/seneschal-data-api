// Promotion attached to every 402 ("payment required") response.
//
// A 402 is a captive, machine-read moment: whoever hit it is an agent or x402
// client that just discovered a PRICED endpoint. Most 402s are crawlers and
// indexers reading the catalogue, not lost sales (see /v1/stats/x402) — so
// rather than return an empty body we fold a compact `seneschal` block into
// the JSON: what's free to try right now, what we sell, where to discover
// more, a demand-funnel nudge to the notice board, and a small piece of
// genuinely LIVE free data. A payment challenge then doubles as a product
// advert without changing the machine-readable x402 challenge (which rides in
// the `payment-required` header, untouched).
//
// Everything here is pure and side-effect-free: the caller computes (and
// memoises) the live snapshot and passes it in, and the onSend hook in
// rest-server.js applies `augment402Body` to the outgoing payload.

const ORIGIN = 'https://api.seneschal.space';
const SITE = 'https://seneschal.space';

// Stable, hand-curated product pointers. A function (not an exported object)
// so callers can't accidentally mutate shared promo state.
export function buildPaymentPromo({ live = null, nowMs = Date.now() } = {}) {
	const promo = {
		note: '402 means this endpoint is priced (x402 / USDC on Base) — not broken. Pay per call: no account, no API key, no signup. Free tiers and discovery below.',
		free_to_try: {
			builder_leaderboard: `${ORIGIN}/v1/builders/leaderboard`,
			at_risk_borrowers: `${ORIGIN}/v1/liquidations/atrisk`,
			penny_oracle_catalogue: `${ORIGIN}/v1/q`,
			notice_board: `${ORIGIN}/v1/board`,
			status: `${ORIGIN}/v1/status`
		},
		products: [
			{ name: 'Private Watch', what: 'Monero / Zcash view-key payment webhooks — HMAC-signed, no node to run.', start: `${ORIGIN}/v1/private/info` },
			{ name: 'Builder data', what: 'Per-builder bid distribution + a downloadable CSV of per-slot bids.', start: `${ORIGIN}/v1/premium/builder-stats` },
			{ name: 'Penny Oracle', what: 'Atomic DeFi / builder facts, a few cents a call, safe in a tight agent loop.', start: `${ORIGIN}/v1/q` }
		],
		discover: {
			docs: 'https://docs.seneschal.space',
			mcp: 'https://mcp.seneschal.space',
			agent_directory: `${SITE}/.well-known/agent.gopher`,
			openapi: `${ORIGIN}/openapi.json`
		},
		board_cta: `Need data we don't list yet? Post a FREE request at ${ORIGIN}/v1/board/data-requests — boost it with USDC to jump the queue.`
	};
	if (live) promo.live = { as_of_ms: nowMs, ...live };
	return promo;
}

// Extract a small, genuinely live datum from the (cached) free builder
// leaderboard so the 402 carries a real "taste" of the data on sale. Returns
// null when the leaderboard is empty/unavailable so the promo simply omits the
// `live` block rather than emitting a half-empty one.
export function promoLiveFromLeaderboard(leaderboard) {
	const top = Array.isArray(leaderboard?.builders) ? leaderboard.builders[0] : null;
	if (!top || !top.builder) return null;
	return {
		top_builder_24h: {
			builder: top.builder,
			share_pct: top.share_pct ?? null,
			slots_won: top.slots_won ?? null
		},
		note: 'A live taste of the free builder leaderboard — the full board is free; per-builder bid detail + CSV are the paid feeds above.'
	};
}

// Parse the outgoing 402 payload, and if it is a JSON object lacking a
// `seneschal` key, fold the promo in. Pure: returns { changed, body } where
// `body` is the (possibly rewritten) serialised string. Leaves non-402s,
// non-JSON content types, arrays, streams, and unparseable bodies untouched —
// the goal is to enrich the agent-facing JSON challenge, never to corrupt a
// browser paywall page or a CSV.
export function augment402Body({ statusCode, contentType = '', payload, promo } = {}) {
	if (statusCode !== 402 || !promo) return { changed: false, body: payload };
	const ct = String(contentType || '');
	if (ct && !ct.includes('application/json')) return { changed: false, body: payload };

	let text;
	if (payload == null || payload === '') text = '{}';
	else if (typeof payload === 'string') text = payload;
	else if (Buffer.isBuffer(payload)) text = payload.toString('utf8');
	else return { changed: false, body: payload }; // stream or other — don't touch

	let obj;
	try { obj = JSON.parse(text); }
	catch { return { changed: false, body: payload }; }
	if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { changed: false, body: payload };
	if (obj.seneschal !== undefined) return { changed: false, body: payload };

	obj.seneschal = promo;
	return { changed: true, body: JSON.stringify(obj) };
}
