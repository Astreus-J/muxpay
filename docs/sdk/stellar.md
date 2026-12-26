# Sender helper

Status: **Implemented** (K-07). `buildSacTransfer` in `@muxpay/sdk/stellar` builds the Stellar transaction that pays a `W…` address, so a program can pay a customer's destination. It never signs and never holds a key: the payer signs the transaction with their own key and submits it.

This is for **programmatic payers**: a service, a bot, a treasury script. A person paying from a wallet needs no SDK, and whether a given wallet can pay a `W…` address is the wallet's decision: no wallet was run in our measurements (section 12 of [the technical validation](../research/technical-validation.md)). The position is in [competitive positioning](../product/competitive-positioning.md).

```ts
import { Asset, Networks } from "@stellar/stellar-sdk";
import { buildSacTransfer } from "@muxpay/sdk/stellar";

const { transaction, xdr } = buildSacTransfer({
  source: payerPublicKey, // G…, the account that pays and signs
  sequence: account.sequenceNumber(), // from the node
  destination: destination.wAddress, // the W… address from muxpay.destinations.create
  asset: new Asset("MUXUSD", issuerPublicKey),
  amount: 25_0000000n, // 25 units of an asset with 7 decimals, in base units
  networkPassphrase: Networks.TESTNET,
});
```

## Install

The entry point imports `@stellar/stellar-sdk`, an **optional peer dependency** (17.3.0 or later). Install it yourself where you use the helper; the rest of the SDK does not need it. In the R-04 measurements, 17.3.0 and later paid a `W…` address, and 17.2.1 and 16.4.1 failed ([technical validation](../research/technical-validation.md), section 12).

```bash
npm install @stellar/stellar-sdk
```

## `buildSacTransfer(input)`

Builds one unsigned transaction with one Stellar Asset Contract `transfer` operation to a `W…` muxed contract address. It wraps `TransactionBuilder.addSacTransferOperation`.

| Field | Type | Required | Meaning |
|---|---|---|---|
| `source` | `string` | yes | The payer's **public** `G…` address. A secret key (`S…`) is refused, and so is a muxed account |
| `sequence` | `string` | yes | The account's current sequence number, a decimal string. Take it from the node (`getAccount`) |
| `destination` | `string` | yes | The `W…` address (CAP-84, SEP-23). A plain `C…` or `G…` address is refused |
| `asset` | `Asset` | yes | The asset to send, an `Asset` of `@stellar/stellar-sdk`. Any issued asset or the native one |
| `amount` | `bigint \| string` | yes | A positive integer in **base units**, from 1 to 2^63 − 1. A `number` is refused: it loses precision |
| `networkPassphrase` | `string` | yes | `Networks.TESTNET`, for example. There is no default, so a transaction can never be built for the wrong network by accident |
| `fee` | `string` | no | The maximum fee per operation, in stroops. Default `BASE_FEE` (100) |
| `timeoutSeconds` | `number` | no | How long the transaction stays valid. Default 120 |
| `sorobanFees` | `SorobanFees` | no | Resource limits and fee, to override the defaults of `addSacTransferOperation` |

It returns `{ transaction, xdr }`:

| Field | Meaning |
|---|---|
| `transaction` | A `Transaction` of `@stellar/stellar-sdk` with **no signatures**. Call `transaction.sign(keypair)` |
| `xdr` | The same transaction, base64 XDR, still unsigned. Hand it to a signer that works with XDR, such as a wallet or a hardware device |

Everything is validated before anything is built; a refusal throws a [`SacTransferError`](#errors).

### Amounts

An amount is in the asset's **base units**: a whole number with no decimal point. A classic Stellar asset has 7 decimals, so 25 units are `250000000`. The asset's `decimals` is in the [`Asset`](api-reference.md#assets) record the API returns. Convert with integers, not floating point:

```ts
function toBaseUnits(value: string, decimals: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (match === null || (match[2] ?? "").length > decimals) throw new RangeError(`Not an amount with at most ${decimals} decimals: ${value}`);
  return BigInt(match[1] + (match[2] ?? "").padEnd(decimals, "0"));
}

toBaseUnits("25", 7); // 250000000n
toBaseUnits("0.5", 7); // 5000000n
```

## Paying a destination, from start to finish

The helper builds; you sign and submit. This is the program that sent the demo's testnet payments, reduced to the steps.

```ts
import { Asset, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { buildSacTransfer } from "@muxpay/sdk/stellar";

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const payer = Keypair.fromSecret(process.env.PAYER_SECRET!); // from your secret store, held only for this call

// 1. The sequence number comes from the node.
const account = await server.getAccount(payer.publicKey());

// 2. Build. Nothing is signed yet.
const { transaction } = buildSacTransfer({
  source: payer.publicKey(),
  sequence: account.sequenceNumber(),
  destination, // the W… address of the customer's destination
  asset: new Asset("MUXUSD", issuerPublicKey),
  amount: 25_0000000n,
  networkPassphrase: Networks.TESTNET,
});

// 3. Sign with the payer's own key.
transaction.sign(payer);

// 4. Submit, then wait for the ledger.
const sent = await server.sendTransaction(transaction);
if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") throw new Error(`The node did not accept the payment: ${sent.status}`);

for (let attempt = 0; attempt < 30; attempt++) {
  const result = await server.getTransaction(sent.hash);
  if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    console.log("paid in ledger", result.ledger, "tx", sent.hash);
    break;
  }
  if (result.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`The payment ${sent.hash} failed on the network.`);
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
```

Then MuxPay sees it: the indexer reads the transfer from the ledger and books a `confirmed` payment for the customer behind the mux id, usually within a few ledgers, and your [webhook](webhooks.md) fires. Read it with `muxpay.payments.list({ customerId })`.

Things the code above relies on:

- The payer account must exist, hold the asset (a trustline and a balance for an issued asset) and have XLM for the fee.
- The default resource limits of `addSacTransferOperation` are what the testnet runs of the demo used. If a transfer fails for resources, pass `sorobanFees`.
- The transaction is valid for `timeoutSeconds` (120 by default). If it expires before it lands, build a new one with a **fresh sequence**: do not resubmit the old one.
- `sendTransaction` answering `PENDING` means "accepted for a ledger", not "paid". Wait for `getTransaction` to say `SUCCESS`.

### The key

The helper takes a public key and returns something unsigned on purpose: MuxPay never needs a customer's or a payer's secret. How *you* hold the payer's key is your design. Keep it in a secret manager or a signing service, load it only for the length of one payment, and never log it or put it in an error. The [key management notes](../security/key-management.md) cover the rest.

To sign elsewhere, pass `xdr` to the signer and submit the signed result. Rebuild the transaction from the signed XDR with `TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET)`.

## Errors

A refusal throws `SacTransferError`, a `MuxPayError` with a stable `code`. Messages never repeat the rejected input, so a secret key passed by mistake is not echoed.

```ts
import { buildSacTransfer, SacTransferError } from "@muxpay/sdk/stellar";

try {
  buildSacTransfer({ /* … */ });
} catch (error) {
  if (error instanceof SacTransferError && error.code === "invalid_destination") {
    // the address was not a W… muxed contract address
  }
  throw error;
}
```

| `code` | Cause |
|---|---|
| `invalid_input` | The input is not an object |
| `invalid_source_account` | `source` is not a `G…` public key. This includes a secret key, which is refused rather than used |
| `invalid_sequence` | `sequence` is not a non-negative decimal string within 2^63 − 1 |
| `invalid_destination` | `destination` is not a valid `W…` muxed contract address |
| `invalid_asset` | `asset` is not an `Asset` of `@stellar/stellar-sdk` |
| `invalid_amount` | `amount` is not a positive integer from 1 to 2^63 − 1 as a `bigint` or a digit string |
| `invalid_network_passphrase` | The passphrase is empty or not a string |
| `invalid_fee` | `fee` is not a decimal string from 1 to 2^32 − 1 |
| `invalid_timeout` | `timeoutSeconds` is not a positive whole number |
| `invalid_transaction` | `sorobanFees` is not an object, or the Stellar SDK could not build the transaction (`error.cause` has its error) |

## Not in scope

The helper does not read the node, estimate fees, sign, submit, wait for confirmation or retry. It does not build a transfer to a plain `C…` or `G…` address, either: use `TransactionBuilder` directly for those. It supports a classic or native asset through its SAC; a custom Soroban token that is not a SAC is not covered.
