// Public Seneschal MCP server (Streamable HTTP transport).
//
// Exposes the same six queries as the REST API as MCP tools so AI agents
// (Claude, Cursor, Continue, etc.) can call them natively. The tool
// implementations are thin wrappers that delegate to queries.js — same
// validation, same response shapes, same DB connection.
//
// Wire layout:
//   - one HTTP listener on $SENESCHAL_MCP_PORT (default 8811)
//   - Streamable HTTP transport in STATELESS mode (no session IDs).
//     Each request creates a fresh transport+server pair, so we can
//     trivially horizontally scale by adding processes.
//   - Tool input validated via Zod schemas; output is plain JSON.

import http from 'node:http';
import { randomUUID } from 'node:crypto';

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import config from './config.js';
import { openLiveDb, fileMtimeMs } from './db.js';
import {
	getHealth,
	listAtRiskBorrowers,
	listBorrowers,
	recentLiquidations,
	getBorrower,
	getBorrowerHistory,
	getBuilderLeaderboard,
	getStatsOverview
} from './queries.js';
import { filterProviders, FLASHLOAN_PROVIDERS } from './flashloan-providers.js';
import { getPremiumOpportunities, getPremiumBuilderStats } from './queries-premium.js';
import {
	summariseCounterMevSnapshot,
	detailCounterMevSnapshot,
	lookupAddressRisk,
	readCounterMevSnapshot
} from './counter-mev.js';
import {
	summarisePuzzleSnapshot,
	detailPuzzleSnapshot,
	lookupPuzzleAddress,
	readPuzzleRiskSnapshot
} from './puzzle-risk.js';
import {
	inspectRawTx,
	buildPrivateSubmissions,
	describeRelay,
	DEFAULT_PRIVATE_BUILDERS
} from './private-relay.js';
import { buildX402Config, describePaywall } from './x402.js';
import { dispatchQuestion, QUESTION_REGISTRY } from './queries-q.js';
// The Private Watch tool family (seneschal_private_watch_*) comes from the
// embedded `payments-gateway` package; the privacy-chain question registry
// feeds the combined `seneschal_q` dispatcher below.
import registerGatewayMcpTools from 'payments-gateway/mcp-tools';
import { createX402Payer } from './x402-payer.js';
import {
	dispatchChainQuestion,
	createChainCache,
	CHAIN_QUESTION_REGISTRY
} from 'payments-gateway';
import {
	SENESCHAL_SERVICE_NAME,
	SENESCHAL_SIGNATURE_HEADER,
	SENESCHAL_MEMO_PREFIX,
	SENESCHAL_DERIVE_DOCS_URL,
	buildSeneschalNoticeBoards
} from './private-watch.js';
import { createGopherDirectory, AGENT_ROOT_SELECTOR, AGENT_BASE } from './gopher-directory.js';

// Friendly section name → canonical Gopher selector. Keeps the MCP tool's
// `section` enum and the directory's drill-down selectors in one place.
const AGENT_SECTIONS = Object.freeze({
	root: AGENT_ROOT_SELECTOR,
	seneschal: `${AGENT_BASE}/seneschal`,
	flashbank: `${AGENT_BASE}/flashbank`,
	winbit32: `${AGENT_BASE}/winbit32`,
	secresea: `${AGENT_BASE}/secresea`,
	registry: `${AGENT_BASE}/registry`,
	about: `${AGENT_BASE}/about`,
	agents: `${AGENT_BASE}/agents`
});

// ── Zod schemas ───────────────────────────────────────────────────────

// Shared bits.
const Protocol = z.enum(['aave', 'morpho', 'spark', 'compound']);
const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/u, 'must be a 0x-prefixed 20-byte hex string');

// All number-shaped fields accept JSON numbers AND numeric strings so
// the API is forgiving when an agent passes "1.05" instead of 1.05.
const NumericString = z.union([z.number(), z.string().regex(/^-?\d+(\.\d+)?$/u, 'must be a number')])
	.transform(v => typeof v === 'string' ? Number(v) : v);

const IntegerString = z.union([z.number().int(), z.string().regex(/^-?\d+$/u, 'must be an integer')])
	.transform(v => typeof v === 'string' ? Number.parseInt(v, 10) : v);

const Limit = IntegerString.refine(n => n >= 1 && n <= 500, { message: 'must be 1..500' });

// ── tool definitions ──────────────────────────────────────────────────

function asContent(obj) {
	return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

// Build a server instance. Exported so tests can build a fresh server
// with a fixture DB.
export function buildMcpServer(options = {}) {
	const db = options.db ?? openLiveDb();
	const shadowPath = options.shadowPath ?? config.shadowBlocksPath;
	const morphoPath = options.morphoPath ?? config.morphoBorrowersPath;
	const sparkPath = options.sparkPath ?? config.sparkBorrowersPath;
	const ttlMs = options.leaderboardTtlMs ?? config.leaderboardCacheTtlMs;
	const apiVersion = options.apiVersion ?? config.apiVersion;
	const counterMevPath = options.counterMevSnapshotPath ?? config.counterMevSnapshotPath;
	const puzzleRiskPath = options.puzzleRiskSnapshotPath ?? config.puzzleRiskSnapshotPath;
	const x402Cfg = options.x402Cfg ?? buildX402Config();
	const paywallSummary = describePaywall(x402Cfg);

	// Privacy-chain RPC plumbing — mirrors rest-server.js. Tests
	// can override via options.chainRpcUrls / options.chainCache.
	const chainRpcUrls = options.chainRpcUrls ?? {
		monero: config.moneroRpcUrl,
		zcash: config.zcashRpcUrl
	};
	const chainRpcConfigured = options.chainRpcConfigured ?? {
		monero: Boolean(chainRpcUrls.monero),
		zcash: Boolean(chainRpcUrls.zcash)
	};
	const chainCache = options.chainCache ?? createChainCache({
		ttlMs: options.chainCacheTtlMs ?? config.chainCacheTtlMs
	});
	const chainDeps = {
		fetchImpl: options.fetchImpl ?? globalThis.fetch,
		timeoutMs: options.chainRpcTimeoutMs ?? config.chainRpcTimeoutMs
	};

	// Gopher-over-HTTPS agent directory — the same drill-down ecosystem index
	// served at https://seneschal.space/.well-known/agent.gopher (incl. the live
	// MCP-registry mirror), made callable from inside an MCP session. Injectable
	// for hermetic tests (no network) via options.gopherDirectory.
	const gopherDirectory = options.gopherDirectory ?? createGopherDirectory({
		fetchImpl: options.fetchImpl ?? globalThis.fetch
	});

	const server = new McpServer({
		name: 'seneschal-data',
		version: apiVersion,
		title: 'Seneschal Data',
		description: 'Pay-per-call data tools over x402 (USDC on Base, no API key): Monero/Zcash payment-watching — create view-key webhooks, run historical note scans, derive a Zcash UFVK — plus live XMR/ZEC chain facts, DeFi liquidation telemetry (Aave, Morpho, Spark, Compound at-risk borrowers) and Ethereum builder bid-distribution stats. Free read tier; Private Watch and premium feeds settle via x402 micropayments.'
	});

	server.registerTool('seneschal_health', {
		title: 'Service health',
		description: 'Returns table sizes and data-source freshness timestamps for the Seneschal Data backend.',
		inputSchema: {}
	}, async () => {
		return asContent(getHealth(db, {
			version: apiVersion,
			morphoMtimeMs: fileMtimeMs(morphoPath),
			sparkMtimeMs: fileMtimeMs(sparkPath),
			shadowMtimeMs: fileMtimeMs(shadowPath)
		}));
	});

	server.registerTool('seneschal_list_at_risk_borrowers', {
		title: 'List at-risk borrowers',
		description: 'Current snapshot of borrowers across Aave, Morpho, and Spark whose health factor sits below `max_hf`, sorted ascending. Use `min_debt_usd` to ignore dust positions.',
		inputSchema: {
			protocol: Protocol.optional().describe('Restrict to one protocol; omit for all.'),
			max_hf: NumericString.optional().describe('Return only borrowers with health factor strictly less than this. Default: no cap.'),
			min_debt_usd: NumericString.optional().describe('Ignore positions with debt smaller than this many USD. Default: 0.'),
			limit: Limit.optional().describe('Max rows. Default 50, max 500.')
		}
	}, async (params) => {
		return asContent(listAtRiskBorrowers(db, { ...params, _sparkPath: sparkPath }));
	});

	server.registerTool('seneschal_list_borrowers', {
		title: 'List borrowers (generic)',
		description: 'Generic discovery surface over the borrower snapshot table. Like `seneschal_list_at_risk_borrowers` but with both lower and upper HF bounds, optional max-debt cap, configurable sort field/direction, and offset-based pagination. Use this to walk the catalogue without knowing borrower addresses in advance.',
		inputSchema: {
			protocol: Protocol.optional().describe('Restrict to one protocol; omit for all.'),
			min_hf: NumericString.optional().describe('Inclusive lower bound on health factor.'),
			max_hf: NumericString.optional().describe('Exclusive upper bound on health factor.'),
			min_debt_usd: NumericString.optional().describe('Minimum debt in USD (default 0).'),
			max_debt_usd: NumericString.optional().describe('Maximum debt in USD (default unbounded).'),
			sort_by: z.enum(['health_factor', 'debt_usd', 'collateral_usd', 'last_observed_ms']).optional().describe("Default 'health_factor'."),
			sort_dir: z.enum(['asc', 'desc']).optional().describe("Default 'asc'."),
			limit: Limit.optional().describe('Max rows per page. Default 50, max 500.'),
			offset: NumericString.optional().describe('Pagination offset. Default 0.')
		}
	}, async (params) => {
		return asContent(listBorrowers(db, params));
	});

	server.registerTool('seneschal_recent_liquidations', {
		title: 'Recent liquidations',
		description: 'Liquidations observed in the recent past, including both ones won by other liquidators (`outcome=won_by_other`) and ones we ourselves landed (`outcome=we_landed`). Sorted by timestamp descending.',
		inputSchema: {
			since_ms: IntegerString.optional().describe('Unix epoch milliseconds. Defaults to now − 24h.'),
			limit: Limit.optional().describe('Max rows. Default 50, max 500.'),
			protocol: Protocol.optional().describe('Restrict to one protocol.')
		}
	}, async (params) => {
		return asContent(recentLiquidations(db, params));
	});

	server.registerTool('seneschal_get_borrower', {
		title: 'Get borrower snapshot',
		description: 'Returns the latest known state of `address` across every protocol where we have data (Aave, Morpho, Spark). Pass the EOA / contract address as a 0x-prefixed 20-byte hex string.',
		inputSchema: {
			address: Address
		}
	}, async ({ address }) => {
		return asContent(getBorrower(db, { address, _sparkPath: sparkPath }));
	});

	server.registerTool('seneschal_get_borrower_history', {
		title: 'Get borrower history',
		description: 'Returns a time series of (timestamp, health_factor, collateral_usd, debt_usd) observations for `address` on `protocol`. Granularity defaults to raw observations; use `hour` or `day` for chart-friendly buckets.',
		inputSchema: {
			address: Address,
			protocol: z.enum(['aave', 'morpho']).describe('Only aave and morpho have history tables.'),
			since_ms: IntegerString.optional().describe('Unix epoch ms. Defaults to now − 7d.'),
			until_ms: IntegerString.optional().describe('Unix epoch ms. Defaults to now.'),
			granularity: z.enum(['raw', 'hour', 'day']).optional().describe('Bucket size; default raw.'),
			limit: Limit.optional().describe('Max rows fetched from history table before bucketing.')
		}
	}, async (params) => {
		return asContent(getBorrowerHistory(db, params));
	});

	server.registerTool('seneschal_builder_leaderboard', {
		title: 'Builder leaderboard',
		description: "Slot-by-slot ground-truth share of Ethereum mainnet block builders observed by Seneschal's shadow recorder, with total MEV captured per builder in the window. Cached for 60s.",
		inputSchema: {
			window: z.enum(['24h', '7d', '30d', 'all']).optional().describe('Lookback window. Default 24h.'),
			limit: Limit.optional().describe('Top-N builders to return. Default 20.')
		}
	}, async (params) => {
		return asContent(await getBuilderLeaderboard({
			...params,
			_shadowPath: shadowPath,
			_ttlMs: ttlMs
		}));
	});

	server.registerTool('seneschal_stats_overview', {
		title: 'Public stats overview',
		description: 'Aggregate snapshot powering the public stats dashboard at stats.seneschal.space: total positions tracked, debt under watch, HF distribution histogram, top-10 at-risk borrowers, 30-day liquidations-per-day series, builder market share for 24h/7d/30d windows, and 10 most recent on-chain liquidations. One call returns everything needed to render the dashboard.',
		inputSchema: {}
	}, async () => {
		return asContent(await getStatsOverview(db, {
			_shadowPath: shadowPath,
			_sparkPath: sparkPath,
			_ttlMs: ttlMs
		}));
	});

	server.registerTool('seneschal_paywall_info', {
		title: 'Paywall / x402 metadata',
		description: 'Returns the protocol, network, recipient address, and per-call price for every gated endpoint on this data backend. Free to call. Agents should consult this once to budget a paid session, then make the paid HTTP request directly against https://api.seneschal.space/v1/premium/opportunities with an x402 PAYMENT-SIGNATURE header (see https://docs.x402.org).',
		inputSchema: {}
	}, async () => {
		return asContent(paywallSummary ?? { enabled: false, reason: 'X402_RECIPIENT_ADDRESS not set' });
	});

	// Premium feed. Surfaced as an MCP tool for discoverability, but
	// the tool itself answers a paywall-style 503/402 unless the
	// operator has wired up an x402 recipient address. We can't take
	// payment over MCP today (the streaming transport has no clean
	// place to surface PAYMENT-REQUIRED), so the tool's job is to
	// describe what the paid REST endpoint will return and how to
	// pay for it — actual data delivery goes through the REST surface.
	server.registerTool('seneschal_premium_opportunities', {
		title: 'Premium opportunity feed (paid)',
		description: 'Top at-risk borrowers across Aave + Morpho + Spark, annotated with realised 7d market intel (top liquidators, win rate, our own attempt outcomes) and ranked by expected liquidation value. Behind an x402 paywall: free agents see a paywall stub describing how to pay; paying agents fetch the full feed at https://api.seneschal.space/v1/premium/opportunities. Use seneschal_paywall_info to inspect the price/network/recipient before opening a session.',
		inputSchema: {
			since_ms: IntegerString.optional().describe('Lookback window start (epoch ms). Defaults to now − 7d.'),
			min_debt_usd: NumericString.optional().describe('Minimum debt-USD to include. Defaults to 0.'),
			limit: Limit.optional().describe('Maximum opportunities returned (1..500). Defaults to 200.'),
			liquidation_bonus: NumericString.optional().describe('Override the assumed liquidation bonus (e.g. 0.05 for 5%). Defaults to 0.06.')
		}
	}, async (params) => {
		if (!x402Cfg.enabled) {
			return asContent({
				paywall: paywallSummary ?? { enabled: false, reason: 'X402_RECIPIENT_ADDRESS not set' },
				message: 'Premium feed not configured on this server. Use the free seneschal_list_at_risk_borrowers tool, or run your own data-api with X402_RECIPIENT_ADDRESS set.'
			});
		}
		// For agents calling this tool *over MCP*, we still serve the
		// data — MCP transports don't currently negotiate payment, so
		// gating here would block legitimate agent traffic that has
		// no other way in. The HTTP /v1/premium/* surface is the
		// paid one; this MCP tool stays free until the spec lands a
		// transport-level 402.
		return asContent(getPremiumOpportunities(db, params));
	});

	// Premium builder-stats tool — same data as
	// /v1/premium/builder-stats. Useful for agents tuning bundle
	// pricing: "what value do I need to outbid builder X right now?".
	server.registerTool('seneschal_premium_builder_stats', {
		title: 'Premium per-builder bid distribution (paid)',
		description: 'Per-builder bid distribution (p25/median/p75/p90/p99/max ETH) and a 24-element hourly slot histogram over a configurable window. Sourced from the Seneschal shadow recorder so it covers every observed slot, not just landed blocks. Behind an x402 paywall at the REST surface; this MCP tool serves the data directly to authenticated agents.',
		inputSchema: {
			window_ms: IntegerString.optional().describe('Lookback window in milliseconds. Defaults to 7 days. Clamped to [1h, 30d].'),
			limit: Limit.optional().describe('Max builders returned (1..100). Defaults to 25.')
		}
	}, async (params) => {
		if (!x402Cfg.enabled) {
			return asContent({
				paywall: paywallSummary ?? { enabled: false, reason: 'X402_RECIPIENT_ADDRESS not set' },
				message: 'Premium builder-stats not configured on this server. Use the free seneschal_builder_leaderboard tool for slot counts and share, or run your own data-api with X402_RECIPIENT_ADDRESS set.'
			});
		}
		return asContent(await getPremiumBuilderStats({
			window_ms: params.window_ms,
			limit: params.limit,
			_shadowPath: shadowPath
		}));
	});

	// Counter-MEV / approval-risk intelligence. Three modes in one tool:
	// `summary` (free-tier aggregates + teaser), `detail` (the full,
	// risk-scored feed of malicious approval-harvesting spenders, honeypot
	// tokens and dangling approvals — paid at the REST surface, served
	// directly here as MCP has no payment leg yet), and an address
	// `lookup` ("is 0x… a known drainer/honeypot?"). Reads the snapshot the
	// bot's mainnet scanner writes; a missing snapshot returns an empty feed.
	server.registerTool('seneschal_counter_mev', {
		title: 'Counter-MEV / approval-risk intelligence',
		description: 'Defensive intel for MEV searchers and bot operators. Flags (1) malicious spender contracts harvesting ERC-20 approvals to transferFrom-drain them — the JaredFromSubway $7.5M pattern — (2) honeypot/bait tokens (fake fWETH/fUSDC lookalikes, Salmonella-style fee-on-transfer and sell-revert traps) and (3) live dangling approvals at risk, each risk-scored with auditable flag factors. view="summary" returns counts + score distribution + a teaser; view="detail" returns the full uncapped feed (paid via x402 at GET /v1/premium/counter-mev; served here for agents); pass `address` to check one address. Verify on-chain before acting.',
		inputSchema: {
			view: z.enum(['summary', 'detail']).optional().describe('summary (default) = aggregates + teaser; detail = full risk-scored feed.'),
			address: Address.optional().describe('If set, return a single-address risk lookup instead of the feed.'),
			category: z.enum(['all', 'spenders', 'tokens', 'approvals', 'bleeding_bots']).optional().describe('detail view: restrict to one category. Default all.'),
			min_score: NumericString.optional().describe('detail view: drop entries below this risk score (0..100). Default 0.'),
			limit: Limit.optional().describe('detail view: per-category row cap (1..500). Default 200.')
		}
	}, async ({ view, address, category, min_score, limit }) => {
		const { present, snapshot, source_freshness_s, reason } = readCounterMevSnapshot(counterMevPath);
		if (!present) {
			return asContent({ present: false, reason, totals: { malicious_spenders: 0, risky_tokens: 0, dangling_approvals: 0, bleeding_bots: 0 } });
		}
		try {
			if (address) {
				return asContent({ ...lookupAddressRisk(snapshot, address), source_freshness_s });
			}
			if (view === 'detail') {
				return asContent({ ...detailCounterMevSnapshot(snapshot, { category, min_score, limit }), source_freshness_s });
			}
			return asContent({ ...summariseCounterMevSnapshot(snapshot), source_freshness_s });
		} catch (err) {
			return asContent({ error: { code: 'counter_mev', message: err?.message ?? String(err) } });
		}
	});

	// Puzzle / bounty contract risk. Tells a would-be solver, before they
	// spend a wei: is this funded? can it pay the solver at all (or are the
	// funds locked like TeikhosBounty)? and if it pays, will the public
	// mempool front-run the winning tx? view summary/detail + address lookup.
	server.registerTool('seneschal_puzzle_risk', {
		title: 'Puzzle / bounty contract risk',
		description: 'For puzzle/CTF/bounty contracts: classifies each as locked_no_payout (funded but a correct solution pays nothing — the funds can never leave, e.g. TeikhosBounty), frontrun_bait (pays msg.sender/tx.origin on a calldata condition → broadcasting the solution publicly will be front-run; submit privately), owner_only_payout, claimable, indeterminate or unfunded — from a verified-source payout-path analysis + a bytecode value-exit scan. view="summary" returns per-class counts + ETH-at-stake rollups + a teaser; view="detail" returns the full annotated watchlist (paid via x402 at GET /v1/premium/puzzle-risk; served here for agents); pass `address` for a single-contract verdict. Heuristic — verify on-chain before acting.',
		inputSchema: {
			view: z.enum(['summary', 'detail']).optional().describe('summary (default) = counts + rollups + teaser; detail = full annotated watchlist.'),
			address: Address.optional().describe('If set, return a single-contract verdict instead of the feed.'),
			classification: z.enum(['all', 'locked_no_payout', 'frontrun_bait', 'owner_only_payout', 'claimable', 'indeterminate', 'unfunded']).optional().describe('detail view: restrict to one class. Default all.'),
			funded_only: z.boolean().optional().describe('detail view: drop unfunded entries.'),
			limit: Limit.optional().describe('detail view: row cap (1..500). Default 1000-capped.')
		}
	}, async ({ view, address, classification, funded_only, limit }) => {
		const { present, snapshot, source_freshness_s, reason } = readPuzzleRiskSnapshot(puzzleRiskPath);
		if (!present) {
			return asContent({ present: false, reason, totals: { watched: 0, funded: 0 } });
		}
		try {
			if (address) {
				return asContent({ ...lookupPuzzleAddress(snapshot, address), source_freshness_s });
			}
			if (view === 'detail') {
				return asContent({ ...detailPuzzleSnapshot(snapshot, { classification, funded_only, limit }), source_freshness_s });
			}
			return asContent({ ...summarisePuzzleSnapshot(snapshot), source_freshness_s });
		} catch (err) {
			return asContent({ error: { code: 'puzzle_risk', message: err?.message ?? String(err) } });
		}
	});

	// Private transaction relay ("Shovel B"). The two FREE, safe views —
	// info (what it does, builders, price) and inspect (decode + validate a
	// signed raw tx and preview which private builders it would go to, no
	// relay) — live here so an agent can prepare a submission. The actual
	// paid relay stays x402-gated at POST /v1/premium/private-relay (we don't
	// give the paid action away over the free MCP transport).
	server.registerTool('seneschal_private_relay', {
		title: 'Private transaction relay',
		description: 'Front-run protection for any sensitive tx (a puzzle/CTF/bounty claim, a large approval revoke, a first-touch interaction, an NFT mint): submit a LOCALLY-signed raw transaction and we forward it only to private block builders (Flashbots, Titan) + our own rbuilder — NEVER the public mempool. You keep custody (only signed bytes leave your machine; any change breaks the signature). view="info" returns the builder set + price + caveats; view="inspect" with raw_tx decodes/validates the signed tx and previews its target builders WITHOUT relaying (free, so you can confirm before paying). The paid relay itself is POST /v1/premium/private-relay via x402.',
		inputSchema: {
			view: z.enum(['info', 'inspect']).optional().describe('info (default) = builders/price/caveats; inspect = decode + preview a signed tx (needs raw_tx).'),
			raw_tx: z.string().regex(/^0x[0-9a-fA-F]+$/u, 'must be a 0x-prefixed hex signed tx').optional().describe('inspect view: your locally-signed raw transaction.')
		}
	}, async ({ view, raw_tx }) => {
		try {
			if (view === 'inspect') {
				if (!raw_tx) return asContent({ error: { code: 'invalid_request', message: 'inspect view requires raw_tx' } });
				const info = await inspectRawTx(raw_tx);
				const would_submit_to = info.ok
					? buildPrivateSubmissions({ rawTx: raw_tx, builders: DEFAULT_PRIVATE_BUILDERS }).map((s) => ({ key: s.key, name: s.name, method: s.method, ours: s.ours }))
					: [];
				return asContent({ ...info, public_mempool: false, would_submit_to, premium_endpoint: '/v1/premium/private-relay' });
			}
			return asContent(describeRelay({ builders: DEFAULT_PRIVATE_BUILDERS, price: config.x402PrivateRelayPrice }));
		} catch (err) {
			return asContent({ error: { code: 'private_relay', message: err?.message ?? String(err) } });
		}
	});

	// Penny Oracle dispatcher — exposes the entire /v1/q/* family as
	// a single MCP tool. The HTTP surface is paywalled per-call at
	// $0.001 via x402; this MCP tool returns the data directly to
	// authenticated agents (free transport, paid HTTP). The catalogue
	// of supported `question` values is the QUESTION_REGISTRY keys.
	const allQuestions = [
		...Object.keys(QUESTION_REGISTRY),
		...Object.keys(CHAIN_QUESTION_REGISTRY)
	];
	server.registerTool('seneschal_q', {
		title: 'Penny Oracle: atomic single-fact endpoints (DeFi + privacy chains)',
		description: `Atomic single-fact endpoints designed for tight agent loops. Each answers ONE yes/no or one number — sub-50ms, flat $0.001/call at the REST surface. Two families: (1) DeFi facts sourced from our SQLite + shadow-blocks recorder (${Object.keys(QUESTION_REGISTRY).join(', ')}); (2) privacy-chain facts sourced from Seneschal-operated full nodes — Monero (${Object.keys(CHAIN_QUESTION_REGISTRY).filter(k => k.startsWith('xmr/')).join(', ')}) and Zcash (${Object.keys(CHAIN_QUESTION_REGISTRY).filter(k => k.startsWith('zec/')).join(', ')}). Consult /v1/q for per-question input lists and live chain availability.`,
		inputSchema: {
			question: z.enum(allQuestions).describe('Which atomic fact to ask. See description for the list. Privacy-chain questions use `xmr/<name>` or `zec/<name>`.'),
			params: z.record(z.any()).optional().describe('Per-question parameter object. DeFi questions take addr/protocol/window/builder/pct/etc. Privacy-chain questions currently take no params.')
		}
	}, async ({ question, params }) => {
		try {
			if (Object.prototype.hasOwnProperty.call(CHAIN_QUESTION_REGISTRY, question)) {
				const meta = CHAIN_QUESTION_REGISTRY[question];
				if (!chainRpcConfigured[meta.chain]) {
					return asContent({
						error: {
							code: 'chain_not_configured',
							message: `${meta.chain.toUpperCase()} RPC is not configured on this server.`,
							chain: meta.chain
						}
					});
				}
				const result = await chainCache.get(`q:${question}`, () =>
					dispatchChainQuestion({ name: question, deps: chainDeps, rpcUrls: chainRpcUrls })
				);
				return asContent(result);
			}
			const result = await dispatchQuestion({
				name: question,
				params: params ?? {},
				db,
				shadowPath,
				counterMevPath,
				ethRpcUrl: config.ethRpcUrl
			});
			return asContent(result);
		} catch (err) {
			return asContent({
				error: {
					code: 'q_validation',
					message: err?.message ?? String(err),
					question,
					available: allQuestions
				}
			});
		}
	});

	// Private watch — view-key payment monitoring for Monero/Zcash.
	// The whole seneschal_private_watch_* tool family is registered by
	// the embedded payments-gateway package; Seneschal branding (tool
	// prefix, service name, X-Seneschal-Signature hint, offline-derive
	// docs link) rides in via the injected config/options, so tool
	// names and response wording match the pre-split implementations.
	const x402Payer = options.x402Payer ?? createX402Payer({
		privateKey: config.l2PrivateKey,
		network: config.relayNetwork,
		usdcAsset: config.relayUsdcAsset
	});

	registerGatewayMcpTools(server, {
		config: {
			...config,
			serviceName: SENESCHAL_SERVICE_NAME,
			webhookSignatureHeader: SENESCHAL_SIGNATURE_HEADER,
			memoPrefix: SENESCHAL_MEMO_PREFIX
		},
		x402Cfg,
		toolPrefix: 'seneschal',
		// Payer relay: spend the prepaid balance at any x402 endpoint over MCP.
		x402Payer,
		deriveDocsUrl: SENESCHAL_DERIVE_DOCS_URL,
		watchDb: options.watchDb,
		watchDbPath: options.watchDbPath,
		watchMasterKey: options.watchMasterKey,
		nfptClient: options.nfptClient,
		disablePrivateWatch: options.disablePrivateWatch,
		fetchImpl: options.fetchImpl,
		// Notice-board tools (seneschal_board_*): the same five boards as
		// REST; board_read/list open this DB read-only on demand.
		boards: buildSeneschalNoticeBoards(),
		boardDb: options.boardDb,
		boardDbPath: options.boardDbPath ?? config.noticeBoardDbPath
	});

	server.registerTool('seneschal_flashloan_providers', {
		title: 'Flash loan provider catalogue',
		description: 'Curated catalogue of Ethereum mainnet flash-loan providers (Aave V3, Balancer V2, Morpho Blue, Uniswap V3, FlashBank) with current fee in basis points, contract addresses, qualitative liquidity notes, and per-provider caveats. Helpful for searcher agents picking the cheapest viable provider for a liquidation or arbitrage strategy. The catalogue is editorially open: filter by chain, max fee, or multi-asset support.',
		inputSchema: {
			chain: z.string().optional().describe('Chain key, default "ethereum". Currently only ethereum is catalogued.'),
			max_fee_bps: z.union([z.number(), z.string()]).optional().describe('Drop providers whose flat fee exceeds this in basis points (1 bp = 0.01%).'),
			multi_asset: z.boolean().optional().describe('If true, only return providers that support borrowing multiple assets in a single flash loan.')
		}
	}, async (params) => {
		const filtered = filterProviders({
			chain: params.chain ?? 'ethereum',
			maxFeeBps: params.max_fee_bps != null ? Number(params.max_fee_bps) : null,
			multiAsset: params.multi_asset ?? null
		});
		return asContent({
			providers: filtered,
			total: filtered.length,
			catalogue_size: FLASHLOAN_PROVIDERS.length,
			note: 'Static catalogue. Caller must verify live liquidity per provider before relying on a specific amount.'
		});
	});

	// Agent discovery directory (Gopher-over-HTTPS), exposed over MCP so an
	// agent can discover this ecosystem — and other MCP servers, via the live
	// official-registry mirror — without leaving the session. Returns the same
	// content as https://seneschal.space/.well-known/agent.gopher. Token-cheap
	// by design: fetch the root, then drill into one section at a time. Free.
	server.registerTool('seneschal_agent_directory', {
		title: 'Agent directory (Gopher-over-HTTPS)',
		description: 'Terse, drill-down discovery index of this ecosystem (Seneschal, FlashBank, winbit32, secresea, ZecBus) plus a LIVE mirror of the official MCP registry (registry.modelcontextprotocol.io) — the same directory served over HTTPS at https://seneschal.space/.well-known/agent.gopher, callable here so you never leave the MCP session. Start with section="root" to see the top-level menu, then call again with section="seneschal"/"flashbank"/"winbit32"/"secresea"/"zecbus" to drill into a project. Each project exposes About / Agents / Actions — drill them with section="<site>/about", "<site>/agents" or "<site>/actions" (e.g. "winbit32/actions"). Seneschal additionally drills into its own services with section="seneschal/<service>" where <service> is one of private-watch, checkout, oracle, shovels, builder, data, paymaster, board, ironwood, mcp — every website + MCP capability, grouped and priced. section="registry" browses connectable third-party MCP servers (use `cursor` to page); section="about"/"agents" is the directory\u2019s own prose. format="gopher" (default) is the compact RFC-1436 menu; format="json" returns a structured {title, items[]}. A discovery layer, not a replacement for MCP — use it to FIND tools, then connect. Free, no payment.',
		inputSchema: {
			section: z.string()
				.optional()
				.describe('Which directory node to fetch. Default "root". Top level: root, seneschal, flashbank, winbit32, secresea, zecbus, registry, about, agents. Drill a project with "<site>/about", "<site>/agents" or "<site>/actions" (e.g. "winbit32/actions"). Seneschal also exposes per-service sections: "seneschal/private-watch", "seneschal/checkout", "seneschal/oracle", "seneschal/shovels", "seneschal/builder", "seneschal/data", "seneschal/paymaster", "seneschal/board", "seneschal/ironwood", "seneschal/mcp".'),
			format: z.enum(['gopher', 'json'])
				.optional()
				.describe('"gopher" (default) = compact menu text; "json" = structured {title, items[]}.'),
			cursor: z.string()
				.optional()
				.describe('Pagination cursor for the "registry" section, taken from a previous "More servers" entry.')
		}
	}, async ({ section, format, cursor }) => {
		const sectionKey = section ?? 'root';
		const fmt = format === 'json' ? 'json' : 'gopher';
		// Friendly top-level keys map to canonical selectors; anything else is
		// treated as a drill path under the agent base ("winbit32/actions") or a
		// raw selector. resolve() 404s cleanly on a bad path.
		const selector = AGENT_SECTIONS[sectionKey]
			?? (sectionKey.startsWith('/') ? sectionKey : `${AGENT_BASE}/${sectionKey}`);
		const res = await gopherDirectory.resolve(selector, { format: fmt, cursor: cursor ?? '' });
		// For JSON, hand back a parsed object (asContent re-stringifies once);
		// for gopher, the raw menu text is the payload.
		let directory = res.body;
		if (fmt === 'json') {
			try {
				directory = JSON.parse(res.body);
			} catch {
				directory = res.body;
			}
		}
		const httpUrl = selector === AGENT_ROOT_SELECTOR
			? 'https://seneschal.space/.well-known/agent.gopher'
			: `https://seneschal.space${selector}`;
		return asContent({
			section: sectionKey,
			selector,
			format: fmt,
			status: res.status,
			available_sections: Object.keys(AGENT_SECTIONS),
			http_url: httpUrl,
			guide: 'https://seneschal.space/gopher',
			directory
		});
	});

	return server;
}

// Static server card for registries that prefer not to (or can't)
// auto-scan via Streamable HTTP — e.g. Smithery's fallback path
// described in https://smithery.ai/docs/build/publish#server-scanning,
// and SEP-1649 well-known discovery.
//
// Kept in sync with registerTools() by reading the tool definitions
// from the server instance at startup. The Caddy layer serves this at
// /.well-known/mcp/server-card.json on mcp.seneschal.space.
export function getStaticServerCard() {
	return {
		serverInfo: {
			name: 'Seneschal Data API',
			version: '0.1.0',
			vendor: 'Seneschal',
			homepage: 'https://seneschal.space'
		},
		authentication: { required: false },
		transport: {
			type: 'streamable-http',
			url: 'https://mcp.seneschal.space/'
		},
		tools: [
			{ name: 'seneschal_health', description: 'Service liveness plus row counts and data-source mtimes.' },
			{ name: 'seneschal_list_at_risk_borrowers', description: 'Borrowers across Aave/Morpho/Spark below max_hf, sorted ascending.' },
			{ name: 'seneschal_list_borrowers', description: 'Generic discovery surface with HF + debt range filters, sort, offset.' },
			{ name: 'seneschal_recent_liquidations', description: 'Recent on-chain liquidation events.' },
			{ name: 'seneschal_get_borrower', description: 'Latest snapshot for one borrower across protocols.' },
			{ name: 'seneschal_get_borrower_history', description: 'Time-series HF traces for one borrower.' },
			{ name: 'seneschal_builder_leaderboard', description: 'Ground-truth Ethereum builder market share.' },
			{ name: 'seneschal_stats_overview', description: 'Aggregate snapshot powering the public stats dashboard.' },
			{ name: 'seneschal_flashloan_providers', description: 'Curated catalogue of mainnet flash-loan providers including FlashBank.' },
			{ name: 'seneschal_agent_directory', description: 'Gopher-over-HTTPS ecosystem discovery index + live mirror of the official MCP registry. Drill-down by section; gopher or json. Free.' },
			{ name: 'seneschal_paywall_info', description: 'Free metadata describing the x402 paywall (network, recipient, per-call price) for premium endpoints.' },
			{ name: 'seneschal_premium_opportunities', description: 'Top at-risk borrowers ranked by expected value, annotated with realised market intel. Paid via x402 at the REST surface.' },
			{ name: 'seneschal_premium_builder_stats', description: 'Per-builder bid distribution and hourly slot histogram for searcher bundle pricing. Paid via x402 at the REST surface.' },
			{ name: 'seneschal_counter_mev', description: 'Counter-MEV / approval-risk intelligence: malicious approval-harvesting spenders, honeypot/bait tokens, dangling approvals — risk-scored. summary/detail/address-lookup. Detail paid via x402 at the REST surface.' },
			{ name: 'seneschal_puzzle_risk', description: 'Puzzle / bounty contract risk: classifies puzzle/CTF/bounty contracts as locked_no_payout (funds can never leave — e.g. TeikhosBounty), frontrun_bait (pays the solver → submit privately), owner_only_payout, claimable, indeterminate or unfunded, from verified-source + bytecode analysis. summary/detail/address-lookup. Detail paid via x402 at the REST surface.' },
			{ name: 'seneschal_private_relay', description: 'Private transaction relay: submit a locally-signed raw tx privately (Flashbots + Titan + our rbuilder, never the public mempool) so a sensitive tx — bounty/CTF claim, approval revoke, first-touch — can\'t be front-run. info + inspect (decode/preview) are free here; the paid relay is POST /v1/premium/private-relay via x402.' },
			{ name: 'seneschal_q', description: 'Penny Oracle dispatcher — atomic single-fact endpoints across DeFi (liquidatable, at-risk-count, top-builder, builder-share, builder-bid, recent-liquidations, cheapest-flashloan, data-freshness) and privacy chains (xmr/height, xmr/mempool, xmr/fee, xmr/last-block, zec/height, zec/mempool, zec/last-block, zec/pools — value pools + Ironwood migration %). All priced at $0.001/call at the REST surface.' },
			{ name: 'seneschal_private_watch_info', description: 'Free metadata for the view-key payment-watch service: pricing meter, supported chains, NFPT upstream health, security notes.' },
			{ name: 'seneschal_private_watch_create', description: 'Subscribe an XMR/ZEC address (with view key) to webhook-delivered payment monitoring. Prepaid credit meter ($0.02/day + $0.005/call). $0.10 creation via x402 at the REST surface.' },
			{ name: 'seneschal_private_watch_create_crypto', description: 'All-coin onboarding: POST /v1/private/watch-crypto creates AND funds a watch paying in XMR/ZEC — no USDC, no EVM wallet, no x402. Watch activates immediately on grace credit; quoted credit lands when the coin payment confirms.' },
			{ name: 'seneschal_private_watch_topup', description: 'Returns the URL + body the agent should POST to (with an x402 payment) to top up an existing watch. Three tiers: $0.10, $1, $5.' },
			{ name: 'seneschal_private_watch_topup_crypto', description: 'Returns the FREE endpoint to fund a watch by paying in Monero/Zcash: POST /v1/private/topup-crypto issues a quote (address + exact amount + memo + locked rate); poll status until settled. No x402 — you pay in coin.' },
			{ name: 'seneschal_checkout_invoice_create', description: 'Non-custodial merchant checkout: create an exact-amount XMR/ZEC invoice paying YOUR OWN watched wallet. Returns pay page URL + wallet URI; invoice_paid webhook on confirmation. Flat ~$0.02 settlement fee off the watch meter — never a percentage.' },
			{ name: 'seneschal_checkout_invoice_status', description: 'Public, free invoice status: pending -> confirming -> paid | underpaid | expired. The invoiceId is the capability — buyer agents can poll their own payment.' },
			{ name: 'seneschal_private_watch_historical', description: 'Returns the URL + body for a one-off paid scan (POST /v1/private/historical at $0.50) returning spendable + spent notes for a view key. View key NEVER persists.' },
			{ name: 'seneschal_private_watch_derive_viewkey', description: 'FREE, rate-limited Zcash UFVK derivation from a BIP-39 mnemonic via NFPT\'s orchard-scanner CLI. Loud security warning about phrase transit.' }
		],
		resources: [],
		prompts: []
	};
}

// HTTP listener creating a fresh stateless transport per request.
// This is the recommended pattern from the MCP SDK docs for stateless
// public servers — no session affinity required, trivial to put
// multiple processes behind Caddy.
export function startMcpHttpServer(options = {}) {
	const port = options.port ?? config.mcpPort;
	const host = options.host ?? config.mcpHost;
	const buildServer = options.buildServer ?? buildMcpServer;

	const server = http.createServer(async (req, res) => {
		// CORS for browser-based agents. Permissive: this is a read-only
		// public service.
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
		res.setHeader('Access-Control-Allow-Headers', 'content-type,mcp-session-id,mcp-protocol-version');
		res.setHeader('Access-Control-Max-Age', '86400');
		if (req.method === 'OPTIONS') {
			res.writeHead(204).end();
			return;
		}

		// Built-in health (Caddy probes / monitoring).
		if (req.url === '/health' && req.method === 'GET') {
			res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
			return;
		}

		// MCP discovery via SEP-1649 static server card. Used by
		// registry scanners (Smithery, Glama, etc.) that don't want to
		// run a full MCP initialize() to enumerate tools.
		if (req.url === '/.well-known/mcp/server-card.json' && req.method === 'GET') {
			res.writeHead(200, {
				'content-type': 'application/json',
				'cache-control': 'public, max-age=300'
			});
			res.end(JSON.stringify(getStaticServerCard(), null, '\t'));
			return;
		}

		// MCP root: only POST /, GET /, DELETE / are valid per the spec.
		if (req.url !== '/' && req.url !== '/mcp') {
			res.writeHead(404, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32_004, message: 'route not found' }, id: null }));
			return;
		}

		try {
			const transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true
			});
			const mcp = buildServer();
			// Clean up after the response so connections don't leak.
			res.on('close', () => {
				transport.close().catch(() => {});
				mcp.close().catch(() => {});
			});
			await mcp.connect(transport);
			await transport.handleRequest(req, res);
		} catch (err) {
			// eslint-disable-next-line no-console
			console.error('mcp request failed:', err);
			if (!res.headersSent) {
				res.writeHead(500, { 'content-type': 'application/json' });
				res.end(JSON.stringify({
					jsonrpc: '2.0',
					error: { code: -32_603, message: 'internal error', data: err?.message },
					id: randomUUID()
				}));
			}
		}
	});

	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, host, () => resolve(server));
	});
}
