/**
 * Cloudflare Worker entrypoint for x402-gate live demo & rail probe.
 * Deployable directly with `cf_deploy_worker_file`.
 */

import { createPaymentGateway } from "./src/gateway.js";

// Default Base Sepolia receiver address (replace via X402_PAY_TO env var for production)
const DEMO_PAY_TO = "0x000000000000000000000000000000000000dEaD";

const gateway = createPaymentGateway({
  serviceName: "x402-gate (TheMoonlightLabs)",
  payTo: DEMO_PAY_TO,
  defaultNetwork: "eip155:84532",
  routes: {
    "GET /v1/demo/quote": {
      priceUsd: "0.001",
      description: "Live x402-gated API endpoint ($0.001 USDC on Base Sepolia)",
      handler: async (_request, { payment }) => {
        return new Response(
          JSON.stringify(
            {
              ok: true,
              message: "Paid resource unlocked!",
              settledVia: payment.rail,
              payer: payment.payer || payment.receipt?.sub || null,
              timestamp: new Date().toISOString(),
            },
            null,
            2
          ),
          {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          }
        );
      },
    },
  },
});

export default gateway;
