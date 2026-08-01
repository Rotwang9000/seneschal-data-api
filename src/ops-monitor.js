// Pure helpers for the ops watchdog (seneschal-ops-monitor).
//
// The watchdog lives in `scripts/seneschal-ops-monitor.mjs` and
// uses these helpers so the parsing + state-delta + Telegram-message
// formatting logic can be unit-tested without invoking systemd.
//
// Health model:
//   * Each unit is classified as one of:
//       "ok"          — active or last-run succeeded recently
//       "stale"       — timer hasn't fired in too long
//       "failed"      — systemctl is-failed reports failed
//       "unknown"     — systemctl returned junk / couldn't be parsed
//   * Each script-presence check is "ok" / "missing".
//   * Overall status is the worst of any individual.
//
// Why a separate watchdog rather than systemd's built-in OnFailure?
//   * OnFailure only fires on the failed→running transition; it
//     doesn't alert on "this timer hasn't fired for 24h" or "this
//     script went missing".
//   * We want a single deduplicated alert per state-change rather
//     than one per tick. The watchdog stores its prior view on disk
//     and only emits when something CHANGED.
//   * Telegram is optional; the watchdog stays useful (journal
//     warnings + JSON state file the REST API can serve) even with
//     no bot configured.

/**
 * Parse the output of `systemctl show <unit> -p
 * ActiveState,SubState,Result,LastTriggerUSec,NRestarts,UnitFileState`
 * into an object. The `show` output is one `KEY=VALUE` per line.
 * Unknown keys are kept verbatim; missing keys are simply absent.
 */
export function parseShowOutput(text) {
	const out = {};
	for (const ln of String(text ?? '').split('\n')) {
		const eq = ln.indexOf('=');
		if (eq < 1) continue;
		const k = ln.slice(0, eq).trim();
		const v = ln.slice(eq + 1).trim();
		if (k) out[k] = v;
	}
	return out;
}

const TIMER_STALE_GRACE_MS = 5 * 60 * 1000;
// systemd Result values that mean the most recent invocation
// failed. `success` and `oneshot` (oneshot finished cleanly with
// RemainAfterExit=no) both mean "ok". Anything else is a failure.
const FAIL_RESULTS = new Set(['failed', 'exit-code', 'core-dump', 'timeout', 'signal', 'watchdog', 'oom-kill', 'protocol', 'resources']);
// ActiveStates that are TRANSIENT and legitimate — a tick that
// happens to land inside one of these (e.g. systemd just told the
// unit to start, node hasn't booted yet) must not flap the
// watchdog. We trust `Result` from the previous invocation
// instead.
const TRANSIENT_ACTIVE_STATES = new Set(['activating', 'deactivating', 'reloading', 'refreshing', 'maintenance']);

/**
 * Parse a `LastTriggerUSec` (or any `*USec`) value from
 * `systemctl show`. Tolerates the three known output formats:
 *
 *   * `"1716543662000000"`         — raw microseconds since epoch
 *                                    (rare, requires `--timestamp=us`
 *                                    or programmatic D-Bus reads)
 *   * `"@1716543662.531"`          — `--timestamp=unix` output
 *   * `"Sun 2026-05-24 09:51:02 CEST"` — default human-readable
 *
 * Returns milliseconds since epoch, or `null` if the value is
 * absent / unparseable. Used by `classifyUnit` for the
 * timer-staleness check; the prior version silently returned 0
 * for the human-readable case, defeating the check entirely.
 */
export function parseSystemdTimestampMs(value) {
	if (value == null) return null;
	const s = String(value).trim();
	if (!s) return null;
	// Numeric microseconds since epoch.
	if (/^\d+$/.test(s)) {
		const n = Number(s);
		if (!Number.isFinite(n) || n <= 0) return null;
		return Math.floor(n / 1000);
	}
	// `--timestamp=unix` format: "@<seconds>[.<micros>]".
	if (s.startsWith('@')) {
		const seconds = parseFloat(s.slice(1));
		if (!Number.isFinite(seconds) || seconds <= 0) return null;
		return Math.round(seconds * 1000);
	}
	// Default human-readable. Date.parse handles most timezone
	// abbreviations on the common platforms; `n/a` and `0` and
	// other systemd "no value yet" placeholders fall through to
	// null below.
	if (s === 'n/a' || s === '0' || s === '-') return null;
	const ms = Date.parse(s);
	if (!Number.isFinite(ms) || ms <= 0) return null;
	return ms;
}

/**
 * Classify a single unit's parsed `systemctl show` output. The
 * caller passes both the .service and (optionally) the .timer show
 * output so we can decide "is failed" + "has the timer fired
 * recently enough". For service units that DON'T have a paired
 * timer (e.g. seneschal-data-rest.service which is long-running),
 * pass `timer` as null and we'll judge by ActiveState alone.
 *
 * `expected.intervalMs` is the expected timer cadence (e.g. 600_000
 * for a 10-minute timer). We add a 5-minute grace before flagging
 * stale.
 *
 * Decision tree:
 *   1. Hard failure signal: `service.Result ∈ FAIL_RESULTS` AND
 *      `ExecMainStatus !== '0'` → failed. (A oneshot can momentarily
 *      report `Result=exit-code` even with status=0 on some systemd
 *      versions; honour the actual exit code.)
 *   2. Active+failed combo (long-running crash loop): `ActiveState=failed`.
 *   3. Timer-paired oneshot: trust `Result=success` as definitive
 *      ok even if the unit is mid-`activating`. This avoids flapping
 *      every time the watchdog tick races a timer fire.
 *   4. Timer-paired with stale `LastTriggerUSec` → stale.
 *   5. Long-running: `ActiveState=active && SubState=running` → ok.
 *   6. Transient ActiveStates (activating/deactivating/etc) → ok
 *      with a noted reason; they're never "unknown".
 *   7. Otherwise unknown (which we still treat as degraded so it
 *      gets investigated, but doesn't read as a flat-out failure).
 */
export function classifyUnit({ service, timer, expected, nowMs }) {
	if (!service || typeof service !== 'object') {
		return { status: 'unknown', reason: 'no service show data' };
	}
	const exitOk = service.ExecMainStatus == null || String(service.ExecMainStatus) === '0';
	const resultBad = FAIL_RESULTS.has(service.Result);
	// 1) + 2): hard failure.
	if ((resultBad && !exitOk) || service.ActiveState === 'failed') {
		return {
			status: 'failed',
			reason: `ActiveState=${service.ActiveState} Result=${service.Result} ExecMainStatus=${service.ExecMainStatus ?? 'n/a'} SubState=${service.SubState}`
		};
	}
	// 3) + 4): timer-paired logic.
	if (timer && expected?.intervalMs) {
		const lastMs = parseSystemdTimestampMs(timer.LastTriggerUSec);
		if (lastMs != null) {
			const age = nowMs - lastMs;
			if (age > expected.intervalMs + TIMER_STALE_GRACE_MS) {
				return {
					status: 'stale',
					reason: `timer last fired ${Math.round(age / 60000)} min ago (cadence ${Math.round(expected.intervalMs / 60000)} min)`
				};
			}
		}
		// For a timer-paired oneshot, the SERVICE almost always
		// looks `inactive/dead` between fires. `Result=success`
		// from the previous fire is the strongest signal we have.
		if (service.Result === 'success') {
			return {
				status: 'ok',
				reason: `oneshot Result=success ActiveState=${service.ActiveState} SubState=${service.SubState}`
			};
		}
	}
	// 5): long-running pattern.
	if (service.ActiveState === 'active' && service.SubState === 'running') {
		return { status: 'ok', reason: 'ActiveState=active SubState=running' };
	}
	// Oneshot inactive/dead with success result (e.g. data-rest
	// after a stop — shouldn't happen but be tolerant).
	if (service.ActiveState === 'inactive' && service.SubState === 'dead' && service.Result === 'success') {
		return { status: 'ok', reason: `ActiveState=inactive Result=success` };
	}
	// 6): transient legitimate states.
	if (TRANSIENT_ACTIVE_STATES.has(service.ActiveState)) {
		return {
			status: 'ok',
			reason: `transient ActiveState=${service.ActiveState} SubState=${service.SubState}`
		};
	}
	// 7): genuinely unrecognised.
	return {
		status: 'unknown',
		reason: `unrecognised state ActiveState=${service.ActiveState} Result=${service.Result} SubState=${service.SubState}`
	};
}

/**
 * Run a single HTTP probe and classify the result. Probes cover the
 * pieces systemd can't see: the fin1 reverse-tunnel endpoints
 * (monerod / zebra / NFPT arrive on fin4's loopback — if the tunnel
 * drops, every unit still looks green while the privacy products 502)
 * and the public x402 paywall (a paid route that stops returning 402
 * is either down or silently giving the data away).
 *
 * @param {object} probe
 * @param {string} probe.name                human-readable identifier
 * @param {string} probe.url                 absolute http(s) URL
 * @param {string} [probe.method]            default 'GET'
 * @param {string} [probe.body]              request body; sent with content-type application/json
 * @param {number} [probe.expectStatus]      default 200 (e.g. 402 for the paywall probe)
 * @param {string} [probe.expectHeader]      response header that must be present
 * @param {string[]} [probe.expectBodyIncludes] substrings the body must contain
 * @param {number} [probe.timeoutMs]         default 8000
 * @param {function} [fetchImpl]             injected for tests
 * @returns {Promise<{status: 'ok'|'failed', reason: string, httpStatus?: number, elapsedMs: number}>}
 */
export async function runProbe(probe, { fetchImpl } = {}) {
	const f = fetchImpl ?? globalThis.fetch;
	const expectStatus = probe.expectStatus ?? 200;
	const timeoutMs = probe.timeoutMs ?? 8000;
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	const startedMs = Date.now();
	try {
		const init = { method: probe.method ?? 'GET', signal: ctrl.signal };
		if (probe.body != null) {
			init.headers = { 'content-type': 'application/json' };
			init.body = typeof probe.body === 'string' ? probe.body : JSON.stringify(probe.body);
		}
		const res = await f(probe.url, init);
		const elapsedMs = Date.now() - startedMs;
		if (res.status !== expectStatus) {
			return { status: 'failed', reason: `http ${res.status} (expected ${expectStatus})`, httpStatus: res.status, elapsedMs };
		}
		if (probe.expectHeader && !res.headers?.get?.(probe.expectHeader)) {
			return { status: 'failed', reason: `missing response header '${probe.expectHeader}'`, httpStatus: res.status, elapsedMs };
		}
		if (Array.isArray(probe.expectBodyIncludes) && probe.expectBodyIncludes.length > 0) {
			const text = await res.text();
			for (const needle of probe.expectBodyIncludes) {
				if (!text.includes(needle)) {
					return { status: 'failed', reason: `body missing '${needle}'`, httpStatus: res.status, elapsedMs };
				}
			}
		}
		return { status: 'ok', reason: `http ${res.status} in ${elapsedMs}ms`, httpStatus: res.status, elapsedMs };
	}
	catch (err) {
		const elapsedMs = Date.now() - startedMs;
		const reason = err?.name === 'AbortError'
			? `timeout after ${timeoutMs}ms`
			: `network: ${err?.cause?.code ?? err?.message ?? String(err)}`;
		return { status: 'failed', reason, elapsedMs };
	}
	finally {
		clearTimeout(timer);
	}
}

/** Read a dotted path ("byChain.zcash.errors") out of a parsed object. */
function readPath(obj, path) {
	return path.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
}

/**
 * Classify the newest structured log line a unit emitted, so the watchdog
 * can see failures that never reach systemd.
 *
 * Why this exists: a timer-driven poller that catches its own errors, logs
 * a warn and exits 0 looks *perfect* to unit-state monitoring. On
 * 2026-07-18 an NFPT key rotation left `seneschal-crypto-recv-poller`
 * failing every 60s with HTTP 401 for both XMR and ZEC — the crediting
 * rail was dead for 8 days while the watchdog reported "all healthy"
 * every 10 minutes, because the unit kept exiting 0. The `/health` probe
 * did not help either: NFPT exempts /health from API-key validation, so
 * it answered "healthy" to a dead credential.
 *
 * Note this asserts on `errors`, NOT on throughput: `scanned` is
 * legitimately 0 whenever no quotes are pending, so a "nothing scanned"
 * alarm would cry wolf on an idle but perfectly healthy box.
 *
 * @param {object}   args
 * @param {string[]} args.lines   journal lines, oldest first (non-JSON tolerated)
 * @param {object}   args.spec    { event, maxAgeSec, assert: { 'dotted.path': {max?, min?} } }
 *                                asserted values may be numbers or arrays
 *                                (an array is compared on its length)
 * @param {number}   args.nowMs
 * @returns {{status: 'ok'|'failed'|'stale'|'unknown', reason: string, ageSec?: number}}
 */
export function classifyTick({ lines = [], spec, nowMs }) {
	let latest = null;
	for (const line of lines) {
		const start = line.indexOf('{');
		if (start === -1) continue;
		let obj;
		try { obj = JSON.parse(line.slice(start)); }
		catch { continue; }
		if (obj?.event === spec.event) latest = obj;
	}

	if (!latest) {
		return { status: 'unknown', reason: `no '${spec.event}' line in the journal window` };
	}

	const tMs = Date.parse(latest.t ?? '');
	const ageSec = Number.isFinite(tMs) ? Math.round((nowMs - tMs) / 1000) : null;
	if (spec.maxAgeSec && ageSec != null && ageSec > spec.maxAgeSec) {
		return { status: 'stale', reason: `newest '${spec.event}' is ${ageSec}s old (max ${spec.maxAgeSec}s)`, ageSec };
	}

	for (const [path, rule] of Object.entries(spec.assert ?? {})) {
		const raw = readPath(latest, path);
		// The two pollers disagree on shape: crypto_recv_tick.errors is a
		// count, private_watch_tick.errors is an array of messages. Both
		// mean "how much went wrong", so compare on length for arrays and
		// let one spec form cover both.
		const value = Array.isArray(raw) ? raw.length : raw;
		const shown = Array.isArray(raw) ? `${value} (array)` : `${value}`;
		if (typeof value !== 'number') {
			return { status: 'failed', reason: `'${path}' missing or non-numeric in '${spec.event}'`, ageSec };
		}
		if (rule.max != null && value > rule.max) {
			return { status: 'failed', reason: `${path}=${shown} exceeds max ${rule.max}`, ageSec };
		}
		if (rule.min != null && value < rule.min) {
			return { status: 'failed', reason: `${path}=${shown} below min ${rule.min}`, ageSec };
		}
	}

	const asserted = Object.keys(spec.assert ?? {}).join(', ') || 'presence';
	return { status: 'ok', reason: `'${spec.event}' ${ageSec}s old, ${asserted} within bounds`, ageSec };
}

/**
 * Build the overall watchdog report from a map of per-unit
 * classifications + per-script presence checks + per-probe results
 * + per-tick structured-log assertions.
 * Returns:
 *   { overall: "ok"|"degraded", units: {...}, scripts: {...},
 *     probes: {...}, ticks: {...}, summary: "human-readable one-liner" }
 */
export function buildReport({ units = {}, scripts = {}, probes = {}, ticks = {}, nowMs }) {
	const unitEntries = Object.entries(units);
	const scriptEntries = Object.entries(scripts);
	const probeEntries = Object.entries(probes);
	const tickEntries = Object.entries(ticks);
	const anyBad = (entries) => entries.some(([, v]) => v.status !== 'ok');
	const overall = (anyBad(unitEntries) || anyBad(scriptEntries) || anyBad(probeEntries) || anyBad(tickEntries))
		? 'degraded'
		: 'ok';

	const failingUnits = unitEntries.filter(([, v]) => v.status === 'failed').map(([k]) => k);
	const staleUnits = unitEntries.filter(([, v]) => v.status === 'stale').map(([k]) => k);
	const unknownUnits = unitEntries.filter(([, v]) => v.status === 'unknown').map(([k]) => k);
	const missingScripts = scriptEntries.filter(([, v]) => v.status !== 'ok').map(([k]) => k);
	const failingProbes = probeEntries.filter(([, v]) => v.status !== 'ok').map(([k]) => k);
	const failingTicks = tickEntries.filter(([, v]) => v.status !== 'ok').map(([k]) => k);

	let summary;
	if (overall === 'ok') {
		const probePart = probeEntries.length ? ` + ${probeEntries.length} probes` : '';
		const tickPart = tickEntries.length ? ` + ${tickEntries.length} ticks` : '';
		summary = `OK · ${unitEntries.length} units + ${scriptEntries.length} scripts${probePart}${tickPart} healthy`;
	}
	else {
		const parts = [];
		if (failingUnits.length) parts.push(`${failingUnits.length} failed (${failingUnits.join(', ')})`);
		if (staleUnits.length) parts.push(`${staleUnits.length} stale (${staleUnits.join(', ')})`);
		if (unknownUnits.length) parts.push(`${unknownUnits.length} unknown (${unknownUnits.join(', ')})`);
		if (missingScripts.length) parts.push(`${missingScripts.length} script(s) missing (${missingScripts.join(', ')})`);
		if (failingProbes.length) parts.push(`${failingProbes.length} probe(s) failing (${failingProbes.join(', ')})`);
		if (failingTicks.length) {
			// Include the reason inline: a tick failure names the exact
			// field that went out of bounds (e.g. "errors=2 exceeds max 0"),
			// which is the whole point of asserting on the payload.
			const detail = failingTicks.map((k) => `${k}: ${ticks[k]?.reason ?? '—'}`).join('; ');
			parts.push(`${failingTicks.length} tick assertion(s) failing (${detail})`);
		}
		// Defensive: if we somehow flipped to degraded with no
		// recognised buckets, surface that explicitly rather than
		// printing "DEGRADED · " (the bug the watchdog itself caught
		// on its first alert!).
		if (parts.length === 0) {
			parts.push(`${unitEntries.length} units + ${scriptEntries.length} scripts checked, no recognised failure bucket — investigate the full report`);
		}
		summary = `DEGRADED · ${parts.join('; ')}`;
	}
	return Object.freeze({
		overall,
		units,
		scripts,
		probes,
		ticks,
		summary,
		generatedAtMs: nowMs
	});
}

/**
 * Compute the delta between a previous and current report. Returns
 * an array of human-readable change strings; empty array means "no
 * change worth alerting on". Used to deduplicate alerts.
 *
 * Changes detected:
 *   * Overall status flips (ok <-> degraded)
 *   * Any individual unit changes status (ok ↔ failed/stale/unknown)
 *   * Any script changes presence
 */
export function diffReports(prev, curr) {
	const changes = [];
	if (!prev) {
		if (curr.overall !== 'ok') {
			changes.push(`Initial watchdog state: ${curr.summary}`);
		}
		return changes;
	}
	if (prev.overall !== curr.overall) {
		changes.push(`Overall: ${prev.overall} → ${curr.overall}`);
	}
	const allUnitKeys = new Set([...Object.keys(prev.units ?? {}), ...Object.keys(curr.units ?? {})]);
	for (const k of allUnitKeys) {
		const p = prev.units?.[k]?.status ?? 'unknown';
		const c = curr.units?.[k]?.status ?? 'unknown';
		if (p !== c) changes.push(`Unit ${k}: ${p} → ${c} (${curr.units?.[k]?.reason ?? '—'})`);
	}
	const allScriptKeys = new Set([...Object.keys(prev.scripts ?? {}), ...Object.keys(curr.scripts ?? {})]);
	for (const k of allScriptKeys) {
		const p = prev.scripts?.[k]?.status ?? 'unknown';
		const c = curr.scripts?.[k]?.status ?? 'unknown';
		if (p !== c) changes.push(`Script ${k}: ${p} → ${c}`);
	}
	const allProbeKeys = new Set([...Object.keys(prev.probes ?? {}), ...Object.keys(curr.probes ?? {})]);
	for (const k of allProbeKeys) {
		// A probe absent from the prior report (e.g. first run after the
		// probe was added) is treated as ok so its arrival alone doesn't
		// page anyone; only a real ok→failed flip (or recovery) alerts.
		const p = prev.probes?.[k]?.status ?? 'ok';
		const c = curr.probes?.[k]?.status ?? 'ok';
		if (p !== c) changes.push(`Probe ${k}: ${p} → ${c} (${curr.probes?.[k]?.reason ?? '—'})`);
	}
	const allTickKeys = new Set([...Object.keys(prev.ticks ?? {}), ...Object.keys(curr.ticks ?? {})]);
	for (const k of allTickKeys) {
		// Same "arrival is not an alert" rule as probes: reports written
		// before tick assertions existed have no `ticks` key at all.
		const p = prev.ticks?.[k]?.status ?? 'ok';
		const c = curr.ticks?.[k]?.status ?? 'ok';
		if (p !== c) changes.push(`Tick ${k}: ${p} → ${c} (${curr.ticks?.[k]?.reason ?? '—'})`);
	}
	return changes;
}

/**
 * Render a short Telegram message body from a set of changes +
 * the current report. Telegram has a 4096-character limit per
 * message; we never approach it with this format.
 *
 * Format choices:
 *   * Short subject line (matches the alert kind)
 *   * Per-change bullets
 *   * Final "current overall" line so the reader doesn't have to
 *     piece state together from deltas alone.
 */
export function renderTelegramMessage({ changes, report, host }) {
	const icon = report.overall === 'ok' ? '✅' : '⚠️';
	const lines = [`${icon} seneschal ${host ? `(${host}) ` : ''}ops change`];
	for (const c of changes) lines.push(`• ${c}`);
	lines.push('');
	lines.push(report.summary);
	return lines.join('\n');
}

/**
 * Minimal Telegram sender. Lazy fetch-binding so unit tests can
 * inject a stub without monkey-patching globals. No bot configured
 * (missing token or chat-id) ⇒ returns `{ sent: false, reason }`
 * silently so the watchdog still works as a journal-only tool.
 */
export async function sendTelegram({ botToken, chatId, text, fetchImpl }) {
	if (!botToken) return { sent: false, reason: 'no_bot_token' };
	if (!chatId) return { sent: false, reason: 'no_chat_id' };
	if (!text) return { sent: false, reason: 'empty_text' };
	const f = fetchImpl ?? globalThis.fetch;
	if (typeof f !== 'function') return { sent: false, reason: 'no_fetch' };
	const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
	const body = JSON.stringify({
		chat_id: chatId,
		text,
		disable_web_page_preview: true,
		// Plain text so we don't have to MarkdownV2-escape every
		// underscore in a unit name.
		parse_mode: undefined
	});
	const ctrl = new AbortController();
	const t = setTimeout(() => ctrl.abort(), 10_000);
	try {
		const r = await f(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body,
			signal: ctrl.signal
		});
		const ok = r.ok;
		if (!ok) return { sent: false, reason: `http_${r.status}` };
		return { sent: true };
	}
	catch (err) {
		return { sent: false, reason: `network:${err?.message ?? String(err)}` };
	}
	finally {
		clearTimeout(t);
	}
}
