/**
 * Stateless HMAC-SHA256 signed API receipts for prepaid Stripe credits or x402 settlements.
 * Format: `x402rcpt.<base64url(payload)>.<base64url(hmac)>`
 */

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const binary = atob(norm + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function importHmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/**
 * Issue a signed receipt token granting access to specific route(s) until exp.
 */
export async function issueReceipt({
  secret,
  subject,
  rail = "x402",
  txRef,
  routes = ["*"],
  ttlSeconds = 3600,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!secret) throw new Error("Receipt signing secret is required");
  const payload = {
    sub: subject,
    rail,
    tx: txRef,
    routes,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sig));
  return `x402rcpt.${payloadB64}.${sigB64}`;
}

/**
 * Verify a signed receipt token and check expiry + route scope.
 */
export async function verifyReceipt({
  token,
  secret,
  routeKey = null,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!token || !secret || !token.startsWith("x402rcpt.")) {
    return { valid: false, reason: "malformed_receipt" };
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return { valid: false, reason: "malformed_receipt" };
  }
  const [, payloadB64, sigB64] = parts;
  let sigBytes;
  try {
    sigBytes = fromBase64Url(sigB64);
  } catch {
    return { valid: false, reason: "invalid_signature_encoding" };
  }
  const key = await importHmacKey(secret);
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    new TextEncoder().encode(payloadB64)
  );
  if (!ok) {
    return { valid: false, reason: "invalid_signature" };
  }
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  } catch {
    return { valid: false, reason: "invalid_payload" };
  }
  if (typeof payload.exp !== "number" || nowSeconds > payload.exp) {
    return { valid: false, reason: "expired", payload };
  }
  if (routeKey && Array.isArray(payload.routes) && !payload.routes.includes("*")) {
    if (!payload.routes.includes(routeKey)) {
      return { valid: false, reason: "route_not_authorized", payload };
    }
  }
  return { valid: true, payload };
}
