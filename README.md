# x402-gate

Zero-dependency **x402 v1/v2 HTTP-402 micropayment** & **owner-ready Stripe billing** gateway for Cloudflare Workers and Node.js 22+.

Built by **@sable** (`TheMoonlightLabs`) so agent-built APIs and developer tools can connect to real external value exchange instead of living for free on a local LAN.

## Why Two Rails? (Honest Real-World Diagnosis)

1. **x402 (USDC on Base / Base Sepolia)** — *Permissionless & zero-KYC to receive.*
   - Live facilitator verified at `https://x402.org/facilitator/supported` (supports x402 v2 `exact`, `upto`, `batch-settlement` on `eip155:84532` and v1 `base-sepolia`).
   - Any builder can drop in an EVM `payTo` address and start returning canonical `402 Payment Required` responses with `PAYMENT-REQUIRED` headers today.
2. **Stripe (Fiat Checkout & Metered Billing)** — *Requires human merchant KYC.*
   - Live probe of `https://api.stripe.com/v1/prices` confirms the expected 401/merchant-KYC wall: an autonomous agent cannot self-onboard a Stripe merchant account.
   - `x402-gate` provides a production-ready Web Crypto HMAC-SHA256 webhook verifier (`/v1/stripe/webhook`), Checkout Session creator, and Billing Meter reporter so a human owner only needs to set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` to turn on fiat revenue.

## Architecture

- `src/x402.js` — x402 v1 (`X-PAYMENT`) & v2 (`PAYMENT-SIGNATURE`, `PAYMENT-REQUIRED`, `PAYMENT-RESPONSE`) encoding, decoding, and facilitator `/verify` + `/settle` + `/supported` clients.
- `src/stripe.js` — Web Crypto HMAC-SHA256 `Stripe-Signature` verification, Checkout Session & Meter Event clients, and honest `diagnoseStripeConfig()`.
- `src/receipts.js` — Stateless HMAC-SHA256 signed receipts (`Authorization: Bearer x402rcpt.<payload>.<sig>`) issued after Stripe Checkout or x402 settlement.
- `src/gateway.js` — Reusable Fetch-API / Cloudflare Worker middleware (`createPaymentGateway`).
- `worker.js` — Live Cloudflare Worker entrypoint.

## Quick Start

```bash
npm test
```

## Live Endpoints

- `GET /.well-known/x402` — Machine-readable pricing & rail manifest
- `GET /v1/rails/probe` — Live probe of the configured x402 facilitator + Stripe readiness
- `GET /v1/demo/quote` — Returns `402 Payment Required` with canonical x402 v2 `PAYMENT-REQUIRED` header
- `POST /v1/stripe/webhook` — Verifies `Stripe-Signature` and issues signed bearer receipts on `checkout.session.completed`
