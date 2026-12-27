# Open Questions

Format follows the KZ planning method: each question states impact on the plan and the hypothesis adopted if unanswered. Owner of all questions is the project owner unless noted.

| ID | Question | Impact | Hypothesis adopted | Blocks |
|---|---|---|---|---|
| Q-01 | Where should the repository live: the authenticated personal account, or an organization? Local git identity and GitHub login differ. | Publishing, branch protection, commit authorship | Prepare locally; do not publish | F-01 and every GitHub step |
| Q-02 | Keep the name "MuxPay"? At least six public repositories use it, three in this hackathon. | Confusion with rivals; npm and domain availability; judging | Keep for the hackathon; decide before any public launch | R-07 |
| Q-03 | How many builders, and does the same team build the sibling OrbitPay project for the same deadline? | P0 load is 31.75 ideal days (see execution plan) | Two builders, no assistance factor assumed | Scope, cut ladder |
| Q-04 | Where are the official hackathon rules and submission requirements? Search found no page. | Evidence list, required artifacts, license and team rules | Dates as stated (A-05) | R-06, RL-01 |
| Q-05 | Who reviews the threat model and security implementation? | Quality of QA-05 and QA-09 | The owner | QA-05 |
| Q-06 | Vault: include owner transfer in the MVP? How is instance TTL (rent) handled? | Contract is non-upgradeable; an omission costs a redeploy | No owner transfer; extend TTL on each call. **Adopted in C-03 (2026-12-23)**: calls that change state renew the instance to 90 days when under 30; getters do not; the owner renews the Wasm code entry | C-01 |
| Q-07 | Incident contacts and escalation path for the operations docs. | Incident response completeness | Placeholder | none for the MVP |
| Q-08 | May we download and install Stellar CLI v30.1.0 (official release asset, Linux x86_64)? | Convenience; JS SDK can deploy instead | Not installed until approved | F-12 (optional) |
| Q-09 | Branch model | Workflow and branch protection | **Resolved 2026-12-18**: gitflow, `main` + `develop`, SemVer tags (ADR-0014) | F-01 |
| Q-10 | License and copyright holder. Apache-2.0 proposed. | Legal notice in LICENSE and README | Apache-2.0, "MuxPay contributors" | F-01 |
| Q-11 | Demo asset: self-issued testnet asset or a real testnet stablecoin? | Setup complexity and realism | Self-issued `MUXUSD` | C-06 |
| Q-12 | Is a hosted public demo needed, or is a recording plus reproducible repository enough? | Deployment work | Recording plus repository | none |
| Q-13 | May the `gh` token be refreshed with the `project` scope to create the board? | F-11 | **Resolved 2026-12-19**: token refreshed with `project`; the org refused project creation, so the board lives in a public personal project (`wallace-mht`), see [GitHub setup](github-setup.md#project-board) | F-11 |
| Q-14 | Are there constraints on third-party services (RPC provider accounts, GitHub Actions secrets for testnet keys)? | CI testnet job | Public testnet RPC; manual testnet workflow | QA-03 |
