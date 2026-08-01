// Gopher-over-HTTPS agent discovery directory.
//
// Serves a token-cheap, drill-down index of this ecosystem (Seneschal,
// FlashBank, winbit32) as Gopher menus (RFC 1436) over HTTPS — plus a live
// mirror of the OPEN official MCP registry (registry.modelcontextprotocol.io)
// transformed into the same terse format. Format and rationale prototyped in
// experiments/gopher-over-https/.
//
// We mirror only the official registry: its data is public and API-first, and
// a terse lens over it positions us as ecosystem infrastructure (our own
// servers sit in the same tree). We deliberately do NOT scrape commercial
// directories (e.g. glama.ai) — unclear licence, and no clear upside.

import {
	ItemType, buildMenu, info, menu, textItem, link, errorItem, linkHref
} from 'payments-gateway/gophermap';
import {
	getEcosystemSites, ActionKind, actionHref, WELL_KNOWN_ROOT, WELL_KNOWN_BASE
} from './ecosystem-sites.js';

// Canonical selectors. The root is a .gopher "file"; sections live beneath a
// base path so a client can drill down by re-requesting absolute selectors.
// Single spelling: re-exported from the shared site catalogue.
export const AGENT_ROOT_SELECTOR = WELL_KNOWN_ROOT;
export const AGENT_BASE = WELL_KNOWN_BASE;

const REGISTRY_API = 'https://registry.modelcontextprotocol.io/v0/servers';
const REGISTRY_HOME = 'https://registry.modelcontextprotocol.io/';
const REGISTRY_OFFICIAL_META = 'io.modelcontextprotocol.registry/official';
const DEFAULT_REGISTRY_LIMIT = 30;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000; // be a polite mirror
const DEFAULT_FETCH_TIMEOUT_MS = 8000;
const DESC_MAX = 90;

const MIME = Object.freeze({
	menu: 'application/gopher; charset=utf-8',
	text: 'text/plain; charset=utf-8',
	json: 'application/json; charset=utf-8',
	html: 'text/html; charset=utf-8'
});

// ── Static ecosystem catalogue ─────────────────────────────────────────────

const ABOUT_BODY = `What this is
============
A token-cheap, machine-first directory of agent/MCP services, served as a
Gopher menu (RFC 1436) natively over HTTPS — no gopher:// backend.

Why a Gopher menu instead of HTML or JSON?
  * Almost no syntax: one line is <type><label>TAB<selector>. Tokens go on
    content, not angle brackets or braces.
  * Machine-navigable: type 1 = drill in, 0 = read, h = external URL.
  * Progressive disclosure: fetch the root (a few hundred bytes), then fetch
    only the branch you need — including a live, terse mirror of the official
    MCP registry under ${AGENT_BASE}/registry.

It is a discovery layer, not a replacement for MCP. MCP (JSON-RPC, full input
schemas) is for *calling* tools; this is the cheap table of contents you read
*before* you connect. Prose version: /llms.txt.`;

const AGENTS_BODY = `For agents
=========
1. GET a selector path over HTTPS. Root: ${AGENT_ROOT_SELECTOR}
2. Each non-empty line is: <type><label>TAB<selector>
     1  submenu   -> GET that selector
     0  text leaf -> GET and read it
     h  link      -> selector is "URL:https://..."; follow it
     i  info      -> presentational, not selectable
   A line containing only "." ends the menu.
3. Add ?format=json or ?format=html for the same node in another shape.

Example — find a connectable MCP endpoint in the official registry:
   GET ${AGENT_ROOT_SELECTOR}
   GET ${AGENT_BASE}/registry      (newest active servers, h URL: lines)
A handful of tokens per hop instead of a multi-KB HTML or JSON index.

Already in an MCP session? This directory is itself an MCP tool: call
seneschal_agent_directory on https://mcp.seneschal.space/ (args: section,
format, cursor) to browse the same tree — including the registry mirror —
without leaving the session.

Set up your own (human-readable guide): https://seneschal.space/gopher`;

// A terse one-liner for the root listing: first sentence of the tagline,
// capped. (truncate is hoisted — it's a function declaration below.)
function shortTagline(tagline, max = 72) {
	return truncate(String(tagline).split('. ')[0], max);
}

// Map one spec action to gophermap items: the action line plus an optional
// indented note. Actions are IN-CLIENT only — a PAY flow (wrapped in its pay
// scheme by actionHref so a pay-aware client promotes it to kind:'pay') or a
// LINK that drills into a gopher card. MCP actions have no URL to hand a
// browser, so they render as info. Plain web links never reach Actions; they
// live under Links (see buildSiteNodes).
function actionToItems(action) {
	const items = [];
	items.push(action.kind === ActionKind.MCP ? info(action.label) : link(action.label, actionHref(action)));
	if (action.note) items.push(info(`  ${action.note}`));
	return items;
}

// Map one `sections` item descriptor (see ecosystem-sites.js) to gophermap
// lines. Free endpoints become followable links; PAY items are wrapped in their
// rail's pay scheme (via actionHref) so a pay-aware client promotes them to
// kind:'pay'; MCP items render as info (no URL to hand a browser); drills are
// same-host type-1 menus. Single source of truth for the deep service tree.
function sectionItemToItems(item) {
	switch (item.t) {
		case 'head':
			return [info(''), info(item.label)];
		case 'note':
			return [info(`  ${item.label}`)];
		case 'free':
			return [link(item.label, item.url)];
		case 'pay': {
			const label = item.price ? `${item.label} \u2014 ${item.price}` : item.label;
			const out = [link(label, actionHref({ kind: ActionKind.PAY, rail: item.rail, target: item.url }))];
			if (item.note) out.push(info(`  ${item.note}`));
			return out;
		}
		case 'mcp': {
			const out = [info(`${item.label} \u2014 MCP: ${item.tool}`)];
			if (item.note) out.push(info(`  ${item.note}`));
			return out;
		}
		case 'drill':
			return [menu(item.label, item.selector)];
		default:
			return [info(String(item.label ?? ''))];
	}
}

// Map a community entry ({label, url, note?}) to gophermap lines. Shared by
// the hub node and the static card generator so the two renderings agree.
export function communityEntryToItems(entry) {
	const items = [link(entry.label, entry.url)];
	if (entry.note) items.push(info(`  ${entry.note}`));
	return items;
}

// One site -> its directory nodes: an overview menu (identity + About/Agents/
// Actions drill-ins + an optional Services group + a Links section) and the
// section nodes it points at. The Actions drill-in (and its node) only exist
// when the site has in-client actions; otherwise we don't advertise a bare
// "Actions" that leads nowhere. `sections` (the hub only) adds a deeper
// per-service drill-down so everything the site/MCP can do is reachable.
// `community` (McPai) adds a curated directory of third-party gopher sites.
function buildSiteNodes(site) {
	const base = `${AGENT_BASE}/${site.key}`;
	const sel = { about: `${base}/about`, agents: `${base}/agents`, actions: `${base}/actions`, community: `${base}/community` };
	const hasActions = Array.isArray(site.actions) && site.actions.length > 0;
	const hasSections = Array.isArray(site.sections) && site.sections.length > 0;
	const hasCommunity = Array.isArray(site.community?.entries) && site.community.entries.length > 0;
	const overview = {
		kind: 'menu',
		title: site.name,
		items: [
			info(`${site.name} \u2014 ${site.tagline}`),
			info(''),
			textItem('About \u2014 what this is (read in-client)', sel.about),
			textItem('Agents \u2014 how agents/LLMs use it (llms.txt)', sel.agents),
			...(hasActions ? [menu('Actions \u2014 things you can do in-client', sel.actions)] : []),
			...(hasCommunity ? [menu('Community gopherspace \u2014 suggested agent.gopher sites', sel.community)] : []),
			...(hasSections ? [
				info(''),
				info('Services \u2014 everything you can do here, grouped (free + paid):'),
				...site.sections.map((s) => menu(s.title, `${base}/${s.key}`))
			] : []),
			info(''),
			info('Links \u2014 site, app, MCP & source (these open a browser tab):'),
			...site.links.map((r) => link(r.label, r.url)),
			info(''),
			link('Open this site\u2019s own discovery card \u2192', site.card),
			menu('\u2190 Back to directory root', AGENT_ROOT_SELECTOR)
		]
	};
	const nodes = {
		[base]: overview,
		[sel.about]: { kind: 'text', title: `${site.name} \u2014 about`, body: site.about },
		[sel.agents]: { kind: 'text', title: `${site.name} \u2014 for agents`, body: site.agents }
	};
	if (hasCommunity) {
		nodes[sel.community] = {
			kind: 'menu',
			title: `${site.name} \u2014 community gopherspace`,
			items: [
				info(site.community.blurb),
				info(''),
				...site.community.entries.flatMap(communityEntryToItems),
				info(''),
				menu(`\u2190 Back to ${site.name}`, base)
			]
		};
	}
	if (hasActions) {
		nodes[sel.actions] = {
			kind: 'menu',
			title: `${site.name} \u2014 actions`,
			items: [
				info(`Things you can do on ${site.name} in-client (not just read):`),
				info(''),
				...site.actions.flatMap(actionToItems),
				info(''),
				menu(`\u2190 Back to ${site.name}`, base)
			]
		};
	}
	if (hasSections) {
		for (const s of site.sections) {
			nodes[`${base}/${s.key}`] = {
				kind: 'menu',
				title: `${site.name} \u2014 ${s.title}`,
				items: [
					info(s.blurb),
					...s.items.flatMap(sectionItemToItems),
					info(''),
					menu(`\u2190 Back to ${site.name}`, base)
				]
			};
		}
	}
	return nodes;
}

// Built fresh each call (no exported mutable state). The per-site content comes
// from the shared catalogue (ecosystem-sites.js) so the hub and the static
// cards never drift apart.
export function getEcosystemNodes() {
	const sites = getEcosystemSites();
	const root = {
		kind: 'menu',
		title: 'Agent service directory',
		items: [
			info('Agent/MCP services \u2014 terse index for machines (Gopher-over-HTTPS).'),
			info('Lines are <type><label>TAB<selector>. Type 1 = drill in, 0 = read, h = URL.'),
			info('Every site has About / Agents / Actions you can read or run in-client.'),
			info('Also an MCP tool: seneschal_agent_directory on mcp.seneschal.space.'),
			info(''),
			...sites.map((s) => menu(`${s.name} \u2014 ${shortTagline(s.tagline)}`, `${AGENT_BASE}/${s.key}`)),
			menu('MCP registry \u2014 live mirror of the official registry', `${AGENT_BASE}/registry`),
			info(''),
			textItem('about \u2014 what this directory is and why', `${AGENT_BASE}/about`),
			textItem('agents \u2014 how to consume it over HTTPS', `${AGENT_BASE}/agents`),
			link('guide \u2014 read one / publish your own (human-readable)', 'https://seneschal.space/gopher')
		]
	};
	const nodes = {
		[AGENT_ROOT_SELECTOR]: root,
		[`${AGENT_BASE}/about`]: { kind: 'text', title: 'About this directory', body: ABOUT_BODY },
		[`${AGENT_BASE}/agents`]: { kind: 'text', title: 'For agents', body: AGENTS_BODY }
	};
	for (const site of sites) Object.assign(nodes, buildSiteNodes(site));
	return nodes;
}

// ── MCP registry mirror ────────────────────────────────────────────────────

export function truncate(value, max = DESC_MAX) {
	const s = String(value ?? '').replace(/\s+/g, ' ').trim();
	return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}\u2026`;
}

function preferredRemote(server) {
	const remotes = Array.isArray(server?.remotes) ? server.remotes : [];
	const streamable = remotes.find((r) => r?.type === 'streamable-http' && r?.url);
	return (streamable ?? remotes.find((r) => r?.url))?.url ?? null;
}

function isLatestActive(entry) {
	const meta = entry?._meta?.[REGISTRY_OFFICIAL_META];
	// Default to showing it if the registry omits the official meta block.
	if (!meta) return true;
	const active = meta.status === undefined || meta.status === 'active';
	const latest = meta.isLatest === undefined || meta.isLatest === true;
	return active && latest;
}

// Pure transform: registry entries -> gophermap items. Remote servers become
// connectable "h URL:" links; local/stdio servers become info lines (honest:
// they have no endpoint to hand an agent).
export function registryEntriesToItems(entries, { descMax = DESC_MAX } = {}) {
	const items = [];
	for (const entry of entries) {
		if (!isLatestActive(entry)) continue;
		const server = entry?.server ?? {};
		const title = truncate(server.title || server.name || 'unknown', 60);
		const desc = truncate(server.description, descMax);
		const label = desc ? `${title} — ${desc}` : title;
		const remote = preferredRemote(server);
		items.push(remote ? link(label, remote) : info(`${label} (no remote endpoint)`));
	}
	return items;
}

async function fetchRegistryPage(fetchImpl, { limit, cursor, timeoutMs }) {
	const url = new URL(REGISTRY_API);
	url.searchParams.set('limit', String(limit));
	if (cursor) url.searchParams.set('cursor', cursor);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' } });
		if (!res.ok) throw new Error(`registry HTTP ${res.status}`);
		const data = await res.json();
		return {
			servers: Array.isArray(data?.servers) ? data.servers : [],
			nextCursor: data?.metadata?.nextCursor ?? null
		};
	} finally {
		clearTimeout(timer);
	}
}

function buildRegistryNode({ servers, nextCursor, cursor, descMax }) {
	const items = [
		info('MCP servers — live mirror of the official registry (newest first).'),
		info(`Source: ${REGISTRY_HOME} (open data). Terse view for agents.`),
		info('')
	];
	const serverItems = registryEntriesToItems(servers, { descMax });
	if (serverItems.length === 0) {
		items.push(info('(no servers returned)'));
	} else {
		items.push(...serverItems);
	}
	items.push(info(''));
	if (nextCursor) {
		items.push(menu('More servers \u2192', `${AGENT_BASE}/registry?cursor=${encodeURIComponent(nextCursor)}`));
	}
	items.push(link('Full registry (canonical)', REGISTRY_HOME));
	items.push(menu('\u2190 Back to directory root', AGENT_ROOT_SELECTOR));
	return { kind: 'menu', title: cursor ? 'MCP registry (more)' : 'MCP registry', items };
}

// ── Rendering (one node, three encodings) ──────────────────────────────────

function ensureNewline(text) {
	return text.endsWith('\n') ? text : `${text}\n`;
}

export function renderGopher(node) {
	if (node.kind === 'text') return ensureNewline(node.body);
	return buildMenu(node.items, { compact: true });
}

export function renderJson(node) {
	if (node.kind === 'text') return JSON.stringify({ title: node.title, body: node.body });
	return JSON.stringify({
		title: node.title,
		items: node.items.map((item) => ({ type: item.type, label: item.title, selector: item.selector }))
	});
}

function escapeHtml(value) {
	return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function renderHtml(node) {
	const title = escapeHtml(node.title);
	if (node.kind === 'text') {
		return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>\n<body><h1>${title}</h1><pre>${escapeHtml(node.body)}</pre></body></html>\n`;
	}
	const rows = node.items.map((item) => {
		if (item.type === ItemType.INFO) return item.title ? `  <li class="info">${escapeHtml(item.title)}</li>` : '  <li></li>';
		return `  <li><a href="${escapeHtml(linkHref(item))}">${escapeHtml(item.title)}</a></li>`;
	}).join('\n');
	return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>\n<body><h1>${title}</h1>\n<ul>\n${rows}\n</ul></body></html>\n`;
}

function renderNode(node, format) {
	if (format === 'json') return { contentType: MIME.json, body: renderJson(node) };
	if (format === 'html') return { contentType: MIME.html, body: renderHtml(node) };
	const contentType = node.kind === 'text' ? MIME.text : MIME.menu;
	return { contentType, body: renderGopher(node) };
}

function errorResponse(message, { status = 404, format = 'gopher' } = {}) {
	const node = { kind: 'menu', title: 'error', items: [errorItem(message)] };
	const { contentType, body } = renderNode(node, format);
	return { status, contentType, body };
}

// ── Public factory ─────────────────────────────────────────────────────────

export function createGopherDirectory(deps = {}) {
	const {
		fetchImpl = globalThis.fetch,
		now = () => Date.now(),
		log = null,
		registryLimit = DEFAULT_REGISTRY_LIMIT,
		cacheTtlMs = DEFAULT_CACHE_TTL_MS,
		fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS
	} = deps;

	// Registry page cache, keyed by cursor — never exported, lives in closure.
	const cache = new Map();

	async function loadRegistryPage(cursor) {
		const key = cursor || '';
		const hit = cache.get(key);
		if (hit && now() - hit.at < cacheTtlMs) return hit.payload;
		const payload = await fetchRegistryPage(fetchImpl, { limit: registryLimit, cursor, timeoutMs: fetchTimeoutMs });
		cache.set(key, { at: now(), payload });
		return payload;
	}

	async function resolve(selector, { format = 'gopher', cursor = '' } = {}) {
		const normalised = normaliseSelector(selector);
		if (normalised === `${AGENT_BASE}/registry`) {
			try {
				const { servers, nextCursor } = await loadRegistryPage(cursor);
				const node = buildRegistryNode({ servers, nextCursor, cursor, descMax: DESC_MAX });
				return { status: 200, ...renderNode(node, format) };
			} catch (err) {
				if (log?.warn) log.warn({ err: err?.message }, 'gopher registry mirror fetch failed');
				return errorResponse('registry mirror temporarily unavailable; try the canonical registry', { status: 502, format });
			}
		}
		const node = getEcosystemNodes()[normalised];
		if (!node) return errorResponse(`no such selector: ${normalised}`, { status: 404, format });
		return { status: 200, ...renderNode(node, format) };
	}

	return { resolve };
}

// Accept "/.well-known/agent", trailing slashes, and the .gopher root spelling.
export function normaliseSelector(selector) {
	let s = String(selector || '').trim();
	if (s === '' || s === '/' || s === AGENT_BASE || s === `${AGENT_BASE}/`) return AGENT_ROOT_SELECTOR;
	if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
	return s;
}
