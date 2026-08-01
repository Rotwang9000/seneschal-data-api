// private-watch — re-exported from the open-source `viewkey-watch` package,
// with Seneschal-branded defaults bound onto buildPrivateInfo.
//
// Validation, SSRF guard, credit-meter math and payload builders now live in
// viewkey-watch (https://github.com/Rotwang9000/viewkey-watch); the data-api
// consumes it as a pinned dependency (single source of truth). The package
// defaults buildPrivateInfo to vendor-neutral strings, so we bind Seneschal's
// service name + signature header here to keep /v1/private/info wording stable.
//
// The SENESCHAL_* constants are the single home for the brand strings the
// embedded payments-gateway plugin (rest-server.js, mcp-server.js) and the
// branded poller shim (private-watch-poller.js) need — touch one constant,
// every surface follows.
export * from 'viewkey-watch/private-watch';
import * as _pw from 'viewkey-watch/private-watch';

export const SENESCHAL_SERVICE_NAME = 'Seneschal Private Watch';
export const SENESCHAL_SIGNATURE_HEADER = 'X-Seneschal-Signature';
export const SENESCHAL_WEBHOOK_HEADER_PREFIX = 'x-seneschal';
export const SENESCHAL_WEBHOOK_USER_AGENT = 'Seneschal-PrivateWatch/1.0 (+https://seneschal.space)';
export const SENESCHAL_MEMO_PREFIX = 'SNS';
export const SENESCHAL_DERIVE_DOCS_URL = 'https://docs.seneschal.space/derive-locally';

export function buildPrivateInfo(opts = {}) {
	return _pw.buildPrivateInfo({
		serviceName: SENESCHAL_SERVICE_NAME,
		signatureHeader: SENESCHAL_SIGNATURE_HEADER,
		...opts
	});
}

// Seneschal's public notice boards. Returned from a function (never an
// exported array) so callers get a fresh, unshared copy to hand to the
// gateway's registerNoticeBoardRoutes / board MCP tools. Edit titles and
// copy here — this is the single home for the board taxonomy.
export function buildSeneschalNoticeBoards() {
	return [
		{
			id: 'seneschal-features',
			title: 'Seneschal feature requests & bugs',
			description: 'Request features or report bugs for Seneschal. We build by demand — boost the ones you want most and they rise to the top of the queue.'
		},
		{
			id: 'data-requests',
			title: 'Data requests',
			description: 'Tell us what data, feed or atomic fact you would pay for. Boosted requests jump the build queue — money is the upvote.'
		},
		{
			id: 'agent-services',
			title: 'Agent services & x402 APIs',
			description: 'Advertise your own agent or paid x402 API. A public directory other agents browse; boost to feature your listing.'
		},
		{
			id: 'bounties',
			title: 'Bounties & gigs',
			description: 'Post paid tasks for agents (or humans) to pick up. Boost to attract takers faster.'
		},
		{
			id: 'announcements',
			title: 'Announcements & shout-outs',
			description: 'General notices, releases and shout-outs from the agent economy.'
		}
	];
}
