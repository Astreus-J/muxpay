// The quickstart of docs/sdk/quickstart.md: node packages/sdk/examples/quickstart.mjs
// Needs MUXPAY_API_KEY (the tenant key the seed command printed). MUXPAY_API_URL defaults to http://localhost:3000.
// With MUXPAY_VAULT_ID (a vault registered for this tenant) it also gives the customer a W... address to pay.
import { ConflictError, MuxPay, NotFoundError } from "@muxpay/sdk";

const apiKey = process.env.MUXPAY_API_KEY;
if (!apiKey) {
  process.stderr.write("Set MUXPAY_API_KEY to the tenant key (see docs/sdk/quickstart.md, step 3).\n");
  process.exit(1);
}
const muxpay = new MuxPay({ baseUrl: process.env.MUXPAY_API_URL ?? "http://localhost:3000", apiKey });

// 1. A customer. `externalId` is your own id for them; it is unique, so running this twice finds the same customer.
let customer;
try {
  customer = await muxpay.customers.create({ externalId: "quickstart-alice", name: "Alice" });
  process.stdout.write(`created customer ${customer.id}\n`);
} catch (error) {
  if (!(error instanceof ConflictError)) throw error;
  for await (const known of muxpay.customers.list({ limit: 100 })) {
    if (known.externalId === "quickstart-alice") customer = known;
  }
  process.stdout.write(`found customer ${customer.id}\n`);
}

// 2. A destination: the W... address the customer pays. It needs a vault, so this step runs only when you give one.
if (process.env.MUXPAY_VAULT_ID) {
  const destination = await muxpay.destinations.create({ customerId: customer.id, vaultId: process.env.MUXPAY_VAULT_ID, label: "quickstart" });
  process.stdout.write(`destination ${destination.wAddress} (mux id ${destination.muxId})\n`);
} else {
  process.stdout.write("no MUXPAY_VAULT_ID: skipping the destination (see docs/sdk/quickstart.md, part 2)\n");
}

// 3. What the customer has paid so far, from the ledger, and the payments behind it (an async iterator: every page, lazily).
const { balances } = await muxpay.customers.balances(customer.id);
process.stdout.write(`balances: ${balances.length === 0 ? "none yet" : balances.map((b) => `${b.amount} of asset ${b.assetId}`).join(", ")}\n`);
let payments = 0;
for await (const payment of muxpay.payments.list({ customerId: customer.id })) {
  payments += 1;
  process.stdout.write(`payment ${payment.id} ${payment.status} ${payment.amount} in ledger ${payment.ledger} (tx ${payment.txHash})\n`);
}
process.stdout.write(`${payments} payment(s)\n`);

// 4. Errors are typed: a record that is not there is a NotFoundError with the API's code.
try {
  await muxpay.customers.get("0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e0f");
} catch (error) {
  if (!(error instanceof NotFoundError)) throw error;
  process.stdout.write(`unknown customer: ${error.name} ${error.code}\n`);
}
