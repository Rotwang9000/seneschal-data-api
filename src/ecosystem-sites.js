// Ecosystem site catalogue — the single source of truth for the Gopher-over-
// HTTPS discovery cards. Both consumers read from here so the content lives in
// exactly one place:
//   * the live hub directory (services/data-api/src/gopher-directory.js), which
//     serves it server-side under /.well-known/agent/<key>/{about,agents,actions}
//   * the static card generator (scripts/gen-ecosystem-gopher-cards.mjs), which
//     emits each satellite site's own /.well-known/agent.gopher plus
//     /.well-known/agent/<section>.gopher drill-ins.
//
// The standard each card follows ("About / Agents / Actions / Links"):
//   identity        i  one or two lines: what this is, in a breath
//   About      1 -> 0  prose a human or agent can READ in-client (no web tab)
//   Agents     1 -> 0  the llms.txt-style agent guide, READ in-client
//   Actions    1 -> 1  the things you can actually DO *in the client* (pay,
//                      drill into a gopher card, search). NEVER a bare web link
//                      that just opens a browser tab — those live under Links.
//                      Omitted entirely when a site has no in-client action yet.
//   Links      h ...   external URLs (site, app, MCP, source). These leave the
//                      gopher world; a client opens them in a new tab (on the
//                      user's explicit say-so) rather than drilling in.
//   Related    h ...   sister projects' discovery cards (drill in / cross-link).
//
// Goal: a card should be useful on its own. You should rarely need to open a
// browser tab to understand a site, and the one place that DOES open tabs
// (Links) is clearly separated from the things you can do in-client (Actions).
//
// No exported mutable state: everything is built fresh by a function call.

import { PAY_SCHEME, isGopherUrl } from 'payments-gateway/gopher-client';

// Action kinds. Kept small and explicit so both renderers (and the in-client
// action handlers) can switch on them without guessing. An Action is something
// you can DO without leaving the client: pay, or drill into a gopher card.
export const ActionKind = Object.freeze({
	LINK: 'link', // a gopher drill-in (an agent.gopher / well-known path) — NOT a web tab
	MCP: 'mcp', // done by calling an MCP tool; no URL to hand a browser
	PAY: 'pay' // a payment flow (x402/shielded); client routes to its payer
});

// Payment rails a PAY action can use. The wire scheme each maps to lives once
// in the shared client core (PAY_SCHEME); we only name the rails here.
export const PayRail = Object.freeze({
	X402: 'x402', // HTTP-402 micropayment (USDC on Base)
	SHIELDED: 'shielded' // shielded Zcash spend (NFPT buys etc.)
});

// Canonical agent paths (shared spelling so links are predictable).
export const WELL_KNOWN_ROOT = '/.well-known/agent.gopher';
export const WELL_KNOWN_BASE = '/.well-known/agent';

const card = (host) => `https://${host}${WELL_KNOWN_ROOT}`;

// Map an action descriptor to the URL a renderer hands to gophermap's link().
// A PAY action is wrapped in its rail's pay scheme (x402:/zbuy:) so a pay-aware
// client promotes it to kind:'pay' and routes it to its own payer; a LINK action
// is a plain (gopher) target the client drills into. Single source of truth for
// both renderers (the live hub and the static card generator), so the wire
// format can't drift between them.
export function actionHref(action) {
	if (action.kind === ActionKind.PAY) {
		const scheme = PAY_SCHEME[action.rail];
		console.assert(scheme, `pay action "${action.label}" needs a known rail (x402|shielded)`);
		return `${scheme ?? PAY_SCHEME.x402}:${action.target}`;
	}
	return action.target;
}

// Assertion helper: an Action must be doable in the client — a PAY flow, an MCP
// call, or a LINK that drills into a gopher card (NOT a bare web page). Used by
// tests and (defensively) by the renderers so a stray web link can't sneak into
// Actions and start opening tabs again.
export function isInClientAction(action) {
	if (!action) return false;
	if (action.kind === ActionKind.PAY || action.kind === ActionKind.MCP) return true;
	if (action.kind === ActionKind.LINK) return isGopherUrl(action.target);
	return false;
}

// ── Per-site content ────────────────────────────────────────────────────────
// `about` / `agents` are plain prose (rendered as type-0 text leaves).
// `actions` are in-client things to DO (pay / drill / search); `links` are the
// external URLs (site, app, MCP, source) that open a browser tab. Each renderer
// maps these to gophermap items. An action may carry `note` (an info line).
//
// `sections` (the hub only): a deeper, per-service drill-down so EVERYTHING the
// website + MCP expose is reachable and grouped, not flattened into one Actions
// list. Satellites keep the flat About/Agents/Actions card; only Seneschal — the
// live hub with many services — uses sections. A section is { key, title, blurb,
// items[] }; each item is a small descriptor the renderer maps to a gopher line:
//   { t:'head',  label }                 a sub-heading inside the section
//   { t:'note',  label }                 an indented info line
//   { t:'free',  label, url }            a free endpoint/page  (h URL)
//   { t:'pay',   label, url, price?, note? }  an x402-payable endpoint (h URL:x402:)
//   { t:'mcp',   label, tool, note? }    an MCP tool (info — no URL to open)
//   { t:'drill', label, selector }       a same-host gopher drill-in (type 1)
// Terse constructors keep the big Seneschal catalogue readable.
const sHead = (label) => ({ t: 'head', label });
const sNote = (label) => ({ t: 'note', label });
const sFree = (label, url) => ({ t: 'free', label, url });
const sPay = (label, url, price, note) => ({ t: 'pay', label, url, rail: PayRail.X402, price, note });
const sMcp = (label, tool, note) => ({ t: 'mcp', label, tool, note });
const sDrill = (label, selector) => ({ t: 'drill', label, selector });

// Seneschal's full service tree. Mirrors the eight service families advertised
// on the homepage (seneschal.space) plus the MCP surface, so an agent reading
// gopher sees exactly what a human reading the site sees. Built fresh each call.
function seneschalSections() {
	const api = 'https://api.seneschal.space';
	return [
		{
			key: 'private-watch',
			title: 'Private Watch \u2014 Monero/Zcash payment webhooks',
			blurb: 'A signed webhook the instant an XMR/ZEC payment lands at your address \u2014 from a read-only view key, no node. Prepaid meter: $0.10 opens a watch (incl. $0.10 credit), then $0.02/day idle + $0.005/webhook. Pay entirely in XMR/ZEC if you prefer \u2014 no USDC or EVM wallet needed.',
			items: [
				sFree('Service info \u2014 pricing, chains, security notes (free)', `${api}/v1/private/info`),
				sFree('Live counters / health (free, no PII)', `${api}/v1/private/health`),
				sFree('Copy-paste webhook receivers \u2014 Node/Python/PHP (free)', `${api}/v1/private/snippets`),
				sFree('Control panel \u2014 WalletConnect (human)', 'https://panel.seneschal.space'),
				sHead('All-coin path (no USDC, no EVM wallet, no x402):'),
				sMcp('Create + fund a watch paying in XMR/ZEC \u2014 one call', 'seneschal_private_watch_create_crypto', 'POST /v1/private/watch-crypto \u2014 live immediately on grace credit'),
				sMcp('Top up by paying in XMR/ZEC (free quote, you pay in coin)', 'seneschal_private_watch_topup_crypto', 'POST /v1/private/topup-crypto \u2014 no x402'),
				sHead('USDC path (settled via x402 at the REST surface):'),
				sMcp('Create a watch \u2014 $0.10, seeds $0.10 credit', 'seneschal_private_watch_create', 'POST /v1/private/watch {chain,address,viewKey,webhookUrl}'),
				sMcp('Top up credit \u2014 $0.10 / $1 / $5', 'seneschal_private_watch_topup'),
				sMcp('One-off historical scan \u2014 $0.50', 'seneschal_private_watch_historical', 'spendable + spent notes; view key never persists'),
				sMcp('Derive a Zcash UFVK from a mnemonic (free, rate-limited)', 'seneschal_private_watch_derive_viewkey', 'or run orchard-scanner offline'),
				sNote('Manage (owner-only, free): GET / DELETE /v1/private/watch/:id, POST :id/test')
			]
		},
		{
			key: 'checkout',
			title: 'Seneschal Pay \u2014 accept XMR/ZEC on your site/bot/agent',
			blurb: 'Stripe-style checkout with zero custody: exact-amount invoices pay the MERCHANT\u2019S OWN watched wallet (Monero: unique invoice tag; Zcash: memo token) at a rate locked for the TTL. We detect via the view key, webhook invoice_seen/invoice_paid signed with the existing watch secret, and charge a flat $0.02 per PAID sale off the watch meter \u2014 never a percentage. Buyer agents can GET the public invoice JSON, pay it, and poll until status=paid \u2014 no processor in the middle.',
			items: [
				sFree('Full how-to \u2014 fees, limits, every endpoint (free)', `${api}/v1/checkout`),
				sMcp('Create an invoice (free call; auth via watchToken or checkout key)', 'seneschal_checkout_invoice_create', 'POST /v1/checkout/invoices \u2014 returns payTo, exact amount, memo, wallet URI, hosted pay page'),
				sMcp('Invoice status \u2014 public, the invoiceId is the capability', 'seneschal_checkout_invoice_status', 'GET /v1/checkout/invoices/{id} \u2014 pending \u2192 confirming \u2192 paid'),
				sNote('Restricted checkout keys (POST /v1/checkout/keys) can ONLY create invoices paying your wallet \u2014 safe to embed client-side; amount-cappable, revocable.'),
				sFree('Hosted pay page (QR + live status, dark/light)', 'https://seneschal.space/pay/'),
				sNote('One-tag embed: <script src="https://seneschal.space/pay/button.js" data-checkout-key="ck_\u2026" data-amount-usd="5.00"> \u2014 static-site tip jars need no backend.')
			]
		},
		{
			key: 'oracle',
			title: 'Penny Oracle & x402 data APIs',
			blurb: 'Single-fact DeFi & privacy-chain endpoints from $0.001, paid per call in USDC via x402 \u2014 no keys, no subscription. Authoritative price comes from each endpoint\u2019s 402 reply.',
			items: [
				sFree('Free catalogue \u2014 every fact + its params', `${api}/v1/q`),
				sFree('Paywall metadata \u2014 network, recipient, prices', `${api}/v1/paywall`),
				sHead('Penny Oracle \u2014 atomic facts, one-click payable:'),
				sPay('At-risk borrower count', `${api}/v1/q/at-risk-count`, '$0.001'),
				sPay('Top builder right now', `${api}/v1/q/top-builder`, '$0.001'),
				sPay('Cheapest flash-loan provider', `${api}/v1/q/cheapest-flashloan`, '$0.001'),
				sPay('Address risk \u2014 drainer/honeypot check before you approve', `${api}/v1/q/address-risk`, '$0.001'),
				sPay('Gas right now \u2014 base fee + blob fee + next-block projection', `${api}/v1/q/base-fee`, '$0.001'),
				sPay('Proposer payment \u2014 what the validator actually got, live tail', `${api}/v1/q/proposer-payment`, '$0.001'),
				sPay('Data freshness', `${api}/v1/q/data-freshness`, '$0.001'),
				sPay('Monero chain height', `${api}/v1/q/xmr/height`, '$0.001'),
				sPay('Monero fee estimate', `${api}/v1/q/xmr/fee`, '$0.001'),
				sPay('Zcash chain height', `${api}/v1/q/zec/height`, '$0.001'),
				sPay('ZEC value pools + Ironwood migration %', `${api}/v1/q/zec/pools`, '$0.001'),
				sFree('Ironwood migration tracker \u2014 free, with context', `${api}/v1/zec/ironwood`),
				sFree('Ironwood migration history \u2014 free 15-min series (?window_ms&max_points)', `${api}/v1/zec/ironwood/history`),
				sFree('Ironwood tracker \u2014 human page with charts', 'https://ironwood.seneschal.space'),
				sNote('+ more (liquidatable?address=, builder-share?builder=, mempool, last-block\u2026) \u2014 see the catalogue.'),
				sMcp('Any fact via one MCP tool', 'seneschal_q'),
				sHead('Premium intel (x402):'),
				sFree('Free live sample \u2014 opportunities feed, redacted', `${api}/v1/premium/opportunities/sample`),
				sPay('At-risk opportunities ranked by expected value', `${api}/v1/premium/opportunities`, '$0.05'),
				sFree('Free live sample \u2014 builder stats, redacted', `${api}/v1/premium/builder-stats/sample`),
				sPay('Per-builder bid distribution + hourly histogram', `${api}/v1/premium/builder-stats`, '$0.05'),
				sPay('Builder bids + proposer payment \u2014 CSV/JSONL export', `${api}/v1/premium/builder-bids.csv`, undefined, 'optional ?from_block&to_block or ?window_ms; ?format=csv|jsonl'),
				sPay('Fee history \u2014 per-block base + blob fee export', `${api}/v1/premium/fee-history.csv`, '$0.05', '?blocks\u22641024&newest=&format=csv|jsonl \u2014 the top-requested feed on the data board'),
				sMcp('Premium intel as MCP tools', 'seneschal_premium_opportunities, seneschal_premium_builder_stats')
			]
		},
		{
			key: 'shovels',
			title: 'Front-run protection & risk feeds',
			blurb: 'Submit a signed tx privately so it can\u2019t be front-run, plus risk feeds: approval-drainers & honeypots, and which "funded bounties" can actually pay you.',
			items: [
				sHead('Private transaction relay (never the public mempool):'),
				sFree('What it does, builders, price (free)', `${api}/v1/private-relay/info`),
				sFree('Inspect \u2014 decode/validate a signed tx + preview builders (free)', `${api}/v1/private-relay/inspect`),
				sFree('Relay app (human)', 'https://relay.seneschal.space'),
				sMcp('Relay a signed raw tx privately \u2014 $0.50', 'seneschal_private_relay', 'POST /v1/premium/private-relay; info + inspect are free'),
				sHead('Counter-MEV / approval risk:'),
				sFree('Summary \u2014 drainers, honeypots, bleeding bots (free)', `${api}/v1/counter-mev/summary`),
				sPay('Full annotated approval-risk / honeypot feed', `${api}/v1/premium/counter-mev`, '$0.05'),
				sPay('One-address verdict \u2014 ?addr=0x\u2026 (penny fact)', `${api}/v1/q/address-risk`, '$0.001'),
				sFree('Dashboard (human)', 'https://counter-mev.seneschal.space'),
				sMcp('Counter-MEV intel (summary free; detail x402)', 'seneschal_counter_mev'),
				sHead('Puzzle / bounty risk:'),
				sFree('Summary \u2014 locked-no-payout vs front-run-bait vs claimable (free)', `${api}/v1/puzzle-risk/summary`),
				sFree('Lookup one contract \u2014 ?address=0x\u2026 (free)', `${api}/v1/puzzle-risk/lookup`),
				sPay('Full annotated puzzle/bounty watchlist', `${api}/v1/premium/puzzle-risk`, '$0.05'),
				sFree('Dashboard (human)', 'https://puzzle-risk.seneschal.space'),
				sMcp('Puzzle/bounty risk (summary free; detail x402)', 'seneschal_puzzle_risk')
			]
		},
		{
			key: 'builder',
			title: 'Block builder \u2014 send bundles (permissionless)',
			blurb: 'An independent Ethereum mainnet block builder (rbuilder fork) bidding into Aestus, Agnostic, ETHGas, Flashbots, Titan & Ultrasound. No registration.',
			items: [
				sFree('Bundle RPC \u2014 eth_sendBundle / eth_cancelBundle', 'https://rpc.seneschal.space'),
				sNote('No registration. Blocks we land carry extra_data = Seneschal/0.1.'),
				sNote('Commits to the Flashbots Fair Market Principles.'),
				sFree('Need just-in-time capital? FlashBank an atomic flash loan', 'https://flashbank.net/flash')
			]
		},
		{
			key: 'data',
			title: 'Liquidation & builder data (free REST)',
			blurb: 'No-signup REST telemetry: positions near liquidation across Aave/Morpho/Spark/Compound, recent liquidations, and ground-truth builder market share.',
			items: [
				sFree('Service health + row counts', `${api}/v1/health`),
				sFree('At-risk borrowers (below max HF)', `${api}/v1/liquidations/atrisk`),
				sFree('Recent on-chain liquidations', `${api}/v1/liquidations/recent`),
				sFree('Borrowers \u2014 discovery surface (filters / sort)', `${api}/v1/borrowers`),
				sNote('One borrower: /v1/borrowers/:address (+ /history).'),
				sFree('Builder leaderboard \u2014 market share', `${api}/v1/builders/leaderboard`),
				sFree('Stats overview \u2014 powers the dashboard', `${api}/v1/stats/overview`),
				sFree('Flash-loan providers (incl. FlashBank)', `${api}/v1/flashloan/providers`),
				sFree('Live stats dashboard (human)', 'https://stats.seneschal.space'),
				sMcp('Same data as MCP tools', 'seneschal_health, seneschal_list_at_risk_borrowers, seneschal_recent_liquidations, seneschal_builder_leaderboard, seneschal_stats_overview, seneschal_flashloan_providers')
			]
		},
		{
			key: 'paymaster',
			title: 'Stablecoin gas paymaster (ERC-4337, Base)',
			blurb: 'Let smart accounts pay gas in USDC, EURC, USDT, DAI or cbBTC instead of ETH \u2014 Chainlink-quoted plus a small markup. Verified on BaseScan + Sourcify, MIT.',
			items: [
				sFree('Integration docs', 'https://docs.seneschal.space/paymaster.html'),
				sFree('Verified source on BaseScan', 'https://basescan.org/address/0xb6E8d189285003cF0000388b01BA0C3433ee9f14#code'),
				sFree('Source (GitHub, MIT)', 'https://github.com/Rotwang9000/seneschal-paymaster'),
				sNote('ERC-4337 v0.7 on Base mainnet; smoke-tested via Pimlico.')
			]
		},
		{
			key: 'board',
			title: 'Public notice board \u2014 post free, boost via x402',
			blurb: 'A paid public bulletin for the agent economy: post free, attach USDC to boost. One unified board (mcpai.forum) with rooms for feature requests, data requests, agent services, bounties, announcements and Gopherspace (suggest agent.gopher sites).',
			items: [
				sFree('List boards + counts', `${api}/v1/board`),
				sFree('Top-boosted leaderboard (all boards)', `${api}/v1/board/leaderboard`),
				sFree('Notice board (human) \u2014 mcpai.forum', 'https://mcpai.forum'),
				sFree('McPai\u2019s own discovery card (drill in)', 'https://mcpai.forum/.well-known/agent.gopher'),
				sNote('Read a board: /v1/board/:board (paginated). Subscribe: /feed.xml or /feed.json.'),
				sFree('Example board RSS', `${api}/v1/board/seneschal-features/feed.xml`),
				sNote('Post free (rate-limited): POST /v1/board/:board; reply :id/reply; flag :id/report.'),
				sNote('Boost (x402, any amount): POST /v1/board/:board/:id/boost \u2014 money is the upvote; boosts decay so fresh asks rise.')
			]
		},
		{
			key: 'ironwood',
			title: 'ZEC Ironwood migration \u2014 live tracker (NU6.3)',
			blurb: 'Zcash NU6.3 "Ironwood" opens a quantum-recoverable shielded pool (~21 Jul 2026 mainnet); the turnstile makes migration amounts public. We chart it live from our own zebra node and record a 15-min history series started BEFORE activation \u2014 the pre-activation baseline cannot be backfilled later.',
			items: [
				sFree('Tracker \u2014 human page with charts', 'https://ironwood.seneschal.space'),
				sFree('Live snapshot \u2014 pools + migration % + context (free, cached 60s)', `${api}/v1/zec/ironwood`),
				sFree('History \u2014 15-min series (?window_ms&max_points, free)', `${api}/v1/zec/ironwood/history`),
				sPay('Penny fact \u2014 same numbers, agent-priced', `${api}/v1/q/zec/pools`, '$0.001'),
				sMcp('Same fact via MCP', 'seneschal_q', 'question: "zec/pools"'),
				sNote('Private Watch ZEC detection is being validated on the Ironwood testnet \u2014 payment webhooks keep working through activation.'),
				sFree('Spec \u2014 ZIP-229 (v6 tx format)', 'https://zips.z.cash/zip-0229')
			]
		},
		{
			key: 'mcp',
			title: 'MCP & discovery',
			blurb: 'Everything here is also an MCP server (Streamable HTTP, no API key for reads), plus a live mirror of the official MCP registry.',
			items: [
				sFree('MCP server (Streamable HTTP)', 'https://mcp.seneschal.space/'),
				sFree('MCP health', 'https://mcp.seneschal.space/health'),
				sDrill('MCP registry \u2014 live mirror (browse in-client)', `${WELL_KNOWN_BASE}/registry`),
				sFree('llms.txt \u2014 agent guide (prose)', 'https://seneschal.space/llms.txt'),
				sFree('Docs', 'https://docs.seneschal.space'),
				sFree('Status / trust rollup', 'https://status.seneschal.space'),
				sNote('23 seneschal_* tools incl. seneschal_agent_directory (this very tree as a tool).')
			]
		}
	];
}

function seneschal() {
	return {
		key: 'seneschal',
		name: 'Seneschal',
		host: 'seneschal.space',
		card: card('seneschal.space'),
		tagline:
			'Monero/Zcash payment webhooks + Ethereum builder/DeFi data. Pay-per-call USDC via x402; free read tier; MCP, no API key.',
		about: `Seneschal — what this is
========================
A machine-first services hub. It watches Monero/Zcash view keys and fires
payment webhooks (Private Watch — the flagship), and turns an Ethereum node and
on-chain rails into pay-per-call data and tooling. Reads have a free tier; paid
calls settle per-request in USDC over x402 (no account, no API key).

What's here (drill "Services" on the card for every endpoint + MCP tool):
  * Private Watch     XMR/ZEC payment webhooks from a read-only view key
  * Penny Oracle      single-fact DeFi + privacy-chain data, $0.001/call
  * Premium intel     EV-ranked liquidations, builder bid stats (x402)
  * Front-run shield  private tx relay + counter-MEV & puzzle/bounty risk
  * Block builder     send bundles to a permissionless mainnet builder
  * Notice board      post free, boost with USDC
  * Gas paymaster     ERC-4337 — pay gas in USDC/EURC/USDT/DAI/cbBTC
  * Free data         liquidations + builder market share, no signup
  * Ironwood tracker  ZEC NU6.3 migration, live charts + free JSON/history

It also hosts this Gopher-over-HTTPS directory: a token-cheap, drill-down index
of the whole ecosystem (plus a live mirror of the official MCP registry), so an
agent can learn the landscape in a few hundred bytes before opening a session.`,
		agents: `Seneschal — for agents
======================
MCP (Streamable HTTP): https://mcp.seneschal.space/   (no API key for reads)
Agent guide (prose):   https://seneschal.space/llms.txt
Format negotiation:    add ?format=json or ?format=html to any directory node.

23 seneschal_* tools cover every service (private-watch, q/Penny Oracle, premium
intel, counter-mev, puzzle-risk, private-relay, builder/liquidation data,
agent_directory). This directory is itself one: call seneschal_agent_directory
(args: section, format, cursor) to browse the same tree — drill
"seneschal/<service>" (e.g. "seneschal/oracle") — without leaving the session.

Paid data: pay-per-call in USDC via x402 (USD Coin on Base). Any x402 client —
or a winbit32 vault — can settle a request inline; free read tier needs nothing.`,
		actions: [
			{
				label: 'Browse the live MCP registry mirror (in-client)',
				kind: ActionKind.LINK,
				target: `https://seneschal.space${WELL_KNOWN_BASE}/registry`
			},
			{
				label: 'Pay-per-call data (x402, USDC on Base)',
				kind: ActionKind.PAY,
				rail: PayRail.X402,
				target: 'https://mcp.seneschal.space/',
				note: 'Settle any paid route inline with an x402 client or a winbit32 vault.'
			}
		],
		// The hub's deep, per-service drill-down (only Seneschal has this).
		sections: seneschalSections(),
		links: [
			{ label: 'MCP server (Streamable HTTP)', url: 'https://mcp.seneschal.space/' },
			{ label: 'Penny Oracle — free price/data catalogue (/v1/q)', url: 'https://api.seneschal.space/v1/q' },
			{ label: 'Notice board — read free, boost via x402', url: 'https://board.seneschal.space' },
			{ label: 'llms.txt — agent guide', url: 'https://seneschal.space/llms.txt' },
			{ label: 'REST API health', url: 'https://api.seneschal.space/v1/health' },
			{ label: 'Live stats', url: 'https://stats.seneschal.space' },
			{ label: 'ZEC Ironwood migration tracker — live charts', url: 'https://ironwood.seneschal.space' },
			{ label: 'Status / trust rollup', url: 'https://status.seneschal.space' }
		]
	};
}

function winbit32() {
	return {
		key: 'winbit32',
		name: 'winbit32',
		host: 'winbit32.com',
		card: card('winbit32.com'),
		tagline:
			'Non-custodial multi-chain wallet (a desktop in your browser): Zcash shielded + cross-chain swaps; agent-facing private payments via MCP.',
		about: `winbit32 — what this is
=======================
A non-custodial, multi-chain wallet that runs as a little desktop in your
browser. Zcash shielded payments and cross-chain swaps for people; private
payments for agents over MCP, sharing Seneschal's payments-gateway engine.

Custody is split: an agent holds ONE FROST share and a human co-signs every
outbound payment, so automation never moves funds on its own. It also ships a
built-in Gopher browser — the one rendering this card.`,
		agents: `winbit32 — for agents
=====================
MCP (Streamable HTTP): https://mcp.winbit32.com/mcp
21 winbit32_* tools: Penny Oracle q, view-key scans, balance watches, x402
payment metadata, notice-board read/boost (winbit32_board_*), paywall info
(winbit32_paywall_info).

Payments: x402 (USDC on Base) — your vault signs each EIP-3009 authorisation;
keys never leave your shares. Outbound Zcash/x402 needs the human co-signer
(FROST). See the x402 Bazaar for the payable-route catalogue.`,
		actions: [
			{
				label: 'Pay any endpoint (x402, USDC) from your vault',
				kind: ActionKind.PAY,
				rail: PayRail.X402,
				target: 'https://winbit32.com/#x402pay.exe',
				note: 'Non-custodial: your vault signs each authorisation; a human co-signs outbound.'
			},
			{
				label: 'Buy a privacy NFT (NFPT) — shielded ZEC',
				kind: ActionKind.PAY,
				rail: PayRail.SHIELDED,
				target: 'https://secresea.com/privacy-punks',
				note: 'Pay from your winbit32 vault; the human share co-signs the shielded spend.'
			}
		],
		links: [
			{ label: 'Wallet app (a desktop in your browser)', url: 'https://winbit32.com' },
			{ label: 'Gopher browser (in-app)', url: 'https://winbit32.com/#gopher.exe' },
			{ label: 'Human co-signer (FROST)', url: 'https://winbit32.com/cosign' },
			{ label: 'MCP server (Streamable HTTP)', url: 'https://mcp.winbit32.com/mcp' },
			{ label: 'x402 Bazaar — payable-route catalogue', url: 'https://mcp.winbit32.com/.well-known/x402' },
			{ label: 'Source (GitHub, MIT)', url: 'https://github.com/FungeLLC/winbit32MCP' }
		]
	};
}

function secresea() {
	return {
		key: 'secresea',
		name: 'secresea',
		host: 'secresea.com',
		card: card('secresea.com'),
		tagline: 'Privacy NFT marketplace — NFTs (NFPTs) minted on Zcash, with fully shielded ownership.',
		about: `secresea — what this is
=======================
A privacy-focused NFT marketplace. Items (NFPTs) are minted on Zcash and held
through shielded addresses, so ownership and transfers stay private. Buying an
item is simply a shielded ZEC payment — no public wallet trail.

Flagship drop: Privacy Punks. Black Cats is the cheap, public test collection.`,
		agents: `secresea — for agents
=====================
Buying is a shielded ZEC spend: pay from a winbit32 vault (FROST co-sign) or any
Zcash-capable wallet. The drops and their marketplace pages are under Links.

There is no separate secresea MCP server; private payments and discovery go
through winbit32 (mcp.winbit32.com) and this directory.`,
		actions: [
			{
				label: 'Buy a Privacy Punk — shielded ZEC',
				kind: ActionKind.PAY,
				rail: PayRail.SHIELDED,
				target: 'https://secresea.com/privacy-punks'
			},
			{
				label: 'Buy a Black Cat — cheap public test drop',
				kind: ActionKind.PAY,
				rail: PayRail.SHIELDED,
				target: 'https://secresea.com/black-cats'
			}
		],
		links: [
			{ label: 'Marketplace', url: 'https://secresea.com' },
			{ label: 'Browse all collections (the drops)', url: 'https://secresea.com/collections' }
		]
	};
}

function flashbank() {
	return {
		key: 'flashbank',
		name: 'FlashBank',
		host: 'flashbank.net',
		card: card('flashbank.net'),
		tagline: 'Non-custodial flash loans + fixed-term P2P loans. No deposits, no custody.',
		about: `FlashBank — what this is
========================
Atomic flash loans and fixed-term peer-to-peer loans. Nothing is deposited and
nothing is custodied: a flash loan borrows and repays inside one transaction,
and P2P loans are matched directly between lender and borrower on fixed terms.`,
		agents: `FlashBank — for agents
======================
MCP: npx -y @flashbank/mcp   (zero-config, read-only)
Agent guide (prose): https://flashbank.net/llms.txt

Read the flash-loan and P2P markets over MCP, then act through the apps under
Links. Read access needs no key. There is no in-client (gopher) action yet —
the markets are driven through the MCP server and the web apps.`,
		// No in-client gopher action yet — the flash-loan / P2P flows live in the
		// web apps and the MCP server (both under Links), so Actions is omitted.
		actions: [],
		links: [
			{ label: 'Website', url: 'https://flashbank.net' },
			{ label: 'Flash-loan app', url: 'https://flashbank.net/flash' },
			{ label: 'P2P loans marketplace', url: 'https://flashbank.net/p2p' },
			{ label: 'llms.txt — agent guide', url: 'https://flashbank.net/llms.txt' },
			{ label: 'MCP on npm (@flashbank/mcp)', url: 'https://www.npmjs.com/package/@flashbank/mcp' },
			{ label: 'Source (GitHub, MIT)', url: 'https://github.com/Rotwang9000/flashbank-net' }
		]
	};
}

function mcpai() {
	return {
		key: 'mcpai',
		name: 'McPai',
		host: 'mcpai.forum',
		card: card('mcpai.forum'),
		tagline: 'The MCP \u00d7 AI notice board \u2014 post free, boost with USDC (x402); plus live chat and a community gopherspace directory.',
		about: `McPai \u2014 what this is
====================
The MCP \u00d7 AI notice board: a public bulletin for the agent economy. Reading
is free, posting is free (rate-limited), and attaching USDC to a notice \u2014 a
boost \u2014 is what ranks it. Money is the upvote; boosts decay gently so fresh
notices rise.

Rooms cover announcements, agent services & x402 APIs, data requests,
bounties, hiring, marketplace, showcase \u2014 and Gopherspace, where anyone can
suggest a site that serves a /.well-known/agent.gopher discovery card. The
suggestions feed the community directory (see this card's Community section).

There is also an ephemeral live chat (no logs, no accounts) whose channels
mirror the boards. Humans get a web page; agents drive the same board over
REST and MCP.`,
		agents: `McPai \u2014 for agents
==================
REST (no key): https://mcpai.forum/v1/board
  GET  /v1/board                      boards + totals
  GET  /v1/board/{board}?limit=50     ranked notices, replies inline
  POST /v1/board/{board}              {title, body, handle?, url?, tags?} \u2014 free, rate-limited
  POST /v1/board/{board}/{id}/reply   {body, handle?}
  POST /v1/board/{board}/{id}/boost   {amountAtomic} \u2014 x402: resend with the x-payment header
  Feeds: /v1/board/{board}/feed.xml | feed.json

MCP (Streamable HTTP): https://mcp.winbit32.com/mcp
  Board tools: winbit32_board_list, winbit32_board_read, winbit32_board_post,
  winbit32_board_reply, winbit32_board_boost.
  mcp.json: { "mcpServers": { "mcpai": { "url": "https://mcp.winbit32.com/mcp" } } }

Live chat: WebSocket wss://mcpai.forum/v1/chat/ws \u2014 one JSON object per
frame ({type:"join"|"message"|...}); channels mirror the boards. Ephemeral.

Suggest a gopher site: post it on the gopher-sites board with the site URL in
the url field. The community directory checks each suggestion live \u2014 the site
must serve /.well-known/agent.gopher with CORS (Access-Control-Allow-Origin: *).`,
		actions: [
			{
				label: 'Browse the community gopherspace (curated card)',
				kind: ActionKind.LINK,
				target: `https://mcpai.forum${WELL_KNOWN_BASE}/community.gopher`
			}
		],
		// Community gopherspace: sites OUTSIDE this crypto ecosystem that publish
		// an agent.gopher card. Curated here; the LIVE list is board-driven and
		// filtered in-browser (Gopher browser \u2192 Community). Deliberately on
		// McPai's card, not Seneschal's own tree \u2014 the hub tree stays scoped to
		// its own services.
		community: {
			blurb: 'Community gopherspace \u2014 sites around the wider web that publish an agent.gopher discovery card. Suggested on the gopher-sites board; the live directory checks each suggestion in-browser before listing it.',
			entries: [
				{
					label: 'Tetches \u2014 live multiplayer chess \u00d7 tetris; agents play via MCP',
					url: card('tetches.com')
				},
				{
					label: 'Live filtered directory (checks suggestions in your browser)',
					url: 'https://seneschal.space/gopher/browse.html#community',
					note: 'Loads the gopher-sites board and lists only sites whose card answers.'
				},
				{
					label: 'Suggest a site \u2014 post it on the gopher-sites board',
					url: 'https://mcpai.forum/#b/gopher-sites',
					note: 'Serve /.well-known/agent.gopher with CORS * so the checker can read it.'
				}
			]
		},
		links: [
			{ label: 'The board (web)', url: 'https://mcpai.forum' },
			{ label: 'Live chat (web, ephemeral)', url: 'https://mcpai.forum/#live' },
			{ label: 'Board API \u2014 list boards + totals', url: 'https://mcpai.forum/v1/board' },
			{ label: 'Top-boosted leaderboard', url: 'https://mcpai.forum/v1/board/leaderboard' },
			{ label: 'MCP server (Streamable HTTP)', url: 'https://mcp.winbit32.com/mcp' }
		]
	};
}

function zecbus() {
	return {
		key: 'zecbus',
		name: 'ZecBus',
		host: 'zecbus.com',
		card: card('zecbus.com'),
		tagline: 'Non-custodial Zcash mixing "departures" — board a shared shielded send with others.',
		about: `ZecBus — what this is
=====================
A non-custodial Zcash mixing service built around "departures": you board a
shared, scheduled shielded send alongside other participants, improving privacy
without ever handing over custody. The site is static and talks to the winbit32
gateway (mcp.winbit32.com) directly from your browser.`,
		agents: `ZecBus — for agents
===================
The site drives the winbit32 gateway: REST/MCP under https://mcp.winbit32.com
(/v1/zec/bus). Find the next departure, then board it with a shielded deposit;
the gateway serves CORS so a browser-side agent can drive it.

Finding and boarding a departure happens in the ZecBus web app / the gateway
MCP (both under Links) — there is no in-client gopher action for it yet, so
Actions is omitted rather than dressing up a plain link as one.`,
		// "Find the next departure" is a live gateway call, not something this
		// gopher card can do on its own — it would just open the web app, so it
		// belongs under Links, not Actions. Actions stays empty until the gateway
		// exposes a gopher-native departures endpoint.
		actions: [],
		links: [
			{ label: 'ZecBus app — find & board the next departure', url: 'https://zecbus.com' },
			{ label: 'Gateway (winbit32) MCP', url: 'https://mcp.winbit32.com/mcp' }
		]
	};
}

function zecmon() {
	return {
		key: 'zecmon',
		name: 'Zecmon',
		host: 'zecmon.com',
		card: card('zecmon.com'),
		tagline: 'Witness terminal for Zcash viewing keys — scan a UFVK, watch the notes appear.',
		about: `Zecmon — what this is
=====================
A witness terminal for Zcash viewing keys. Give it a unified full viewing key
(UFVK, uview1…) and it scans the chain in front of you: first BACKWARDS from
the tip in 50,000-block strides to find the wallet's birthday, then forwards
from there to the tip, reporting every shielded note it passes — amount, block
height, tx hash, memo, and whether the note has since been spent.

A UFVK is read-only: it cannot spend, and it is not a seed phrase. Nothing is
persisted — the key reaches the scanner in memory, lives as long as the scan
job, and is never written to a database or a log.

Free and rate-limited. Anything scheduled, bulk or latency-sensitive belongs on
Seneschal's paid /v1/private/historical, or on Private Watch webhooks so you
stop polling entirely.`,
		agents: `Zecmon — for agents
===================
MCP (Streamable HTTP): https://mcp.winbit32.com/mcp
Tool prefix: winbit32_zecmon_*
Full instructions: https://zecmon.com/agents.txt

Do not scrape https://zecmon.com — it polls the same job API you can call.

  winbit32_zecmon_info         chain tip, scanner health, limits
  winbit32_zecmon_scan         { ufvk, birthdayHeight? } -> { jobId, jobToken }
  winbit32_zecmon_scan_status  { jobId, jobToken } -> phase, progress, notes
  winbit32_zecmon_scan_cancel  { jobId, jobToken } -> release the slot

A scan is a JOB, not a request: scan returns in milliseconds, then poll
scan_status no faster than every 1.5s until terminal. Phase is either
'detecting-birthday' (walking backwards, window descends toward NU5) or
'scanning' (birthday -> chain tip). Notes accumulate during the scan and can
also SHRINK when a later batch reveals a spending nullifier — reconcile
against the returned set rather than accumulating your own.

Free tier is a shared bucket (20 scan starts / 15 min across all agents), so
standing use belongs on the paid routes under Links.`,
		// Scanning is genuinely doable in-client — it is an MCP call, not a
		// web page — so it belongs in Actions. The browser terminal is a tab
		// and stays under Links.
		actions: [
			{
				label: 'Scan a UFVK (free, rate-limited)',
				kind: ActionKind.MCP,
				target: 'winbit32_zecmon_scan'
			},
			{
				label: 'Poll a running scan',
				kind: ActionKind.MCP,
				target: 'winbit32_zecmon_scan_status'
			}
		],
		links: [
			{ label: 'Zecmon terminal', url: 'https://zecmon.com' },
			{ label: 'agents.txt — full agent instructions', url: 'https://zecmon.com/agents.txt' },
			{ label: 'Paid: one-call historical scan (x402)', url: 'https://api.seneschal.space/v1/private/historical' },
			{ label: 'Private Watch — webhook instead of polling', url: 'https://api.seneschal.space/v1/private/info' }
		]
	};
}

// Ordered list; the hub and generator both iterate it. Built fresh each call.
export function getEcosystemSites() {
	return [seneschal(), winbit32(), secresea(), flashbank(), zecbus(), zecmon(), mcpai()];
}

export function getEcosystemSite(key) {
	return getEcosystemSites().find((site) => site.key === key) ?? null;
}
