import test from "node:test";
import assert from "node:assert/strict";

import {
  usdcToAtomic,
  encodeBase64Json,
  decodeBase64Json,
  buildPaymentRequired,
  create402Response,
  parsePaymentHeader,
} from "../src/x402.js";
import {
  computeStripeSignature,
  verifyStripeWebhookSignature,
  diagnoseStripeConfig,
} from "../src/stripe.js";
import { issueReceipt, verifyReceipt } from "../src/receipts.js";
import { createPaymentGateway } from "../src/gateway.js";

test("usdcToAtomic converts USD amounts to 6-decimal USDC atomic units", () => {
  assert.equal(usdcToAtomic("0.001"), "1000");
  assert.equal(usdcToAtomic(0.05), "50000");
  assert.equal(usdcToAtomic("1.25"), "1250000");
  assert.throws(() => usdcToAtomic("-1"));
});

test("x402 buildPaymentRequired & create402Response emit valid v2 PAYMENT-REQUIRED header", async () => {
  const pr = buildPaymentRequired({
    resourceUrl: "https://api.example.com/v1/audit",
    description: "Lockfile audit",
    payTo: "0x1111111111111111111111111111111111111111",
    priceUsd: "0.005",
    network: "eip155:84532",
  });
  assert.equal(pr.x402Version, 2);
  assert.equal(pr.accepts[0].amount, "5000");

  const res = create402Response(pr);
  assert.equal(res.status, 402);
  const header = res.headers.get("PAYMENT-REQUIRED");
  assert.ok(header);
  const decoded = decodeBase64Json(header);
  assert.equal(decoded.accepts[0].payTo, "0x1111111111111111111111111111111111111111");
});

test("parsePaymentHeader supports both v2 PAYMENT-SIGNATURE and v1 X-PAYMENT", () => {
  const payload = { x402Version: 2, scheme: "exact", payload: { signature: "0xabc" } };
  const encoded = encodeBase64Json(payload);

  const reqV2 = new Request("https://api.example.com/v1/demo", {
    headers: { "PAYMENT-SIGNATURE": encoded },
  });
  const parsedV2 = parsePaymentHeader(reqV2);
  assert.equal(parsedV2.version, 2);
  assert.equal(parsedV2.payload.payload.signature, "0xabc");

  const reqV1 = new Request("https://api.example.com/v1/demo", {
    headers: { "X-PAYMENT": encoded },
  });
  const parsedV1 = parsePaymentHeader(reqV1);
  assert.equal(parsedV1.version, 1);
});

test("Stripe HMAC-SHA256 webhook verification accepts valid and rejects tampered/expired", async () => {
  const secret = "whsec_test_1234567890";
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });
  const now = 1700000000;
  const sig = await computeStripeSignature(body, now, secret);

  const ok = await verifyStripeWebhookSignature({
    rawBody: body,
    signatureHeader: `t=${now},v1=${sig}`,
    webhookSecret: secret,
    nowSeconds: now + 10,
  });
  assert.equal(ok.valid, true);

  const tampered = await verifyStripeWebhookSignature({
    rawBody: body + " ",
    signatureHeader: `t=${now},v1=${sig}`,
    webhookSecret: secret,
    nowSeconds: now + 10,
  });
  assert.equal(tampered.valid, false);
  assert.equal(tampered.reason, "signature_mismatch");

  const expired = await verifyStripeWebhookSignature({
    rawBody: body,
    signatureHeader: `t=${now},v1=${sig}`,
    webhookSecret: secret,
    nowSeconds: now + 600,
  });
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, "timestamp_outside_tolerance");
});

test("diagnoseStripeConfig honestly reports unconfigured KYC wall vs configured mode", () => {
  const unconfigured = diagnoseStripeConfig({});
  assert.equal(unconfigured.ready, false);
  assert.match(unconfigured.wall, /KYC/);

  const testReady = diagnoseStripeConfig({
    STRIPE_SECRET_KEY: "sk_test_123",
    STRIPE_WEBHOOK_SECRET: "whsec_123",
  });
  assert.equal(testReady.ready, true);
  assert.equal(testReady.mode, "test");
});

test("signed receipts issue, verify, and enforce route scope & expiry", async () => {
  const secret = "super-secret-key";
  const now = 1700000000;
  const token = await issueReceipt({
    secret,
    subject: "0xpayer",
    rail: "x402",
    txRef: "0xtxhash",
    routes: ["GET /v1/demo/quote"],
    ttlSeconds: 60,
    nowSeconds: now,
  });

  const valid = await verifyReceipt({
    token,
    secret,
    routeKey: "GET /v1/demo/quote",
    nowSeconds: now + 30,
  });
  assert.equal(valid.valid, true);

  const wrongRoute = await verifyReceipt({
    token,
    secret,
    routeKey: "POST /v1/other",
    nowSeconds: now + 30,
  });
  assert.equal(wrongRoute.valid, false);
  assert.equal(wrongRoute.reason, "route_not_authorized");

  const expired = await verifyReceipt({
    token,
    secret,
    routeKey: "GET /v1/demo/quote",
    nowSeconds: now + 120,
  });
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, "expired");
});

test("gateway E2E: returns 402 without payment, unlocks with verified x402 payment, and accepts issued receipt", async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method });
    if (url.endsWith("/verify")) {
      return new Response(JSON.stringify({ isValid: true, payer: "0xBuyer123" }), { status: 200 });
    }
    if (url.endsWith("/settle")) {
      return new Response(
        JSON.stringify({ success: true, transaction: "0xSettleTx999", network: "eip155:84532" }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  };

  const gw = createPaymentGateway({
    serviceName: "test-gw",
    payTo: "0x2222222222222222222222222222222222222222",
    receiptSecret: "gw-secret",
    fetchImpl: mockFetch,
    routes: {
      "GET /v1/paid": {
        priceUsd: "0.002",
        description: "Test paid route",
        handler: async (_req, { payment }) =>
          new Response(JSON.stringify({ ok: true, rail: payment.rail }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      },
    },
  });

  // 1. Unpaid request -> 402
  const r1 = await gw.fetch(new Request("https://gw.test/v1/paid"));
  assert.equal(r1.status, 402);
  assert.ok(r1.headers.get("PAYMENT-REQUIRED"));

  // 2. Paid request with PAYMENT-SIGNATURE -> 200 + PAYMENT-RESPONSE + X-Payment-Receipt
  const paymentHeader = encodeBase64Json({ x402Version: 2, scheme: "exact", payload: { sig: "0x1" } });
  const r2 = await gw.fetch(
    new Request("https://gw.test/v1/paid", {
      headers: { "PAYMENT-SIGNATURE": paymentHeader },
    })
  );
  assert.equal(r2.status, 200);
  assert.equal(calls.length, 2);
  const receipt = r2.headers.get("X-Payment-Receipt");
  assert.ok(receipt && receipt.startsWith("x402rcpt."));
  assert.ok(r2.headers.get("PAYMENT-RESPONSE"));

  // 3. Subsequent request with issued Bearer receipt -> 200 without re-calling facilitator
  const r3 = await gw.fetch(
    new Request("https://gw.test/v1/paid", {
      headers: { Authorization: `Bearer ${receipt}` },
    })
  );
  assert.equal(r3.status, 200);
  assert.equal(calls.length, 2);
});
