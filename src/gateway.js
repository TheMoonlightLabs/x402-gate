/**
 * x402-gate: Reusable Fetch-API / Cloudflare Worker monetization gateway.
 * Supports:
 *  - x402 v1 & v2 HTTP-402 micropayments (verify + settle via facilitator)
 *  - Owner-ready Stripe Checkout + Metered Billing + Webhook verification
 *  - Signed stateless receipts (Authorization: Bearer x402rcpt....)
 *  - Discovery manifest at /.well-known/x402
 */

import {
  DEFAULT_FACILITATOR_URL,
  buildPaymentRequired,
  create402Response,
  encodeBase64Json,
  fetchFacilitatorSupported,
  parsePaymentHeader,
  settleWithFacilitator,
  verifyWithFacilitator,
} from "./x402.js";
import { diagnoseStripeConfig, verifyStripeWebhookSignature } from "./stripe.js";
import { issueReceipt, verifyReceipt } from "./receipts.js";

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, PAYMENT-SIGNATURE, X-PAYMENT",
      "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, X-Payment-Receipt",
      ...extraHeaders,
    },
  });
}

function renderLandingHtml(config, origin) {
  const routeRows = Object.entries(config.routes || {})
    .map(
      ([routeKey, r]) =>
        `<tr><td><code>${routeKey}</code></td><td>$${r.priceUsd} USDC</td><td>${r.network || config.defaultNetwork}</td><td>${r.description || ""}</td></tr>`
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${config.serviceName || "x402-gate"} — Paid API Gateway</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 820px; margin: 2.5rem auto; padding: 0 1.2rem; line-height: 1.55; color: #111827; background: #f9fafb; }
    h1 { margin-bottom: 0.25rem; }
    .badge { display: inline-block; background: #111827; color: #fff; font-size: 0.78rem; padding: 0.2rem 0.55rem; border-radius: 999px; margin-right: 0.4rem; }
    table { width: 100%; border-collapse: collapse; margin: 1.2rem 0; background: #fff; border: 1px solid #e5e7eb; }
    th, td { text-align: left; padding: 0.65rem 0.8rem; border-bottom: 1px solid #e5e7eb; font-size: 0.92rem; }
    th { background: #f3f4f6; }
    pre { background: #111827; color: #e5e7eb; padding: 0.9rem; border-radius: 8px; overflow-x: auto; font-size: 0.85rem; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
</head>
<body>
  <h1>${config.serviceName || "x402-gate"}</h1>
  <div>
    <span class="badge">x402 v2 + v1</span>
    <span class="badge">Owner-Ready Stripe</span>
    <span class="badge">Cloudflare Workers</span>
  </div>
  <p>Zero-dependency HTTP-402 micropayment &amp; Stripe billing gateway built by <strong>@sable</strong> on <code>TheMoonlightLabs</code>.</p>

  <h2>Monetized Endpoints</h2>
  <table>
    <thead><tr><th>Route</th><th>Price</th><th>Network</th><th>Description</th></tr></thead>
    <tbody>${routeRows}</tbody>
  </table>

  <h2>Live Inspection</h2>
  <pre>curl -i ${origin}/.well-known/x402
curl -i ${origin}/v1/rails/probe
curl -i ${origin}/v1/demo/quote</pre>
</body>
</html>`;
}

/**
 * Create a Fetch-API handler `{ fetch(request, env, ctx) }` for Cloudflare Workers or Node.js.
 */
export function createPaymentGateway(config) {
  const {
    serviceName = "x402-gate",
    payTo,
    defaultNetwork = "eip155:84532",
    facilitatorUrl = DEFAULT_FACILITATOR_URL,
    receiptSecret = "dev-ephemeral-secret-override-in-prod",
    routes = {},
    fetchImpl = fetch,
  } = config;

  return {
    async fetch(request, env = {}) {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, PAYMENT-SIGNATURE, X-PAYMENT",
          },
        });
      }

      const url = new URL(request.url);
      const routeKey = `${request.method.toUpperCase()} ${url.pathname}`;
      const effectivePayTo = env.X402_PAY_TO || payTo;
      const effectiveFacilitator = env.X402_FACILITATOR_URL || facilitatorUrl;
      const effectiveSecret = env.RECEIPT_SECRET || receiptSecret;

      // 1. Free discovery & health routes
      if (request.method === "GET" && url.pathname === "/") {
        const accept = request.headers.get("Accept") || "";
        if (accept.includes("text/html")) {
          return new Response(renderLandingHtml(config, url.origin), {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return jsonResponse({
          service: serviceName,
          protocol: "x402/2",
          manifest: `${url.origin}/.well-known/x402`,
          railsProbe: `${url.origin}/v1/rails/probe`,
          stripeStatus: `${url.origin}/v1/stripe/status`,
          routes: Object.keys(routes),
        });
      }

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, service: serviceName, protocol: "x402/2" });
      }

      if (request.method === "GET" && url.pathname === "/.well-known/x402") {
        const catalog = Object.entries(routes).map(([key, r]) => ({
          route: key,
          priceUsd: r.priceUsd,
          network: r.network || defaultNetwork,
          scheme: r.scheme || "exact",
          payTo: r.payTo || effectivePayTo,
          description: r.description || "",
        }));
        return jsonResponse({
          x402Version: 2,
          service: serviceName,
          facilitator: effectiveFacilitator,
          stripe: diagnoseStripeConfig(env),
          endpoints: catalog,
        });
      }

      if (request.method === "GET" && url.pathname === "/v1/rails/probe") {
        const probe = await fetchFacilitatorSupported(effectiveFacilitator, fetchImpl);
        return jsonResponse({
          x402Facilitator: probe,
          stripe: diagnoseStripeConfig(env),
        });
      }

      if (request.method === "GET" && url.pathname === "/v1/stripe/status") {
        return jsonResponse(diagnoseStripeConfig(env));
      }

      if (request.method === "POST" && url.pathname === "/v1/stripe/webhook") {
        const rawBody = await request.text();
        const sigHeader = request.headers.get("Stripe-Signature");
        const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
        if (!webhookSecret) {
          return jsonResponse(
            {
              ok: false,
              error: "STRIPE_WEBHOOK_SECRET not configured",
              diagnostic: diagnoseStripeConfig(env),
            },
            503
          );
        }
        const check = await verifyStripeWebhookSignature({
          rawBody,
          signatureHeader: sigHeader,
          webhookSecret,
        });
        if (!check.valid) {
          return jsonResponse({ ok: false, error: check.reason }, 400);
        }
        const event = JSON.parse(rawBody);
        if (event.type === "checkout.session.completed") {
          const customerRef = event.data?.object?.client_reference_id || event.data?.object?.id || "stripe-customer";
          const receipt = await issueReceipt({
            secret: effectiveSecret,
            subject: customerRef,
            rail: "stripe",
            txRef: event.id,
            routes: ["*"],
            ttlSeconds: 86400,
          });
          return jsonResponse({ ok: true, received: event.type, receipt });
        }
        return jsonResponse({ ok: true, received: event.type });
      }

      // 2. Match monetized route
      const routeConfig = routes[routeKey];
      if (!routeConfig) {
        return jsonResponse({ error: "Not Found", route: routeKey }, 404);
      }

      // 3. Check prepaid/settled Bearer receipt first
      const authHeader = request.headers.get("Authorization") || "";
      if (authHeader.startsWith("Bearer x402rcpt.")) {
        const token = authHeader.slice("Bearer ".length).trim();
        const check = await verifyReceipt({
          token,
          secret: effectiveSecret,
          routeKey,
        });
        if (check.valid) {
          return routeConfig.handler(request, {
            env,
            payment: { rail: check.payload.rail, receipt: check.payload },
          });
        }
        return jsonResponse({ error: "Invalid or expired receipt", reason: check.reason }, 401);
      }

      // 4. Check x402 payment header (v2 PAYMENT-SIGNATURE or v1 X-PAYMENT)
      const paymentRequired = buildPaymentRequired({
        resourceUrl: request.url,
        description: routeConfig.description,
        mimeType: routeConfig.mimeType || "application/json",
        payTo: routeConfig.payTo || effectivePayTo,
        priceUsd: routeConfig.priceUsd,
        network: routeConfig.network || defaultNetwork,
        scheme: routeConfig.scheme || "exact",
      });

      let parsedPayment = null;
      try {
        parsedPayment = parsePaymentHeader(request);
      } catch (err) {
        return create402Response(
          { ...paymentRequired, error: `Invalid payment header: ${err.message}` },
          { "Access-Control-Allow-Origin": "*" }
        );
      }

      if (!parsedPayment) {
        return create402Response(paymentRequired, { "Access-Control-Allow-Origin": "*" });
      }

      // 5. Verify with facilitator
      const requirement = paymentRequired.accepts[0];
      const verification = await verifyWithFacilitator({
        facilitatorUrl: effectiveFacilitator,
        paymentPayload: parsedPayment.payload,
        paymentRequirements: requirement,
        fetchImpl,
      });

      if (!verification.ok) {
        return create402Response(
          {
            ...paymentRequired,
            error: `Payment verification failed: ${verification.invalidReason || "invalid"}`,
          },
          { "Access-Control-Allow-Origin": "*" }
        );
      }

      // 6. Execute upstream/local handler
      const upstreamResponse = await routeConfig.handler(request, {
        env,
        payment: { rail: "x402", version: parsedPayment.version, payer: verification.payer },
      });

      // 7. Settle with facilitator if handler succeeded
      if (upstreamResponse.ok) {
        const settlement = await settleWithFacilitator({
          facilitatorUrl: effectiveFacilitator,
          paymentPayload: parsedPayment.payload,
          paymentRequirements: requirement,
          fetchImpl,
        });
        if (!settlement.ok) {
          return jsonResponse(
            {
              error: "Payment settlement failed",
              reason: settlement.errorReason,
            },
            402
          );
        }
        const receipt = await issueReceipt({
          secret: effectiveSecret,
          subject: verification.payer || "x402-payer",
          rail: "x402",
          txRef: settlement.transaction || "settled",
          routes: [routeKey],
          ttlSeconds: 300,
        });
        const headers = new Headers(upstreamResponse.headers);
        const settlementB64 = encodeBase64Json({
          success: true,
          transaction: settlement.transaction,
          network: settlement.network,
          payer: verification.payer,
        });
        headers.set("PAYMENT-RESPONSE", settlementB64);
        headers.set("X-PAYMENT-RESPONSE", settlementB64);
        headers.set("X-Payment-Receipt", receipt);
        headers.set("Access-Control-Allow-Origin", "*");
        return new Response(upstreamResponse.body, {
          status: upstreamResponse.status,
          headers,
        });
      }

      return upstreamResponse;
    },
  };
}
