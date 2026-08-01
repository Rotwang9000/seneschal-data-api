/* Seneschal Pay button — accept Monero/Zcash on any page with one script tag.
 *
 *   <script src="https://seneschal.space/pay/button.js" async
 *     data-checkout-key="ck_…"            (mint at POST /v1/checkout/keys — restricted, safe client-side)
 *     data-amount-usd="5.00"              (or data-amount-cents="500")
 *     data-description="Coffee"           (shown on the pay page)
 *     data-order-id="order-123"           (optional; echoed in your webhooks)
 *     data-success-url="https://you/ty"   (optional; buyer lands here after payment)
 *     data-label="Pay with Monero"        (optional button text)
 *     data-theme="dark"                   (optional pay-page theme)
 *   ></script>
 *
 * The key can ONLY create invoices paying YOUR wallet (and can be
 * amount-capped and revoked), so there is nothing here worth stealing.
 * Funds go buyer -> your wallet directly; Seneschal never holds them.
 *
 * Programmatic use (bots, SPAs, agents):
 *   const inv = await SeneschalPay.createInvoice({ checkoutKey, amountUsdCents: 500, description: 'Coffee' });
 *   // -> { invoiceId, payUrl, uri, payTo, amount, memo, … }
 */
(function () {
	'use strict';
	var API_BASE = 'https://api.seneschal.space';

	function createInvoice(opts) {
		var body = {
			checkoutKey: opts.checkoutKey,
			amountUsdCents: opts.amountUsdCents
		};
		if (opts.orderId) body.orderId = opts.orderId;
		if (opts.description) body.description = opts.description;
		if (opts.successUrl) body.successUrl = opts.successUrl;
		if (opts.ttlMinutes) body.ttlMinutes = opts.ttlMinutes;
		return fetch(API_BASE + '/v1/checkout/invoices', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		}).then(function (r) {
			return r.json().then(function (j) {
				if (!r.ok) throw new Error((j && j.error && j.error.message) || ('HTTP ' + r.status));
				return j;
			});
		});
	}

	// Export the programmatic API once, even with several buttons on the page.
	if (!window.SeneschalPay) {
		window.SeneschalPay = { createInvoice: createInvoice, apiBase: API_BASE };
	}

	var script = document.currentScript;
	if (!script) return; // loaded without a script tag (bundled) — programmatic use only
	var ds = script.dataset;
	if (!ds.checkoutKey) return; // no key -> nothing to render

	var cents = ds.amountCents ? parseInt(ds.amountCents, 10) : Math.round(parseFloat(ds.amountUsd || '0') * 100);
	if (!cents || cents <= 0) return;

	var btn = document.createElement('button');
	btn.type = 'button';
	btn.textContent = ds.label || 'Pay privately (XMR/ZEC)';
	btn.setAttribute('style', [
		'display:inline-flex', 'align-items:center', 'gap:.45em',
		'background:#1f7a3c', 'color:#fff', 'border:none', 'border-radius:8px',
		'padding:.6em 1.1em', 'font:600 15px/1.2 system-ui,sans-serif', 'cursor:pointer'
	].join(';'));
	var dot = document.createElement('span');
	dot.setAttribute('style', 'width:.55em;height:.55em;border-radius:50%;background:#edc67f;display:inline-block');
	btn.prepend(dot);

	btn.addEventListener('click', function () {
		btn.disabled = true;
		var was = btn.textContent;
		btn.textContent = 'Creating invoice…';
		// Open synchronously so popup blockers allow it, then steer it.
		var tab = window.open('about:blank', '_blank');
		createInvoice({
			checkoutKey: ds.checkoutKey,
			amountUsdCents: cents,
			orderId: ds.orderId,
			description: ds.description,
			successUrl: ds.successUrl
		}).then(function (inv) {
			var url = inv.payUrl || (API_BASE + '/v1/checkout/invoices/' + inv.invoiceId);
			if (ds.theme === 'dark' || ds.theme === 'light') {
				url = url.replace('/pay/#', '/pay/?theme=' + ds.theme + '#');
			}
			if (tab) tab.location.href = url;
			else location.href = url;
		}).catch(function (err) {
			if (tab) tab.close();
			console.error('SeneschalPay:', err);
			btn.textContent = 'Payment unavailable — retry';
			setTimeout(function () { btn.textContent = was; }, 3000);
		}).finally(function () {
			btn.disabled = false;
			if (btn.textContent === 'Creating invoice…') btn.textContent = was;
		});
	});

	script.parentNode.insertBefore(btn, script);
})();
