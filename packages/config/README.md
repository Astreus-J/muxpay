# @muxpay/config

Status: **In progress**. TypeScript presets (F-03) and the Vitest preset (F-05) are in place; ESLint and Prettier arrive with F-04.

Shared TypeScript, Vitest, ESLint and Prettier presets.

- `tsconfig.*.json`: TypeScript presets, extended by every workspace.
- `src/vitest-preset.ts`: test tags (`integration`, `testnet`) and coverage settings, used by the root `vitest.config.mts`. See [running tests](../../docs/development/conventions.md#running-tests).

Related issues: F-03, F-04, F-05
