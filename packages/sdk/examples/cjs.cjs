// Sample CommonJS consumer: node packages/sdk/examples/cjs.cjs (after npm run build -w @muxpay/sdk).
const { apiErrorFor, MuxPayError, NotFoundError } = require("@muxpay/sdk");

const error = apiErrorFor({ status: 404 });
if (!(error instanceof NotFoundError) || !(error instanceof MuxPayError)) throw new Error("unexpected error class");
process.stdout.write(`cjs: ${error.name} ${error.code}\n`);
