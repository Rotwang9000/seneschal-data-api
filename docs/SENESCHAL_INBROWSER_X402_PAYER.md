# Seneschal in-browser x402 phrase payer — plan

> **Status: IMPLEMENTED + LIVE (Jun 2026).** Built with **Option 1** (bundle the
> kit's real payer): `@winbit32/wallet-kit/browser/gopherX402Payer.mjs` is
> esbuild-bundled to a same-origin ESM at `docs/gopher/x402-payer.js` (~0.5 MB),
> `import()`-ed on demand by `renderPay` in `gopher-browse.html`. x402-only;
> shielded ZEC keeps the winbit32 deeplink. Verified three ways:
> (1) `verify-gopher-payer.mjs` — address + EIP-3009 signature byte-for-byte
> equal to viem; (2) live `probePrice` against `api.seneschal.space` paid routes;
> (3) in-browser under live CSP (dynamic import + probe ran in the real page).
> Regenerate: `npm run build:gopher-payer` in `packages/wallet-kit` (WINBIT32),
> then commit the updated `docs/gopher/x402-payer.js`.
>
> **Status (original): PLANNED.** Surface: the static web Gopher browser
> (`services/data-api/docs/gopher-browse.html`, served at
> `seneschal.space/gopher/browse.html`). Decision taken: when a payment is
> needed, the phrase is entered **in the page, signed locally, and NEVER
> transmitted** — only the resulting payment goes over TLS. Non-custodial; it
> matches the ethos that the dormant custodial relay
> (`payments-gateway/src/x402-relay.js`) deliberately avoids.

## One line

Let someone pay an x402 endpoint (USDC on Base) straight from the Gopher
browser by pasting a seed phrase: the page derives the key, signs the EIP-3009
authorisation locally, and settles. The phrase stays in the tab; Seneschal
holds nothing.

## Scope (what's feasible in a static page)

| Rail | In-browser phrase pay? | Why |
|------|------------------------|-----|
| **x402 (USDC on Base)** | **Yes** | An x402 "exact" EVM payment is just an EIP-3009 `TransferWithAuthorization` — one EIP-712 digest signed with secp256k1. Tiny, audited primitives do this in-page. |
| **Shielded ZEC (NFPT buys)** | **No (keep winbit32 deeplink)** | Needs the full Orchard proving stack (multi-MB WASM + params + proving time). Impractical and risky to bundle into a static page; winbit32's vault already has it (with human co-sign). The Pay panel keeps the winbit32 deeplink as the primary route for `zbuy:` actions. |

So this plan is **x402-only**. `renderPay` already leads with the custody
warning + winbit32 vault button; this adds an *optional, clearly-warned*
"Pay here with a phrase" path **for the x402 rail only**.

## Reuse, don't reinvent

The signer-agnostic payer already exists in `@winbit32/wallet-kit`
(`packages/wallet-kit/src/x402/x402Payer.ts`) and is used by winbit32:

- `probeX402(...)` — **pure** (needs only `fetch`): probe the 402, read
  price/asset/payTo, enforce the cap *before* any signing.
- `createVaultAccount({ address, hashTypedData, signDigest })` — a
  viem-compatible account; `signDigest('0x'+32) -> {r,s,recovery}` is the seam.
- `createVaultX402Payer({ account, deps:{ makeFetchWithPayment } })` —
  probe → cap → settle, returns `{ ok, txHash, paidAtomic, response }`.

The Gopher browser supplies the two host-specific pieces a **phrase** signer
needs (in winbit32 these come from the vault):

- `signDigest(digest)` = `secp256k1.sign(digestBytes, privKeyFromPhrase)` →
  `{ r, s, recovery }` (the kit's `defaultSerializeSignature` packs r‖s‖v).
- `account.address` = EVM address derived from the phrase.

## The one load-bearing decision: how to get a *correct* payer into a static page

`browse.html` today is dependency-free vanilla ES modules (`gopher-client.js`,
`gophermap.js`, same-origin). Two ways to add paying:

**Option 1 — bundle the kit's real payer (recommended).**
esbuild-bundle `@winbit32/wallet-kit`'s x402 payer + `@x402/evm`/`@x402/fetch`
(the exact wire format winbit32 itself uses) + `@scure/bip39` + `@scure/bip32`
+ `@noble/curves` + `@noble/hashes` into ONE same-origin ESM
(`gopher/x402-payer.js`). CSP stays `script-src 'self'`. Pros: the X-PAYMENT
wire format is **identical** to the audited winbit32 path (no money-losing
drift); maximal reuse. Cons: adds an esbuild build step to the static deploy;
~a few hundred KB of JS (loaded only when the user opens a pay panel, via
dynamic-ish `<script type=module>` injection or a separate entry).

**Option 2 — hand-roll a minimal payer.**
Implement the EIP-3009 EIP-712 digest + the x402 "exact" X-PAYMENT header by
hand on top of noble/scure only (PLAN.md in WINBIT32 gives the exact EIP-712
fields). Pros: lean, tiny supply chain, no build step. Cons: re-implements the
x402 wire format → **risk of drift vs the facilitator** = failed or lost
payments; duplicates kit logic (against the reuse rule).

> Recommendation: **Option 1.** For a path that signs a seed phrase and moves
> real USDC, correctness-by-reuse beats byte count. The build step is a small
> esbuild call added to `deploy-data-api.sh` (step 5, next to copying the libs).

## Flow (x402, phrase)

```
1. User opens a PAY (x402) action → renderPay shows price (probeX402, no keys).
2. User clicks "Pay here with a phrase" (behind the existing custody warning).
3. Page collects the phrase in a password field (autocomplete off, no logging).
4. Derive: phrase → seed (bip39) → m/44'/60'/0'/0/0 (bip32) → privkey → address.
5. probe + CAP (maxAmountUsd) → confirm the exact price to the user.
6. settle: createVaultX402Payer({ account: createVaultAccount({ address,
   hashTypedData, signDigest:secp256k1 }) , deps:{makeFetchWithPayment} }).pay()
7. Zero the phrase/seed/key from memory; show tx hash + the paid response.
```

## Security checklist (non-negotiable for a seed-phrase-in-page path)

- Phrase entered in a `type=password`, `autocomplete=off`, `spellcheck=false`
  field; **never** put in the URL, storage, logs, or any network request.
- Derive, sign, then **zero** the seed/key buffers; keep them only for the one
  pay call. No persistence, no "remember".
- Loud, unmissable warning (already present) + winbit32 vault offered first.
- HTTPS-only target (kit enforces), asset/network allow-list (Base USDC),
  per-call cap, always probe + show price before signing.
- CSP unchanged (`script-src 'self'`) under Option 1 — the bundle is same-origin.
- Tests: bundle imports + signs a known vector to a known address (unit), and
  a stub-x402-server settle test mirroring the kit's own suite.

## Files this touches

- `services/data-api/docs/gopher-browse.html` — phrase sub-panel in `renderPay`
  (x402 only), dynamic load of the payer bundle, memory hygiene.
- `services/data-api/docs/gopher/x402-payer.js` *(new, generated)* — esbuild
  bundle of the kit payer + crypto primitives.
- `scripts/deploy-data-api.sh` — build the bundle, ship it next to browse.html,
  smoke-test it loads (HTTP 200).
- (no kit change needed — it's already signer-agnostic.)
