# @muxpay/config

Status: **In progress** (F-03 TypeScript presets, F-04 ESLint/Prettier presets, F-05 Vitest preset, F-09 PR title check).

Shared TypeScript, Vitest, ESLint and Prettier presets.

- `tsconfig.*.json`: TypeScript presets, extended by every workspace.
- `src/vitest-preset.ts`: test tags (`integration`, `testnet`) and coverage settings, used by the root `vitest.config.mts`. See [running tests](../../docs/development/conventions.md#running-tests).
- `eslint.mjs`: flat ESLint config with type-aware rules, `@typescript-eslint/no-explicit-any` as error and `import-x/no-extraneous-dependencies`. Root `eslint.config.mjs` loads it with the repository root as `tsconfigRootDir`.
- `prettier.config.mjs`: shared Prettier settings. Root `prettier.config.mjs` re-exports it.
- `pr-title.mjs`: the PR title check run by `.github/workflows/pr-title.yml`. See [pull request titles](../../docs/development/conventions.md#pull-request-titles).

Run from the repository root:

```bash
npm run lint          # ESLint over the whole repository
npm run format:check  # Prettier check (format with npm run format)
```

ESLint test fixtures in `test/fixtures` prove that `any` and undeclared imports fail, and `test/pr-title.test.mjs` covers each title rule; run them with `npm run test -w @muxpay/config`.

Related issues: F-03, F-04, F-05, F-09
