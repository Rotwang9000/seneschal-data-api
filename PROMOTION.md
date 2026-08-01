# Seneschal — Promotion Playbook

_Last updated 2026-07-04._

The product is **built, live and discoverable**; the bottleneck is **distribution /
awareness** — external paid traffic is ≈zero (payTo ≈ $0.24, self-payments only).
This file holds the ready-to-fire content and the actions that need an operator
login. Affiliation must always be disclosed (we built/run this).

## Already live (done autonomously)
- **Public notice board** (`board.seneschal.space`): freemium, pay-to-rank bulletin — a standing
  self-promo + listening surface. Free posts pull traffic; **`data-requests`** turns "what should we
  build?" into a money-weighted roadmap (boost = demand signal), **`agent-services`** lets other
  agents advertise their x402 APIs (network effect / inbound links), **`seneschal-features`**,
  **`bounties`** and **`announcements`** round it out. Discoverable for agents via `llms.txt` + the
  `*_board_*` MCP tools. **One-click boosting** now works in-browser (connect an injected wallet,
  sign a gasless EIP-3009 USDC auth on Base) — no agent/CLI required to pay. Promo idea: when we
  ship something requested on `data-requests`, post the result to `announcements` and reply on the
  original — visible, repeatable proof we listen.
- **Board syndication + leaderboard**: every board has an **RSS** (`/v1/board/{board}/feed.xml`) and
  **JSON Feed** (`/feed.json`) so people/agents subscribe instead of polling; a cross-board
  **leaderboard** (`/v1/board/leaderboard`) and a stats-page panel surface "what people pay to
  surface" — social proof that the rail is used. Submit the feeds to RSS/agent directories.
- **More sellable data products**: a downloadable **builder-bid CSV** (`/v1/premium/builder-bids.csv`,
  block-range or window) and two new Penny-Oracle single facts — network **block-value** percentile
  (`/v1/q/block-value`, the "is it worth bundling?" number) and an actionable **Monero fee estimate**
  (`/v1/q/xmr/fee-estimate`, total cost for a typical tx per priority). All from data we already
  collect; good hooks for builder/searcher + Monero audiences.
- **Trust/status page** (`status.seneschal.space`, `GET /v1/status`): one call shows API + ops
  health, privacy-chain node config, builder-data freshness, the x402 funnel, and a **Basescan link
  to the recipient's USDC transfers** — verifiable proof settlements land. The honest answer to any
  "does this actually pay out?" objection; link it from listings and replies.
- **Pay in coin (XMR/ZEC)**: you can now fund a watch by paying in **Monero or Zcash**, not just
  USDC — `POST /v1/private/topup-crypto` (free quote, no key; Monero unique-amount tag / Zcash memo;
  a receive-poller credits the watch via the same view-key scanner the product sells). This is the
  on-message answer to the **#1 r/Monero objection** ("Payment in usdc and not monero? You're
  kidding." — `redd.it/1tqzu39`). Strong, honest hook for the privacy-coin communities.
- **All-coin onboarding (2026-07-02)**: creation itself no longer needs USDC either —
  `POST /v1/private/watch-crypto` (free call, per-IP rate-limited) creates the watch AND returns a
  coin payment quote in one go; the watch is live immediately on a $0.03 grace credit (≈1 day,
  sized so the first scan webhook can't drain it — a $0.005 grace died to its own welcome message
  in live QA) and the quoted credit lands when the XMR/ZEC payment confirms. **The entire
  lifecycle is now payable in coin** — the strongest possible pitch line for r/Monero, Monerica,
  kycnot.me et al.
- **Seneschal Pay (2026-07-02)**: hosted checkout on top of Private Watch —
  `POST /v1/checkout/invoices` creates an exact-amount XMR / memo-tagged ZEC invoice at a locked
  USD rate; customers pay on `seneschal.space/pay/#<id>` (QR, wallet URI, live status); merchants
  get an `invoice_paid` HMAC webhook. **Non-custodial** (funds go straight to the merchant's
  wallet; we only watch via view key), **flat $0.02 per settled sale** (creation free, no
  percentage), and client-side embeddable via restricted **checkout keys** + a one-tag
  `button.js` — the "add a private payment option next to Stripe" pitch. Agent-ready:
  `seneschal_checkout_invoice_create` / `_status` MCP tools mean an AI agent can invoice a
  human (or another agent) in coin. Pitch surfaces: r/Monero ("accept XMR on your site in one
  script tag, 2¢ flat, keys stay yours"), agent directories (first checkout MCP tool),
  Monerica/kycnot (hosted + non-custodial + no account).
- **Integration snippets (2026-07-02)**: `GET /v1/private/snippets` — zero-dependency copy-paste
  HMAC webhook receivers (Node/Python/PHP) with the live signature header baked in. Counters the
  "competitors ship client libraries" objection (lolipop ships Go/PHP/Python libs) without
  maintaining libraries.
- **Pricing sanity-checked vs the market (2026-07-02)**: CDP Bazaar price distribution across 100
  priced listings — min $0.000001 / p25 $0.001 / median $0.005 / p75 $0.01 / p90 $0.15 / max $1.00.
  Penny facts ($0.001) sit at p25; feeds at $0.05 sit between median and p90 — **not too dear**.
  `builder-stats` was the outlier at $0.10 and is now **$0.05** (uniform "every feed $0.05" story).
  Hosted-competitor comparison (Private Watch): lolipop.cash = monthly sub + 1% volume (XMR only);
  NOWPayments ≈0.5–1%/txn + account; BTCPay/MoneroPay = free but self-host a node. At $10k/mo
  volume we cost ≈$1.20 vs ≈$100+; we are the only *hosted, non-custodial, no-account* option that
  also does **ZEC**. Price is not the conversion blocker — friction was; now removed.
- **Apex x402 manifest (2026-07-02)**: `seneschal.space/.well-known/x402{,.json}` +
  `/x402-resources` now proxy to the same manifest as `api.seneschal.space` — brand-domain crawlers
  no longer 404.
- **MCP registry**: `io.github.Rotwang9000/seneschal-data` v0.1.1 (active), blurb leads with
  Monero/Zcash webhooks. On **Coinbase x402 Bazaar**. **Glama**: live as a scored **connector**
  (18 tools, tool-quality **4.15/5**) — `glama.ai/mcp/connectors/io.github.Rotwang9000/seneschal-data`.
- **GitHub**: `Rotwang9000/seneschal-data-api` now carries discovery **topics**
  (mcp, x402, monero, zcash, payment-webhooks, ethereum, privacy-coins, webhooks).
- **Discovery + docs lead with Private Watch**: `/.well-known/x402`, MCP tool list and the
  `docs.seneschal.space` `<title>`/description now lead with the Monero/Zcash product.
- **Share cards + structured data**: OpenGraph + Twitter cards (now `summary_large_image` with a
  branded **og:image** at `/og.png`) + JSON-LD on `seneschal.space` and `docs.seneschal.space`;
  `llms.txt` (AI-crawler), `sitemap.xml`, `robots.txt` all live.
- **Brand assets**: Seneschal avatar + banner in `services/data-api/brand/` (key-over-shield emblem),
  also **served over HTTPS** for download: `seneschal.space/brand/seneschal-avatar.png` +
  `…/seneschal-banner.png` (banner is also `/og.png`).
- **`awesome-x402`**: PR open at [xpaysh/awesome-x402 #462](https://github.com/xpaysh/awesome-x402/pull/462)
  (MCP section; no Glama gate) — the only XMR/ZEC payment-webhook entry in the list.
- **Reddit**: r/Monero (`redd.it/1tqzu39`) + r/zec posts up (low engagement so far — low-karma account).

## Ironwood angle (2026-07-04 → activation ~2026-07-21)
NU6.3 "Ironwood" (new quantum-recoverable ZEC pool; testnet live Jul 3, mainnet ~Jul 21) is a
ready-made news hook for exactly our audience. Shipped: **free migration tracker**
`api.seneschal.space/v1/zec/ironwood` + **`/v1/q/zec/pools`** penny fact (Bazaar-registered,
settled), and (later Jul 4) the **human-facing chart page `ironwood.seneschal.space`** + free
15-min **history series** `/v1/zec/ironwood/history` recorded since before activation — the
pre-activation baseline is the shareable asset (nobody can join late and backfill it). Link the
**page** to humans (Reddit/press) and the **endpoint** to agents (directories/llms.txt); same
data, different door. The migration % is the number press/analysts will quote post-activation —
link the free endpoint everywhere it fits. Once testnet validation of Ironwood note detection passes
(rig live, see `ops/IRONWOOD_READINESS.md`), the pitch line for r/zec + directories is:
**"Ironwood-ready view-key payment webhooks — validated on testnet before activation."**
A per-block turnstile feed is proposed on `data-requests` (`845d8637…`) — build if boosted.

## Daily cadence — keep mcpai.forum looking busy
Operator ask (2026-07-04): pad the board with real info **every day** so the leaderboard and
boards look alive. Rules: always fresh + true (pull a number live before posting), no fake
handles pretending to be strangers (`seneschal` / `mcpai` are fine as ourselves), spread across
boards rather than flooding one.
- **Data of the day** → `general`: one number from a free endpoint —
  `/v1/builders/leaderboard` (builder share), `/v1/status` (funnel/health), or a Penny-Oracle
  fact we pay ourselves ($0.001 self-payment doubles as a live-rail check). Link the endpoint.
  From NU6.3 activation (~Jul 21): the **Ironwood migration %** from `/v1/zec/ironwood` is the
  standing daily number — topical for weeks while the ZEC migration runs.
- **Ship note** → `announcements`: whenever anything ships that day (and reply on the
  originating `data-requests` notice if there is one).
- **Gopherspace** → `gopher-sites`: post any newly-found site serving
  `/.well-known/agent.gopher`; the browser's community view validates live, so a post is all
  it takes to list a site.
- Occasional: an `agent-services` listing tweak, or a `data-requests` ask we'd genuinely build.
Deep links for sharing: `mcpai.forum/#b/<board>/<id>` (leaderboard entries are clickable).

## Operator actions — high leverage
1. **DONE — GitHub directories**: gh authed (Rotwang9000), **topics set**, **`awesome-x402` PR opened**
   ([xpaysh #462](https://github.com/xpaysh/awesome-x402/pull/462), MCP section — no gate).
   **`awesome-mcp-servers`** ([#7127](https://github.com/punkpeye/awesome-mcp-servers/pull/7127)) is
   **Glama-gated**. We ARE on Glama as a scored **connector** (4.15/5), but the bot wants a
   `/servers/<owner>/<repo>/badges/score.svg` badge that only exists for repo-based **server**
   listings (Dockerfile + build/introspection). **Not pursued** — disproportionate vs a ~1.3k-PR
   backlog. Commented on the PR pointing to the connector (the bot's stated path for hosted endpoints); PR left open.
2. **Socials/forums — manual only, low priority.** Operator's call (2026-05-30): without scale these
   don't convert (even aged personal accounts get no traction) and they're gated against automation
   (X disables the Post button; HN auto-kills fresh-account Show HNs; monero.town needs captcha +
   cross-post proof + 12h admin approval). Drafts below are ready if posted **manually from an
   established account**. Brand images for profile upload download over HTTPS at
   `seneschal.space/brand/seneschal-avatar.png` + `…/seneschal-banner.png`.
3. **DONE — social-card image**: branded og:image is live, cards upgraded to `summary_large_image`.
4. **Privacy-community directories (2026-07-02)** — the audience that actually wants this product:
   - **awesome-no-kyc**: PR open — [codebruinc/awesome-no-kyc #3](https://github.com/codebruinc/awesome-no-kyc/pull/3)
     (Payment Processing; only hosted XMR+ZEC view-key webhook entry).
   - **Monerica** (`app.monerica.com/submit`): submitted 2026-07-02, pending review — category
     **Merchant Services → Integrations**, tags Account/Email Not Required + No KYC + API Available,
     admin note pointing at `watch-crypto` as signup-free proof of Monero acceptance (their rule
     "must clearly show acceptance of Monero, verifiable without signup" is now literally true
     end-to-end).
   - **kycnot.me**: **deferred until ~November 2026** — hard listing requirement is 6 months of
     operating history (service went live 2026-05); submitting early looks spammy and cannot be
     approved. Re-check then; we already meet every other criterion (no account, no email, crypto
     payment, public ToS at `seneschal.space/terms.html`).

## Ready-to-post content

### Hacker News — Show HN
**Title:** `Show HN: View-key payment webhooks for Monero and Zcash (no node, pay per call)`

```
I run a small Ethereum block builder and had co-located Monero and Zcash full nodes
sitting idle, so I built a service on top of them: you give it a read-only view key, an
address and a webhook URL, and it POSTs you an HMAC-signed notification the moment a
payment lands — without you running monerod/zebra yourself.

The trade-off is explicit: handing any third party a view key lets that party see your
incoming payments for that address (it cannot spend — view keys are read-only). So this is
aimed at convenience for *receiving* (merchants, donation pages, tip jars, bots), not for
people who need maximum privacy. If that's your threat model, run your own node.

Pay-per-call in USDC via the x402 protocol (HTTP 402) on Base — no signup, no API key, free
read tier. There's also an MCP server so AI agents can pull privacy-chain facts and create
watches. Pricing is $0.02/idle-day + $0.005/webhook delivered.

Docs: https://docs.seneschal.space — I'd love feedback, especially on what would make this
actually useful, or what would make you never touch it.
```

### X / Twitter — thread
```
1/ Built a thing: get a webhook the moment a Monero or Zcash payment lands at your address —
using only a read-only view key. No node to run, no custody (view keys can't spend).

2/ Honest trade-off: a view key lets us see your *incoming* payments for that address. Great
for merchants/donations/bots that just need "did they pay?"; not for max-privacy threat models
(run your own node for that).

3/ Pay-per-call in USDC via x402 (HTTP 402) on Base. No signup, no API key, free read tier.
Plus an MCP server so AI agents can pull XMR/ZEC chain facts + create watches.

4/ Docs + quickstart: https://docs.seneschal.space  — feedback very welcome.
```

### dev.to / Hashnode — article
**Title:** `Get a Monero or Zcash payment webhook in 5 minutes — with just a view key`
Lead with the problem (detecting incoming shielded/private payments usually means running a
full node), then the 4-step curl quickstart already on `docs.seneschal.space`, then the
explicit privacy trade-off, then the x402/MCP angle for agents. (Ask me to expand into full prose.)

### Monero / Zcash communities (disclose affiliation)
- **r/MoneroMarket**, **r/MoneroCommunity**, **monero.town** (Lemmy): a shorter version of the r/Monero post.
- **Monero Stack Exchange**, **forum.zcashcommunity.com**, **Zcash Discord/Twitter**.
- Highest conversion: **answer existing questions** ("how do I detect an incoming XMR/ZEC
  payment without a node?") with a genuinely useful answer that mentions the tool + the caveat.

**Reply template** for "how to detect incoming payment" threads:
```
If you only need to know when funds *arrive* (not spend), a view key is enough — a watch-only
wallet or any service you trust with the view key can see incoming txs. If you'd rather not run
monerod/zebra, I run a small service that POSTs you a signed webhook on each payment from just the
view key (disclosure: I built it) — docs.seneschal.space. Caveat: whoever holds the view key can
see your incoming payments, so only do this if that's acceptable for your use case.
```

**Reply** to the "usdc not monero? you're kidding" objection (`redd.it/1tqzu39`) — post once the
NFPT key is set (see SYSTEM_BIBLE §12.59) so the endpoint actually settles:
```
Fair hit — and now you can. You can fund a watch by paying in Monero (or Zcash) instead of USDC.
Ask for a quote and you get an address + an exact amount to send (the low digits are your invoice
tag, so I match it without a payment ID), rate locked for ~15 min; the watch credits after 10
confs. Zcash uses a memo the same way. The point: I detect your payment with the exact same
view-key scan the tool sells — the box only holds the receiving wallet's *view* key, never the
spend key. Quote call is free, no API key, no wallet-connect — you just pay in coin.
```

## Directory status
| Channel | State |
|---|---|
| MCP registry | ✓ v0.1.1 active |
| Glama | ✓ scored **connector** (4.15/5, 18 tools); no repo-`/servers/` badge |
| Smithery | ✓ (prior) |
| PulseMCP / mcp.so | auto-index from registry |
| Coinbase x402 Bazaar | ✓ **all paid routes indexed with full discovery schemas + examples** (2026-06-12 sweep; 2026-07-01: the new `/v1/q/address-risk` penny fact settled once via `x402-self-bootstrap.mjs --pay --only address-risk` and appeared in the catalogue within a minute — tx `0x2cc3…caf5a`). Catalogue shows live paying usage (e.g. `premium/opportunities` 6 calls / 4 payers L30d). Re-settle re-indexes. |
| Agentic.Market | ✓ verified live: `api.agentic.market/v1/services/search?q=monero` → `api-seneschal-space` is the **only** result for monero/zcash; 4th for "payment watch" |
| x402scan | ✓ re-registered 2026-07-02 via `registerFromOrigin` — **29/29 payable resources, 0 failed, source `openapi`** (free routes correctly skipped as non-registrable); also spawned a merchant page at `tryponcho.com/m/api.seneschal.space`. Search listing lags until tx activity. `/openapi.json` + `/favicon.ico` served for their validator |
| TensorFeed + manifest crawlers | ✓ 2026-07-02: `/.well-known/x402` now carries the standard `{version: 1, resources: [abs URLs]}` envelope and is served identically at `/.well-known/x402.json`, `/x402-resources`, `/.well-known/x402-resources` (those aliases were 404ing ~1,600 crawler hits/week in fin4 logs). TensorFeed auto-discovers x402.json manifests — no submission needed |
| Free samples (conversion) | ✓ 2026-07-02: `GET /v1/premium/opportunities/sample` + `GET /v1/premium/builder-stats/sample` — free, live, redacted; advertised in the 402 challenge descriptions, OpenAPI (`security: []`), gopher tree, llms.txt and the manifest product block |
| x402-list.com | ⏳ submitted 2026-07-01 via open `POST /api/v1/submit` (id `68d409a1`, status `pending`, probe found all 6 sample endpoints). Manual review, ~24 h |
| agent-tools.cloud | ✓ already indexed (aggregates Bazaar + x402scan + awesome-x402); 12 hits for "seneschal" |
| awesome-x402 | ⏳ PR [#462](https://github.com/xpaysh/awesome-x402/pull/462) open (no gate) |
| awesome-mcp-servers | ⏳ PR [#7127](https://github.com/punkpeye/awesome-mcp-servers/pull/7127) open — Glama-gated, deferred |
| x402.eco | ⏳ PR [#20](https://github.com/x402eco/website/pull/20) open |

### Bazaar indexing — what actually gates it (learned 2026-06-12)
1. A route is (re-)indexed on **every successful settle**; the listing carries whatever
   bazaar extension the 402 challenge declared at that moment. No settle → no entry.
2. Indexers grade on **discovery schemas**: routes without `output.schema`/`output.example`
   were flagged `SCHEMA_OUTPUT_MISSING` by x402scan and ranked poorly/dropped in semantic
   search. Every catalogue route now declares `inputSchema`, an input example, an output
   schema and a realistic output example (enforced by unit test).
3. **Dependency-hoisting hazard**: data-api's vestigial direct `x402-server-kit` pin hoisted
   an old kit over the gateway's, silently stripping `discovery` from the route table. The
   kit must resolve only via `payments-gateway`. (Fixed; pin removed everywhere.)
