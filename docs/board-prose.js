// Train-of-thought prose renderer for the notice board.
//
// Why this exists: people who don't think in a straight line — ADHD / autistic
// writers especially, but honestly most of us mid-idea — pile up parenthetical
// subclauses. A flat forum post punishes that: the asides bury the point and
// the reader drowns. So instead of fighting the style we render it. Balanced
// parentheses become COLLAPSIBLE, indented, syntax-coloured branches: the
// writer keeps every aside they wanted (context provided, conscience clear),
// while the reader sees a tidy main line and opens only the branches they care
// about. Nesting is capped (default 4) to gently steer a runaway thought back
// to the trunk. Em dashes —like so— and ellipses … get a softer tint so the
// cadence of the writing reads at a glance.
//
// Design notes:
//   - Pure and DOM-free: parse text → tree, render tree → HTML string. The
//     page wires the fold toggles with one delegated click handler.
//   - Presentation only. The STORED body stays plain text — the parentheses
//     ARE the markup — so RSS/JSON feeds, MCP and the REST API are unchanged;
//     this is purely how a browser chooses to lay the text out.
//   - Output is escaped: every piece of author text passes through `escape`
//     before it reaches the HTML, and the only tags we emit are our own.

export const PROSE_MAX_DEPTH = 4;
// A parenthetical shorter than this (and with no nested children) stays inline
// as a subtle tint rather than collapsing — "(x402)" is not a subclause.
export const PROSE_MIN_FOLD_LEN = 28;
// How much of a folded aside to show in its collapsed chip.
export const PROSE_PREVIEW_LEN = 32;

export function escapeHtml(s) {
	return String(s ?? '').replace(/[&<>"']/g, (c) => ({
		'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
	}[c]));
}

// Parse text into a tree of nodes. A node is { parts: [...] } where each part
// is either a literal string or a child node (a parenthetical). Nesting beyond
// `maxDepth` is NOT turned into further branches — the extra brackets render as
// literal characters, which is the gentle "you're too deep, land the thought"
// nudge. Unbalanced input degrades gracefully: a lone "(" opens a branch to
// end-of-text; a lone ")" is literal.
export function parseProse(text, { maxDepth = PROSE_MAX_DEPTH } = {}) {
	const root = { parts: [], fakeOpens: 0 };
	const stack = [root];
	let buf = '';
	let cappedDepth = false;
	const top = () => stack[stack.length - 1];
	const flush = () => { if (buf) { top().parts.push(buf); buf = ''; } };
	const s = String(text ?? '');
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === '(') {
			if (stack.length - 1 < maxDepth) {
				flush();
				const node = { parts: [], fakeOpens: 0 };
				top().parts.push(node);
				stack.push(node);
			} else {
				cappedDepth = true;
				top().fakeOpens++;
				buf += c;
			}
		} else if (c === ')') {
			if (top().fakeOpens > 0) { top().fakeOpens--; buf += c; }
			else if (stack.length > 1) { flush(); stack.pop(); }
			else { buf += c; }
		} else {
			buf += c;
		}
	}
	flush();
	return { root, cappedDepth };
}

function nodePlainText(node) {
	let out = '';
	for (const p of node.parts) out += (typeof p === 'string') ? p : nodePlainText(p);
	return out;
}

// Tint em-dash asides and ellipses on already-escaped text. Ellipses first so
// the dash pass can safely span them; the dash pass emits no further ellipses
// or em dashes to re-match, so no double-wrapping.
function formatInline(escaped) {
	return String(escaped)
		.replace(/(\.\.\.|\u2026)/g, '<span class="ellipsis">\u2026</span>')
		.replace(/\u2014\s*([^\u2014]{1,200}?)\s*\u2014/g, '<span class="dash-aside">\u2014\u2009$1\u2009\u2014</span>');
}

function renderClause(node, depth, escape, expanded) {
	const inner = renderParts(node.parts, depth + 1, escape, expanded);
	const plain = nodePlainText(node);
	const hasChild = node.parts.some((p) => typeof p !== 'string');
	const foldable = hasChild || plain.trim().length >= PROSE_MIN_FOLD_LEN;
	if (!foldable) {
		return `<span class="aside-inline">(${inner})</span>`;
	}
	const oneLine = plain.replace(/\s+/g, ' ').trim();
	const preview = oneLine.length > PROSE_PREVIEW_LEN
		? escape(oneLine.slice(0, PROSE_PREVIEW_LEN).trim()) + '\u2026'
		: escape(oneLine);
	const ariaExpanded = expanded ? 'true' : 'false';
	const hidden = expanded ? '' : ' hidden';
	return `<span class="aside" data-depth="${depth}">`
		+ `<button type="button" class="aside-toggle" aria-expanded="${ariaExpanded}">`
		+ `<span class="aside-preview">(${preview})</span></button>`
		+ `<span class="aside-body" style="--d:${depth}"${hidden}>${inner}</span>`
		+ `</span>`;
}

function renderParts(parts, depth, escape, expanded) {
	let out = '';
	for (const p of parts) {
		out += (typeof p === 'string')
			? formatInline(escape(p))
			: renderClause(p, depth, escape, expanded);
	}
	return out;
}

// Render `text` to a safe HTML string. Returns { html, cappedDepth }.
// Options: maxDepth, escape (defaults to escapeHtml), expanded (start asides
// open — used by the live composer preview so the writer sees the full tree).
export function renderProseHtml(text, { maxDepth = PROSE_MAX_DEPTH, escape = escapeHtml, expanded = false } = {}) {
	const { root, cappedDepth } = parseProse(text, { maxDepth });
	return { html: renderParts(root.parts, 1, escape, expanded), cappedDepth };
}
