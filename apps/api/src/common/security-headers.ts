import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Headers every response carries (docs/security/api-security.md, "Transport and headers"):
 *  - `X-Content-Type-Options: nosniff`: a JSON or problem+json answer is never read as anything else;
 *  - `Cache-Control: no-store`: answers hold customer data and, once, a webhook secret or a new API key, so no cache
 *    between the API and the caller may keep them.
 * Set before routing, so the answers a route never produces (a refused body, an unknown path, a failed login) have them too.
 * `Strict-Transport-Security` belongs to whatever ends TLS in front of the API, which the API itself does not do.
 */
export function securityHeaders(_request: IncomingMessage, response: ServerResponse, next: () => void): void {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  next();
}
