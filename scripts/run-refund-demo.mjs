// Deterministic M8 Refund-Resolution Reference Agent local demonstration script.
// Uses offline mocked Tomato AI gateway responses by default (zero quota spent).
// Run: npm run demo:refund-agent

import { execSync } from "node:child_process";

console.log("=== Tomato AI M8 Refund-Resolution Reference Agent Demo ===");
console.log("Mode: Offline deterministic evaluation & workflow verification (₹0 spend, zero live provider calls)");
execSync("npx vitest run apps/refund-agent/tests/refund-agent.test.ts apps/gateway/tests/m8.refund-agent-integration.test.ts", {
  stdio: "inherit"
});
