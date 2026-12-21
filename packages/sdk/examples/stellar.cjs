// Sample CommonJS consumer of the optional sender helper:
// node packages/sdk/examples/stellar.cjs (after npm run build -w @muxpay/sdk).
// The helper never signs and never receives a key. It returns an unsigned transaction and its XDR;
// the caller signs with its own keypair, e.g. `transaction.sign(payerKeypair)`, and submits it.
const { Asset, encodeMuxedContractAddress, Networks, StrKey, TransactionBuilder } = require("@stellar/stellar-sdk");
const { buildSacTransfer } = require("@muxpay/sdk/stellar");

// Public addresses only; this sample generates no keys and touches no network.
const payerAddress = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const issuerAddress = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
const destination = encodeMuxedContractAddress("CD2ZKRSCM3KRVVDG4WRBTGESO4WJAUGP4JYCHD6MSMYU6XPH4SDNL7DG", "1001");

const { transaction, xdr } = buildSacTransfer({
  source: payerAddress,
  sequence: "1",
  destination,
  asset: new Asset("MUXUSD", issuerAddress),
  amount: "250000000",
  networkPassphrase: Networks.TESTNET,
});

const decoded = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
const unsigned = transaction.signatures.length + decoded.signatures.length;
if (unsigned !== 0 || transaction.operations.length !== 1) throw new Error("the helper returned a wrong or signed transaction");

// The caller's own signing step, outside the helper:
// transaction.sign(payerKeypair);
process.stdout.write(`stellar-cjs: ops=${transaction.operations.length} unsigned=${unsigned}\n`);
