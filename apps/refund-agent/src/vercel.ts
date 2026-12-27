import refundAgentWorker, { type RefundAgentWorkerEnv } from "./worker";

function readProcessEnv(): RefundAgentWorkerEnv {
  const proc = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process;
  return {
    GATEWAY_BASE_URL: proc?.env?.GATEWAY_BASE_URL,
    ALLOW_HTTP_GATEWAY: proc?.env?.ALLOW_HTTP_GATEWAY
  };
}

/**
 * Vercel Node.js Function adapter reusing the exact pure Web-standard refund-agent
 * Worker handler (`src/worker.ts`), reading `GATEWAY_BASE_URL` from `process.env`.
 */
export function createVercelRefundAgentHandler(
  getEnv: () => RefundAgentWorkerEnv = readProcessEnv
) {
  return {
    fetch(request: Request): Promise<Response> {
      return refundAgentWorker.fetch(request, getEnv());
    }
  };
}

export default createVercelRefundAgentHandler();
