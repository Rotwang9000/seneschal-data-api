// x402 paywall wiring — Seneschal adapter over the embedded
// `payments-gateway` package (which itself wraps `x402-server-kit`).
//
// The generic engine — config validation, facilitator selection (CDP vs
// permissionless URL), @x402/fastify registration, Bazaar discovery and the
// paywall description — lives in x402-server-kit; the gateway package layers
// the privacy-payments route catalogue (Private Watch + privacy-chain facts)
// and price resolution on top. This module keeps only the Seneschal-specific
// pieces: the DeFi-liquidation + Ethereum-builder routes, and the combined
// PREMIUM_ROUTES catalogue that gates BOTH products behind one paywall.
//
// The data-api is free at the standard endpoints and gated at the
// Private-Watch + Penny-Oracle + premium-feed routes below.

import config from './config.js';
import {
	buildX402Config as gwBuildX402Config,
	createFacilitatorClient as gwCreateFacilitatorClient,
	registerX402 as gwRegisterX402,
	GATEWAY_PREMIUM_ROUTES,
	qFact,
	describePaywall,
	discoveryConfigForRouteKey,
	assertPrice,
	CDP_FACILITATOR_URL
} from 'payments-gateway';

// Re-export the pure helpers unchanged so existing importers
// (rest-server.js, tests) keep working.
export { describePaywall, discoveryConfigForRouteKey, assertPrice, CDP_FACILITATOR_URL };

// Premium endpoints we gate. Order is lead-product first: the gateway's
// Monero/Zcash view-key payment webhooks (Private Watch) and privacy-chain
// facts head the list — so the discovery doc, MCP surface and paywall
// description all present them first — with Seneschal's DeFi-liquidation
// and Ethereum-builder feeds after. The gateway entries come straight from
// the package so the two products can't drift.
// Query-input schema fragments for the DeFi facts. Plain JSON schema —
// they feed the Bazaar discovery extension so indexers can probe and
// agents can invoke without reading prose. Names mirror QUESTION_REGISTRY.
const QI = Object.freeze({
	protocol: { type: 'string', description: 'Optional protocol filter (aave|morpho|spark|compound).' },
	window: { type: 'string', description: 'Lookback window: 24h, 7d or 30d (default 24h).' },
	builder: { type: 'string', description: 'Builder name (substring match).' }
});

const BASE_FEE_OUTPUT_REQUIRED = Object.freeze(['as_of_ms', 'block', 'source']);

// qFact freezes the descriptor. Copy it so GET /v1/q/base-fee can declare
// seller-owned `required` on output.schema without mutating frozen objects
// or the payments-gateway package.
function withOutputRequired(route, required) {
	const discovery = route.discovery ?? {};
	const output = discovery.output ?? {};
	const schema = output.schema ?? { type: 'object' };
	return Object.freeze({
		...route,
		discovery: Object.freeze({
			...discovery,
			output: {
				...output,
				schema: {
					...schema,
					required: Object.freeze([...required])
				}
			}
		})
	});
}

export const PREMIUM_ROUTES = Object.freeze([
	// === Payments gateway: Private Watch + privacy-chain facts ===
	...GATEWAY_PREMIUM_ROUTES,

	// === DeFi liquidation + Ethereum builder feeds ===
	Object.freeze({
		method: 'GET',
		path: '/v1/premium/opportunities',
		description: 'Top at-risk borrowers across Aave + Morpho + Spark with realised market success-rate, average actual profit-USD, and the builder most likely to land each market. Sorted by expected EV. Pure SQL, no live RPC. Free redacted live preview: GET /v1/premium/opportunities/sample (no payment).',
		mimeType: 'application/json',
		priceEnvKey: 'X402_FEED_PRICE',
		discovery: Object.freeze({
			output: {
				example: { as_of_ms: 1765532000000, opportunities: [{ addr: '0x1234…', protocol: 'aave', hf: 0.98, debt_usd: 125000, expected_value_usd: 310.5, likely_builder: 'titan' }] },
				schema: { type: 'object', properties: { as_of_ms: { type: 'integer' }, opportunities: { type: 'array', items: { type: 'object' } } }, additionalProperties: true }
			}
		})
	}),
	Object.freeze({
		method: 'GET',
		path: '/v1/premium/builder-stats',
		description: 'Per-builder bid distribution (p25/median/p75/p90/p99/max) and hourly slot activity histogram from the Seneschal shadow recorder. Answers "what bid value do I need to land in builder X right now?" for searchers tuning bundle pricing. Free redacted live preview: GET /v1/premium/builder-stats/sample (no payment).',
		mimeType: 'application/json',
		priceEnvKey: 'X402_BUILDER_STATS_PRICE',
		discovery: Object.freeze({
			output: {
				example: { as_of_ms: 1765532000000, builders: [{ builder: 'titan', slots_won: 412, share_pct: 28.6, bid_eth: { p25: 0.012, median: 0.031, p90: 0.22, max: 1.9 } }] },
				schema: { type: 'object', properties: { as_of_ms: { type: 'integer' }, builders: { type: 'array', items: { type: 'object' } } }, additionalProperties: true }
			}
		})
	}),
	Object.freeze({
		method: 'GET',
		path: '/v1/premium/fee-history.csv',
		description: 'Per-block base-fee + blob-fee history export — the top-requested feed on the Seneschal data board. Up to 1024 blocks per call (?blocks=, default 300) straight from consensus via eth_feeHistory, as CSV or JSON lines (?format=csv|jsonl). Columns: block, base fee (wei + gwei), gas_used_ratio, blob base fee, blob_gas_used_ratio. Page backwards with ?newest=<block>; headers carry the consensus next-block projection. Live "gas right now" fact: GET /v1/q/base-fee ($0.001).',
		mimeType: 'text/csv',
		priceEnvKey: 'X402_FEE_HISTORY_CSV_PRICE',
		discovery: Object.freeze({
			inputSchema: { type: 'object', properties: { blocks: { type: 'integer', description: 'How many blocks (1..1024, default 300).' }, newest: { type: 'string', description: '"latest" (default) or a block number — page backwards by passing oldest_block-1 of the previous page.' }, format: { type: 'string', description: 'csv (default) or jsonl.' } } },
			input: { blocks: 300, newest: 'latest', format: 'csv' },
			output: {
				example: 'block,base_fee_wei,base_fee_gwei,gas_used_ratio,blob_base_fee_wei,blob_base_fee_gwei,blob_gas_used_ratio\n23012001,747213960,0.74721396,0.4993,1,0.000000001,0.25\n',
				schema: { type: 'string', description: 'text/csv or application/jsonl; one row per block.' }
			}
		})
	}),
	Object.freeze({
		method: 'GET',
		path: '/v1/premium/builder-bids.csv',
		description: 'Per-slot builder bids + realised proposer payment from the Seneschal shadow recorder, as CSV or JSON lines (?format=csv|jsonl). Range: ?from_block=&to_block= (max 100000 blocks) or ?window_ms= (max 30d). Columns: block, ts_ms, iso_time, miner, builder, actual_total_eth (= what the proposer actually got: priority + coinbase), actual_priority_eth, actual_coinbase_eth, shadow_bid_eth, would_have_won, tx_count. Live tail: GET /v1/q/proposer-payment ($0.001).',
		mimeType: 'text/csv',
		priceEnvKey: 'X402_BUILDER_BIDS_CSV_PRICE',
		discovery: Object.freeze({
			inputSchema: { type: 'object', properties: { from_block: { type: 'integer', description: 'Start block (inclusive).' }, to_block: { type: 'integer', description: 'End block (inclusive); required with from_block; span \u2264 100000.' }, window_ms: { type: 'integer', description: 'Trailing window in ms (used when no block range given; \u2264 30d).' } } },
			input: { from_block: 25000000, to_block: 25005000 },
			output: {
				example: 'block,ts_ms,iso_time,miner,builder,actual_total_eth,actual_priority_eth,actual_coinbase_eth,shadow_bid_eth,would_have_won,tx_count\n25009771,1777754812618,2026-05-02T...,0x4838...,beaverbuild,0.066254941,0.066254941,0.000000000,0.072000000,true,343\n',
				schema: { type: 'string', description: 'text/csv; one header row + one row per slot.' }
			}
		})
	}),
	// === Counter-MEV / approval-risk intelligence ===
	Object.freeze({
		method: 'GET',
		path: '/v1/premium/counter-mev',
		description: 'Counter-MEV / approval-risk feed: the full risk-scored set of (1) malicious spenders harvesting ERC-20 approvals to transferFrom-drain them (the JaredFromSubway $7.5M pattern), (2) honeypot/bait tokens — fake fWETH/fUSDC wrappers, fee-on-transfer and sell-revert traps, (3) live dangling approvals at risk. Each row ships its flags + score factors; sourced from our own mainnet scanners. Filters: ?category=spenders|tokens|approvals|bleeding_bots&min_score&limit.',
		mimeType: 'application/json',
		priceEnvKey: 'X402_COUNTER_MEV_PRICE',
		discovery: Object.freeze({
			inputSchema: { type: 'object', properties: { category: { type: 'string', description: 'all|spenders|tokens|approvals|bleeding_bots (default all).' }, min_score: { type: 'string', description: 'Drop entries below this risk score 0-100 (default 0).' }, limit: { type: 'string', description: 'Per-category row cap (default 200, max 1000).' } } },
			output: {
				example: { as_of_ms: 1765532000000, malicious_spenders: [{ address: '0xbad…', risk_score: 97, risk_band: 'critical', distinct_victims: 31, flags: ['transferfrom_sweeps', 'drains_bluechips', 'mass_approvals'] }], risky_tokens: [{ address: '0xf00…', symbol: 'fWETH', risk_score: 92, risk_band: 'critical', flags: ['lookalike_symbol', 'event_balance_mismatch'] }] },
				schema: { type: 'object', properties: { as_of_ms: { type: 'integer' }, malicious_spenders: { type: 'array', items: { type: 'object' } }, risky_tokens: { type: 'array', items: { type: 'object' } } }, additionalProperties: true }
			}
		})
	}),
	Object.freeze({
		method: 'GET',
		path: '/v1/premium/puzzle-risk',
		description: 'Puzzle / bounty contract risk feed: the annotated watchlist of puzzle/CTF/bounty contracts classified as locked_no_payout (funded but value can never leave — solving pays nothing), frontrun_bait (pays msg.sender on a calldata condition — broadcast the solution and you WILL be front-run; submit privately), owner_only_payout, claimable, indeterminate or unfunded. Each entry ships payout-path evidence, front-run verdict and ETH at stake. Filters: ?classification=&funded_only=1&limit=.',
		mimeType: 'application/json',
		priceEnvKey: 'X402_PUZZLE_RISK_PRICE',
		discovery: Object.freeze({
			inputSchema: { type: 'object', properties: { classification: { type: 'string', description: 'all|locked_no_payout|frontrun_bait|owner_only_payout|claimable|indeterminate|unfunded (default all).' }, funded_only: { type: 'string', description: 'Set 1/true to drop unfunded entries.' }, limit: { type: 'string', description: 'Row cap (default/max 1000).' } } },
			output: {
				example: { as_of_ms: 1765532000000, totals: { watched: 24, funded: 9, eth_locked_no_payout: 1.0, eth_at_frontrun_risk: 0.5 }, entries: [{ address: '0xd7c6…', classification: 'frontrun_bait', balance_eth: 0.5, frontrun_exposed: true, payout_kinds: ['selfdestruct'], notes: ['Pays the caller on a calldata condition — submit privately.'] }] },
				schema: { type: 'object', properties: { as_of_ms: { type: 'integer' }, totals: { type: 'object' }, entries: { type: 'array', items: { type: 'object' } } }, additionalProperties: true }
			}
		})
	}),

	// === Private transaction relay ("Shovel B") ===
	Object.freeze({
		method: 'POST',
		path: '/v1/premium/private-relay',
		description: 'Private transaction relay: POST a LOCALLY-signed raw transaction and we forward it only to private block builders (Flashbots, Titan, our own rbuilder) — NEVER the public mempool — so it cannot be front-run. You keep custody: we only see signed bytes. Use for any sensitive tx: bounty/CTF claims (see the puzzle-risk feed), large approval revokes, first-touch interactions. Body: { raw_tx: "0x…" }. Returns per-builder accept/reject + the tx hash. Validate free first: GET /v1/private-relay/inspect.',
		mimeType: 'application/json',
		priceEnvKey: 'X402_PRIVATE_RELAY_PRICE',
		discovery: Object.freeze({
			inputSchema: { type: 'object', required: ['raw_tx'], properties: { raw_tx: { type: 'string', description: 'Your locally-signed raw transaction (0x-prefixed). Sign offline; never send a private key.' } } },
			input: { raw_tx: '0x02f8...' },
			output: {
				example: { ok: true, public_mempool: false, tx_hash: '0xabc…', from: '0x…', to: '0x…', chain_id: 1, accepted: ['seneschal-rbuilder', 'flashbots', 'titan'], rejected: [], note: 'Submitted privately; never entered the public mempool. Watch tx_hash for inclusion.' },
				schema: { type: 'object', properties: { ok: { type: 'boolean' }, public_mempool: { type: 'boolean' }, tx_hash: { type: 'string' }, accepted: { type: 'array', items: { type: 'string' } }, rejected: { type: 'array', items: { type: 'string' } } }, additionalProperties: true }
			}
		})
	}),

	// === DeFi / builder atomic facts ===
	// Output schemas list the headline fields (handlers may add more —
	// additionalProperties stays open by JSON-schema default).
	qFact('/v1/q/liquidatable',        'Single-fact: is borrower X currently liquidatable? Returns {found, liquidatable, hf, debt_usd, last_seen_ms} sourced from Aave + Morpho snapshots.', {
		inputSchema: { type: 'object', required: ['addr'], properties: { addr: { type: 'string', description: 'Borrower address (0x…).' }, protocol: QI.protocol } },
		inputExample: { addr: '0x1234567890abcdef1234567890abcdef12345678' },
		outputProps: { found: { type: 'boolean' }, addr: { type: 'string' }, liquidatable: { type: 'boolean' }, hf: { type: 'number' }, debt_usd: { type: 'number' }, last_seen_ms: { type: 'integer' } },
		outputExample: { found: true, addr: '0x1234567890abcdef1234567890abcdef12345678', liquidatable: false, hf: 1.42, debt_usd: 52000, last_seen_ms: 1765532000000 }
	}),
	qFact('/v1/q/at-risk-count',       'Single-fact: how many borrowers have HF < max_hf and debt >= min_debt_usd right now? Returns {count, total_debt_usd}.', {
		inputSchema: { type: 'object', properties: { max_hf: { type: 'string', description: 'Health-factor ceiling (default 1.05).' }, min_debt_usd: { type: 'string', description: 'Minimum debt in USD (default 0).' }, protocol: QI.protocol } },
		inputExample: { max_hf: '1.05', min_debt_usd: '1000' },
		outputProps: { count: { type: 'integer' }, total_debt_usd: { type: 'number' } },
		outputExample: { count: 14, total_debt_usd: 1825000 }
	}),
	qFact('/v1/q/recent-liquidations', 'Single-fact: how many on-chain liquidations have we observed in the last `since_min` minutes, with what aggregate debt? Returns {count, total_debt_usd}.', {
		inputSchema: { type: 'object', properties: { since_min: { type: 'string', description: 'Lookback in minutes (default 60).' }, protocol: QI.protocol } },
		inputExample: { since_min: '60' },
		outputProps: { count: { type: 'integer' }, total_debt_usd: { type: 'number' } },
		outputExample: { count: 3, total_debt_usd: 96000 }
	}),
	qFact('/v1/q/top-builder',         'Single-fact: which builder has the largest slot share in the named window (24h|7d|30d)? Returns {builder, share_pct, slots_won}.', {
		inputSchema: { type: 'object', properties: { window: QI.window } },
		inputExample: { window: '24h' },
		outputProps: { as_of_ms: { type: 'integer' }, window: { type: 'string' }, builder: { type: 'string' }, share_pct: { type: 'number' }, slots_won: { type: 'integer' }, total_slots: { type: 'integer' } },
		outputExample: { as_of_ms: 1765532000000, window: '24h', builder: 'titan', share_pct: 28.6, slots_won: 412, total_slots: 1440 }
	}),
	qFact('/v1/q/builder-share',       'Single-fact: what share of slots in the window did `builder` win? Substring match.', {
		inputSchema: { type: 'object', required: ['builder'], properties: { builder: QI.builder, window: QI.window } },
		inputExample: { builder: 'titan', window: '24h' },
		outputProps: { as_of_ms: { type: 'integer' }, window: { type: 'string' }, builder: { type: 'string' }, share_pct: { type: 'number' }, slots_won: { type: 'integer' }, total_slots: { type: 'integer' } },
		outputExample: { as_of_ms: 1765532000000, window: '24h', builder: 'titan', share_pct: 28.6, slots_won: 412, total_slots: 1440 }
	}),
	qFact('/v1/q/builder-bid',         'Single-fact: percentile bid value (in ETH) for `builder` over the window. Returns {value_eth, samples}.', {
		inputSchema: { type: 'object', required: ['builder'], properties: { builder: QI.builder, pct: { type: 'string', description: 'Percentile 0-100 (default 50).' }, window: QI.window } },
		inputExample: { builder: 'titan', pct: '90', window: '24h' },
		outputProps: { value_eth: { type: 'number' }, samples: { type: 'integer' } },
		outputExample: { value_eth: 0.22, samples: 412 }
	}),
	qFact('/v1/q/block-value',         'Single-fact: network-wide percentile block value (proposer payment, ETH) across ALL winning slots in the window \u2014 the "is it worth bundling?" number, independent of builder. Returns {value_eth, median_eth, max_eth, samples}.', {
		inputSchema: { type: 'object', properties: { pct: { type: 'string', description: 'Percentile 1-99 (default 50).' }, window: QI.window } },
		inputExample: { pct: '50', window: '24h' },
		outputProps: { as_of_ms: { type: 'integer' }, window: { type: 'string' }, total_slots: { type: 'integer' }, samples: { type: 'integer' }, pct: { type: 'integer' }, value_eth: { type: 'number' }, median_eth: { type: 'number' }, max_eth: { type: 'number' } },
		outputExample: { as_of_ms: 1765532000000, window: '24h', total_slots: 7180, samples: 7180, pct: 50, value_eth: 0.031, median_eth: 0.031, max_eth: 1.92 }
	}),
	qFact('/v1/q/cheapest-flashloan',  'Single-fact: cheapest flash-loan provider for `asset` on `chain` (default ethereum). Returns {provider, fee_bps, address}.', {
		inputSchema: { type: 'object', required: ['asset'], properties: { asset: { type: 'string', description: 'Asset symbol, e.g. WETH, USDC.' }, chain: { type: 'string', description: 'Chain name (default ethereum).' } } },
		inputExample: { asset: 'WETH' },
		outputProps: { found: { type: 'boolean' }, asset: { type: 'string' }, chain: { type: 'string' }, provider: { type: 'string' }, fee_bps: { type: 'number' }, address: { type: 'string' } },
		outputExample: { found: true, asset: 'WETH', chain: 'ethereum', provider: 'morpho-blue', fee_bps: 0, address: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb' }
	}),
	qFact('/v1/q/data-freshness',      'Single-fact: age in seconds of the freshest record in the named source (shadow_blocks|borrower_snapshot|morpho_borrower_snapshot|missed_liquidations|executions).', {
		inputSchema: { type: 'object', required: ['source'], properties: { source: { type: 'string', description: 'One of shadow_blocks|borrower_snapshot|morpho_borrower_snapshot|missed_liquidations|executions.' } } },
		inputExample: { source: 'borrower_snapshot' },
		outputProps: { source: { type: 'string' }, age_s: { type: 'number' }, mtime_ms: { type: 'integer' } },
		outputExample: { source: 'borrower_snapshot', age_s: 42.5, mtime_ms: 1765531957500 }
	}),
	qFact('/v1/q/address-risk',        'Single-fact wallet-safety check: is address X a known approval-drainer (malicious spender harvesting ERC-20 approvals to transferFrom-drain them — the JaredFromSubway $7.5M pattern) or a honeypot/bait token? Returns {flagged, as, risk_score, risk_band, top_flags} from the same live mainnet scanner + scorer as the premium counter-MEV feed. Check before you approve.', {
		inputSchema: { type: 'object', required: ['addr'], properties: { addr: { type: 'string', description: 'Address to check (0x…) — a spender you are about to approve, or a token you are about to buy.' } } },
		inputExample: { addr: '0x1111111111111111111111111111111111111111' },
		outputProps: { as_of_ms: { type: 'integer' }, addr: { type: 'string' }, present: { type: 'boolean' }, flagged: { type: 'boolean' }, as: { type: 'string' }, risk_score: { type: 'number' }, risk_band: { type: 'string' }, top_flags: { type: 'array', items: { type: 'string' } }, detail_endpoint: { type: 'string' } },
		outputExample: { as_of_ms: 1765532000000, addr: '0x1111111111111111111111111111111111111111', present: true, flagged: true, as: 'malicious_spender', risk_score: 100, risk_band: 'critical', top_flags: ['unverified_source', 'transferfrom_sweeps'], detail_endpoint: '/v1/premium/counter-mev' }
	}),
	qFact('/v1/q/proposer-payment',    'Single-fact: what did the proposer of the latest block ACTUALLY get paid (priority fees + direct coinbase transfers — the value that reaches the validator, not the noisy block-value proxy)? Returns {block, proposer_payment_eth, builder, tx_count} plus a 1h aggregate {samples, mean_eth, median_eth, p90_eth, max_eth}. Per-block history export: /v1/premium/builder-bids.csv ($0.05, CSV or JSONL).', {
		inputSchema: { type: 'object', properties: {} },
		inputExample: {},
		outputProps: { as_of_ms: { type: 'integer' }, block: { type: 'integer' }, ts_ms: { type: 'integer' }, proposer_payment_eth: { type: 'number' }, proposer_payment_wei: { type: 'string' }, builder: { type: 'string' }, tx_count: { type: 'integer' }, hour: { type: 'object' }, source_freshness_s: { type: 'integer' }, history_endpoint: { type: 'string' } },
		outputExample: { as_of_ms: 1765532000000, block: 23012001, ts_ms: 1765531988000, proposer_payment_eth: 0.010354286, proposer_payment_wei: '10354286568285197', builder: 'titan', tx_count: 309, hour: { samples: 291, mean_eth: 0.0182, median_eth: 0.0121, p90_eth: 0.0388, max_eth: 0.41 }, source_freshness_s: 9, history_endpoint: '/v1/premium/builder-bids.csv' }
	}),
	withOutputRequired(qFact('/v1/q/base-fee',            'Single-fact: what does Ethereum mainnet gas cost RIGHT NOW? Returns the latest block\u2019s base fee + blob base fee AND the consensus-computed next-block projection (not a guess — the protocol\u2019s own EIP-1559/4844 arithmetic), straight from eth_feeHistory. Fields: {block, base_fee_gwei, blob_base_fee_gwei, gas_used_ratio, next_base_fee_gwei, next_blob_base_fee_gwei}. Bulk per-block history: /v1/premium/fee-history.csv ($0.05, up to 1024 blocks/call).', {
		inputSchema: { type: 'object', properties: {} },
		inputExample: {},
		outputProps: { as_of_ms: { type: 'integer' }, block: { type: 'integer' }, base_fee_wei: { type: 'string' }, base_fee_gwei: { type: 'number' }, gas_used_ratio: { type: 'number' }, blob_base_fee_wei: { type: 'string' }, blob_base_fee_gwei: { type: 'number' }, blob_gas_used_ratio: { type: 'number' }, next_block: { type: 'integer' }, next_base_fee_gwei: { type: 'number' }, next_blob_base_fee_gwei: { type: 'number' }, source: { type: 'string' } },
		outputExample: { as_of_ms: 1765532000000, block: 23012001, base_fee_wei: '747213960', base_fee_gwei: 0.74721396, gas_used_ratio: 0.4993, blob_base_fee_wei: '1', blob_base_fee_gwei: 0.000000001, blob_gas_used_ratio: 0.25, next_block: 23012002, next_base_fee_gwei: 0.747189, next_blob_base_fee_gwei: 0.000000001, source: 'eth_feeHistory' }
	}), BASE_FEE_OUTPUT_REQUIRED)
]);

/**
 * Validate operator-supplied x402 config and return the normalised view the
 * rest of the API relies on. Delegates price resolution (env var → cfg →
 * feed default) and route-table assembly to the gateway package, passing the
 * combined catalogue so one paywall covers both products.
 *
 * Returns `{ enabled: false, reason }` when the paywall is intentionally
 * off, or throws if env vars are present but malformed.
 */
export function buildX402Config({ cfg = config, env = process.env } = {}) {
	return gwBuildX402Config({ cfg, env, routes: PREMIUM_ROUTES });
}

/**
 * Build the facilitator client the paywall dispatches verify/settle to.
 * CDP creds are read from `cfg` at dispatch time by the gateway package.
 */
export async function createFacilitatorClient(x402Cfg, { cfg = config } = {}) {
	return gwCreateFacilitatorClient(x402Cfg, { cfg });
}

/**
 * Install the paywall on an existing Fastify app. Thin wrapper so
 * rest-server can keep calling `registerX402(app, x402Cfg)`.
 */
export async function registerX402(app, x402Cfg, { cfg = config } = {}) {
	return gwRegisterX402(app, x402Cfg, { cfg });
}
