# Classic deposits: `M...` addresses and memos through the same pipeline

Status: researched 2026-12-24 (P-08, experiment E-06, hypothesis H-04 of [technical-validation](technical-validation.md)). Findings are measured on the public testnet; the design in section 4 is a **proposal** for the owners to decide, not something built. P-08 is not scheduled for the hackathon.

## 1. The answer

H-04 said that classic payments to a `G...` or `M...` account emit the same `transfer` event shape, so the same indexer could later serve `M...` deposits. Measured: **the shape is the same and the parser already reads most of it, but the pipeline is not unchanged.** Three things differ:

1. **The money does not go to a vault.** A classic payment cannot target a contract (VF-08), so a classic deposit lands on a classic account (`G...`) that the operator controls. The event's `to` is that `G...`. Today the matcher knows vaults (`C...` contracts) only, so every one of these events is ignored as `not_a_vault`.
2. **The id comes in three shapes.** `to_muxed_id` is a `u64` for an `M...` destination and for `MEMO_ID`, a string for `MEMO_TEXT` and bytes for `MEMO_HASH` and `MEMO_RETURN`. MuxPay's ids are `u64` (ADR-0008), so the parser refuses the other two as `unsupported_muxed_id_type`.
3. **An `M...` id and a memo id look the same in the event.** Both are a `u64` next to the same `G...`. They cannot be told apart, so they must be one namespace per account.

## 2. What was captured

`scripts/spikes/p08-capture-classic-deposits.mjs` is read-only (no keys, nothing sent, testnet only). It scanned 60,000 `transfer` events of ledgers 6,414,929 to 6,422,929; 46,672 of them had a classic account as `to`. For each class it looked up the transaction of the first event it met (`getTransaction`) and kept both. The events are in `packages/stellar/fixtures/classic-deposit-events-testnet.json`, untouched, and `packages/stellar/src/classic-deposit-events.test.ts` checks them against what the transaction says.

| What the event carries | Where it came from (read from the transaction) | Parser today |
|---|---|---|
| `to_muxed_id` `u64`, `to` is the account behind the `M...` | `payment` to an `M...`: the id **is** the `M...` id (checked by decoding the address) | `parsed`, `muxedId` set |
| `to_muxed_id` `u64` | `payment` to a `G...` with `MEMO_ID`: the id **is** the memo | `parsed`, `muxedId` set |
| `to_muxed_id` `u64`, with a text memo on the transaction | `payment` to an `M...` with `MEMO_TEXT "loan 2"`: the id is the `M...` id (2), the memo is dropped | `parsed`, `muxedId` set |
| `to_muxed_id` string | `payment` to a `G...` with `MEMO_TEXT`: the id **is** the text | `unrecognized` (`unsupported_muxed_id_type`) |
| `to_muxed_id` bytes | `payment` to a `G...` with `MEMO_HASH`: the id is the 32 bytes. A `createAccount` with `MEMO_HASH` does the same | `unrecognized` (`unsupported_muxed_id_type`) |
| `to_muxed_id` `u64`, no memo | `invokeHostFunction`: a contract call whose transfer went to a `G...` with an id. The call's arguments were not decoded | `parsed`, `muxedId` set |
| none (the value is the amount alone) | a plain `payment` to a `G...` with no memo: the control | `parsed`, `muxedId` null |

What this shows against CAP-67:

- The id of an `M...` destination wins over the memo (the `MEMO_TEXT "loan 2"` case). The sample with a `MEMO_ID` next to an `M...` has the same value in both, so it does not tell them apart; only the text memo case proves the precedence.
- The memo reaches the event for `payment` and for `createAccount`, both kept in the fixture. The CAP lists more operations. A path payment was met in the final scan only without a memo; an earlier run of the same script also met one with a text memo, but that sample is not in the fixture, so the forwarding for path payments is reported here and not kept as evidence.
- Not captured: `MEMO_RETURN`. It was not found in the scan and the CAP says it is indistinguishable from `MEMO_HASH` in the event, so there is nothing to tell apart; it is not verified.
- Not examined: events whose `from` or `to` is a liquidity pool (`L...`) or a claimable balance, which the scan also saw, and what the parser does with them.

## 3. What MuxPay does with a classic deposit today

Read from `payment-matcher.ts`, `match-decision.ts` and `sac-event.ts`:

- A payment of a registered asset to an `M...` or a `G...` with a `MEMO_ID`: parsed, then `decideMatch` looks up `to` among the verified vaults, finds none and **ignores it** (`not_a_vault`). The raw event is kept. No payment, no journal, no webhook.
- With a `MEMO_TEXT` or `MEMO_HASH`: the parser returns `unrecognized` and the matcher logs one warning per reason per page (`unrecognized event of a registered SAC; stored raw, no payment`), also with no payment.
- Nothing is lost: the raw event stays, and the indexer already reads every transfer of a registered asset (the `getEvents` filter names the asset's SAC, not the vault), so the classic events are already arriving. What is missing is a registry that says which `G...` is ours.

## 4. Proposal: what would have to change

### 4.1 A registry for the classic account

A `deposit account` is a classic address of a tenant, on a network, holding some registered assets, with the same lifecycle as a vault (pending, verified, disabled). Two ways to model it:

| | A. Put it on the vault (`vaults.classic_account`) | B. A table of its own (`deposit_accounts`) |
|---|---|---|
| Customer's id | One id works as `W...`, as `M...` and as a memo | Each deposit account has its own ids |
| Ledger | Money sits in two places under one holdings account | `classic_holdings` account type apart from `vault_holdings` |
| Reconciliation (P-04) | Compares the contract's balance with holdings that now include the classic account | The classic account is compared on its own (`balance(G)` on the SAC) |
| Outflows (I-09) | A vault's outflows are guarded contract calls; a classic account's are ordinary payments by whoever holds its key | The two are kept apart |
| Cost | Fewer tables, a blurrier model | New table, new account type, a matcher branch |

Recommendation: **B.** A vault's guarantees (verified Wasm, `withdraw` and `sweep` only to a fixed treasury) do not exist for a classic account, and a subledger that mixes the two would report them as one balance. B keeps what each place can promise separate and lets a customer have a `W...` and an `M...` that are different destinations. This is the owners' decision.

### 4.2 Identifying the customer

- **`u64` ids (`M...` and `MEMO_ID`)** share one namespace per account, because the event cannot tell them apart. They would be allocated like the vault's (ADR-0008) and matched by `(account, id)`. The `M...` address is derived from the account and the id (SEP-23 style: no extra column).
- **`MEMO_TEXT`** can be matched too, if a customer is given a short reference (28 bytes at most) unique in the account. That is a new column, a new kind of destination and a user-visible rule; it is not needed for a first version.
- **`MEMO_HASH` and `MEMO_RETURN`** are not meant to carry a person's reference. Treat them as **unattributed**, with the value kept as evidence, so an administrator can assign them (P-07).
- A deposit with no memo and no `M...` is unattributed, as a plain transfer to a vault is today.

### 4.3 Code

| Where | Change |
|---|---|
| `packages/stellar/src/sac-event.ts` | Carry the id as `{ kind: "u64" \| "text" \| "bytes", value }` instead of refusing text and bytes; keep `muxedId` for the `u64` case so the vault path does not change |
| Prisma, migration | `deposit_accounts` (tenant, network, address, status), its assets, and ids for its destinations; `payments` gets the account it arrived at |
| `match-decision.ts` | `decideMatch` also looks `to` up among the deposit accounts; the `u64` is matched as `(account, id)`; text and bytes become unattributed, with the memo kept |
| Ledger (ADR-0015) | `classic_holdings` account type; the payment journal credits it instead of `vault_holdings` |
| Reconciliation (P-04) | Compare the classic account's SAC balance with its holdings |
| API and docs | Register and verify a deposit account; show the `M...` of a destination; say that a payer's wallet must support `M...` (SEP-23) or send a memo id |

Rough size, an estimate and not a measurement: about 5 ideal days, most of it the ledger and reconciliation work.

### 4.4 Risks to decide on

- **A payer whose wallet does not support `M...` can only use a memo.** A product that offers `M...` only would turn those payers away; one that offers a memo id needs the customer to copy it correctly, and a wrong or missing one lands as unattributed. How common each case is was not measured.
- **The classic account is a key someone holds.** Unlike the vault, nothing in the chain restricts where its money goes. That belongs in the threat model before the feature exists.
- **Volume does not change.** The indexer already reads every transfer of the registered assets, so reading classic events adds none; what grows is the share that becomes a payment, which is the costly part of matching (the QA-07 volume test measures it).

## 5. Decisions for the owners

1. Is a classic deposit account part of MuxPay at all, or are `W...` addresses the product (P-08 is P3, future)?
2. If yes, model A or B (section 4.1)?
3. Which id kinds: `u64` only, or text references as well (section 4.2)?
4. How to present the `M...` and the memo id to a customer, given section 4.4.
