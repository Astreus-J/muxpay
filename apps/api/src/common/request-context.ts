import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export interface RequestContext {
  requestId: string;
  /** Filled in by the API key guard; every later log line of the request carries them. */
  keyId?: string;
  tenantId?: string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function currentRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}

/** Records who the request is for. Mutates the store, so it is visible to code that captured it earlier. */
export function setRequestPrincipal(principal: { keyId: string; tenantId: string }): void {
  const store = requestContext.getStore();
  if (store !== undefined) Object.assign(store, principal);
}

/** Client-supplied ids are accepted only in this shape; anything else is replaced. */
const ACCEPTED_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Accepts `X-Request-Id` when it is well formed, otherwise generates one, echoes it
 * on the response and makes it available to every log line of the request.
 */
export function requestIdMiddleware(req: IncomingMessage, res: ServerResponse, next: () => void): void {
  const incoming = req.headers["x-request-id"];
  const requestId = typeof incoming === "string" && ACCEPTED_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader("X-Request-Id", requestId);
  const store: RequestContext = { requestId };
  requestContext.run(store, next);
}
