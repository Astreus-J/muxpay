# @muxpay/stellar

Status: **Partly implemented**. Implemented: `W...` address codec (S-02). Planned: RPC client (S-01), SAC event parser (S-03), network and asset helpers (S-04), vault verification (S-05).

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

Related issues: S-01..S-05
