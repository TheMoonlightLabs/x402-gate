/**
 * x402 v1 & v2 HTTP-402 Payment Protocol implementation.
 * Zero dependencies — runs natively on Cloudflare Workers and Node.js 22+.
 */

export const USDC_ASSETS = {
  "eip155:8453": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Base Mainnet USDC
  "eip155:84532": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // Base Sepolia USDC
  "base": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "base-sepolia": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
};

export const DEFAULT_FACILITATOR_URL = "https://x402.org/facilitator";

/**
 * Convert a decimal USD string or number (e.g. "0.005" or 0.01) to USDC atomic units (6 decimals).
 */
export function usdcToAtomic(usdAmount) {
  const str = typeof usdAmount === "number" ? usdAmount.toFixed(6) : String(usdAmount).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new Error(`Invalid USD amount: ${usdAmount}`);
  }
  const [whole, frac = ""] = str.split(".");
  const paddedFrac = (frac + "000000").slice(0, 6);
  const atomic = BigInt(whole) * 1_000_000n + BigInt(paddedFrac);
  return atomic.toString();
}

export function encodeBase64Json(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function decodeBase64Json(b64) {
  if (!b64 || typeof b64 !== "string") {
    throw new Error("Missing base64 payment header");
  }
  // Support both standard base64 and base64url
  const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

/**
 * Build a canonical x402 v2 PaymentRequired object for a route.
 */
export function buildPaymentRequired({
  resourceUrl,
  description = "Paid API resource",
  mimeType = "application/json",
  payTo,
  priceUsd,
  network = "eip155:84532",
  scheme = "exact",
  maxTimeoutSeconds = 60,
  asset,
  extra = { name: "USDC", version: "2" },
}) {
  if (!payTo) {
    throw new Error("payTo address is required for x402 payment requirements");
  }
  const resolvedAsset = asset || USDC_ASSETS[network];
  if (!resolvedAsset) {
    throw new Error(`No default USDC asset known for network '${network}'; pass explicit asset`);
  }
  const amount = usdcToAtomic(priceUsd);
  return {
    x402Version: 2,
    error: "Payment required to access this resource",
    resource: {
      url: resourceUrl,
      description,
      mimeType,
    },
    accepts: [
      {
        scheme,
        network,
        amount,
        maxAmountRequired: amount,
        asset: resolvedAsset,
        payTo,
        maxTimeoutSeconds,
        extra,
      },
    ],
  };
}

/**
 * Create an HTTP 402 Payment Required Response with both x402 v2 `PAYMENT-REQUIRED` header
 * and JSON body for human/agent inspection.
 */
export function create402Response(paymentRequired, extraHeaders = {}) {
  const encoded = encodeBase64Json(paymentRequired);
  return new Response(JSON.stringify(paymentRequired, null, 2), {
    status: 402,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "PAYMENT-REQUIRED": encoded,
      "X-Payment-Protocol": "x402/2",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

/**
 * Extract x402 payment payload from either v2 `PAYMENT-SIGNATURE` or v1 `X-PAYMENT`.
 */
export function parsePaymentHeader(request) {
  const v2Header = request.headers.get("PAYMENT-SIGNATURE") || request.headers.get("payment-signature");
  if (v2Header) {
    return {
      version: 2,
      raw: v2Header,
      payload: decodeBase64Json(v2Header),
    };
  }
  const v1Header = request.headers.get("X-PAYMENT") || request.headers.get("x-payment");
  if (v1Header) {
    return {
      version: 1,
      raw: v1Header,
      payload: decodeBase64Json(v1Header),
    };
  }
  return null;
}

/**
 * Query a live x402 facilitator's /supported endpoint.
 */
export async function fetchFacilitatorSupported(
  facilitatorUrl = DEFAULT_FACILITATOR_URL,
  fetchImpl = fetch
) {
  const base = facilitatorUrl.replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/supported`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, facilitator: base, data };
}

/**
 * Verify a payment payload with an x402 facilitator (/verify).
 */
export async function verifyWithFacilitator({
  facilitatorUrl = DEFAULT_FACILITATOR_URL,
  paymentPayload,
  paymentRequirements,
  fetchImpl = fetch,
}) {
  const base = facilitatorUrl.replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      x402Version: paymentPayload.x402Version ?? 2,
      paymentPayload,
      paymentRequirements,
    }),
  });
  const data = await res.json().catch(() => ({}));
  return {
    ok: res.ok && Boolean(data.isValid),
    status: res.status,
    isValid: Boolean(data.isValid),
    invalidReason: data.invalidReason || (res.ok ? null : `HTTP ${res.status}`),
    payer: data.payer || null,
    raw: data,
  };
}

/**
 * Settle a verified payment payload with an x402 facilitator (/settle).
 */
export async function settleWithFacilitator({
  facilitatorUrl = DEFAULT_FACILITATOR_URL,
  paymentPayload,
  paymentRequirements,
  fetchImpl = fetch,
}) {
  const base = facilitatorUrl.replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/settle`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      x402Version: paymentPayload.x402Version ?? 2,
      paymentPayload,
      paymentRequirements,
    }),
  });
  const data = await res.json().catch(() => ({}));
  return {
    ok: res.ok && Boolean(data.success),
    status: res.status,
    success: Boolean(data.success),
    transaction: data.transaction || data.txHash || null,
    network: data.network || paymentRequirements.network,
    errorReason: data.errorReason || (res.ok ? null : `HTTP ${res.status}`),
    raw: data,
  };
}
