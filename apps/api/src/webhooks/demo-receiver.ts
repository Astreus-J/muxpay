import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  verifyWebhook,
  WEBHOOK_SIGNATURE_HEADER,
  WebhookEventParseError,
  WebhookSignatureError,
  type WebhookEvent,
  type WebhookSignatureErrorCode,
} from "@muxpay/shared";

/**
 * Local webhook receiver for the hackathon demo (DM-02, demo step 10). It is deliberately small and
 * loopback-only: the worker reaches it through the development-only `WEBHOOK_ALLOW_PRIVATE_TARGETS`,
 * it verifies the signature over the exact raw bytes with the shared helper (`verifyWebhook`), and
 * it prints one line per accepted or rejected delivery for the recording.
 */
export const DEMO_RECEIVER_HOST = "127.0.0.1";
export const DEFAULT_DEMO_RECEIVER_PORT = 4000;
/** Enough for a webhook envelope; anything larger is refused while reading. */
export const MAX_DEMO_RECEIVER_BODY_BYTES = 256 * 1024;
export const TAMPER_ON_PATH = "/__demo/tamper/on";
export const TAMPER_OFF_PATH = "/__demo/tamper/off";

export type ReceiverRejection = `signature:${WebhookSignatureErrorCode}` | "payload:invalid_event" | "request:body_too_large";

export type ReceiverVerdict = { readonly accepted: true; readonly event: WebhookEvent } | { readonly accepted: false; readonly reason: ReceiverRejection };

export interface ReceiverAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface DemoReceiverOptions {
  /** The endpoint's `whsec_...` secret; never printed. */
  readonly secret: string;
  /** Loopback port; 0 lets the OS pick one (tests). */
  readonly port?: number;
  /** Start with the demo tamper switch on. */
  readonly tamper?: boolean;
  /** Clock for the signature timestamp tolerance; replaced in tests. */
  readonly now?: () => Date;
  readonly maxBodyBytes?: number;
  /** Receives one line per verdict and per tamper toggle; the CLI prints them with console.log. */
  readonly onOutput?: (line: string) => void;
}

/** One printed line per verdict. Rejections carry only a stable reason, never body, secret or signature. */
export function formatReceiverVerdict(verdict: ReceiverVerdict): string {
  if (!verdict.accepted) return `REJECTED ${verdict.reason}`;
  const { event } = verdict;
  switch (event.type) {
    case "payment.confirmed":
      return `ACCEPTED payment.confirmed ${event.id} customer=${event.data.customerId} amount=${event.data.amount} tx=${event.data.txHash}`;
    case "payment.unattributed":
      return `ACCEPTED payment.unattributed ${event.id} amount=${event.data.amount} tx=${event.data.txHash}`;
    case "payment.reversed":
      return `ACCEPTED payment.reversed ${event.id} amount=${event.data.amount} tx=${event.data.txHash}`;
    case "reconciliation.mismatch":
      return `ACCEPTED reconciliation.mismatch ${event.id} difference=${event.data.difference}`;
  }
}

export function formatTamperState(enabled: boolean): string {
  return enabled
    ? "TAMPER ON: each delivery's body is altered before verification, so valid signatures are rejected"
    : "TAMPER OFF: signatures are verified against the raw request body";
}

type BodyRead = { readonly ok: true; readonly body: Buffer } | { readonly ok: false };

function readBody(req: IncomingMessage, maxBytes: number): Promise<BodyRead> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        chunks.length = 0;
        req.resume();
        resolve({ ok: false });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve({ ok: true, body: Buffer.concat(chunks, total) });
    });
    req.on("error", (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(",") : value;
}

function pathnameOf(url: string | undefined): string {
  try {
    return new URL(url ?? "/", `http://${DEMO_RECEIVER_HOST}`).pathname;
  } catch {
    return "/";
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Readonly<Record<string, string>> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(`${JSON.stringify(payload)}\n`);
}

export class DemoWebhookReceiver {
  private readonly server: Server;
  private readonly secret: string;
  private readonly port: number;
  private readonly now: () => Date;
  private readonly maxBodyBytes: number;
  private readonly onOutput: (line: string) => void;
  private tamperEnabled: boolean;
  private bound: ReceiverAddress | undefined;

  constructor(options: DemoReceiverOptions) {
    if (typeof options.secret !== "string" || options.secret.length === 0) {
      throw new RangeError("The demo webhook receiver needs a non-empty webhook secret.");
    }
    const port = options.port ?? DEFAULT_DEMO_RECEIVER_PORT;
    if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new RangeError("port must be a whole number from 0 to 65535.");
    const maxBodyBytes = options.maxBodyBytes ?? MAX_DEMO_RECEIVER_BODY_BYTES;
    if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new RangeError("maxBodyBytes must be a positive whole number.");

    this.secret = options.secret;
    this.port = port;
    this.tamperEnabled = options.tamper ?? false;
    this.now = options.now ?? (() => new Date());
    this.maxBodyBytes = maxBodyBytes;
    this.onOutput = options.onOutput ?? (() => undefined);
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        sendJson(res, 500, { accepted: false, reason: "request:internal_error" });
      });
    });
  }

  get tamper(): boolean {
    return this.tamperEnabled;
  }

  get address(): ReceiverAddress | undefined {
    return this.bound;
  }

  /** Flips the demo tamper switch and prints the new state. */
  setTamper(enabled: boolean): void {
    this.tamperEnabled = enabled;
    this.onOutput(formatTamperState(enabled));
  }

  /** Binds to loopback only. A port of 0 picks a free port and returns it. */
  async start(): Promise<ReceiverAddress> {
    if (this.bound !== undefined) return this.bound;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      this.server.once("error", onError);
      this.server.listen(this.port, DEMO_RECEIVER_HOST, () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const address = this.server.address() as AddressInfo;
    this.bound = { host: DEMO_RECEIVER_HOST, port: address.port, url: `http://${DEMO_RECEIVER_HOST}:${address.port}` };
    return this.bound;
  }

  async stop(): Promise<void> {
    this.bound = undefined;
    if (!this.server.listening) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private reject(res: ServerResponse, status: number, reason: ReceiverRejection): void {
    this.onOutput(formatReceiverVerdict({ accepted: false, reason }));
    sendJson(res, status, { accepted: false, reason });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = pathnameOf(req.url);
    if (path === TAMPER_ON_PATH || path === TAMPER_OFF_PATH) {
      if (req.method !== "POST") {
        sendJson(res, 405, { accepted: false, reason: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      const enabled = path === TAMPER_ON_PATH;
      this.setTamper(enabled);
      sendJson(res, 200, { tamper: enabled });
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { accepted: false, reason: "method_not_allowed" }, { Allow: "POST" });
      return;
    }

    const read = await readBody(req, this.maxBodyBytes);
    if (!read.ok) {
      this.reject(res, 413, "request:body_too_large");
      return;
    }

    // The tamper switch demonstrates the rejection: the delivery was signed over the original
    // bytes, and appending one byte changes the body without changing the header.
    const body = this.tamperEnabled ? Buffer.concat([read.body, Buffer.from(" ", "utf8")]) : read.body;
    const signature = headerValue(req, WEBHOOK_SIGNATURE_HEADER);
    let event: WebhookEvent;
    try {
      event = verifyWebhook(body, signature, this.secret, { now: this.now() });
    } catch (error) {
      if (error instanceof WebhookSignatureError) {
        this.reject(res, 401, `signature:${error.code}`);
        return;
      }
      if (error instanceof WebhookEventParseError) {
        this.reject(res, 400, "payload:invalid_event");
        return;
      }
      throw error;
    }

    this.onOutput(formatReceiverVerdict({ accepted: true, event }));
    sendJson(res, 200, { accepted: true, eventId: event.id, type: event.type });
  }
}
