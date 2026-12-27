#!/usr/bin/env node
// Deploys a MuxPayVault on Stellar testnet and checks it against the build output (issue C-05).
// All the logic is in packages/stellar (src/vault-deploy.ts), where it is tested; build first: npm run build:packages.
// Usage: MUXPAY_DEPLOYER_SECRET=<seed> node scripts/deploy-vault.mjs --owner G... --operator G... --treasury G...
//        node scripts/deploy-vault.mjs --help
import { runDeployCli } from "@muxpay/stellar";

process.exitCode = await runDeployCli({
  argv: process.argv.slice(2),
  env: process.env,
  cwd: process.cwd(),
  io: { out: (line) => console.log(line), err: (line) => console.error(line) },
});
