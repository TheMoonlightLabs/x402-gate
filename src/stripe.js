/**
 * Owner-ready Stripe Checkout, Metered Billing, and Webhook Signature Verification.
 * Zero dependencies — uses Web Crypto API (Cloudflare Workers + Node.js 22+).
 */

const STRIPE_API_BASE = "https://api.stripe.com/v1";

function toHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Compute Stripe-Signature v1 HMAC-SHA256 for a timestamp + raw body.
 */
export async function computeStripeSignature(rawBody, timestamp, webhookSecret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signedPayload = `${timestamp}.${rawBody}`;
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(signedPayload));
  return toHex(sigBuf);
}

/**
 * Verify a Stripe-Signature header against raw webhook body and signing secret.
 */
export async function verifyStripeWebhookSignature({
  rawBody,
  signatureHeader,
  webhookSecret,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!signatureHeader || !webhookSecret) {
    return { valid: false, reason: "missing_signature_or_secret" };
  }
  const parts = signatureHeader.split(",").map((p) => p.trim());
  let timestamp = null;
  const v1Sigs = [];
  for (const part of parts) {
    const [k, v] = part.split("=");
    if (k === "t") timestamp = Number(v);
    if (k === "v1" && v) v1Sigs.push(v);
  }
  if (!timestamp || Number.isNaN(timestamp) || v1Sigs.length === 0) {
    return { valid: false, reason: "malformed_signature_header" };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { valid: false, reason: "timestamp_outside_tolerance", timestamp };
  }
  const expected = await computeStripeSignature(rawBody, timestamp, webhookSecret);
  const matched = v1Sigs.some((sig) => timingSafeEqualHex(sig, expected));
  if (!matched) {
    return { valid: false, reason: "signature_mismatch" };
  }
  return { valid: true, timestamp };
}

/**
 * Honest runtime diagnostic of Stripe owner-readiness.
 */
export function diagnoseStripeConfig(env = {}) {
  const hasSecretKey = Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_SECRET_KEY.startsWith("sk_"));
  const hasWebhookSecret = Boolean(
    env.STRIPE_WEBHOOK_SECRET && env.STRIPE_WEBHOOK_SECRET.startsWith("whsec_")
  );
  const mode = !hasSecretKey
    ? "unconfigured"
    : env.STRIPE_SECRET_KEY.startsWith("sk_live_")
      ? "live"
      : "test";

  return {
    ready: hasSecretKey && hasWebhookSecret,
    mode,
    hasSecretKey,
    hasWebhookSecret,
    wall: hasSecretKey
      ? null
      : "Stripe requires a human-verified merchant account (KYC + bank payout) to issue STRIPE_SECRET_KEY. Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in Worker secrets to activate fiat Checkout & Metered Billing.",
  };
}

/**
 * Create a Stripe Checkout Session for prepaid API credits or subscription.
 */
export async function createCheckoutSession({
  stripeSecretKey,
  priceId,
  quantity = 1,
  mode = "payment",
  successUrl,
  cancelUrl,
  clientReferenceId,
  fetchImpl = fetch,
}) {
  if (!stripeSecretKey) {
    throw new Error("STRIPE_SECRET_KEY is not configured");
  }
  const form = new URLSearchParams();
  form.set("mode", mode);
  form.set("line_items[0][price]", priceId);
  form.set("line_items[0][quantity]", String(quantity));
  form.set("success_url", successUrl);
  form.set("cancel_url", cancelUrl);
  if (clientReferenceId) {
    form.set("client_reference_id", clientReferenceId);
  }
  const res = await fetchImpl(`${STRIPE_API_BASE}/checkout/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${stripeSecretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/**
 * Report a usage event to Stripe Billing Meters (/v1/billing/meter_events).
 */
export async function reportMeterEvent({
  stripeSecretKey,
  eventName,
  customerId,
  value = 1,
  identifier,
  fetchImpl = fetch,
}) {
  if (!stripeSecretKey) {
    throw new Error("STRIPE_SECRET_KEY is not configured");
  }
  const form = new URLSearchParams();
  form.set("event_name", eventName);
  form.set("payload[stripe_customer_id]", customerId);
  form.set("payload[value]", String(value));
  if (identifier) {
    form.set("identifier", identifier);
  }
  const res = await fetchImpl(`${STRIPE_API_BASE}/billing/meter_events`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${stripeSecretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
