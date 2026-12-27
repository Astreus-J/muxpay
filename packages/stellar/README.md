# @muxpay/stellar

Status: **Partly implemented**. Implemented: RPC client (S-01), `W...` address codec (S-02), SAC event parser (S-03), network presets and SAC asset helpers (S-04), vault verification (S-05).

Stellar integration with no framework dependencies. Real captured events and test vectors live in `fixtures/`.

## Networks and SAC assets (S-04)

`NETWORKS` has the two presets (`testnet`, `mainnet`): the passphrase and a default RPC (testnet only; a mainnet deployment picks its provider). The API's configuration takes both from here.

A Stellar Asset Contract's id is a function of the network and the asset, and its own storage says which asset it wraps. The helpers check both:

```ts
import { checkSacContract, deriveSacContractId, judgeSacInstance } from "@muxpay/stellar";

deriveSacContractId({ type: "credit", code: "MUXUSD", issuer }, "testnet"); // "CBOA6VGD..."; { type: "native" } is the XLM SAC

const verdict = await checkSacContract(rpc, contractId, "testnet", claimedAsset /* optional */);
// { ok: true, asset, decimals, latestLedger }
// { ok: false, reason: "not_found" | "not_sac" | "asset_mismatch" | "wrong_network", latestLedger }
```

| `reason` | Meaning |
|---|---|
| `not_found` | no live instance: never deployed, or the entry expired |
| `not_sac` | a Wasm contract (a vault, a token that is not a SAC) or an executable this code does not know |
| `asset_mismatch` | a SAC, but of another asset than the one claimed |
| `wrong_network` | a SAC whose id is not its asset's id on this network, which is what a node on another network answers |

`judgeSacInstance` is the same decision on a lookup already made (the API reads through its own injected reader). A node failure is the RPC client's error, never a verdict. An invalid asset code or issuer is a `SacAssetError`. The derivation is checked against the ids the testnet gave to real assets (`fixtures/`) and the published ids of the native asset on both networks; `src/sac-asset.testnet.test.ts` (tag `testnet`, read-only) repeats it against the public RPC.

## RPC client (S-01)

A typed client for Stellar RPC that the indexer can use without knowing about retries, timeouts or failover. No Nest imports; logging goes through an injected interface.

```ts
import { RpcClient, RpcOutOfRangeError, RpcLimitError } from "@muxpay/stellar";

const rpc = new RpcClient({
  endpoints: ["https://primary.example/", "https://fallback.example/"], // ordered by preference
  headers: { "x-api-key": process.env.RPC_KEY ?? "" },                  // optional, never logged
  logger,                                                                // optional: { debug, info, warn, error }(message, fields?)
});

const page = await rpc.getEvents({ startLedger, endLedger, filters: [{ type: "contract", contractIds }], limit: 1000 });
// page.events are the raw RPC entries, ready for parseSacEvent. Store page.cursor after every page, even an empty one.
```

Methods: `getEvents`, `getHealth`, `getLatestLedger`, `getVersionInfo`, `getLedgerEntries(keys)`, plus `endpointStatus()` for metrics. Every call takes `{ signal }` to cancel.

| Error (`kind`) | Meaning | Retried | What the caller does |
|---|---|---|---|
| `RpcUnavailableError` (`unavailable`) | every attempt failed: timeout, network, HTTP 408/429/5xx, JSON-RPC internal error, or a body that is not what the method promises | yes, up to `maxAttempts` | try again later; `reason` and `endpointsTried` say why and where |
| `RpcOutOfRangeError` (`out_of_range`) | `startLedger` or cursor outside the node's window, with its `oldestLedger` and `latestLedger` | no | this is the gap signal (VF-29); decide where to resume |
| `RpcLimitError` (`limit`) | the node refused the request as too heavy (`-32001`) | no | shrink the ledger span and ask again |
| `RpcRequestError` (`request`) | bad parameters, unknown method, HTTP 4xx, a redirect, or a request the client refuses before sending (cursor together with a ledger range, `limit` above 10000, more than 5 filters or contract ids) | no | fix the caller; it will not succeed on retry |
| `RpcAbortedError` (`aborted`) | the caller's signal fired | no | stop |

Behavior worth knowing:

- **Defaults:** 10 s per attempt, 4 attempts per call, an endpoint leaves rotation after 3 consecutive failures for 30 s. Retry delay is exponential from 200 ms to 5 s, between half and the whole of each step (so retries never fire back to back), and at least `Retry-After` (capped) on 429 and 5xx.
- **Failover is ordered.** Each attempt goes to the first endpoint that is in rotation. After the cooldown the preferred endpoint is tried again; if it fails it goes straight back out after one failure, and a success resets it. Only failures of the node count (network, timeout, 5xx, 429, a bad body, internal error). An answer such as out-of-range, limit or a rejected request means the node is up and never counts.
- **An out-of-range answer is not sent to another endpoint.** Endpoints may sit at different tips or windows; the caller gets the typed error with that node's range.
- **Nothing sensitive is logged or put in an error.** Endpoints appear as `<index>:<origin>` only (a provider key often lives in the path), and request parameters and headers never appear. Text that came from the node is stripped of control characters and truncated.
- **No redirects.** A redirect would carry the headers to another origin; it is reported as a request error.
- **https only**, except loopback or `allowInsecureHttp`.
- **Not in the client:** comparing `latestLedger` across endpoints to catch a stale or hostile node (T-04) belongs with the health check, and I-07 decides what the loop does with each error.
- **Why `fetch` and not the SDK's `rpc.Server`:** see VF-48.

## W addresses (S-02)

Offline and pure: no network, no configuration. Mux ids are `bigint` because ids go up to 2^64 - 1 and a `number` loses precision above 2^53.

```ts
import { encodeWAddress, decodeWAddress, isValidWAddress } from "@muxpay/stellar";

const w = encodeWAddress("CD2Z...L7DG", 1001n); // "WD2Z...F55Y"
decodeWAddress(w); // { contractId: "CD2Z...L7DG", id: 1001n }
isValidWAddress(w); // true; never throws
```

- `encodeWAddress(contractId, id)` throws `InvalidWAddressError` (`reason`: `invalid_contract_id` or `invalid_mux_id`) for a contract id that is not a valid `C...` strkey, and for an id that is not a `bigint` from 0 to 2^64 - 1. A `number` is refused on purpose, even a small one.
- `decodeWAddress(w)` throws `InvalidWAddressError` (`invalid_w_address`) for a wrong length, character, checksum, version byte or trailing bit, and for any other strkey type. Input is matched exactly: no trimming, no lower case.
- The error never repeats the rejected input.

The codec wraps the `StrKey` helpers of `@stellar/stellar-sdk` 17.3.0 and later. The tests do not trust the SDK alone: they check it against the SEP-23 vectors (`fixtures/sep23-muxed-contract-vectors.json`), against the address the testnet accepted in experiment E-01, and against a second implementation written from the specification text.

## SAC event parser (S-03)

Turns one RPC `getEvents` entry into a `NormalizedTransfer` (or, for a `burn` and a `clawback`, a `NormalizedRemoval`), or says why it could not. Pure and synchronous: it never throws, whatever it is given.

```ts
import { parseSacEvent } from "@muxpay/stellar";

const result = parseSacEvent(rpcEvent, registeredSacIds); // a Set of C... ids, or a predicate
switch (result.status) {
  case "parsed": // result.transfer: { kind, eventId, ledger, contractId, asset, from, to, amount: bigint, muxedId: bigint | null, ... }
  case "removal": // result.removal: { kind: "burn" | "clawback", eventId, ledger, contractId, asset, from, amount: bigint, ... }
  case "ignored": // result.reason: unregistered_contract | not_a_contract_event | other_event_type
  case "unrecognized": // result.reason and result.detail; store the raw event and count it, never guess
}
```

- **Only registered contracts are trusted.** Other contracts emit `transfer` events of other shapes; they are `ignored`.
- **Accepted shapes** (a registered SAC, `type: "contract"`): `transfer` with 4 topics `[transfer, from, to, asset]` and `mint` with 3 topics `[mint, to, asset]`; the value is an `i128`, or a map with exactly `amount` (`i128`) and `to_muxed_id` (`u64`). A `burn` (`[burn, from, asset]`) and a `clawback` (`[clawback, from, asset]`) have 3 topics and an `i128` only.
- **Amounts** are `bigint`, exact for any i128 (tested at 2^127 - 1) and never negative. **Mux ids** are `bigint`; `0n` is a real id and differs from `null` (no mux id).
- **`to`** is the underlying `C...` or `G...` address, never the `W...`. Rebuild the `W...` with `encodeWAddress(to, muxedId)` if you need it.
- **Real SACs also emit `to_muxed_id` as text or bytes** (VF-47). MuxPay only allocates `u64` ids, so those events are `unrecognized` (`unsupported_muxed_id_type`). The parser does not turn them into a plain transfer, and does not fail the run.
- `burn` and `clawback` of a registered SAC are `removal`s (I-09): the amount left the balance of `from` and nobody received it. Any other shape of them is `unrecognized`, as for a transfer. The event filters (`buildSacEventFilters`) request both names.
- Results never contain the raw input.

Fixtures in `fixtures/`: `sac-events-testnet.json` (50 real testnet events of every shape seen, captured with `scripts/spikes/s03-capture-events.mjs`) and `cap84-sac-transfer-event.json` (the E-01 transfer to a vault).

Related issues: S-01..S-05
