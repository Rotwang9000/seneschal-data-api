// Tests for the OpenAPI discovery document. x402 indexers (x402scan)
// require /openapi.json and verify that each payable operation carries
// x-payment-info whose price agrees with the runtime 402 challenge,
// a declared 402 response, and a request schema for POST routes —
// so these tests pin exactly those properties.

import { describe, test, expect, beforeAll } from '@jest/globals';

import { buildOpenApiDocument, priceToAmount, inputsToParameters, responseSchemaFromOutput } from '../src/openapi.js';
import { buildX402Config } from '../src/x402.js';

const ENV = {
	X402_RECIPIENT_ADDRESS: '0x46Ba634261566CF242c853d1f49511f9268ba674',
	X402_NETWORK: 'eip155:8453',
	X402_Q_PRICE: '$0.001',
	X402_FEED_PRICE: '$0.05',
	X402_PRIVATE_WATCH_PRICE: '$0.10'
};

describe('priceToAmount', () => {
	test('strips the dollar prefix', () => {
		expect(priceToAmount('$0.001')).toBe('0.001');
		expect(priceToAmount('$5')).toBe('5');
	});

	test('passes through already-bare amounts and trims whitespace', () => {
		expect(priceToAmount(' 0.02 ')).toBe('0.02');
	});
});

describe('inputsToParameters', () => {
	test('expands required and optional query params', () => {
		const params = inputsToParameters(['builder', 'window?']);
		expect(params).toEqual([
			{ name: 'builder', in: 'query', required: true, schema: { type: 'string' } },
			{ name: 'window', in: 'query', required: false, schema: { type: 'string' } }
		]);
	});

	test('empty / missing inputs → no params', () => {
		expect(inputsToParameters([])).toEqual([]);
		expect(inputsToParameters(undefined)).toEqual([]);
	});
});

describe('responseSchemaFromOutput', () => {
	test('empty / missing schema → untyped object', () => {
		expect(responseSchemaFromOutput(undefined)).toEqual({ type: 'object' });
		expect(responseSchemaFromOutput(null)).toEqual({ type: 'object' });
		expect(responseSchemaFromOutput({})).toEqual({ type: 'object' });
	});

	test('copies only required property definitions plus the exact required array', () => {
		const declared = {
			type: 'object',
			properties: {
				as_of_ms: { type: 'integer' },
				block: { type: 'integer' },
				source: { type: 'string' },
				blob_base_fee_gwei: { type: 'number' },
				base_fee_gwei: { type: 'number' }
			},
			required: ['as_of_ms', 'block', 'source'],
			additionalProperties: true,
			description: 'base-fee fact'
		};
		const schema = responseSchemaFromOutput(declared);
		expect(schema.type).toBe('object');
		expect(Object.keys(schema.properties)).toEqual(['as_of_ms', 'block', 'source']);
		expect(schema.properties.as_of_ms).toEqual({ type: 'integer' });
		expect(schema.properties.block).toEqual({ type: 'integer' });
		expect(schema.properties.source).toEqual({ type: 'string' });
		expect(schema.properties.blob_base_fee_gwei).toBeUndefined();
		expect(schema.properties.base_fee_gwei).toBeUndefined();
		expect(schema.required).toEqual(['as_of_ms', 'block', 'source']);
		expect(schema.required).not.toContain('blob_base_fee_gwei');
		expect(schema.additionalProperties).toBe(true);
		expect(schema.description).toBe('base-fee fact');
	});

	test('property-only schemas keep the former untyped object', () => {
		expect(responseSchemaFromOutput({
			type: 'object',
			properties: {
				as_of_ms: { type: 'integer' },
				block: { type: 'integer' },
				source: { type: 'string' }
			}
		})).toEqual({ type: 'object' });
	});

	test('empty required array keeps the former untyped object', () => {
		expect(responseSchemaFromOutput({
			type: 'object',
			properties: { as_of_ms: { type: 'integer' } },
			required: []
		})).toEqual({ type: 'object' });
	});

	test('string CSV/JSONL schemas without required stay untyped objects', () => {
		expect(responseSchemaFromOutput({
			type: 'string',
			description: 'text/csv or application/jsonl; one row per block.'
		})).toEqual({ type: 'object' });
	});
});

describe('buildOpenApiDocument (paywall enabled)', () => {
	let doc;
	beforeAll(() => {
		const cfg = {
			x402RecipientAddress: ENV.X402_RECIPIENT_ADDRESS,
			x402Network: ENV.X402_NETWORK,
			x402FacilitatorUrl: 'https://x402.org/facilitator'
		};
		const x402Cfg = buildX402Config({ cfg, env: ENV });
		expect(x402Cfg.enabled).toBe(true);
		doc = buildOpenApiDocument({ x402Cfg });
	});

	test('document skeleton: 3.1, server, guidance, contact', () => {
		expect(doc.openapi).toBe('3.1.0');
		expect(doc.servers[0].url).toBe('https://api.seneschal.space');
		expect(doc.info['x-guidance']).toMatch(/view key/i);
		expect(doc.info.contact.url).toMatch(/^https:/);
	});

	test('every paid route appears with x-payment-info and a 402 response', () => {
		const paidOps = [];
		for (const [path, methods] of Object.entries(doc.paths)) {
			for (const [, op] of Object.entries(methods)) {
				if (op['x-payment-info']) paidOps.push({ path, op });
			}
		}
		// 20 paid routes in the combined catalogue (5 watch/topup/historical
		// + 7 privacy facts + 8 DeFi/builder facts & feeds).
		expect(paidOps.length).toBeGreaterThanOrEqual(20);
		for (const { path, op } of paidOps) {
			expect(op.responses['402']).toBeDefined();
			const info = op['x-payment-info'];
			expect(info.protocols).toEqual([{ x402: {} }]);
			expect(info.price.mode).toBe('fixed');
			expect(info.price.currency).toBe('USD');
			expect(Number(info.price.amount)).toBeGreaterThan(0);
			expect(path.startsWith('/v1/')).toBe(true);
		}
	});

	test('price in the doc equals the runtime challenge price (no drift)', () => {
		const watch = doc.paths['/v1/private/watch'].post;
		expect(watch['x-payment-info'].price.amount).toBe('0.10');
		const fact = doc.paths['/v1/q/xmr/height'].get;
		expect(fact['x-payment-info'].price.amount).toBe('0.001');
	});

	test('POST routes carry request schemas with required fields', () => {
		const watchSchema = doc.paths['/v1/private/watch'].post.requestBody.content['application/json'].schema;
		expect(watchSchema.required).toEqual(['chain', 'address', 'viewKey', 'webhookUrl']);
		expect(watchSchema.properties.chain.enum).toEqual(['monero', 'zcash']);

		const topupSchema = doc.paths['/v1/private/topup'].post.requestBody.content['application/json'].schema;
		expect(topupSchema.required).toEqual(['watchId', 'watchToken']);
	});

	test('Penny-Oracle GETs expose their query parameters', () => {
		const bid = doc.paths['/v1/q/builder-bid'].get;
		const names = bid.parameters.map((p) => p.name);
		expect(names).toEqual(expect.arrayContaining(['builder', 'pct', 'window']));
		const required = bid.parameters.filter((p) => p.required).map((p) => p.name);
		expect(required).toEqual(['builder']);
	});

	test('GET /v1/q/base-fee 200 schema property keys are exactly as_of_ms, block, source', () => {
		const content = doc.paths['/v1/q/base-fee'].get.responses['200'].content;
		expect(Object.keys(content)).toEqual(['application/json']);
		const schema = content['application/json'].schema;
		expect(schema.type).toBe('object');
		expect(Object.keys(schema.properties)).toEqual(['as_of_ms', 'block', 'source']);
		expect(schema.properties.as_of_ms).toEqual({ type: 'integer' });
		expect(schema.properties.block).toEqual({ type: 'integer' });
		expect(schema.properties.source).toEqual({ type: 'string' });
		expect(schema.required).toEqual(['as_of_ms', 'block', 'source']);
		expect(schema.properties.blob_base_fee_gwei).toBeUndefined();
		expect(schema.properties.blob_base_fee_wei).toBeUndefined();
		expect(schema.properties.base_fee_gwei).toBeUndefined();
		expect(schema.properties.cache_hit).toBeUndefined();
		expect(schema.required).not.toContain('blob_base_fee_gwei');
		expect(schema.required).not.toContain('base_fee_gwei');
		expect(schema.required).not.toContain('cache_hit');
	});

	test('GET /v1/premium/fee-history.csv 200 keeps former untyped object under application/json', () => {
		const content = doc.paths['/v1/premium/fee-history.csv'].get.responses['200'].content;
		expect(Object.keys(content)).toEqual(['application/json']);
		expect(content['application/json'].schema).toEqual({ type: 'object' });
		expect(content['text/csv']).toBeUndefined();
		expect(content['application/jsonl']).toBeUndefined();
	});

	test('proposer-payment, data-freshness, and opportunities keep former untyped object', () => {
		const former = { type: 'object' };
		const proposer = doc.paths['/v1/q/proposer-payment'].get.responses['200'].content;
		expect(Object.keys(proposer)).toEqual(['application/json']);
		expect(proposer['application/json'].schema).toEqual(former);

		const freshness = doc.paths['/v1/q/data-freshness'].get.responses['200'].content;
		expect(Object.keys(freshness)).toEqual(['application/json']);
		expect(freshness['application/json'].schema).toEqual(former);

		const opportunities = doc.paths['/v1/premium/opportunities'].get.responses['200'].content;
		expect(Object.keys(opportunities)).toEqual(['application/json']);
		expect(opportunities['application/json'].schema).toEqual(former);
	});

	test('no unrelated paid 200 strengthens beyond former untyped object under application/json', () => {
		const former = { type: 'object' };
		for (const [path, methods] of Object.entries(doc.paths)) {
			for (const [method, op] of Object.entries(methods)) {
				if (!op['x-payment-info']) continue;
				if (path === '/v1/q/base-fee' && method === 'get') continue;
				const content = op.responses['200'].content;
				expect(Object.keys(content)).toEqual(['application/json']);
				expect(content['application/json'].schema).toEqual(former);
			}
		}
	});

	test('free starter routes are present without x-payment-info', () => {
		for (const p of ['/v1/q', '/v1/paywall', '/v1/private/info']) {
			expect(doc.paths[p].get).toBeDefined();
			expect(doc.paths[p].get['x-payment-info']).toBeUndefined();
		}
		const derive = doc.paths['/v1/private/derive-viewkey'].post;
		expect(derive['x-payment-info']).toBeUndefined();
		expect(derive.requestBody.content['application/json'].schema.required).toEqual(['chain']);
	});

	test('free premium-feed samples are listed auth-free', () => {
		for (const p of ['/v1/premium/opportunities/sample', '/v1/premium/builder-stats/sample']) {
			const op = doc.paths[p].get;
			expect(op).toBeDefined();
			expect(op.security).toEqual([]);
			expect(op['x-payment-info']).toBeUndefined();
			expect(op.description).toMatch(/before paying|paid/i);
		}
	});
});

describe('buildOpenApiDocument (paywall disabled)', () => {
	test('still produces a valid doc with only the free routes', () => {
		const doc = buildOpenApiDocument({ x402Cfg: { enabled: false } });
		expect(doc.openapi).toBe('3.1.0');
		expect(doc.paths['/v1/q'].get).toBeDefined();
		const paidPaths = Object.values(doc.paths)
			.flatMap((m) => Object.values(m))
			.filter((op) => op['x-payment-info']);
		expect(paidPaths).toEqual([]);
	});
});

describe('buildOpenApiDocument (explicit required only)', () => {
	test('property-only paid route keeps former untyped object and application/json even if mimeType is csv', () => {
		const doc = buildOpenApiDocument({
			x402Cfg: {
				enabled: true,
				routes: {
					'GET /synthetic/props-only': {
						accepts: { description: 'synthetic unpaid-shape route', price: '$0.001' },
						mimeType: 'text/csv',
						discovery: { output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } }
					}
				}
			}
		});
		const content = doc.paths['/synthetic/props-only'].get.responses['200'].content;
		expect(Object.keys(content)).toEqual(['application/json']);
		expect(content['application/json'].schema).toEqual({ type: 'object' });
	});

	test('explicit required schema is projected under application/json without optional properties', () => {
		const doc = buildOpenApiDocument({
			x402Cfg: {
				enabled: true,
				routes: {
					'GET /synthetic/required': {
						accepts: { description: 'synthetic unpaid-shape route', price: '$0.001' },
						mimeType: 'text/csv',
						discovery: {
							output: {
								schema: {
									type: 'object',
									properties: {
										id: { type: 'string' },
										blob_base_fee_gwei: { type: 'number' }
									},
									required: ['id']
								}
							}
						}
					}
				}
			}
		});
		const content = doc.paths['/synthetic/required'].get.responses['200'].content;
		expect(Object.keys(content)).toEqual(['application/json']);
		expect(content['application/json'].schema).toEqual({
			type: 'object',
			properties: { id: { type: 'string' } },
			required: ['id']
		});
	});
});
