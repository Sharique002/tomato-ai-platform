import { createApp, type CreateAppOptions } from "./app";
import type { GatewayBindings } from "./env";

function readProcessEnv(): GatewayBindings {
  const proc = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process;
  return (proc?.env ?? {}) as GatewayBindings;
}

/**
 * Creates a Vercel Node.js Function adapter around the shared Hono gateway app.
 * - Zero business-logic duplication with Cloudflare Workers (`src/index.ts`).
 * - Injects `process.env` as Hono bindings (since Vercel Node.js Functions do not populate `c.env`).
 * - Async trace persistence automatically hooks into Vercel Fluid Compute `waitUntil`
 *   via `Symbol.for("@vercel/request-context")` inside `observability/tracer.ts`.
 * - Uses `DATABASE_URL` (Neon pooled endpoint with `?sslmode=require`) instead of Hyperdrive.
 */
export function createVercelGatewayHandler(
  options: CreateAppOptions = {},
  getEnv: () => GatewayBindings = readProcessEnv
) {
  const gatewayApp = createApp(options);
  return {
    fetch(request: Request): Promise<Response> | Response {
      return gatewayApp.fetch(request, getEnv());
    }
  };
}

export default createVercelGatewayHandler();
