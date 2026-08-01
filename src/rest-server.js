// Public Seneschal REST API.
//
// Surface (all GET unless noted):
//   /v1/health
//   /v1/liquidations/atrisk?protocol&max_hf&min_debt_usd&limit
//   /v1/liquidations/recent?since_ms&limit&protocol
//   /v1/borrowers/:address?
//   /v1/borrowers/:address/history?protocol&since_ms&until_ms&granularity&limit
//   /v1/builders/leaderboard?window&limit
//
// Errors are surfaced as { error: { code, message } } with the appropriate
// HTTP status. Validation errors from queries.js bubble up as 400.

import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';

import config from './config.js';
import {
	openLiveDb,
	fileMtimeMs
} from './db.js';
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
import {
	getPremiumOpportunities,
	getPremiumBuilderStats,
	getBuilderBidsExport,
	getPremiumOpportunitiesSample,
	getPremiumBuilderStatsSample
} from './queries-premium.js';
import {
	summariseCounterMevSnapshot,
	detailCounterMevSnapshot,
	readCounterMevSnapshot,
	assessFreshness
} from './counter-mev.js';
import {
	summarisePuzzleSnapshot,
	detailPuzzleSnapshot,
	lookupPuzzleAddress,
	readPuzzleRiskSnapshot,
	PUZZLE_RISK_STALE_AFTER_S
} from './puzzle-risk.js';
import {
	inspectRawTx,
	buildPrivateSubmissions,
	relayPrivateRawTx,
	describeRelay,
	makeFlashbotsAuthSigner,
	DEFAULT_PRIVATE_BUILDERS
} from './private-relay.js';
import { buildX402Config, registerX402, describePaywall } from './x402.js';
import { buildPaymentPromo, promoLiveFromLeaderboard, augment402Body } from './payment-promo.js';
import { buildStatusReport } from './status.js';
import { createX402MetricsStore, classifyX402Event } from './x402-metrics.js';
import { buildOpenApiDocument } from './openapi.js';
import { buildIncomeConfig, createIncomeCache } from './income.js';
import { readIncomeHistory, bucketSeriesDaily } from './income-history.js';
import { readIronwoodHistory } from './ironwood-history.js';
import {
	qLiquidatable,
	qAtRiskCount,
	qRecentLiquidations,
	qBuilderFacts,
	qBlockValue,
	qCheapestFlashloan,
	qDataFreshness,
	qAddressRisk,
	qProposerPayment,
	QUESTION_REGISTRY
} from './queries-q.js';
import { qBaseFee, getFeeHistoryExport } from './queries-fees.js';
// The paid privacy-payments surface (Private Watch /v1/private/*, the
// privacy-chain /v1/q/xmr|zec/* facts, and the XMR/ZEC + custom top-up
// routes) is the embedded `payments-gateway` package — one plugin call
// below replaces what used to be ~500 lines of route handlers here.
import registerGatewayRoutes from 'payments-gateway/rest-plugin';
import { createX402Payer } from './x402-payer.js';
import { CHAIN_QUESTION_REGISTRY, qZecPools, createChainCache } from 'payments-gateway';
import {
	SENESCHAL_SERVICE_NAME,
	SENESCHAL_SIGNATURE_HEADER,
	SENESCHAL_WEBHOOK_USER_AGENT,
	SENESCHAL_MEMO_PREFIX,
	SENESCHAL_DERIVE_DOCS_URL,
	buildSeneschalNoticeBoards
} from './private-watch.js';
// Gopher-over-HTTPS agent discovery directory (served at /.well-known/agent*):
// a token-cheap, drill-down index of this ecosystem plus a terse live mirror
// of the open official MCP registry.
import {
	createGopherDirectory,
	AGENT_ROOT_SELECTOR,
	AGENT_BASE
} from './gopher-directory.js';
import { readFile } from 'node:fs/promises';

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
// Public ops-health endpoint reads the watchdog's last-written
// state file. Path is overridable via env so dev/test can point
// it at a fixture without touching prod paths.
const OPS_STATE_FILE_DEFAULT = '/var/lib/seneschal-ops-monitor/state.json';
const OPS_STATE_MAX_AGE_MS = 30 * 60 * 1000; // > 2x watchdog cadence
const MAX_HISTORY_WINDOW_MS = 90 * ONE_DAY_MS;
const DEFAULT_HISTORY_WINDOW_MS = 30 * ONE_DAY_MS;

// Bound the time window the history endpoint will consider. Caps at
// 90 days because beyond that the daily-bucket payload starts to
// dominate the response and the chart becomes unreadable anyway.
function clampWindow(raw) {
	if (raw === undefined || raw === null) return DEFAULT_HISTORY_WINDOW_MS;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) {
		throw new TypeError(`window_ms: ${raw} must be a positive number`);
	}
	return Math.min(Math.max(n, ONE_HOUR_MS), MAX_HISTORY_WINDOW_MS);
}

// `buildApp` is exported separately so tests can spin up a Fastify
// instance against a fixture DB without touching the live one.
export async function buildApp(options = {}) {
	const app = Fastify({
		logger: options.logger ?? { level: process.env.LOG_LEVEL ?? 'info' },
		trustProxy: options.trustProxy ?? true
	});

	const db = options.db ?? openLiveDb();
	const shadowPath = options.shadowPath ?? config.shadowBlocksPath;
	const morphoPath = options.morphoPath ?? config.morphoBorrowersPath;
	const sparkPath = options.sparkPath ?? config.sparkBorrowersPath;
	const ttlMs = options.leaderboardTtlMs ?? config.leaderboardCacheTtlMs;
	const apiVersion = options.apiVersion ?? config.apiVersion;
	const counterMevPath = options.counterMevSnapshotPath ?? config.counterMevSnapshotPath;
	const puzzleRiskPath = options.puzzleRiskSnapshotPath ?? config.puzzleRiskSnapshotPath;

	// Private transaction relay ("Shovel B"). Builder set is the audited
	// default unless the operator pins an override JSON; the auth signer is
	// optional (empty key ⇒ unauthenticated submission). `relayFetch` is the
	// one I/O seam — tests inject a fake fetch so no real builder is hit.
	const relayBuilders = (() => {
		const raw = options.txRelayBuilders ?? config.txRelayBuildersJson;
		if (!raw) return DEFAULT_PRIVATE_BUILDERS;
		try {
			const arr = JSON.parse(raw);
			return Array.isArray(arr) && arr.length ? arr : DEFAULT_PRIVATE_BUILDERS;
		} catch {
			return DEFAULT_PRIVATE_BUILDERS;
		}
	})();
	const relayAuthSigner = options.txRelayAuthSigner ?? makeFlashbotsAuthSigner(config.txRelayFlashbotsAuthKey);
	const relayTimeoutMs = options.txRelayTimeoutMs ?? config.txRelayTimeoutMs;
	const relayPrice = options.privateRelayPrice ?? config.x402PrivateRelayPrice;
	const relayFetch = options.relayFetch ?? (typeof fetch !== 'undefined' ? fetch : undefined);

	await app.register(cors, {
		// `origin: true` reflects the request origin (no credentials are
		// used, so this is equivalent to allow-any). POST is allowed so
		// the in-page derive-viewkey form on docs.seneschal.space (and
		// any future hosted demo widget) can call the API from the
		// browser. The endpoints themselves are protected by x402 +
		// per-route rate limits — CORS isn't the security control.
		origin: true,
		methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
		allowedHeaders: ['content-type', 'x-payment', 'x-watch-token'],
		// `payment-required` carries the base64-encoded x402 challenge
		// on 402 responses; the in-browser panel at panel.seneschal.space
		// (and any future browser-based x402 client) MUST be able to
		// read it via fetch().headers.get(...). DELETE is allowed for
		// the watch-cancel route. The x-ratelimit-* headers help the
		// derive form back off gracefully.
		exposedHeaders: ['payment-required', 'x-payment-response', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset'],
		maxAge: 86400
	});

	if (options.rateLimit !== false) {
		await app.register(rateLimit, {
			max: options.rateLimitMax ?? config.rateLimitPerMin,
			timeWindow: options.rateLimitWindow ?? config.rateLimitTimeWindowMs,
			cache: 10000,
			allowList: options.rateLimitAllowList ?? []
		});
	}

	// Global error handler. Specific status codes (429 rate-limit, 413
	// payload-too-large, etc.) MUST be preserved — otherwise clients
	// get a useless 500 with no Retry-After hint. Validation errors
	// land as 400 with a stable shape; everything unrecognised becomes
	// 500 to avoid leaking implementation details.
	app.setErrorHandler((err, req, reply) => {
		if (err instanceof TypeError || err.statusCode === 400) {
			req.log.warn({ err: err.message, url: req.url }, 'bad request');
			return reply.code(400).send({
				error: { code: 'invalid_request', message: err.message }
			});
		}
		if (err.statusCode === 429) {
			req.log.warn({ err: err.message, url: req.url }, 'rate limited');
			return reply
				.code(429)
				.header('retry-after', '60')
				.send({
					error: { code: 'rate_limited', message: err.message ?? 'rate limit exceeded' }
				});
		}
		if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
			// Pass through other 4xx (validation, auth, payload size).
			req.log.warn({ err: err.message, url: req.url, statusCode: err.statusCode }, 'client error');
			return reply.code(err.statusCode).send({
				error: { code: err.code ?? 'client_error', message: err.message ?? 'client error' }
			});
		}
		req.log.error({ err: err.stack ?? err.message, url: req.url }, 'unhandled');
		return reply.code(500).send({
			error: { code: 'internal_error', message: 'internal error' }
		});
	});

	const x402Cfg = options.x402Cfg ?? buildX402Config();
	const paywallSummary = describePaywall(x402Cfg);

	// x402 demand-funnel counter. Tracks challenges (402s) vs.
	// settlements (paid 200s) per route so the dashboard can show the
	// honest signal — most 402s are indexers/crawlers reading the
	// catalogue, not lost sales. Only spun up when the paywall is live;
	// tests inject their own via `options.x402MetricsStore` (or disable
	// it with `options.x402Metrics === false`). A failure here must
	// never take the API down, so we degrade to "no counter".
	let x402Metrics = options.x402MetricsStore ?? null;
	if (!x402Metrics && x402Cfg.enabled && options.x402Metrics !== false) {
		try {
			x402Metrics = createX402MetricsStore({
				path: options.x402MetricsDbPath ?? config.x402MetricsDbPath
			});
		} catch (err) {
			app.log.warn({ err: err?.message ?? String(err) }, 'x402 metrics store unavailable; funnel counters disabled');
			x402Metrics = null;
		}
	}
	// Exact set of paywalled "METHOD /path" keys — drives the classifier
	// so it can't drift from the routes the paywall actually gates.
	const paidRouteKeys = new Set(Object.keys(x402Cfg.routes ?? {}));

	if (x402Metrics) {
		app.addHook('onResponse', async (req, reply) => {
			try {
				const path = (req.url ?? '').split('?')[0];
				// The middleware stamps a receipt header on a real settle;
				// accept either the v2 (`payment-response`) or legacy
				// (`x-payment-response`) name.
				const hasReceipt = Boolean(reply.getHeader('payment-response') ?? reply.getHeader('x-payment-response'));
				const kind = classifyX402Event({
					method: req.method,
					path,
					statusCode: reply.statusCode,
					hasPaymentReceipt: hasReceipt,
					paidRouteKeys
				});
				if (kind === 'challenge') x402Metrics.recordChallenge(path);
				else if (kind === 'settlement') x402Metrics.recordSettlement(path);
			} catch (err) {
				req.log.debug({ err: err?.message ?? String(err) }, 'x402 metrics record failed');
			}
		});
		app.addHook('onClose', async () => x402Metrics.close());
	}

	// ── 402 promo enrichment ────────────────────────────────────────
	// A 402 is a captive, machine-read moment — most are crawlers/indexers
	// reading the catalogue, not lost sales. We fold a compact `seneschal`
	// block (free tiers, products, a board demand-funnel CTA, and a LIVE
	// taste of the free builder leaderboard) into every JSON 402 body. The
	// machine-readable x402 challenge stays in the `payment-required` header,
	// untouched. Memoised (short TTL) so the unpaid 402 path stays cheap and
	// can't be turned into a DB-amplification lever. Disable via
	// options.paymentPromo === false in tests.
	const PROMO_TTL_MS = 60_000;
	let promoCache = { at: 0, value: null };
	async function paymentPromo() {
		const nowMs = Date.now();
		if (promoCache.value && (nowMs - promoCache.at) < PROMO_TTL_MS) return promoCache.value;
		let live = null;
		try {
			const lb = await getBuilderLeaderboard({ window: '24h', limit: 1, _shadowPath: shadowPath, _ttlMs: ttlMs });
			live = promoLiveFromLeaderboard(lb);
		} catch (err) {
			app.log.debug?.({ err: err?.message ?? String(err) }, '402 promo: live snapshot unavailable');
		}
		const value = buildPaymentPromo({ live, nowMs });
		promoCache = { at: nowMs, value };
		return value;
	}
	if (options.paymentPromo !== false) {
		app.addHook('onSend', async (req, reply, payload) => {
			if (reply.statusCode !== 402) return payload;
			const ct = String(reply.getHeader('content-type') ?? '');
			if (ct && !ct.includes('application/json')) return payload;
			let promo;
			try { promo = await paymentPromo(); }
			catch { return payload; }
			const { changed, body } = augment402Body({ statusCode: 402, contentType: ct, payload, promo });
			if (!changed) return payload;
			reply.header('content-length', Buffer.byteLength(body));
			return body;
		});
	}

	// Income-telemetry config is derived from `config.js` defaults
	// (paymaster + entry-point + rpc) merged with the live x402
	// recipient. Tests inject their own via `options.incomeCfg`.
	const incomeCfg = options.incomeCfg ?? buildIncomeConfig({
		cfg: {
			paymasterAddress: config.paymasterAddress,
			entryPointAddress: config.entryPointAddress,
			baseRpcUrl: config.baseRpcUrl,
			ethUsd: config.ethUsd,
			ethUsdFeed: config.ethUsdFeed,
			cacheTtlMs: config.incomeCacheTtlMs,
			x402RecipientAddress: config.x402RecipientAddress
		},
		env: process.env
	});
	const incomeCache = createIncomeCache({ ttlMs: config.incomeCacheTtlMs });

	app.get('/', async () => ({
		service: config.serviceName,
		version: apiVersion,
		docs: 'https://docs.seneschal.space',
		stats_dashboard: 'https://stats.seneschal.space',
		endpoints: [
			'GET /v1/health',
			'GET /v1/liquidations/atrisk',
			'GET /v1/liquidations/recent',
			'GET /v1/borrowers',
			'GET /v1/borrowers/:address',
			'GET /v1/borrowers/:address/history',
			'GET /v1/builders/leaderboard',
			'GET /v1/stats/overview',
			'GET /v1/stats/income',
			'GET /v1/stats/income/history',
			'GET /v1/flashloan/providers',
			'GET /v1/counter-mev/summary (free — approval-risk / honeypot intelligence summary)',
			'GET /v1/zec/ironwood (free — ZEC value pools + NU6.3 Ironwood migration tracker)',
			'GET /v1/zec/ironwood/history (free — migration time series, ?window_ms&max_points; chart at ironwood.seneschal.space)',
			'GET /v1/premium/counter-mev (x402 paywall — full approval-risk / honeypot feed)',
			'GET /v1/puzzle-risk/summary (free — puzzle/bounty contract risk: locked-no-payout vs front-run-bait vs claimable)',
			'GET /v1/puzzle-risk/lookup?address=0x… (free — single-contract verdict)',
			'GET /v1/premium/puzzle-risk (x402 paywall — full annotated puzzle/bounty watchlist)',
			'GET /v1/private-relay/info (free — private tx relay: what it does, builders, price)',
			'GET /v1/private-relay/inspect?raw_tx=0x… (free — decode/validate a signed tx + preview target builders, no relay)',
			'POST /v1/premium/private-relay (x402 paywall — submit a locally-signed raw tx privately; never the public mempool)',
			'GET /v1/premium/opportunities (x402 paywall)',
			'GET /v1/premium/opportunities/sample (free — live redacted preview of the paid feed)',
			'GET /v1/premium/builder-stats (x402 paywall)',
			'GET /v1/premium/builder-stats/sample (free — live redacted preview, 6h window, top-3 builders)',
			'GET /v1/premium/builder-bids.csv (x402 paywall — CSV export, ?from_block&to_block or ?window_ms)',
			'GET /v1/premium/fee-history.csv (x402 paywall — per-block base fee + blob fee export, ?blocks≤1024&newest&format=csv|jsonl)',
			'GET /v1/q (penny-oracle catalogue, free)',
			'GET /v1/q/* (penny-oracle atomic-fact endpoints, x402 paywall)',
			'GET /v1/q/xmr/* (Monero atomic-fact endpoints, x402 paywall)',
			'GET /v1/q/zec/* (Zcash atomic-fact endpoints, x402 paywall)',
			'POST /v1/private/watch (x402 paywall — view-key payment monitor, starter credit)',
			'POST /v1/private/topup (x402 paywall — $0.10 credit top-up)',
			'POST /v1/private/topup-1 (x402 paywall — $1.00 credit top-up)',
			'POST /v1/private/topup-5 (x402 paywall — $5.00 credit top-up)',
			'POST /v1/private/topup-custom (x402 paywall — variable credit amount, 0.10 – 25.00 USDC)',
			'POST /v1/private/historical (x402 paywall — one-off spendable+spent note scan)',
			'POST /v1/private/derive-viewkey (free, rate-limited — Zcash UFVK from BIP-39 mnemonic)',
			'GET /v1/private/watch/:id (owner-only, free poll)',
			'DELETE /v1/private/watch/:id (owner-only, free cancel)',
			'POST /v1/private/watch/:id/test (owner-only, fires a synthetic webhook)',
			'GET /v1/private/info (free service metadata)',
			'GET /v1/private/health (free counters, no PII)',
			'GET /v1/board (free — list public notice boards + counts)',
			'GET /v1/board/leaderboard (free — top-boosted notices across all boards)',
			'GET /v1/board/:board (free — ranked notices, paginated)',
			'GET /v1/board/:board/feed.xml | feed.json (free — RSS / JSON Feed to subscribe)',
			'POST /v1/board/:board (free, rate-limited — post a notice)',
			'POST /v1/board/:board/:id/reply (free, rate-limited — reply in a thread)',
			'POST /v1/board/:board/:id/boost (x402 paywall — pay any amount to rank a notice higher)',
			'PATCH/DELETE /v1/board/:board/:id (owner-only via x-notice-token — edit / withdraw)',
			'POST /v1/board/:board/:id/report (free, rate-limited — flag for review)',
			'GET /.well-known/agent.gopher (free — token-cheap Gopher-over-HTTPS agent directory; ?format=json|html)',
			'GET /.well-known/agent/:section (free — seneschal|flashbank|winbit32|registry|about|agents; registry mirrors the official MCP registry)'
		],
		paywall: paywallSummary
	}));

	app.get('/v1/health', async () => {
		return getHealth(db, {
			version: apiVersion,
			morphoMtimeMs: fileMtimeMs(morphoPath),
			sparkMtimeMs: fileMtimeMs(sparkPath),
			shadowMtimeMs: fileMtimeMs(shadowPath)
		});
	});

	app.get('/v1/liquidations/atrisk', async (req) => {
		const q = req.query ?? {};
		return listAtRiskBorrowers(db, {
			protocol: q.protocol,
			max_hf: q.max_hf,
			min_debt_usd: q.min_debt_usd,
			limit: q.limit,
			_sparkPath: sparkPath
		});
	});

	app.get('/v1/liquidations/recent', async (req) => {
		const q = req.query ?? {};
		return recentLiquidations(db, {
			since_ms: q.since_ms,
			limit: q.limit,
			protocol: q.protocol
		});
	});

	// Generic borrower listing — discovery endpoint with HF range,
	// debt range, sort, and offset pagination. Distinct from
	// /v1/liquidations/atrisk which is the convenience-shaped subset.
	app.get('/v1/borrowers', async (req) => {
		const q = req.query ?? {};
		return listBorrowers(db, {
			protocol: q.protocol,
			min_hf: q.min_hf,
			max_hf: q.max_hf,
			min_debt_usd: q.min_debt_usd,
			max_debt_usd: q.max_debt_usd,
			sort_by: q.sort_by,
			sort_dir: q.sort_dir,
			limit: q.limit,
			offset: q.offset
		});
	});

	app.get('/v1/borrowers/:address', async (req) => {
		return getBorrower(db, {
			address: req.params.address,
			_sparkPath: sparkPath
		});
	});

	app.get('/v1/borrowers/:address/history', async (req) => {
		const q = req.query ?? {};
		return getBorrowerHistory(db, {
			address: req.params.address,
			protocol: q.protocol,
			since_ms: q.since_ms,
			until_ms: q.until_ms,
			granularity: q.granularity,
			limit: q.limit
		});
	});

	app.get('/v1/builders/leaderboard', async (req) => {
		const q = req.query ?? {};
		return getBuilderLeaderboard({
			window: q.window,
			limit: q.limit,
			_shadowPath: shadowPath,
			_ttlMs: ttlMs
		});
	});

	// Public ops health endpoint — exposes what the watchdog
	// timer wrote on its last tick. We never read systemd from
	// inside the REST process (the watchdog is the privileged
	// one). When the state file is missing OR older than ~2x the
	// watchdog cadence we report `overall: "stale"` so a silent
	// watchdog failure is itself visible. The stats page polls
	// this for the ops dot.
	const opsStateFile = options.opsStateFile ?? config.opsStateFile ?? OPS_STATE_FILE_DEFAULT;
	app.get('/v1/ops/health', async (_req, reply) => {
		try {
			const buf = await readFile(opsStateFile, 'utf8');
			const report = JSON.parse(buf);
			const ageMs = Date.now() - Number(report?.generatedAtMs ?? 0);
			if (!Number.isFinite(ageMs) || ageMs > OPS_STATE_MAX_AGE_MS) {
				reply.code(503);
				return {
					overall: 'stale',
					reason: `watchdog state is ${Math.round(ageMs / 60_000)} min old (max ${Math.round(OPS_STATE_MAX_AGE_MS / 60_000)} min)`,
					generatedAtMs: report?.generatedAtMs ?? 0,
					ageMs,
					units: report?.units ?? {},
					scripts: report?.scripts ?? {}
				};
			}
			if (report.overall !== 'ok') reply.code(503);
			return { ...report, ageMs };
		}
		catch (err) {
			reply.code(503);
			return {
				overall: 'unknown',
				reason: err?.code === 'ENOENT'
					? `no watchdog state at ${opsStateFile}`
					: `read failed: ${err?.message ?? String(err)}`,
				generatedAtMs: 0
			};
		}
	});

	// Single bundled endpoint feeding stats.seneschal.space. Returns
	// all the aggregates the dashboard needs in one round trip so the
	// page renders fast even on slow connections. Cached implicitly
	// via the leaderboard sub-call (60s TTL); the other aggregates
	// take ~50ms. The income snapshot has its own cache so the RPC
	// reads don't gate the page render.
	app.get('/v1/stats/overview', async (req) => {
		const overview = await getStatsOverview(db, {
			_shadowPath: shadowPath,
			_sparkPath: sparkPath,
			_ttlMs: ttlMs
		});
		try {
			overview.income = await incomeCache.get(incomeCfg);
		} catch (err) {
			overview.income = { enabled: false, reason: `income read failed: ${err?.message ?? String(err)}` };
			req.log.warn({ err: err?.message ?? String(err) }, 'income snapshot read failed');
		}
		// Private Watch live counters. We fold them into the overview
		// so the dashboard doesn't need a second request and so the
		// "no PII" health surface stays the only public source of
		// these numbers. The block (prices, custom-topup bounds, surge
		// pricing, per-chain stats) comes from the embedded gateway.
		// Wrapped in try/catch because a corrupt DB shouldn't take the
		// whole stats page down.
		try {
			overview.private_watch = gateway.buildPrivateWatchStats();
		}
		catch (err) {
			overview.private_watch = { enabled: false, reason: `private-watch read failed: ${err?.message ?? String(err)}` };
			req.log.warn({ err: err?.message ?? String(err) }, 'private-watch snapshot failed');
		}
		// x402 demand funnel — compact form (totals + top routes) so the
		// dashboard gets it in the same request. Full per-day series is
		// at /v1/stats/x402. Disabled (no paywall) → block omitted so the
		// UI hides the panel rather than rendering an empty one.
		if (x402Metrics) {
			try {
				const m = x402Metrics.summary();
				overview.x402_demand = {
					enabled: true,
					window_days: m.window_days,
					totals: m.totals,
					top_routes: m.by_route.slice(0, 8)
				};
			}
			catch (err) {
				req.log.debug({ err: err?.message ?? String(err) }, 'x402 demand summary failed');
			}
		}
		// Paid notice board — board list + live/paid counts so the
		// dashboard can surface "what people are asking for" alongside
		// the income/demand strips. From the embedded gateway handle.
		try {
			overview.notice_board = gateway.buildNoticeBoardStats();
		}
		catch (err) {
			overview.notice_board = { enabled: false, reason: `notice-board read failed: ${err?.message ?? String(err)}` };
			req.log.warn({ err: err?.message ?? String(err) }, 'notice-board snapshot failed');
		}
		// Counter-MEV / approval-risk — compact summary folded in so the
		// stats dashboard renders the threat strip in the same round trip.
		// The dedicated dashboard at counter-mev.html still hits the full
		// /v1/counter-mev/summary route. Best-effort: a missing snapshot
		// just marks the block absent rather than failing the page.
		try {
			const { present, snapshot, source_freshness_s } = readCounterMevSnapshot(counterMevPath);
			overview.counter_mev = present
				? { enabled: true, source_freshness_s, ...summariseCounterMevSnapshot(snapshot) }
				: { enabled: false };
		}
		catch (err) {
			overview.counter_mev = { enabled: false, reason: `counter-mev read failed: ${err?.message ?? String(err)}` };
			req.log.warn({ err: err?.message ?? String(err) }, 'counter-mev snapshot failed');
		}
		return overview;
	});

	// Full x402 demand funnel: per-route + per-day challenges vs.
	// settlements over the trailing window. A 402 is the payment-required
	// challenge that precedes every paid call — most are indexers and
	// crawlers reading the catalogue, so `settlements` (paid 200s) is the
	// real conversion signal. Counts only; no IP or payer data.
	app.get('/v1/stats/x402', async () => {
		if (!x402Metrics) {
			return { enabled: false, reason: 'x402 paywall disabled — no demand counters' };
		}
		return { enabled: true, ...x402Metrics.summary() };
	});

	// Standalone income endpoint — same data as overview.income but
	// available without the rest of the overview payload (~30 KB). Cheap
	// to poll separately (cached upstream by `incomeCache`).
	app.get('/v1/stats/income', async (req, reply) => {
		if (!incomeCfg.enabled) {
			reply.code(503);
			return { enabled: false, reason: incomeCfg.reason ?? 'income disabled' };
		}
		try {
			return await incomeCache.get(incomeCfg);
		} catch (err) {
			reply.code(502);
			req.log.warn({ err: err?.message ?? String(err) }, 'income snapshot read failed');
			return {
				enabled: false,
				reason: `income read failed: ${err?.message ?? String(err)}`
			};
		}
	});

	// Historical income time series for the treasury chart on
	// stats.seneschal.space. Reads the JSONL file written by
	// scripts/income-poller.mjs. Two views: `series` (raw hourly rows)
	// and `daily` (one row per UTC day, latest-in-day reading).
	const snapshotsPath = options.incomeSnapshotsPath ?? config.incomeSnapshotsPath;
	app.get('/v1/stats/income/history', async (req) => {
		const q = req.query ?? {};
		const windowMs = clampWindow(q.window_ms);
		const sinceMs = Date.now() - windowMs;
		const hist = await readIncomeHistory(snapshotsPath, { sinceMs });
		return {
			...hist,
			window_ms: windowMs,
			daily: bucketSeriesDaily(hist.series ?? [])
		};
	});

	// Curated mainnet flash-loan provider catalogue. Pure static data,
	// no DB hit. Helps MEV agents discover providers when planning a
	// liquidation strategy. Query params filter the catalogue:
	//   ?max_fee_bps=10   ?multi_asset=true   ?chain=ethereum
	app.get('/v1/flashloan/providers', async (req) => {
		const q = req.query ?? {};
		const filtered = filterProviders({
			chain: q.chain ?? 'ethereum',
			maxFeeBps: q.max_fee_bps != null ? Number(q.max_fee_bps) : null,
			multiAsset: q.multi_asset === 'true' ? true : null
		});
		return {
			providers: filtered,
			total: filtered.length,
			catalogue_size: FLASHLOAN_PROVIDERS.length,
			filters: {
				chain: q.chain ?? 'ethereum',
				max_fee_bps: q.max_fee_bps != null ? Number(q.max_fee_bps) : null,
				multi_asset: q.multi_asset === 'true' ? true : null
			},
			note: 'Static catalogue. Caller must verify live liquidity per provider before relying on a specific amount.'
		};
	});

	// ── Counter-MEV / approval-risk intelligence ───────────────────
	// Free summary tier: counts, risk-score distribution and a small
	// teaser per category. Proves the feed is live and quantifies the
	// threat surface; the uncapped, fully-annotated set is the paid feed
	// below. Reads the snapshot the bot's scanner writes (read-only,
	// stat-cached). A missing snapshot degrades to an "empty feed" stub
	// rather than a 5xx.
	app.get('/v1/counter-mev/summary', async (req) => {
		const { present, snapshot, source_freshness_s, reason } = readCounterMevSnapshot(counterMevPath);
		if (!present) {
			return {
				as_of_ms: Date.now(),
				present: false,
				reason,
				freshness: assessFreshness(null),
				totals: { risky_tokens: 0, malicious_spenders: 0, dangling_approvals: 0, bleeding_bots: 0 },
				premium_endpoint: '/v1/premium/counter-mev'
			};
		}
		try {
			return { ...summariseCounterMevSnapshot(snapshot), present: true, source_freshness_s };
		} catch (err) {
			req.log.warn({ err: err?.message ?? String(err) }, 'counter-mev summary failed');
			return { as_of_ms: Date.now(), present: false, reason: `summary failed: ${err?.message ?? String(err)}` };
		}
	});

	// ── Ironwood migration tracker (free) ──────────────────────────
	// NU6.3 "Ironwood" migration progress from our own zebra node:
	// every ZEC value pool + how much of the Orchard-protocol value has
	// crossed into the new quantum-recoverable pool. Free + linkable —
	// the agent-priced flavour is the /v1/q/zec/pools penny fact.
	// Cached for a minute: pool balances move block-by-block, not
	// second-by-second, and the free tier shouldn't hammer the node.
	const ZEC_IRONWOOD_CACHE_TTL_MS = 60_000;
	const ironwoodCache = createChainCache({ ttlMs: ZEC_IRONWOOD_CACHE_TTL_MS, maxEntries: 4 });
	const ironwoodZecRpcUrl = options.chainRpcUrls?.zcash ?? config.zcashRpcUrl;
	// Availability mirrors the gateway plugin's chain gating so the free
	// route and the paid /v1/q/zec/* facts always agree about whether
	// this server has a Zcash node behind it.
	const ironwoodConfigured = options.chainRpcConfigured?.zcash ?? Boolean(ironwoodZecRpcUrl);
	app.get('/v1/zec/ironwood', async (req, reply) => {
		if (!ironwoodConfigured || !ironwoodZecRpcUrl) {
			return reply.code(503).send({
				error: { code: 'chain_not_configured', message: 'zcash RPC is not configured on this server (ZCASH_RPC_URL).' }
			});
		}
		try {
			const pools = await ironwoodCache.get('zec/ironwood', () =>
				qZecPools(ironwoodZecRpcUrl, { fetchImpl: options.fetchImpl ?? globalThis.fetch, timeoutMs: config.chainRpcTimeoutMs })
			);
			return {
				...pools,
				context: {
					what: 'NU6.3 "Ironwood" introduces a quantum-recoverable shielded pool succeeding the Orchard pool; post-activation, user-to-user transfers land in Ironwood and the turnstile makes cross-pool migration amounts public.',
					testnet_activation_height: 4134000,
					mainnet_activation: 'target ~2026-07-21 (height TBA)',
					migration_pct_meaning: 'share of Orchard-protocol value (orchard + ironwood pools) already in the Ironwood pool',
					history: '/v1/zec/ironwood/history (free — 15-min series for charts, ?window_ms&max_points)',
					human_page: 'https://ironwood.seneschal.space (same data, charts + prose)',
					penny_fact: '/v1/q/zec/pools ($0.001 — same numbers, agent-priced)',
					spec: 'https://zips.z.cash/zip-0229'
				}
			};
		} catch (err) {
			req.log.warn({ err: err?.message ?? String(err) }, 'ironwood tracker rpc failed');
			return reply.code(502).send({
				error: { code: 'chain_unavailable', message: 'zcash node did not answer; try again shortly.' }
			});
		}
	});

	// Migration-over-time series recorded by scripts/ironwood-poller.mjs
	// (15-min systemd timer). Powers the chart on ironwood.seneschal.space.
	// Downsampled server-side so the payload stays small however long
	// the poller has been running. `?window_ms` clamps like the income
	// history (1h … 90d); `?max_points` caps the series length (10 … 5000).
	const zecHistoryPath = options.zecHistoryPath ?? config.zecHistoryPath;
	const IRONWOOD_HISTORY_WINDOW_MAX_MS = 90 * 24 * 60 * 60 * 1000;
	const IRONWOOD_HISTORY_POINTS_MAX = 5_000;
	app.get('/v1/zec/ironwood/history', async (req) => {
		const q = req.query ?? {};
		const rawWindow = Number(q.window_ms);
		const windowMs = Number.isFinite(rawWindow)
			? Math.min(Math.max(rawWindow, 60 * 60 * 1000), IRONWOOD_HISTORY_WINDOW_MAX_MS)
			: IRONWOOD_HISTORY_WINDOW_MAX_MS;
		const rawPoints = Number(q.max_points);
		const maxPoints = Number.isFinite(rawPoints)
			? Math.min(Math.max(Math.trunc(rawPoints), 10), IRONWOOD_HISTORY_POINTS_MAX)
			: 2_000;
		const hist = await readIronwoodHistory(zecHistoryPath, { sinceMs: Date.now() - windowMs, maxPoints });
		return { ...hist, window_ms: windowMs, cadence: '15min', chart: 'https://ironwood.seneschal.space' };
	});

	// Premium endpoints sit behind the x402 paywall when configured,
	// otherwise they surface 503 so the surface area remains
	// discoverable even on a fresh install.
	app.get('/v1/premium/counter-mev', async (req, reply) => {
		if (!x402Cfg.enabled) {
			return reply.code(503).send({
				error: {
					code: 'paywall_not_configured',
					message: 'Premium feed requires the operator to set X402_RECIPIENT_ADDRESS (see /paywall info).'
				}
			});
		}
		const { present, snapshot, source_freshness_s, reason } = readCounterMevSnapshot(counterMevPath);
		if (!present) {
			return { as_of_ms: Date.now(), present: false, reason, freshness: assessFreshness(null), malicious_spenders: [], risky_tokens: [], dangling_approvals: [], bleeding_bots: [] };
		}
		const q = req.query ?? {};
		return {
			...detailCounterMevSnapshot(snapshot, {
				category: q.category,
				min_score: q.min_score,
				limit: q.limit
			}),
			present: true,
			source_freshness_s
		};
	});

	// Puzzle / bounty contract risk — free summary. Counts by class + the
	// ETH-at-stake rollups (locked-forever vs front-run-exposed vs claimable)
	// and a small teaser. Reads the producer snapshot read-only; a missing
	// snapshot degrades to an "empty feed" stub rather than a 5xx.
	app.get('/v1/puzzle-risk/summary', async (req) => {
		const { present, snapshot, source_freshness_s, reason } = readPuzzleRiskSnapshot(puzzleRiskPath);
		if (!present) {
			return {
				as_of_ms: Date.now(),
				present: false,
				reason,
				freshness: assessFreshness(null, Date.now(), { staleAfterS: PUZZLE_RISK_STALE_AFTER_S }),
				totals: { watched: 0, funded: 0 },
				premium_endpoint: '/v1/premium/puzzle-risk'
			};
		}
		try {
			return { ...summarisePuzzleSnapshot(snapshot), present: true, source_freshness_s };
		} catch (err) {
			req.log.warn({ err: err?.message ?? String(err) }, 'puzzle-risk summary failed');
			return { as_of_ms: Date.now(), present: false, reason: `summary failed: ${err?.message ?? String(err)}` };
		}
	});

	// Free single-address verdict — "is this puzzle/bounty contract a locked
	// trap, front-run bait, or genuinely claimable?" for one address. A bad
	// address throws TypeError → 400 invalid_request via the global handler.
	app.get('/v1/puzzle-risk/lookup', async (req) => {
		const { present, snapshot, source_freshness_s, reason } = readPuzzleRiskSnapshot(puzzleRiskPath);
		const out = lookupPuzzleAddress(present ? snapshot : {}, (req.query ?? {}).address);
		return { ...out, present, source_freshness_s, reason: present ? undefined : reason };
	});

	// Premium: the full annotated watchlist behind the x402 paywall.
	app.get('/v1/premium/puzzle-risk', async (req, reply) => {
		if (!x402Cfg.enabled) {
			return reply.code(503).send({
				error: {
					code: 'paywall_not_configured',
					message: 'Premium feed requires the operator to set X402_RECIPIENT_ADDRESS (see /paywall info).'
				}
			});
		}
		const { present, snapshot, source_freshness_s, reason } = readPuzzleRiskSnapshot(puzzleRiskPath);
		if (!present) {
			return { as_of_ms: Date.now(), present: false, reason, freshness: assessFreshness(null, Date.now(), { staleAfterS: PUZZLE_RISK_STALE_AFTER_S }), entries: [] };
		}
		const q = req.query ?? {};
		return {
			...detailPuzzleSnapshot(snapshot, { classification: q.classification, funded_only: q.funded_only, limit: q.limit }),
			present: true,
			source_freshness_s
		};
	});

	// ── Private transaction relay ("Shovel B") ────────────────────────
	// Free metadata: what the relay does, which builders it fans out to, the
	// price and caveats. Lets an agent discover + budget before paying.
	app.get('/v1/private-relay/info', async () => {
		return describeRelay({ builders: relayBuilders, price: relayPrice });
	});

	// Free preview: decode + validate a signed raw tx and show exactly which
	// private builders it WOULD be submitted to — without relaying (no charge).
	// Lets a caller confirm the bytes are a valid signed tx before paying, so a
	// typo never burns a paid submission. A missing/!hex raw_tx throws
	// TypeError → 400 invalid_request via the global handler.
	app.get('/v1/private-relay/inspect', async (req) => {
		const rawTx = (req.query ?? {}).raw_tx ?? (req.query ?? {}).rawTx;
		if (typeof rawTx !== 'string' || !rawTx) throw new TypeError('raw_tx query param required (0x-hex signed tx)');
		const info = await inspectRawTx(rawTx);
		const would_submit_to = info.ok
			? buildPrivateSubmissions({ rawTx, builders: relayBuilders }).map((s) => ({ key: s.key, name: s.name, method: s.method, ours: s.ours }))
			: [];
		return { ...info, public_mempool: false, would_submit_to, premium_endpoint: '/v1/premium/private-relay' };
	});

	// Premium (x402): relay the LOCALLY-signed raw tx privately — fan out to our
	// rbuilder + the configured private builders, NEVER the public mempool.
	// Body: { raw_tx: "0x…" }. A missing/!hex raw_tx → 400; an otherwise
	// well-formed-but-rejected tx comes back 200 with ok:false + per-builder
	// detail (it was still never broadcast publicly).
	app.post('/v1/premium/private-relay', async (req, reply) => {
		if (!x402Cfg.enabled) {
			return reply.code(503).send({
				error: {
					code: 'paywall_not_configured',
					message: 'The private relay requires the operator to set X402_RECIPIENT_ADDRESS (see /paywall info).'
				}
			});
		}
		const body = req.body ?? {};
		const rawTx = body.raw_tx ?? body.rawTx ?? body.signed_tx;
		if (typeof rawTx !== 'string' || !rawTx.startsWith('0x')) {
			throw new TypeError('body.raw_tx must be a 0x-prefixed, locally-signed raw transaction');
		}
		return relayPrivateRawTx(rawTx, {
			fetchImpl: relayFetch,
			builders: relayBuilders,
			authSigner: relayAuthSigner,
			timeoutMs: relayTimeoutMs
		});
	});

	app.get('/v1/premium/opportunities', async (req, reply) => {
		if (!x402Cfg.enabled) {
			return reply.code(503).send({
				error: {
					code: 'paywall_not_configured',
					message: 'Premium feed requires the operator to set X402_RECIPIENT_ADDRESS (see /paywall info).'
				}
			});
		}
		const q = req.query ?? {};
		return getPremiumOpportunities(db, {
			since_ms: q.since_ms,
			min_debt_usd: q.min_debt_usd,
			limit: q.limit,
			liquidation_bonus: q.liquidation_bonus
		});
	});

	// Free, redacted, LIVE sample of the paid feed above — the try-before-
	// you-buy step the funnel was missing (thousands of 402 probes/week,
	// almost no settlements). Deliberately outside the paywall: exact
	// route-pattern matching means '/…/sample' never collides with the
	// gated parent path.
	app.get('/v1/premium/opportunities/sample', async () => {
		return getPremiumOpportunitiesSample(db);
	});

	// Per-builder bid distribution + hourly histogram. The free
	// /v1/builders/leaderboard answers "who's winning?"; this one
	// answers "what value do I need to land in their bundle?", which
	// is the question searchers actually pay for.
	app.get('/v1/premium/builder-stats', async (req, reply) => {
		if (!x402Cfg.enabled) {
			return reply.code(503).send({
				error: {
					code: 'paywall_not_configured',
					message: 'Premium feed requires the operator to set X402_RECIPIENT_ADDRESS (see /paywall info).'
				}
			});
		}
		const q = req.query ?? {};
		return getPremiumBuilderStats({
			window_ms: q.window_ms,
			limit: q.limit,
			_shadowPath: shadowPath
		});
	});

	// Free, redacted sample of builder-stats (fixed 6h window, top-3
	// builders, median bids only). Same rationale as the opportunities
	// sample above.
	app.get('/v1/premium/builder-stats/sample', async () => {
		return getPremiumBuilderStatsSample({ _shadowPath: shadowPath });
	});

	// Downloadable builder-bid export over a block range (or trailing
	// window). The single most-requested item on the board's data-requests
	// channel. CSV by default; ?format=jsonl emits the same rows as JSON
	// lines (the shape the proposer-payment request asked for — the
	// actual_* columns ARE the per-block proposer payment). Validation
	// errors land as 400 via the global handler (TypeError).
	app.get('/v1/premium/builder-bids.csv', async (req, reply) => {
		if (!x402Cfg.enabled) {
			return reply.code(503).send({
				error: {
					code: 'paywall_not_configured',
					message: 'Premium feed requires the operator to set X402_RECIPIENT_ADDRESS (see /paywall info).'
				}
			});
		}
		const q = req.query ?? {};
		const { body, meta } = await getBuilderBidsExport({
			from_block: q.from_block,
			to_block: q.to_block,
			window_ms: q.window_ms,
			format: q.format,
			_shadowPath: shadowPath
		});
		const stamp = meta.filter === 'block_range'
			? `${meta.from_block}-${meta.to_block}`
			: new Date(meta.as_of_ms).toISOString().slice(0, 10);
		reply
			.type(meta.format === 'jsonl' ? 'application/jsonl; charset=utf-8' : 'text/csv; charset=utf-8')
			.header('content-disposition', `attachment; filename="seneschal-builder-bids-${stamp}.${meta.format}"`)
			.header('x-row-count', String(meta.row_count))
			.header('x-source-freshness-s', String(meta.source_freshness_s ?? ''))
			.header('x-truncated', String(meta.truncated));
		return body;
	});

	// Per-block base-fee + blob-fee export — the top-boosted request on
	// the board's data-requests channel. One eth_feeHistory upstream call
	// serves up to 1024 blocks; ?newest= pages backwards through history.
	// Validation errors 400 via the global handler; upstream RPC failures
	// surface as an honest 502 rather than an empty file.
	app.get('/v1/premium/fee-history.csv', async (req, reply) => {
		if (!x402Cfg.enabled) {
			return reply.code(503).send({
				error: {
					code: 'paywall_not_configured',
					message: 'Premium feed requires the operator to set X402_RECIPIENT_ADDRESS (see /paywall info).'
				}
			});
		}
		const q = req.query ?? {};
		let body, meta;
		try {
			({ body, meta } = await getFeeHistoryExport(
				{ blocks: q.blocks, newest: q.newest, format: q.format },
				{ rpcUrl: config.ethRpcUrl, timeoutMs: config.chainRpcTimeoutMs }
			));
		} catch (err) {
			if (err instanceof TypeError) throw err; // → 400 via global handler
			return reply.code(502).send({
				error: { code: 'eth_rpc_unavailable', message: err?.message ?? String(err) }
			});
		}
		const stamp = meta.newest_block ?? new Date(meta.as_of_ms).toISOString().slice(0, 10);
		reply
			.type(meta.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/jsonl; charset=utf-8')
			.header('content-disposition', `attachment; filename="seneschal-fee-history-${stamp}.${meta.format}"`)
			.header('x-row-count', String(meta.row_count))
			.header('x-oldest-block', String(meta.oldest_block ?? ''))
			.header('x-newest-block', String(meta.newest_block ?? ''))
			.header('x-next-base-fee-gwei', String(meta.next_base_fee_gwei ?? ''));
		return body;
	});

	// ── Penny Oracle: /v1/q/* atomic-fact endpoints ────────────
	// Each is paywalled by @x402/fastify (priced via X402_Q_PRICE),
	// then this handler runs a single SQL or static lookup. Designed
	// to be safe to hit in a tight agent loop — every call is <50 ms
	// and returns a flat object the agent can branch on.
	const requirePaywall = (reply) => {
		if (x402Cfg.enabled) return null;
		reply.code(503).send({
			error: {
				code: 'paywall_not_configured',
				message: 'The Penny Oracle requires the operator to set X402_RECIPIENT_ADDRESS (see /paywall info).'
			}
		});
		return reply;
	};

	app.get('/v1/q/liquidatable', async (req, reply) => {
		if (requirePaywall(reply)) return;
		return qLiquidatable(db, req.query ?? {});
	});
	app.get('/v1/q/at-risk-count', async (req, reply) => {
		if (requirePaywall(reply)) return;
		return qAtRiskCount(db, req.query ?? {});
	});
	app.get('/v1/q/recent-liquidations', async (req, reply) => {
		if (requirePaywall(reply)) return;
		return qRecentLiquidations(db, req.query ?? {});
	});
	app.get('/v1/q/top-builder', async (req, reply) => {
		if (requirePaywall(reply)) return;
		return qBuilderFacts({ window: (req.query ?? {}).window, projection: 'top-builder' }, { shadowPath });
	});
	app.get('/v1/q/builder-share', async (req, reply) => {
		if (requirePaywall(reply)) return;
		const q = req.query ?? {};
		return qBuilderFacts({ window: q.window, builder: q.builder, projection: 'share' }, { shadowPath });
	});
	app.get('/v1/q/builder-bid', async (req, reply) => {
		if (requirePaywall(reply)) return;
		const q = req.query ?? {};
		return qBuilderFacts({ window: q.window, builder: q.builder, pct: q.pct, projection: 'bid' }, { shadowPath });
	});
	app.get('/v1/q/block-value', async (req, reply) => {
		if (requirePaywall(reply)) return;
		const q = req.query ?? {};
		return qBlockValue({ window: q.window, pct: q.pct }, { shadowPath });
	});
	app.get('/v1/q/cheapest-flashloan', async (req, reply) => {
		if (requirePaywall(reply)) return;
		return qCheapestFlashloan(req.query ?? {});
	});
	app.get('/v1/q/data-freshness', async (req, reply) => {
		if (requirePaywall(reply)) return;
		return qDataFreshness(db, req.query ?? {}, { paths: { shadowPath } });
	});
	// Wallet-safety fact: is this address a flagged approval-drainer or
	// honeypot token? Same scorer as the premium counter-MEV feed, so the
	// penny verdict and the paid detail can never disagree.
	app.get('/v1/q/address-risk', async (req, reply) => {
		if (requirePaywall(reply)) return;
		return qAddressRisk(req.query ?? {}, { counterMevPath });
	});
	// Live proposer-payment fact: what the validator of the latest
	// recorded block actually got (priority + coinbase), plus a 1h
	// aggregate. Tail-reads the shadow file, so it stays penny-cheap.
	app.get('/v1/q/proposer-payment', async (req, reply) => {
		if (requirePaywall(reply)) return;
		return qProposerPayment(req.query ?? {}, { shadowPath });
	});
	// Gas fact: current + next-block base fee and blob base fee, from one
	// cached eth_feeHistory call. Upstream RPC failure is an honest 502.
	app.get('/v1/q/base-fee', async (req, reply) => {
		if (requirePaywall(reply)) return;
		try {
			return await qBaseFee(req.query ?? {}, {
				rpcUrl: config.ethRpcUrl,
				timeoutMs: config.chainRpcTimeoutMs
			});
		} catch (err) {
			return reply.code(502).send({
				error: { code: 'eth_rpc_unavailable', message: err?.message ?? String(err) }
			});
		}
	});

	// ── Embedded payments gateway ──────────────────────────────────
	// One plugin call mounts the entire paid privacy surface that used
	// to live inline here (~500 lines): the /v1/q/xmr/* + /v1/q/zec/*
	// chain facts and the full Private Watch family (/v1/private/*
	// create/status/cancel/test, fixed + custom + XMR/ZEC top-ups,
	// historical scans, derive-viewkey). Seneschal branding — service
	// name, X-Seneschal-Signature webhook headers, the SNS- memo
	// prefix and the offline-derivation docs link — rides in via the
	// injected config, so route behaviour and response wording stay
	// identical to the pre-split handlers. The returned handle feeds
	// the cross-cutting routes below (/v1/q catalogue, stats overview).
	// x402 payer relay: the funded Base signer (L2_PRIVATE_KEY) that fronts
	// USDC for "spend your prepaid balance at any x402 endpoint". Disabled
	// (inert) when the key is unset; tests inject a fake via options.x402Payer.
	const x402Payer = options.x402Payer ?? createX402Payer({
		privateKey: config.l2PrivateKey,
		network: config.relayNetwork,
		usdcAsset: config.relayUsdcAsset
	});

	const gateway = registerGatewayRoutes(app, {
		config: {
			...config,
			serviceName: SENESCHAL_SERVICE_NAME,
			webhookSignatureHeader: SENESCHAL_SIGNATURE_HEADER,
			memoPrefix: SENESCHAL_MEMO_PREFIX
		},
		x402Cfg,
		requirePaywall,
		// Payer relay — funded signer + per-IP rate budget for POST /v1/pay.
		x402Payer,
		relayPerIpPerMin: config.relayPerIpPerMin,
		relayLookup: options.relayLookup,
		webhookUserAgent: SENESCHAL_WEBHOOK_USER_AGENT,
		deriveDocsUrl: SENESCHAL_DERIVE_DOCS_URL,
		memoPrefix: SENESCHAL_MEMO_PREFIX,
		apiBase: 'https://api.seneschal.space',
		// Hosted pay page for merchant-checkout invoices (fragment keeps
		// the invoiceId out of server logs).
		checkoutPayUrlBase: 'https://seneschal.space/pay/#',
		// Test injection points — option names unchanged from the
		// pre-split buildApp signature so the suite needs no edits.
		watchDb: options.watchDb,
		watchDbPath: options.watchDbPath,
		watchMasterKey: options.watchMasterKey,
		nfptClient: options.nfptClient,
		disablePrivateWatch: options.disablePrivateWatch,
		webhookResolver: options.webhookResolver,
		privateWatchRequireHttps: options.privateWatchRequireHttps,
		webhookFetchImpl: options.webhookFetchImpl,
		fetchImpl: options.fetchImpl,
		chainRpcUrls: options.chainRpcUrls,
		chainRpcConfigured: options.chainRpcConfigured,
		chainCache: options.chainCache,
		chainCacheTtlMs: options.chainCacheTtlMs,
		chainRpcTimeoutMs: options.chainRpcTimeoutMs,
		cryptoRecvAddresses: options.cryptoRecvAddresses,
		cryptoPriceOracle: options.cryptoPriceOracle,
		// Paid notice board: Seneschal's five boards, its own writable
		// SQLite, and the operator removal key. boardDb/boardDbPath are
		// test-injection points (in-memory DB in the suite).
		boards: buildSeneschalNoticeBoards(),
		boardDb: options.boardDb,
		boardDbPath: options.boardDbPath ?? config.noticeBoardDbPath,
		noticeBoardAdminKey: config.noticeBoardAdminKey,
		noticeBoardFreePostPerIpPerHour: config.noticeBoardFreePostPerIpPerHour,
		webBoardBaseUrl: options.webBoardBaseUrl ?? config.noticeBoardWebUrl
	});

	// Public catalogue: free GET that lists every Penny Oracle
	// question and its declared input parameters. Lets agents
	// discover the surface without making a paid call first.
	app.get('/v1/q', async () => {
		const price = x402Cfg.enabled
			? (x402Cfg.routes['GET /v1/q/liquidatable']?.accepts?.price ?? config.x402QPrice)
			: null;
		const defi = Object.entries(QUESTION_REGISTRY).map(([name, meta]) => ({
			name,
			path: `/v1/q/${name}`,
			inputs: meta.inputs,
			category: 'defi'
		}));
		const chain = Object.entries(CHAIN_QUESTION_REGISTRY).map(([name, meta]) => ({
			name,
			path: `/v1/q/${name}`,
			inputs: meta.inputs,
			category: meta.chain,
			available: gateway.chainRpcConfigured[meta.chain] === true
		}));
		return {
			price_per_call: price,
			network: x402Cfg.enabled ? x402Cfg.network : null,
			questions: [...defi, ...chain],
			chain_status: gateway.chainRpcConfigured
		};
	});

	// Compact trust/status rollup powering status.seneschal.space (and
	// any uptime monitor or sceptical payer). One cheap call: ops
	// watchdog verdict, privacy-chain config, builder-data freshness,
	// treasury + on-chain settlement receipts, and the x402 conversion
	// funnel. All inputs are best-effort — a failing piece degrades that
	// component, never the whole call.
	app.get('/v1/status', async () => {
		const nowMs = Date.now();
		let ops = null;
		try {
			const buf = await readFile(opsStateFile, 'utf8');
			const report = JSON.parse(buf);
			const units = Object.values(report.units ?? {});
			const scripts = Object.values(report.scripts ?? {});
			const okCount = (arr) => arr.filter((x) => x?.status === 'ok').length;
			ops = {
				overall: report.overall ?? 'unknown',
				units_ok: okCount(units),
				units_total: units.length,
				scripts_ok: okCount(scripts),
				scripts_total: scripts.length,
				age_ms: nowMs - Number(report.generatedAtMs ?? 0)
			};
		} catch { ops = null; }

		let income = null;
		try { income = await incomeCache.get(incomeCfg); } catch { income = null; }

		let x402 = null;
		if (x402Metrics) { try { x402 = x402Metrics.summary(); } catch { x402 = null; } }

		let privateWatch = null;
		try { privateWatch = gateway.buildPrivateWatchStats(); } catch { privateWatch = null; }
		let noticeBoard = null;
		try { noticeBoard = gateway.buildNoticeBoardStats(); } catch { noticeBoard = null; }

		const shadowMtime = fileMtimeMs(shadowPath);
		const freshness = shadowMtime ? { shadow_age_s: Math.round((nowMs - shadowMtime) / 1000) } : null;

		return buildStatusReport({
			service: config.serviceName,
			version: apiVersion,
			nowMs,
			ops,
			income,
			x402,
			privateWatch,
			noticeBoard,
			chains: gateway.chainRpcConfigured,
			freshness
		});
	});

	// Always-on metadata endpoint describing the paywall — agents can
	// introspect price + rails without making a paid call first.
	app.get('/v1/paywall', async () => {
		return paywallSummary ?? { enabled: false, reason: 'X402_RECIPIENT_ADDRESS not set' };
	});

	// `/openapi.json` — canonical machine-readable contract. x402
	// indexers (x402scan and friends) require this document and verify
	// its x-payment-info prices against live 402 challenges, so it is
	// derived from the SAME x402Cfg the paywall runs on. Built once at
	// startup: the catalogue and prices are fixed for the process
	// lifetime.
	const openApiDoc = buildOpenApiDocument({ x402Cfg });
	app.get('/openapi.json', async () => openApiDoc);

	// `/favicon.ico` — x402scan (and browsers hitting the API root)
	// look for an icon at the origin; the listing shows a blank tile
	// without one. Loaded lazily + cached so a missing file in dev
	// degrades to a plain 404 rather than a startup failure.
	let faviconCache;
	app.get('/favicon.ico', async (req, reply) => {
		if (faviconCache === undefined) {
			try {
				faviconCache = await readFile(new URL('../docs/favicon.ico', import.meta.url));
			}
			catch {
				faviconCache = null;
			}
		}
		if (!faviconCache) {
			reply.code(404);
			return { error: { code: 'not_found', message: 'no favicon' } };
		}
		reply.header('content-type', 'image/x-icon');
		reply.header('cache-control', 'public, max-age=86400');
		return reply.send(faviconCache);
	});

	// `/llms.txt` — the llmstxt.org convention agent crawlers fetch from
	// the API origin (the docs site serves its own copy, but indexers
	// that found us via openapi.json look here, not on the docs host).
	// Same lazy-load-and-cache pattern as the favicon.
	let llmsTxtCache;
	app.get('/llms.txt', async (req, reply) => {
		if (llmsTxtCache === undefined) {
			try {
				llmsTxtCache = await readFile(new URL('../docs/llms.txt', import.meta.url), 'utf8');
			}
			catch {
				llmsTxtCache = null;
			}
		}
		if (!llmsTxtCache) {
			reply.code(404);
			return { error: { code: 'not_found', message: 'no llms.txt' } };
		}
		reply.header('content-type', 'text/plain; charset=utf-8');
		reply.header('cache-control', 'public, max-age=3600');
		return reply.send(llmsTxtCache);
	});

	// `/.well-known/x402` — discovery manifest. Two audiences at once:
	//  • the STANDARD envelope (`version: 1` + `resources: [absolute
	//    URLs]`) that x402scan's registerFromOrigin, TensorFeed's
	//    manifest crawler and the x402.json well-known proposal
	//    (x402-foundation/x402 #2582) all parse — additive keys are
	//    permitted, so the rich fields ride alongside;
	//  • our original human/agent-readable summary (routes table,
	//    service block, products).
	// The SAME document is also served at the alias paths crawlers were
	// observed probing in production — ~1,600 404s/week across
	// /.well-known/x402.json, /x402-resources and
	// /.well-known/x402-resources before these aliases existed.
	// Empty when the paywall is off so crawlers don't index a no-op.
	const wellKnownX402 = async (req, reply) => {
		if (!paywallSummary) {
			reply.code(404);
			return { error: { code: 'paywall_not_configured', message: 'No x402 paywall configured on this host.' } };
		}
		reply.header('cache-control', 'public, max-age=300');
		return {
			version: 1,
			// Endpoint keys are "METHOD /path"; the standard resources
			// array wants absolute URLs (the runtime 402 challenge is
			// authoritative for method + price, so URL-only is enough).
			resources: (paywallSummary.routes ?? []).map((r) => `https://api.seneschal.space${String(r.endpoint).split(' ').pop()}`),
			...paywallSummary,
			service: {
				name: 'Seneschal Data API',
				description: 'Monero & Zcash payment webhooks (HMAC-signed, view-key only, no node) plus on-chain DeFi liquidation and Ethereum builder telemetry — all payable per call over x402 on Base. Free read tier, no API key, no account.',
				homepage: 'https://seneschal.space',
				docs: 'https://docs.seneschal.space',
				api_root: 'https://api.seneschal.space',
				mcp: 'https://mcp.seneschal.space',
				control_panel: 'https://panel.seneschal.space',
				stats: 'https://stats.seneschal.space',
				contact: 'https://t.me/OrknetP',
				products: [
					{
						name: 'Private Watch',
						summary: 'Watch a Monero or Zcash view key for inbound payments and receive an HMAC-signed webhook on each one. Credit-metered (per-day + per-call), no node to run.',
						start: 'POST /v1/private/watch',
						info: 'https://api.seneschal.space/v1/private/info',
						panel: 'https://panel.seneschal.space'
					},
					{
						name: 'Seneschal Pay (checkout)',
						summary: 'Accept Monero/Zcash on any site, bot or agent — non-custodial invoices paid straight to YOUR wallet (we only watch via view key), hosted QR pay page, one-script-tag embed, invoice_paid webhooks. Creation free; flat $0.02 per settled sale, no percentage.',
						start: 'POST /v1/checkout/invoices',
						info: 'https://api.seneschal.space/v1/checkout',
						pay_page: 'https://seneschal.space/pay/'
					},
					{
						name: 'DeFi + builder data',
						summary: 'Real-time at-risk borrowers across Aave/Morpho/Spark/Compound, Ethereum builder market share, per-block base/blob fee history, and Monero/Zcash chain facts. Free read tier; x402 premium feeds + Penny Oracle atomic facts.',
						start: 'GET /v1/premium/opportunities',
						free_samples: [
							'https://api.seneschal.space/v1/premium/opportunities/sample',
							'https://api.seneschal.space/v1/premium/builder-stats/sample'
						],
						info: 'https://api.seneschal.space/v1/paywall'
					}
				]
			}
		};
	};
	app.get('/.well-known/x402', wellKnownX402);
	app.get('/.well-known/x402.json', wellKnownX402);
	app.get('/x402-resources', wellKnownX402);
	app.get('/.well-known/x402-resources', wellKnownX402);

	// Gopher-over-HTTPS agent directory. The registry mirror caches the open
	// official MCP registry in-process (polite ~10-min TTL). Served here and
	// reverse-proxied onto the apex at seneschal.space/.well-known/agent.gopher.
	const gopherDirectory = options.gopherDirectory ?? createGopherDirectory({ log: app.log });
	async function serveGopher(selector, req, reply) {
		const q = req.query ?? {};
		const format = q.format === 'json' || q.format === 'html' ? q.format : 'gopher';
		const { status, contentType, body } = await gopherDirectory.resolve(selector, {
			format,
			cursor: typeof q.cursor === 'string' ? q.cursor : ''
		});
		reply.code(status);
		reply.header('content-type', contentType);
		// Match the registry mirror's TTL so caches and crawlers behave.
		reply.header('cache-control', 'public, max-age=600');
		return reply.send(body);
	}
	app.get('/.well-known/agent.gopher', async (req, reply) => serveGopher(AGENT_ROOT_SELECTOR, req, reply));
	// Wildcard, not a single :section, so per-site drill-ins resolve too:
	// /.well-known/agent/<site>, /.well-known/agent/<site>/{about,agents,actions},
	// as well as the flat /registry, /about, /agents. The directory resolver
	// looks up the full selector, so any depth the catalogue defines works.
	app.get('/.well-known/agent/*', async (req, reply) => serveGopher(`${AGENT_BASE}/${req.params['*']}`, req, reply));

	app.setNotFoundHandler((req, reply) => {
		reply.code(404).send({
			error: { code: 'not_found', message: `route ${req.method} ${req.url} not found` }
		});
	});

	if (x402Cfg.enabled && options.installX402 !== false) {
		// Side-effecty bit isolated at the end so the rest of the
		// route registration is order-independent. If the @x402
		// install fails (e.g. missing peer deps) we log loudly but
		// keep the public service up.
		try {
			await registerX402(app, x402Cfg);
		}
		catch (err) {
			app.log.error({ err: err?.stack ?? err?.message ?? String(err) }, 'x402 paywall registration failed; premium endpoints will answer 503');
		}
	}

	return app;
}

// Entrypoint helper for bin/rest.mjs.
export async function start() {
	const app = await buildApp();
	await app.listen({ port: config.restPort, host: config.restHost });
	return app;
}
