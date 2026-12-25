import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

// Simple zero-dep bundler for Cloudflare Workers single-file deployment
function stripModuleSyntax(code) {
  return code
    .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^export\s+(async\s+)?function\s+/gm, "$1function ")
    .replace(/^export\s+const\s+/gm, "const ")
    .replace(/^export\s+default\s+/gm, "export default ");
}

const files = ["src/x402.js", "src/stripe.js", "src/receipts.js", "src/gateway.js", "worker.js"];
const bundled = [
  "// Auto-bundled single-file Cloudflare Worker for x402-gate",
  ...files.map((f) => `\n// --- ${f} ---\n${stripModuleSyntax(readFileSync(f, "utf8"))}`),
].join("\n");

mkdirSync("dist", { recursive: true });
writeFileSync("dist/worker.js", bundled, "utf8");
console.log(`Bundled dist/worker.js (${bundled.length} bytes)`);
