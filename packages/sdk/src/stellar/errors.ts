import { MuxPayError } from "../errors.js";

/**
 * Why the sender helper refused the input. Stable: switch on `code`, never on the message.
 * A message never repeats the rejected input, so a secret key passed by mistake is not echoed.
 */
export type SacTransferErrorCode =
  | "invalid_input"
  | "invalid_source_account"
  | "invalid_sequence"
  | "invalid_destination"
  | "invalid_asset"
  | "invalid_amount"
  | "invalid_network_passphrase"
  | "invalid_fee"
  | "invalid_timeout"
  | "invalid_transaction";

/** A SAC transfer transaction could not be built from the given input. Never signs and never holds keys. */
export class SacTransferError extends MuxPayError {
  readonly code: SacTransferErrorCode;

  constructor(code: SacTransferErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
