// A webhook receiver: MUXPAY_WEBHOOK_SECRET=whsec_... node packages/sdk/examples/webhook-receiver.mjs
// Listens on 127.0.0.1:4000 (PORT to change it). Register http://127.0.0.1:4000/ as an endpoint (docs/sdk/quickstart.md, step 6).
import { createServer } from "node:http";
import { MuxPaySignatureError, MuxPayWebhookEventError, verifyWebhook, WEBHOOK_SIGNATURE_HEADER } from "@muxpay/sdk/webhooks";

const secret = process.env.MUXPAY_WEBHOOK_SECRET;
if (!secret) {
  process.stderr.write("Set MUXPAY_WEBHOOK_SECRET to the secret the endpoint was registered with (whsec_...).\n");
  process.exit(1);
}

const server = createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    // The signature is over the exact bytes received: keep them as bytes, verify, and only then use the event.
    const body = Buffer.concat(chunks);
    try {
      const event = verifyWebhook(body, request.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()], secret);
      if (event.type === "payment.confirmed") {
        process.stdout.write(`ACCEPTED ${event.id} payment.confirmed ${event.data.amount} from ${event.data.from} (tx ${event.data.txHash})\n`);
      } else {
        process.stdout.write(`ACCEPTED ${event.id} ${event.type}\n`);
      }
      // Any 2xx tells MuxPay the delivery arrived; anything else is retried.
      response.writeHead(200).end();
    } catch (error) {
      if (!(error instanceof MuxPaySignatureError || error instanceof MuxPayWebhookEventError)) throw error;
      process.stdout.write(`REJECTED ${error instanceof MuxPaySignatureError ? error.code : "not_an_event"}\n`);
      response.writeHead(400).end();
    }
  });
});

server.listen(Number(process.env.PORT ?? 4000), "127.0.0.1", () => {
  process.stdout.write(`listening on http://127.0.0.1:${server.address().port}/\n`);
});
