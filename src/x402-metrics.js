// Durable, privacy-respecting funnel counter for the x402 paywall.
//
// Why this exists: a 402 ("payment required") is the FIRST leg of every
// x402 handshake — the client asks, the server challenges, the client
// either pays (and retries → 200) or walks away. Indexers and crawlers
// issue the challenge purely to read our discovery schema and never pay,
// BY DESIGN, so the raw 402 count badly overstates "demand". The number
// that actually matters is the funnel: challenges vs. settlements (paid
// 200s) per route. This module records exactly that.
//
// Privacy: we persist daily-bucketed COUNTS only — no IP, no payer
// address, no per-request timestamps beyond the UTC day. That's all the
// dashboard needs, and it keeps a payments-for-privacy service from
// quietly building a request-level log of who probed what. The main
// analytics DB is opened read-only, so this keeps its own tiny writable
// SQLite alongside the watch DB.

import Database from 'better-sqlite3';

const TABLE_DDL = `
CREATE TABLE IF NOT EXISTS x402_daily (
	day         TEXT    NOT NULL,
	route       TEXT    NOT NULL,
	challenges  INTEGER NOT NULL DEFAULT 0,
	settlements INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, route)
);`;

const MS_PER_DAY = 86_400_000;

// UTC day string ('YYYY-MM-DD') for a wall-clock ms value. Day-bucketing
// in UTC keeps the series stable regardless of server timezone.
export function dayKey(ms) {
	return new Date(ms).toISOString().slice(0, 10);
}

// One decimal place, or null when there's nothing to divide by — a
// conversion rate of "0%" and "no data yet" are different and the UI
// should be able to tell them apart.
function conversionPct(settlements, challenges) {
	if (challenges <= 0) return null;
	return Math.round((settlements / challenges) * 1000) / 10;
}

// Pure: collapse raw daily rows into the dashboard/endpoint summary.
// Exported so the shaping logic is unit-testable without a database.
export function summariseMetrics(rows, { nowMs = Date.now(), windowDays = 30 } = {}) {
	const cutoff = dayKey(nowMs - (windowDays - 1) * MS_PER_DAY);
	let challenges = 0;
	let settlements = 0;
	const byRoute = new Map();
	const byDay = new Map();
	for (const r of rows) {
		if (r.day < cutoff) continue;
		const c = Number(r.challenges) || 0;
		const s = Number(r.settlements) || 0;
		challenges += c;
		settlements += s;
		const rt = byRoute.get(r.route) ?? { route: r.route, challenges: 0, settlements: 0 };
		rt.challenges += c;
		rt.settlements += s;
		byRoute.set(r.route, rt);
		const dy = byDay.get(r.day) ?? { day: r.day, challenges: 0, settlements: 0 };
		dy.challenges += c;
		dy.settlements += s;
		byDay.set(r.day, dy);
	}
	const by_route = [...byRoute.values()]
		.map((r) => ({ ...r, conversion_pct: conversionPct(r.settlements, r.challenges) }))
		.sort((a, b) => b.challenges - a.challenges || b.settlements - a.settlements);
	const daily = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
	return {
		window_days: windowDays,
		totals: {
			challenges,
			settlements,
			conversion_pct: conversionPct(settlements, challenges)
		},
		by_route,
		daily
	};
}

// Pure classifier shared by the rest-server onResponse hook and tests.
// Returns 'challenge' | 'settlement' | null.
//
//   challenge  = a 402 on a paid route (someone was asked to pay).
//   settlement = a 200 on a paid route that ALSO carries a payment
//                receipt header — i.e. the facilitator actually settled.
//                The receipt check is deliberate: it guarantees we never
//                count an un-paywalled 200 (e.g. a misconfigured or
//                test deployment) as revenue.
//
// `paidRouteKeys` is a Set of "METHOD /path" strings built from
// x402Cfg.routes, so the classifier tracks exactly the routes the
// paywall gates — no hard-coded path list to drift.
export function classifyX402Event({ method, path, statusCode, hasPaymentReceipt, paidRouteKeys }) {
	if (!paidRouteKeys || paidRouteKeys.size === 0) return null;
	const key = `${String(method ?? '').toUpperCase()} ${path}`;
	if (!paidRouteKeys.has(key)) return null;
	if (statusCode === 402) return 'challenge';
	if (statusCode === 200 && hasPaymentReceipt) return 'settlement';
	return null;
}

// Open (creating if needed) the writable metrics SQLite and return a
// small recorder. `nowMs` is injectable so tests can pin the clock.
export function createX402MetricsStore({ path, nowMs = () => Date.now() } = {}) {
	if (!path) throw new Error('createX402MetricsStore: path is required');
	const db = new Database(path);
	db.pragma('journal_mode = WAL');
	db.pragma('busy_timeout = 3000');
	db.exec(TABLE_DDL);

	const stmtChallenge = db.prepare(`
		INSERT INTO x402_daily (day, route, challenges, settlements)
		VALUES (@day, @route, 1, 0)
		ON CONFLICT(day, route) DO UPDATE SET challenges = challenges + 1`);
	const stmtSettle = db.prepare(`
		INSERT INTO x402_daily (day, route, challenges, settlements)
		VALUES (@day, @route, 0, 1)
		ON CONFLICT(day, route) DO UPDATE SET settlements = settlements + 1`);
	const stmtAll = db.prepare('SELECT day, route, challenges, settlements FROM x402_daily');

	return {
		recordChallenge(route) {
			stmtChallenge.run({ day: dayKey(nowMs()), route });
		},
		recordSettlement(route) {
			stmtSettle.run({ day: dayKey(nowMs()), route });
		},
		summary(opts = {}) {
			return summariseMetrics(stmtAll.all(), { nowMs: nowMs(), ...opts });
		},
		// Exposed for tests/diagnostics; not used on the hot path.
		_rows() {
			return stmtAll.all();
		},
		close() {
			try { db.close(); } catch { /* already closed — ignore */ }
		}
	};
}
