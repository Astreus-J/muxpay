import { HttpClient, type HttpClientInternals, type HttpClientOptions } from "./http.js";
import { CustomersResource } from "./resources/customers.js";
import { PaymentsResource } from "./resources/payments.js";

export interface MuxPayOptions extends HttpClientOptions {
  /**
   * The API key is a server secret. In a browser anyone can read it, so the SDK warns there;
   * set this only when the key really is meant to be public (for example a read-only demo key).
   */
  readonly dangerouslyAllowBrowser?: boolean | undefined;
  /** Where the browser warning goes. Default: `console.warn`. */
  readonly warn?: ((message: string) => void) | undefined;
}

export const BROWSER_WARNING =
  "MuxPay SDK: running in a browser exposes the API key to anyone who opens the page. Call the API from your server, or pass dangerouslyAllowBrowser: true if the key is meant to be public.";

/** A page has `window` and `document`; Node, Deno, Bun and workers do not have both. */
function inBrowser(): boolean {
  const scope = globalThis as { window?: unknown; document?: unknown };
  return typeof scope.window === "object" && scope.window !== null && typeof scope.document === "object" && scope.document !== null;
}

function consoleWarn(message: string): void {
  // The warning is the documented behaviour in a browser (sdk-architecture.md, non-goals).
  // eslint-disable-next-line no-console
  console.warn(message);
}

/**
 * The MuxPay API client. Typed resources sit on top of `http`: `customers` and `payments`.
 */
export class MuxPay {
  /** The HTTP layer every resource uses. */
  readonly http: HttpClient;
  /** Payment reads and async-iterator pagination. */
  readonly payments: PaymentsResource;
  /** Customer reads and attributed balances. */
  readonly customers: CustomersResource;

  constructor(options: MuxPayOptions, internals?: HttpClientInternals) {
    this.http = new HttpClient(options, internals);
    this.payments = new PaymentsResource(this.http);
    this.customers = new CustomersResource(this.http);
    if (options.dangerouslyAllowBrowser !== true && inBrowser()) (options.warn ?? consoleWarn)(BROWSER_WARNING);
  }
}
