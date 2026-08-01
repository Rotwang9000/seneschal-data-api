// Compact trust/status rollup for status.seneschal.space (and any
// uptime monitor or agent that wants one cheap "is everything healthy
// and are payments really landing?" call).
//
// This is the honest, sceptic-facing surface: it composes the same
// signals already exposed piecemeal (ops watchdog, income/treasury,
// x402 demand funnel, private-watch + notice-board counters, privacy
// chain config) into a single component list plus an overall verdict —
// and points at on-chain Basescan receipts so a payer can verify that
// settlements actually arrive rather than taking our word for it.
//
// `buildStatusReport` is pure: the route gathers the inputs (file read,
// income cache, metric summary, gateway handle) and passes them in, so
// the composition + verdict logic is trivially unit-testable.

// Canonical Base-mainnet USDC — the asset every x402 settlement and
// paymaster sweep lands in. Used only to build a verifiable receipts
// link to the recipient's token-transfer history.
export const USDC_BASE_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

// A builder shadow log older than this is treated as stale (the
// recorder polls every second; an hour of silence means it's wedged).
const SHADOW_STALE_S = 3600;

function fmtAge(seconds) {
	const s = Number(seconds);
	if (!Number.isFinite(s) || s < 0) return 'unknown';
	if (s < 90) return `${Math.round(s)}s`;
	if (s < 5400) return `${Math.round(s / 60)}m`;
	if (s < 172800) return `${Math.round(s / 3600)}h`;
	return `${Math.round(s / 86400)}d`;
}

/**
 * Compose the compact status report.
 *
 * Inputs (all optional — a missing input degrades the matching
 * component to "unknown"/omitted rather than failing the whole call):
 *   service, version           identity
 *   nowMs                      clock (injectable for tests)
 *   ops                        { overall, units_ok, units_total, scripts_ok, scripts_total, age_ms } | null
 *   income                     readIncomeSnapshot() output | null
 *   x402                       x402Metrics.summary() output | null
 *   privateWatch               gateway.buildPrivateWatchStats() | null
 *   noticeBoard                gateway.buildNoticeBoardStats() | null
 *   chains                     { monero: bool, zcash: bool } | null
 *   freshness                  { shadow_age_s } | null
 */
export function buildStatusReport({
	service = 'seneschal-data-api',
	version = 'unknown',
	nowMs = Date.now(),
	ops = null,
	income = null,
	x402 = null,
	privateWatch = null,
	noticeBoard = null,
	chains = null,
	freshness = null
} = {}) {
	const components = [];

	// The API is up by definition — we're answering this request.
	components.push({ name: 'api', ok: true, detail: `v${version}` });

	if (ops && ops.overall) {
		components.push({
			name: 'ops',
			ok: ops.overall === 'ok',
			detail: `${ops.units_ok ?? '?'}/${ops.units_total ?? '?'} units · ${ops.scripts_ok ?? '?'}/${ops.scripts_total ?? '?'} scripts · ${ops.overall}`
		});
	}

	if (chains) {
		components.push({ name: 'monero_rpc', ok: Boolean(chains.monero), detail: chains.monero ? 'configured' : 'not configured' });
		components.push({ name: 'zcash_rpc', ok: Boolean(chains.zcash), detail: chains.zcash ? 'configured' : 'not configured' });
	}

	if (freshness && freshness.shadow_age_s != null) {
		const stale = Number(freshness.shadow_age_s) > SHADOW_STALE_S;
		components.push({ name: 'builder_data', ok: !stale, detail: `shadow log ${fmtAge(freshness.shadow_age_s)} old` });
	}

	const recipient = income?.enabled ? income.recipient?.address ?? null : null;
	const treasury = income?.enabled
		? {
			recipient,
			usdc_balance: income.recipient?.usdc_balance ?? null,
			treasury_usd: income.treasury_usd ?? null,
			eth_usd: income.eth_usd ?? null,
			// Verifiable on-chain receipts: the recipient's USDC transfer
			// history IS the settlement ledger. Sceptics click through.
			receipts_url: recipient ? `https://basescan.org/token/${USDC_BASE_ADDRESS}?a=${recipient}` : null,
			address_url: recipient ? `https://basescan.org/address/${recipient}` : null
		}
		: null;

	const x402Block = x402
		? {
			window_days: x402.window_days ?? null,
			challenges: x402.totals?.challenges ?? 0,
			settlements: x402.totals?.settlements ?? 0,
			conversion_pct: (x402.totals?.challenges > 0)
				? Number((100 * (x402.totals.settlements ?? 0) / x402.totals.challenges).toFixed(2))
				: 0,
			note: 'A 402 is the payment-required challenge that precedes every paid call — most are crawlers/indexers reading the catalogue. `settlements` are paid 200s with an on-chain USDC receipt: the real conversion signal.'
		}
		: null;

	// Hard components decide the verdict; soft ones (chain config, data
	// freshness) only downgrade "ok" → "partial", never to "degraded".
	const HARD = new Set(['api', 'ops']);
	const hardFail = components.some((c) => HARD.has(c.name) && !c.ok);
	const anyFail = components.some((c) => !c.ok);
	const overall = hardFail ? 'degraded' : (anyFail ? 'partial' : 'ok');

	return {
		service,
		version,
		as_of_ms: nowMs,
		overall,
		components,
		treasury,
		x402: x402Block,
		private_watch: privateWatch?.enabled
			? { active: privateWatch.stats?.active ?? 0, deliveries: privateWatch.stats?.total_deliveries ?? 0 }
			: null,
		notice_board: noticeBoard?.enabled
			? { live: noticeBoard.totals?.live ?? 0, paid: noticeBoard.totals?.paid ?? 0, weight_usd: noticeBoard.totals?.weight_usd ?? 0 }
			: null,
		links: {
			stats: 'https://stats.seneschal.space',
			board: 'https://board.seneschal.space',
			docs: 'https://docs.seneschal.space',
			api: 'https://api.seneschal.space',
			ops_health: '/v1/ops/health'
		}
	};
}
