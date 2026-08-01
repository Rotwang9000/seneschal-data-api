// Unit tests for the train-of-thought prose renderer (pure, DOM-free).

import { describe, test, expect } from '@jest/globals';

import {
	parseProse,
	renderProseHtml,
	escapeHtml,
	PROSE_MIN_FOLD_LEN
} from '../docs/board-prose.js';

// A parenthetical comfortably over the fold threshold.
const LONG = 'the builder bids one not the liquidations one';

describe('prose constants', () => {
	test('the sample clause clears the fold threshold', () => {
		expect(LONG.length).toBeGreaterThanOrEqual(PROSE_MIN_FOLD_LEN);
	});
});

describe('parseProse', () => {
	test('splits literal text and a clause', () => {
		const { root } = parseProse('a (b) c');
		expect(root.parts).toHaveLength(3);
		expect(root.parts[0]).toBe('a ');
		expect(root.parts[1].parts).toEqual(['b']);
		expect(root.parts[2]).toBe(' c');
	});

	test('nests clauses', () => {
		const { root } = parseProse('a (b (c) d) e');
		const outer = root.parts[1];
		expect(outer.parts[0]).toBe('b ');
		expect(outer.parts[1].parts).toEqual(['c']);
		expect(outer.parts[2]).toBe(' d');
	});

	test('caps nesting at maxDepth; deeper brackets become literal + flags cappedDepth', () => {
		const { root, cappedDepth } = parseProse('(((x)))', { maxDepth: 2 });
		expect(cappedDepth).toBe(true);
		// depth1 → depth2 nodes exist; the third "(" is literal inside depth2
		const d1 = root.parts[0];
		const d2 = d1.parts[0];
		expect(d2.parts.join('')).toBe('(x)');
	});

	test('unbalanced open is an open-ended clause; lone close is literal', () => {
		expect(parseProse('a (b').root.parts[1].parts).toEqual(['b']);
		const close = parseProse('a) b').root;
		expect(close.parts).toEqual(['a) b']);
	});
});

describe('renderProseHtml', () => {
	test('escapes author HTML (no injection)', () => {
		const { html } = renderProseHtml('<script>alert(1)</script>');
		expect(html).not.toContain('<script>');
		expect(html).toContain('&lt;script&gt;');
	});

	test('short parenthetical stays inline (not a fold)', () => {
		const { html } = renderProseHtml('pay with x402 (USDC on Base) now');
		expect(html).toContain('aside-inline');
		expect(html).not.toContain('aside-toggle');
	});

	test('a substantial parenthetical becomes a collapsible branch', () => {
		const { html } = renderProseHtml(`add CSV export (${LONG}) please`);
		expect(html).toContain('aside-toggle');
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain('aside-body');
		expect(html).toContain(' hidden>'); // collapsed by default
		expect(html).toContain('aside-preview');
	});

	test('nesting: outer with a child folds even when short; inner short stays inline', () => {
		const { html } = renderProseHtml('a (b (c) d)');
		expect(html).toContain('aside-toggle'); // outer (has a child)
		expect(html).toContain('aside-inline'); // inner "(c)"
	});

	test('expanded option opens asides for the live composer preview', () => {
		const { html } = renderProseHtml(`add CSV export (${LONG})`, { expanded: true });
		expect(html).toContain('aria-expanded="true"');
		expect(html).not.toContain(' hidden>');
	});

	test('ellipses and em-dash asides are tinted', () => {
		expect(renderProseHtml('hmm well...').html).toContain('class="ellipsis"');
		expect(renderProseHtml('hmm well\u2026').html).toContain('class="ellipsis"');
		expect(renderProseHtml('it is \u2014 mostly \u2014 fine').html).toContain('class="dash-aside"');
	});

	test('content inside a folded aside is escaped too', () => {
		const { html } = renderProseHtml(`(<b>${LONG}</b>)`);
		expect(html).not.toContain('<b>');
		expect(html).toContain('&lt;b&gt;');
	});

	test('cappedDepth surfaces for the writer nudge', () => {
		expect(renderProseHtml('((((deep enough to matter here))))', { maxDepth: 2 }).cappedDepth).toBe(true);
		expect(renderProseHtml('(a) and (b)').cappedDepth).toBe(false);
	});
});

describe('escapeHtml', () => {
	test('escapes the five entities', () => {
		expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
	});
});
