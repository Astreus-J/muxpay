# infrastructure/scripts

Status: **Partly implemented**.

Operational scripts.

- `auth-timing.py`: measures whether bad API credentials can be told apart by response time. Manual tool, not a CI gate (timing on shared runners is too noisy). See [the audit](../../docs/security/audit-2026-12-18.md).

Related issues: F-06, C-05
