import type { Hono } from "hono";

export interface RefundServerConfig {
  readonly host: string;
  readonly port: number;
  readonly gatewayUrl: string;
  readonly mode: "gateway" | "offline_mock";
}

export interface StartedRefundServer {
  readonly host: string;
  readonly port: number;
  readonly config: RefundServerConfig;
  close(): Promise<void>;
}

export function parseServerConfig(env?: Record<string, string | undefined>): RefundServerConfig;
export function createOfflineMockGatewayFetch(): typeof fetch;
export function startRefundNodeServer(options?: {
  app?: Hono;
  config?: RefundServerConfig;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<StartedRefundServer>;
