# Execution Plan

Status: the plan the work has followed since development began on 2026-12-18 (the owner told us to start; it was not signed off as a separate document). Progress is on the GitHub issues, not in this file. Planning date 2026-12-17 (Thursday). Deadline **2026-12-29 20:00 UTC** (stated by the owner, A-05); target submission **before 12:00 UTC** on the 29th; feature freeze **2026-12-28 12:00 UTC**.

Source of truth for tasks: `planning/issues/*.toml` (101 issues). Generated table with dependencies and parallel levels: [issue-index.md](issue-index.md). Dependency and priority validation is automated (`scripts/planning/github_planning.py validate`).

## The honest capacity picture

| Measure | Value | Note |
|---|---|---|
| Issues | 101 | P0 53, P1 31, P2 13, P3 4 |
| P0 effort | **31.75 ideal days** | One builder, no calibration data |
| P0 + P1 effort | 45.75 ideal days | |
| P0 critical path | **8.75 ideal days** | `F-02 → C-06 → R-01 → S-03 → I-01 → I-02 → I-03 → I-05 → DM-01 → DM-03 → DM-04 → RL-01` |
| Build window | 18–28 Dec, 11 calendar days | Weekends included |
| Slack on the critical path | about 2 days | Any slip on that chain moves the deadline |

Effective capacity = days × focus factor × builders × assistance factor. Without any assistance factor and with a focus factor of 0.7, **one builder delivers about 7.7 ideal days** in the window, two about 15, three about 23, four about 31. **The full P0 list does not fit one or two builders unless implementation is substantially accelerated.** An acceleration factor (for example from AI-assisted coding) is plausible but **unmeasured here**; do not plan on it before the calibration gate below proves it.

Planning rule: estimates are ideal days for one builder, guesses made before any code exists. After two days, **recompute velocity** (ideal days of closed issues per calendar day) and rescale this plan at Gate G1.

## Parallel tracks

| Track | Issues (in order) | Needs |
|---|---|---|
| A. Chain and indexer | C-02, C-06 → R-01 → R-03, S-01..S-03 → I-01..I-05 → I-06..I-09 | F-02 first |
| B. Backend and API | R-05 → B-01 → B-02 → B-03 → B-04..B-07 → W-01..W-05 → K-01..K-04 | A for S-02 (B-06), P-02 (B-07) |
| C. Foundation, demo, quality | F-02..F-08, QA-02 → DM-01..DM-04, QA-01, QA-03 → RL-01, RL-03 | A and B for DM-01 |

With one builder these become a single queue ordered by the critical path first, then Track B, then Track C.

## Day-by-day (two-builder plan, if capacity allows)

| Day | Date | Focus | Gate |
|---|---|---|---|
| D0 | Thu 12-17 | Planning approved; owner decisions Q-01, Q-03, Q-04, Q-08 | |
| D1 | Fri 12-18 | F-02, F-03, F-06, C-02, C-06, R-05, R-06, F-01 (if approved) | |
| D2 | Sat 12-19 | **R-01 spike**, C-01, C-03, S-01, S-02, F-05, F-07 | **G0 end of day: E-01 passes or stop and re-plan** (**G0 passed on 2026-12-18**, a day early, see VF-21; the plan above keeps its original dates) |
| D3 | Sun 12-20 | R-03, R-08, S-03, B-01, C-04, C-05, start B-02 | **G1: M1 and M2 done; compute velocity; apply cut ladder if behind** |
| D4 | Mon 12-21 | B-02, I-01, QA-02, P-01 | M3 exit |
| D5 | Tue 12-22 | I-02, I-03, P-02, B-03 | |
| D6 | Wed 12-23 | I-04, I-05, B-04, B-05 (+ I-06, I-07 if time) | M4 exit |
| D7 | Thu 12-24 | B-06, B-07, P-04 | **G2: dashboard go/no-go; webhook scope check** |
| D8 | Fri 12-25 | W-01..W-04, K-01, K-02 | |
| D9 | Sat 12-26 | W-05, K-03, K-04, start DM-01 | M6 exit |
| D10 | Sun 12-27 | DM-01..DM-03, QA-03, QA-01, dashboard if go | M7 exit |
| D11 | Mon 12-28 | DM-04, QA-05, QA-08; **freeze 12:00 UTC**; RL-03 rehearsal from a clean clone | |
| D12 | Tue 12-29 | RL-01 submission before 12:00 UTC; buffer until 20:00 UTC | **Deadline 20:00 UTC** |

## Cut ladder (apply in order when Gate G1 or G2 shows the plan does not fit)

"Removed" is relative to the full plan. Only P0 removals reduce the **P0 load** (31.75 ideal days).

| Cut | What changes | Removed (ideal days) | P0 load after | Cost to the story |
|---|---|---|---|---|
| 1 | Dashboard stays out; terminal feed (DM-05) instead. Already P1 | 0 | 31.75 | Less visual demo |
| 2 | Drop P1 robustness items: reconciliation (P-04), audit log (B-11), rate limiting (B-10), delivery log API (W-06), API idempotency keys (B-08), gap detection and RPC hardening (I-06, I-07), vault verification (S-05) | 4.25 (all P1) | 31.75 | Weaker robustness claims; indexer idempotency remains |
| 3 | Drop webhooks from the MVP (W-01..W-05, DM-02) | 3.75 | 28.0 | **Loses a differentiator against vault-only projects**; demo step 9 removed |
| 4 | Drop the SDK; demo calls REST with `fetch` (K-01..K-04) | 2.0 | 26.0 | **Loses "TypeScript SDK" from the pitch** |
| 5 | Move QA-01 and F-08 to P1 (polish) | 0.75 | 25.25 | Less test and config polish |

**Even after every cut, about 25.25 ideal days of P0 remain.** That needs roughly three to four builders without any assistance factor, or two builders with an assistance factor of about 1.7 or more. Cuts 3 and 4 remove what distinguishes MuxPay from the same-hackathon vault projects, so decide them **early** (Gate G1) with measured velocity, and tell the owner before applying them. If the owner prefers a smaller thesis, the honest alternative is to drop Track B's SDK and webhooks up front and spend the time on indexer correctness and the demo.

## Dependency highlights

- **Blocks everything**: F-02 (workspace), R-01 (E-01). If R-01 fails, ADR-0006/0007/0008 and the demo plan change.
- **Can start immediately** (no dependencies): C-01, C-02, F-01, F-02, F-12, R-06, R-07.
- **Block the MVP**: all P0 issues; the critical path above.
- **Optional for the hackathon**: all P2 and P3, plus the P1 list in Cut 2.
- Parallelizable once F-02 and B-01 exist: S-01..S-03 (Track A) with B-02..B-05 (Track B).

## Risks to the schedule

| Risk | Mitigation |
|---|---|
| E-01 fails or behaves differently than documented | G0 gate on D2; fall back to M-address (CAP-67) design only with owner approval |
| Stack incompatibility (R-05) | Fallbacks pre-selected in ADR-0002, 0003, 0005 |
| Capacity below the P0 load | Velocity check at G1; cut ladder |
| Public RPC instability during demo | Failover list; pre-recorded evidence |
| Owner shared with another hackathon project | Open question Q-03 |
| Late discovery of rule requirements | R-06 on D1 |

## Definition of Done for the plan

Approved by the owner; Q-01 resolved (repository published or explicitly deferred); issues created on GitHub and counts verified; G0 calendar set.
