import type { MiddlewareHandler } from "hono";
import type { GatewayHonoEnv } from "../env";

export const REQUEST_ID_HEADER = "x-request-id";
const SAFE_REQUEST_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

export const requestIdMiddleware: MiddlewareHandler<GatewayHonoEnv> = async (
  c,
  next
) => {
  const incoming = c.req.header(REQUEST_ID_HEADER);
  const requestId =
    incoming && SAFE_REQUEST_ID_PATTERN.test(incoming)
      ? incoming
      : crypto.randomUUID();

  c.set("requestId", requestId);
  c.header(REQUEST_ID_HEADER, requestId);

  await next();
};
