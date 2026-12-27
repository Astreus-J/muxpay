// Sample ES module consumer: node packages/sdk/examples/esm.mjs (after npm run build -w @muxpay/sdk).
import { apiErrorFor, MuxPayError, RateLimitError } from "@muxpay/sdk";

const error = apiErrorFor({ status: 429, retryAfter: 2 });
if (!(error instanceof RateLimitError) || !(error instanceof MuxPayError)) throw new Error("unexpected error class");
process.stdout.write(`esm: ${error.name} ${error.code} retryAfter=${error.retryAfter}\n`);
