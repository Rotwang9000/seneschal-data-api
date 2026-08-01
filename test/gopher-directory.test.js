// Unit tests for the Gopher-over-HTTPS agent directory: static ecosystem
// nodes, the open MCP-registry mirror transform (with an injected fetch so we
// never hit the network), caching, format negotiation and error handling.

import { describe, test, expect } from '@jest/globals';
import {
	createGopherDirectory,
	getEcosystemNodes,
	registryEntriesToItems,
	normaliseSelector,
	truncate,
	renderGopher,
	renderJson,
	renderHtml,
	AGENT_ROOT_SELECTOR,
	AGENT_BASE
} from '../src/gopher-directory.js';
import { ItemType, parseMenu } from 'payments-gateway/gophermap';
import { parseGopherMenu, PAY_SCHEME, isGopherUrl } from 'payments-gateway/gopher-client';
import {
	getEcosystemSites, getEcosystemSite, ActionKind, PayRail, actionHref, isInClientAction
} from '../src/ecosystem-sites.js';

function officialMeta({ status = 'active', isLatest = true } = {}) {
	return { 'io.modelcontextprotocol.registry/official': { status, isLatest } };
}

const REGISTRY_PAYLOAD = {
	servers: [
		{
			server: {
				name: 'alpha/mcp', title: 'Alpha',
				description: 'x'.repeat(200),
				remotes: [{ type: 'streamable-http', url: 'https://alpha.example/mcp' }]
			},
			_meta: officialMeta()
		},
		{
			server: { name: 'beta/mcp', title: 'Beta', description: 'beta server', remotes: [] },
			_meta: officialMeta()
		},
		{
			server: { name: 'gamma/mcp', title: 'Gamma (old)', description: 'old', remotes: [{ url: 'https://g.example' }] },
			_meta: officialMeta({ isLatest: false })
		}
	],
	metadata: { nextCursor: 'CURSOR2' }
};

function mockFetch(payload, { calls } = {}) {
	return async (url) => {
		if (calls) calls.push(String(url));
		return { ok: true, status: 200, json: async () => payload };
	};
}

describe('static ecosystem nodes', () => {
	test('root advertises every section and they all resolve', () => {
		const nodes = getEcosystemNodes();
		const root = nodes[AGENT_ROOT_SELECTOR];
		expect(root).toBeDefined();
		for (const item of root.items) {
			if (item.type === ItemType.MENU || item.type === ItemType.TEXT) {
				const sel = item.selector;
				// The registry section is dynamic, not a static node.
				if (sel === `${AGENT_BASE}/registry`) continue;
				expect(nodes[sel]).toBeDefined();
			}
		}
		expect(nodes[`${AGENT_BASE}/winbit32`].title).toBe('winbit32');
	});

	test('every catalogue site exposes About/Agents that resolve; Actions only when present', () => {
		const nodes = getEcosystemNodes();
		for (const site of getEcosystemSites()) {
			const base = `${AGENT_BASE}/${site.key}`;
			const overview = nodes[base];
			expect(overview).toBeDefined();
			expect(overview.kind).toBe('menu');
			// About and Agents are always present as text leaves (type 0 = read);
			// so the client renders prose as prose.
			const sectionByType = (type) => overview.items
				.filter((i) => i.type === type)
				.map((i) => i.selector);
			expect(sectionByType(ItemType.TEXT)).toContain(`${base}/about`);
			expect(sectionByType(ItemType.TEXT)).toContain(`${base}/agents`);
			expect(nodes[`${base}/about`].kind).toBe('text');
			expect(nodes[`${base}/about`].body.length).toBeGreaterThan(0);
			expect(nodes[`${base}/agents`].kind).toBe('text');
			expect(nodes[`${base}/agents`].body.length).toBeGreaterThan(0);
			// Actions is a menu drill-in (type 1) — advertised AND resolvable iff
			// the site has in-client actions; otherwise neither the line nor the
			// node exists (no bare Actions that leads nowhere).
			const advertisesActions = sectionByType(ItemType.MENU).includes(`${base}/actions`);
			if (site.actions.length > 0) {
				expect(advertisesActions).toBe(true);
				expect(nodes[`${base}/actions`].kind).toBe('menu');
			} else {
				expect(advertisesActions).toBe(false);
				expect(nodes[`${base}/actions`]).toBeUndefined();
			}
		}
	});

	test('a site with no in-client actions (zecbus) drills to a 404, not an empty card', async () => {
		const zb = getEcosystemSite('zecbus');
		expect(zb.actions).toHaveLength(0);
		const dir = createGopherDirectory({ fetchImpl: mockFetch(REGISTRY_PAYLOAD) });
		const res = await dir.resolve(`${AGENT_BASE}/zecbus/actions`);
		expect(res.status).toBe(404);
	});

	test('overview links section carries every catalogue link as a follow URL', () => {
		const nodes = getEcosystemNodes();
		const wb = getEcosystemSite('winbit32');
		const overview = nodes[`${AGENT_BASE}/winbit32`];
		const followable = overview.items.filter((i) => i.type === ItemType.LINK).map((i) => i.selector);
		for (const lnk of wb.links) {
			expect(followable).toContain(`URL:${lnk.url}`);
		}
	});

	test('Actions nodes carry the site\u2019s actions and a back link', () => {
		const nodes = getEcosystemNodes();
		const wb = nodes[`${AGENT_BASE}/winbit32/actions`];
		const followable = wb.items.filter((i) => i.type === ItemType.LINK);
		expect(followable.length).toBeGreaterThanOrEqual(getEcosystemSite('winbit32').actions.length - 1);
		expect(wb.items.some((i) => i.type === ItemType.MENU && i.selector === `${AGENT_BASE}/winbit32`)).toBe(true);
	});

	test('root lists every catalogue site as a drill-in menu', () => {
		const nodes = getEcosystemNodes();
		const rootSelectors = nodes[AGENT_ROOT_SELECTOR].items
			.filter((i) => i.type === ItemType.MENU)
			.map((i) => i.selector);
		for (const site of getEcosystemSites()) {
			expect(rootSelectors).toContain(`${AGENT_BASE}/${site.key}`);
		}
	});

	test('McPai carries the community gopherspace: advertised, resolvable, well-formed', () => {
		const nodes = getEcosystemNodes();
		const site = getEcosystemSite('mcpai');
		expect(site).not.toBeNull();
		expect(site.host).toBe('mcpai.forum');
		// The community directory holds third-party sites (tetches.com), which
		// deliberately do NOT appear in Seneschal's own service tree.
		expect(Array.isArray(site.community.entries)).toBe(true);
		expect(site.community.entries.length).toBeGreaterThanOrEqual(1);
		for (const entry of site.community.entries) {
			expect(entry.label.length).toBeGreaterThan(0);
			expect(entry.url).toMatch(/^https:\/\//);
		}
		expect(site.community.entries.some((e) => e.url.includes('tetches.com'))).toBe(true);

		const base = `${AGENT_BASE}/mcpai`;
		const overviewMenus = nodes[base].items
			.filter((i) => i.type === ItemType.MENU)
			.map((i) => i.selector);
		expect(overviewMenus).toContain(`${base}/community`);
		const node = nodes[`${base}/community`];
		expect(node.kind).toBe('menu');
		// Every entry becomes a followable link, plus a Back menu line.
		const links = node.items.filter((i) => i.type === ItemType.LINK).map((i) => i.selector);
		for (const entry of site.community.entries) {
			expect(links).toContain(`URL:${entry.url}`);
		}
		expect(node.items.some((i) => i.type === ItemType.MENU && i.selector === base)).toBe(true);
	});

	test('sites without a community directory neither advertise nor resolve one', () => {
		const nodes = getEcosystemNodes();
		for (const site of getEcosystemSites()) {
			if (site.key === 'mcpai') continue;
			expect(site.community).toBeUndefined();
			expect(nodes[`${AGENT_BASE}/${site.key}/community`]).toBeUndefined();
		}
	});

	test('tetches.com stays out of Seneschal\u2019s own tree (community lives on McPai)', () => {
		const nodes = getEcosystemNodes();
		const seneschalNodes = Object.entries(nodes)
			.filter(([sel]) => sel === AGENT_ROOT_SELECTOR || sel.startsWith(`${AGENT_BASE}/seneschal`));
		for (const [, node] of seneschalNodes) {
			const body = node.kind === 'text' ? node.body : renderGopher(node);
			expect(body).not.toMatch(/tetches\.com/);
		}
	});

	test('PAY actions render with their pay scheme and round-trip to kind:"pay"', () => {
		// End-to-end contract: a PAY action in the catalogue must reach the wire as
		// an h-link wrapped in its rail's pay scheme, and the SHARED client parser
		// must promote it back to kind:'pay' with the right rail + endpoint — so a
		// pay-aware UI (vault on winbit32, phrase box on Seneschal) can route it.
		const node = getEcosystemNodes()[`${AGENT_BASE}/winbit32/actions`];
		const pays = parseGopherMenu(renderGopher(node)).filter((i) => i.kind === 'pay');
		// winbit32 Actions has an x402 endpoint pay and a shielded NFPT buy.
		expect(pays.length).toBeGreaterThanOrEqual(2);

		const shielded = pays.find((p) => p.pay.rail === 'shielded');
		expect(shielded).toBeDefined();
		expect(shielded.pay.endpoint).toBe('https://secresea.com/privacy-punks');
		expect(shielded.icon).toBe('\u{1F4B3}'); // 💳

		const x402 = pays.find((p) => p.pay.rail === 'x402');
		expect(x402).toBeDefined();
		expect(x402.pay.endpoint).toMatch(/^https:\/\//);
	});
});

describe('Seneschal hub service sections', () => {
	const base = `${AGENT_BASE}/seneschal`;

	test('the hub advertises a Services group and every service section resolves', () => {
		const nodes = getEcosystemNodes();
		const site = getEcosystemSite('seneschal');
		expect(Array.isArray(site.sections)).toBe(true);
		expect(site.sections.length).toBeGreaterThanOrEqual(8);

		const overviewMenus = nodes[base].items
			.filter((i) => i.type === ItemType.MENU)
			.map((i) => i.selector);

		for (const s of site.sections) {
			const sel = `${base}/${s.key}`;
			// Advertised on the overview…
			expect(overviewMenus).toContain(sel);
			// …and the node exists, is a non-trivial menu with a Back link.
			const node = nodes[sel];
			expect(node).toBeDefined();
			expect(node.kind).toBe('menu');
			expect(node.items.length).toBeGreaterThan(2);
			expect(node.items.some((i) => i.type === ItemType.MENU && i.selector === base)).toBe(true);
		}
	});

	test('only the hub carries sections; satellites stay flat About/Agents/Actions', () => {
		for (const site of getEcosystemSites()) {
			if (site.key === 'seneschal') continue;
			expect(site.sections === undefined || site.sections.length === 0).toBe(true);
		}
	});

	test('service sections cover every advertised family + the MCP surface', () => {
		const keys = getEcosystemSite('seneschal').sections.map((s) => s.key);
		for (const k of ['private-watch', 'checkout', 'oracle', 'shovels', 'builder', 'data', 'paymaster', 'board', 'ironwood', 'mcp']) {
			expect(keys).toContain(k);
		}
	});

	test('ironwood section carries the tracker page, both free endpoints and the penny fact', () => {
		const node = getEcosystemNodes()[`${base}/ironwood`];
		const rendered = renderGopher(node);
		expect(rendered).toContain('https://ironwood.seneschal.space');
		expect(rendered).toContain('/v1/zec/ironwood');
		expect(rendered).toContain('/v1/zec/ironwood/history');
		expect(rendered).toContain('x402:https://api.seneschal.space/v1/q/zec/pools');
	});

	test('payable service endpoints round-trip to kind:"pay" on the x402 rail', () => {
		const node = getEcosystemNodes()[`${base}/oracle`];
		const pays = parseGopherMenu(renderGopher(node)).filter((i) => i.kind === 'pay');
		expect(pays.length).toBeGreaterThanOrEqual(3);
		for (const p of pays) {
			expect(p.pay.rail).toBe('x402');
			expect(p.pay.endpoint).toMatch(/^https:\/\/api\.seneschal\.space\//);
			expect(p.icon).toBe('\u{1F4B3}'); // 💳
		}
	});

	test('MCP-tool lines render as info; the registry drill is a same-host menu', () => {
		const nodes = getEcosystemNodes();
		const mcpNode = nodes[`${base}/mcp`];
		expect(mcpNode.items.some((i) => i.type === ItemType.MENU && i.selector === `${AGENT_BASE}/registry`)).toBe(true);
		const pw = parseGopherMenu(renderGopher(nodes[`${base}/private-watch`]));
		expect(pw.some((i) => i.kind === 'info' && /MCP:/.test(i.label))).toBe(true);
	});
});

describe('ecosystem-sites catalogue', () => {
	test('each site is well-formed and built fresh (no shared mutable state)', () => {
		const a = getEcosystemSites();
		const b = getEcosystemSites();
		expect(a).not.toBe(b);
		expect(a[0]).not.toBe(b[0]);
		const kinds = new Set(Object.values(ActionKind));
		for (const site of a) {
			expect(site.key).toMatch(/^[a-z0-9]+$/);
			expect(site.name.length).toBeGreaterThan(0);
			expect(site.tagline.length).toBeGreaterThan(0);
			expect(site.about.length).toBeGreaterThan(0);
			expect(site.agents.length).toBeGreaterThan(0);
			// Actions may be empty (a site with nothing doable in-client yet); Links
			// is the external section and must never be empty.
			expect(Array.isArray(site.actions)).toBe(true);
			expect(Array.isArray(site.links)).toBe(true);
			expect(site.links.length).toBeGreaterThan(0);
			for (const lnk of site.links) {
				expect(lnk.label.length).toBeGreaterThan(0);
				expect(lnk.url).toMatch(/^https?:\/\//);
			}
			const rails = new Set(Object.values(PayRail));
			for (const action of site.actions) {
				expect(kinds.has(action.kind)).toBe(true);
				expect(action.label.length).toBeGreaterThan(0);
				if (action.kind !== ActionKind.MCP) expect(action.target).toMatch(/^https?:\/\//);
				// Every PAY action must declare a known rail so actionHref can pick
				// the right wire scheme (no silent fall-back to x402 in real data).
				if (action.kind === ActionKind.PAY) expect(rails.has(action.rail)).toBe(true);
				// Actions are IN-CLIENT only: a payment or a drill into a gopher card.
				// A plain web link must never appear here — it belongs under Links.
				expect(isInClientAction(action)).toBe(true);
				if (action.kind === ActionKind.LINK) expect(isGopherUrl(action.target)).toBe(true);
			}
		}
	});

	test('actionHref wraps PAY targets in the rail scheme and leaves others plain', () => {
		expect(actionHref({ kind: ActionKind.LINK, target: 'https://x.example/a' }))
			.toBe('https://x.example/a');
		expect(actionHref({ kind: ActionKind.PAY, rail: PayRail.X402, target: 'https://api/x' }))
			.toBe(`${PAY_SCHEME.x402}:https://api/x`);
		expect(actionHref({ kind: ActionKind.PAY, rail: PayRail.SHIELDED, target: 'https://s/p' }))
			.toBe(`${PAY_SCHEME.shielded}:https://s/p`);
	});

	test('getEcosystemSite finds by key and returns null otherwise', () => {
		expect(getEcosystemSite('secresea').name).toBe('secresea');
		expect(getEcosystemSite('nope')).toBeNull();
	});
});

describe('normaliseSelector', () => {
	test('maps root spellings and trims trailing slashes', () => {
		expect(normaliseSelector('')).toBe(AGENT_ROOT_SELECTOR);
		expect(normaliseSelector('/')).toBe(AGENT_ROOT_SELECTOR);
		expect(normaliseSelector(AGENT_BASE)).toBe(AGENT_ROOT_SELECTOR);
		expect(normaliseSelector(`${AGENT_BASE}/`)).toBe(AGENT_ROOT_SELECTOR);
		expect(normaliseSelector(`${AGENT_BASE}/seneschal/`)).toBe(`${AGENT_BASE}/seneschal`);
	});
});

describe('truncate', () => {
	test('passes short strings, collapses whitespace, ellipsises long ones', () => {
		expect(truncate('hi there')).toBe('hi there');
		expect(truncate('a\n  b\t c')).toBe('a b c');
		const long = truncate('y'.repeat(200), 20);
		expect(long.length).toBe(20);
		expect(long.endsWith('\u2026')).toBe(true);
	});
});

describe('registryEntriesToItems', () => {
	test('remote -> link, no-remote -> info, filters non-latest', () => {
		const items = registryEntriesToItems(REGISTRY_PAYLOAD.servers, { descMax: 40 });
		expect(items).toHaveLength(2); // gamma is isLatest:false -> dropped
		expect(items[0].type).toBe(ItemType.LINK);
		expect(items[0].selector).toBe('URL:https://alpha.example/mcp');
		expect(items[0].title.length).toBeLessThanOrEqual(60 + 3 + 40); // title + ' — ' + desc
		expect(items[1].type).toBe(ItemType.INFO);
		expect(items[1].title).toMatch(/no remote endpoint/);
	});
});

describe('renderers', () => {
	test('json round-trips and html carries titles; gopher parses', () => {
		const node = getEcosystemNodes()[AGENT_ROOT_SELECTOR];
		expect(JSON.parse(renderJson(node)).title).toBe('Agent service directory');
		expect(renderHtml(node)).toMatch(/winbit32/);
		const parsed = parseMenu(renderGopher(node));
		expect(parsed.some((i) => i.type === ItemType.MENU && i.selector === `${AGENT_BASE}/registry`)).toBe(true);
	});
});

describe('createGopherDirectory.resolve', () => {
	test('root menu, default gopher content-type', async () => {
		const dir = createGopherDirectory({ fetchImpl: mockFetch(REGISTRY_PAYLOAD) });
		const res = await dir.resolve(AGENT_ROOT_SELECTOR);
		expect(res.status).toBe(200);
		expect(res.contentType).toMatch(/application\/gopher/);
		expect(res.body).toMatch(/1Seneschal[^\t]*\t/);
	});

	test('format negotiation: json + html', async () => {
		const dir = createGopherDirectory({ fetchImpl: mockFetch(REGISTRY_PAYLOAD) });
		const j = await dir.resolve(`${AGENT_BASE}/seneschal`, { format: 'json' });
		expect(j.contentType).toMatch(/application\/json/);
		expect(JSON.parse(j.body).title).toBe('Seneschal');
		const h = await dir.resolve(`${AGENT_BASE}/seneschal`, { format: 'html' });
		expect(h.contentType).toMatch(/text\/html/);
		expect(h.body).toMatch(/Seneschal/);
	});

	test('registry mirror: links, pagination line, caches by cursor', async () => {
		const calls = [];
		const dir = createGopherDirectory({ fetchImpl: mockFetch(REGISTRY_PAYLOAD, { calls }), now: () => 1000 });
		const a = await dir.resolve(`${AGENT_BASE}/registry`);
		expect(a.status).toBe(200);
		expect(a.body).toMatch(/hAlpha/);
		expect(a.body).toMatch(/More servers/);
		expect(a.body).toMatch(/CURSOR2/);
		// Second call within TTL must be served from cache (no extra fetch).
		await dir.resolve(`${AGENT_BASE}/registry`);
		expect(calls).toHaveLength(1);
	});

	test('registry cursor passes through to the API', async () => {
		const calls = [];
		const dir = createGopherDirectory({ fetchImpl: mockFetch(REGISTRY_PAYLOAD, { calls }) });
		await dir.resolve(`${AGENT_BASE}/registry`, { cursor: 'PAGE7' });
		expect(calls[0]).toMatch(/cursor=PAGE7/);
	});

	test('registry failure -> 502 error menu, not a throw', async () => {
		const dir = createGopherDirectory({ fetchImpl: async () => { throw new Error('boom'); }, log: { warn() {} } });
		const res = await dir.resolve(`${AGENT_BASE}/registry`);
		expect(res.status).toBe(502);
		expect(res.body).toMatch(/unavailable/);
	});

	test('unknown selector -> 404', async () => {
		const dir = createGopherDirectory({ fetchImpl: mockFetch(REGISTRY_PAYLOAD) });
		const res = await dir.resolve(`${AGENT_BASE}/nope`);
		expect(res.status).toBe(404);
		expect(res.body).toMatch(/no such selector/);
	});
});
