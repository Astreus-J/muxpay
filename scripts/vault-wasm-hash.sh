#!/usr/bin/env bash
# Builds the MuxPayVault wasm with the Stellar CLI and prints its SHA-256.
# The hash is what MuxPay allow-lists to recognise an unmodified vault (MUXPAY_VAULT_WASM_HASHES).
# Usage: scripts/vault-wasm-hash.sh [--no-build]
set -euo pipefail
cd "$(dirname "$0")/../contracts/vault"
if [[ "${1:-}" != "--no-build" ]]; then
  stellar contract build >&2
fi
wasm="target/wasm32v1-none/release/muxpay_vault.wasm"
[[ -f "$wasm" ]] || { echo "missing $wasm; run without --no-build" >&2; exit 1; }
sha256sum "$wasm" | awk '{print $1}'
