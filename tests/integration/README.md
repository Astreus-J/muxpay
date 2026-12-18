# tests/integration

Integration tests live next to the code they test, tagged `integration` (see [conventions](../../docs/development/conventions.md#running-tests)), so they share the application's module paths and the Vitest project of their package.

The shared utilities (migrated test databases with per-test reset, Redis scoped by key prefix and a fake Stellar RPC node) are described in the [test harness](../../docs/development/conventions.md#test-harness) section.

Related issues: QA-02, I-05
