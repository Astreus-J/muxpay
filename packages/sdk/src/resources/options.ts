import type { RequestOptions } from "../http.js";

/** Per-call options for mutating resource methods. */
export interface MutationOptions {
  /** Caller-supplied Idempotency-Key; generated when omitted. */
  readonly idempotencyKey?: string;
}

/** Builds the optional `idempotencyKey` property without passing an explicit undefined. */
export function mutationOptions(options?: MutationOptions): Pick<RequestOptions, "idempotencyKey"> {
  return options?.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey };
}
