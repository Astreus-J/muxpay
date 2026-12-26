// Sends one signed sample delivery to a receiver, to try it without a payment:
//   MUXPAY_WEBHOOK_SECRET=whsec_... node packages/sdk/examples/webhook-test-delivery.mjs [url] [--tamper]
// It signs the way the API does (docs/security/webhook-security.md): MuxPay-Signature: t=<unix>,v1=HMAC-SHA256(secret, "<t>.<body>").
// --tamper changes the body after signing, so the receiver must refuse it. The sample event is made up; it is not a real payment.
import { createHmac } from "node:crypto";

const secret = process.env.MUXPAY_WEBHOOK_SECRET;
if (!secret) {
  process.stderr.write("Set MUXPAY_WEBHOOK_SECRET to the secret the receiver uses.\n");
  process.exit(1);
}
const url = process.argv.slice(2).find((argument) => !argument.startsWith("--")) ?? "http://127.0.0.1:4000/";
const tamper = process.argv.includes("--tamper");

const body = JSON.stringify({
  id: `evt_sample_${Date.now()}`,
  type: "payment.confirmed",
  api_version: "v1",
  created_at: new Date().toISOString(),
  data: {
    id: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e0f",
    status: "confirmed",
    amount: "250000000",
    from: "GB5FCYPSK4ET44OVBXLJHWFW5LNG3ZLPUFSJTJBCGIM43JIU4RGYRLCH",
    txHash: "ab".repeat(32),
    ledger: 1,
  },
});
const timestamp = Math.floor(Date.now() / 1000);
const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

const response = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", "muxpay-signature": `t=${timestamp},v1=${signature}` },
  body: tamper ? body.replace('"250000000"', '"999999999"') : body,
});
process.stdout.write(`${tamper ? "tampered" : "signed"} delivery: the receiver answered ${response.status}\n`);
