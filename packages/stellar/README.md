# @muxpay/stellar

Status: **Partly implemented**. Implemented: `W...` address codec (S-02), SAC event parser (S-03). Planned: RPC client (S-01), network and asset helpers (S-04), vault verification (S-05).

Stellar integration with no framework dependencies. Real captured events and test vectors live in `fixtures/`.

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

Turns one RPC `getEvents` entry into a `NormalizedTransfer`, or says why it could not. Pure and synchronous: it never throws, whatever it is given.

```ts
import { parseSacEvent } from "@muxpay/stellar";

const result = parseSacEvent(rpcEvent, registeredSacIds); // a Set of C... ids, or a predicate
switch (result.status) {
  case "parsed": // result.transfer: { kind, eventId, ledger, contractId, asset, from, to, amount: bigint, muxedId: bigint | null, ... }
  case "ignored": // result.reason: unregistered_contract | not_a_contract_event | other_event_type
  case "unrecognized": // result.reason and result.detail; store the raw event and count it, never guess
}
```

- **Only registered contracts are trusted.** Other contracts emit `transfer` events of other shapes; they are `ignored`.
- **Accepted shapes** (a registered SAC, `type: "contract"`): `transfer` with 4 topics `[transfer, from, to, asset]` and `mint` with 3 topics `[mint, to, asset]`; the value is an `i128`, or a map with exactly `amount` (`i128`) and `to_muxed_id` (`u64`).
- **Amounts** are `bigint`, exact for any i128 (tested at 2^127 - 1) and never negative. **Mux ids** are `bigint`; `0n` is a real id and differs from `null` (no mux id).
- **`to`** is the underlying `C...` or `G...` address, never the `W...`. Rebuild the `W...` with `encodeWAddress(to, muxedId)` if you need it.
- **Real SACs also emit `to_muxed_id` as text or bytes** (VF-47). MuxPay only allocates `u64` ids, so those events are `unrecognized` (`unsupported_muxed_id_type`). The parser does not turn them into a plain transfer, and does not fail the run.
- `burn` and `clawback` of a registered SAC are `ignored` (`other_event_type`) until I-09.
- Results never contain the raw input.

Fixtures in `fixtures/`: `sac-events-testnet.json` (50 real testnet events of every shape seen, captured with `scripts/spikes/s03-capture-events.mjs`) and `cap84-sac-transfer-event.json` (the E-01 transfer to a vault).

Related issues: S-01..S-05
