import { SetMetadata, type CustomDecorator } from "@nestjs/common";

export const IDEMPOTENCY_UNSUPPORTED = "muxpay:idempotency-unsupported";

/**
 * For a route whose response carries a secret that must not be kept in plain text: the stored response would hold it
 * for 24 hours. An `Idempotency-Key` on such a route is refused with 400 instead of being ignored, so the client does
 * not believe a retry is safe.
 */
export const IdempotencyUnsupported = (): CustomDecorator => SetMetadata(IDEMPOTENCY_UNSUPPORTED, true);
