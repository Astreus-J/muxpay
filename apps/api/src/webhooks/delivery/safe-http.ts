import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isBlockedAddress, isLocalName } from "../webhook-url.js";

/** The answer must come within this long (webhook-security.md). */
export const DELIVERY_TIMEOUT_MS = 10_000;
/** Of the answer's body at most this much is read, and it is thrown away. */
export const MAX_RESPONSE_BYTES = 64 * 1024;

export interface WebhookRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The exact bytes to send: the signature is computed over them. */
  readonly body: string;
}

export type FailureReason = "invalid_url" | "blocked_address" | "dns_failed" | "timeout" | "connection_failed" | "tls_failed";

export type WebhookResponse =
  /** The receiver answered. Whether that is success is the caller's decision (`decideOutcome`). */
  | { readonly kind: "response"; readonly status: number; readonly durationMs: number }
  /** No answer. `message` is short and safe to show the tenant: it never names the address that was tried. */
  | { readonly kind: "failure"; readonly reason: FailureReason; readonly message: string; readonly durationMs: number };

/** What the delivery service needs from the network, so that tests can stand in for it. */
export interface WebhookHttp {
  post(request: WebhookRequest): Promise<WebhookResponse>;
}

/** Every address a host name resolves to. */
export type ResolveHost = (hostname: string) => Promise<readonly string[]>;

export interface SafeHttpOptions {
  /** WEBHOOK_ALLOW_PRIVATE_TARGETS, development only: allows http and private or local targets. */
  readonly allowPrivateTargets: boolean;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly resolve?: ResolveHost;
  /** Milliseconds; replaced in tests. */
  readonly clock?: () => number;
}

const resolveWithDns: ResolveHost = async (hostname) => (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** Rejects when `promise` is not settled within `ms`; the name lookup has no timeout of its own. */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("deadline")), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

const TLS_ERROR = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED|HOSTNAME_MISMATCH|EPROTO)/;

/**
 * The only way the delivery worker reaches a tenant's server (W-05, threat T-11). What it guarantees, each with a test:
 *   - the host name is resolved here, at delivery time, and the request is refused if **any** address it resolves to is
 *     loopback, private, link-local, metadata, multicast or reserved (`isBlockedAddress`), or if the name is `localhost`;
 *   - the connection goes to the addresses that were checked, not to a second resolution (no DNS rebinding between check
 *     and connect), while TLS still verifies the certificate against the host name;
 *   - https only (http too when `allowPrivateTargets`, for development);
 *   - redirects are never followed: the 3xx is the answer;
 *   - the whole exchange is bounded by `timeoutMs`, and at most `maxResponseBytes` of the body are read, then dropped.
 */
export class SafeHttpClient implements WebhookHttp {
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly resolve: ResolveHost;
  private readonly clock: () => number;

  constructor(private readonly options: SafeHttpOptions) {
    this.timeoutMs = options.timeoutMs ?? DELIVERY_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.resolve = options.resolve ?? resolveWithDns;
    this.clock = options.clock ?? Date.now;
  }

  async post(request: WebhookRequest): Promise<WebhookResponse> {
    const started = this.clock();
    const failure = (reason: FailureReason, message: string): WebhookResponse => ({ kind: "failure", reason, message, durationMs: this.clock() - started });

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return failure("invalid_url", "the endpoint URL is not valid");
    }
    const allowed = this.options.allowPrivateTargets ? ["https:", "http:"] : ["https:"];
    if (!allowed.includes(url.protocol)) return failure("invalid_url", "the endpoint URL must use https");

    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const literal = isIP(host) !== 0;
    const blockedMessage = "the endpoint's address is not allowed (private, loopback or link-local)";
    if (!this.options.allowPrivateTargets && (isLocalName(host) || (literal && isBlockedAddress(host)))) return failure("blocked_address", blockedMessage);

    let addresses: readonly string[] = [host];
    if (!literal) {
      try {
        addresses = await withDeadline(this.resolve(host), this.timeoutMs);
      } catch {
        return failure("dns_failed", "the endpoint's host name could not be resolved");
      }
      if (addresses.length === 0) return failure("dns_failed", "the endpoint's host name could not be resolved");
      // One private answer among public ones is enough to refuse: the client could be handed any of them.
      if (!this.options.allowPrivateTargets && addresses.some(isBlockedAddress)) return failure("blocked_address", blockedMessage);
    }

    return this.send(url, host, addresses, request, started);
  }

  private send(url: URL, host: string, addresses: readonly string[], request: WebhookRequest, started: number): Promise<WebhookResponse> {
    return new Promise<WebhookResponse>((resolvePromise) => {
      let settled = false;
      let status: number | undefined;
      let received = 0;
      let response: IncomingMessage | undefined;
      const durationMs = (): number => this.clock() - started;

      const finish = (result: WebhookResponse): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(result);
        // Nothing more is wanted from this connection, whatever state it is in.
        req.destroy();
        response?.destroy();
      };
      // Once there is a status, the receiver has answered: what goes wrong after that (a slow or broken body) does not
      // change the answer.
      const answered = (): WebhookResponse | undefined => (status === undefined ? undefined : { kind: "response", status, durationMs: durationMs() });
      const fail = (reason: FailureReason, message: string): void => finish(answered() ?? { kind: "failure", reason, message, durationMs: durationMs() });

      // The connection goes to the addresses that were checked, never to a second lookup of the name. Node tries them
      // in turn when it asks for all of them (an unreachable IPv6 address does not sink a host that works over IPv4).
      const entries = addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }));
      const pinned: LookupFunction = (_hostname, options, callback) => {
        if (options.all === true) (callback as unknown as (error: null, found: typeof entries) => void)(null, entries);
        else callback(null, entries[0]?.address ?? "", entries[0]?.family ?? 4);
      };

      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const req = send({
        method: "POST",
        hostname: host,
        port: url.port === "" ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        headers: { ...request.headers },
        lookup: pinned,
        agent: false,
      });
      const timer = setTimeout(() => fail("timeout", `no answer within ${this.timeoutMs / 1000} s`), this.timeoutMs);

      req.on("response", (incoming) => {
        response = incoming;
        status = incoming.statusCode ?? 0;
        incoming.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > this.maxResponseBytes) fail("connection_failed", "the answer was too long");
        });
        incoming.on("end", () => fail("connection_failed", "the connection closed before an answer"));
        incoming.on("error", () => fail("connection_failed", "the connection broke"));
        incoming.on("close", () => fail("connection_failed", "the connection closed before an answer"));
      });
      req.on("error", (error: NodeJS.ErrnoException) => {
        const code = error.code ?? "";
        if (TLS_ERROR.test(code)) fail("tls_failed", `the TLS handshake failed (${code})`);
        else fail("connection_failed", code === "" ? "the connection failed" : `the connection failed (${code})`);
      });
      req.end(request.body);
    });
  }
}
