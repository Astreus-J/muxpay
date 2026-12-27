#!/usr/bin/env bash
# Deploys the site (apps/landing: the landing page in two languages and the SDK documentation) to Vercel and checks that
# what went up answers.
#
# Usage:
#   scripts/deploy-landing.sh --dry-run    run every local check and print what would be done; touches nothing
#   scripts/deploy-landing.sh              deploy a PREVIEW (a URL of its own, the live site is not touched)
#   scripts/deploy-landing.sh --prod       deploy to PRODUCTION (the project's public domain)
#
# Before the first real run, sign in once, by hand, in your own terminal:
#   npx vercel@69.10.0 login
# or, for a machine without a browser, export a token you created in the Vercel dashboard:
#   export VERCEL_TOKEN=...        (the script never prints it and never writes it to a file)
#
# Optional settings (environment):
#   VERCEL_PROJECT       project name on Vercel, created on the first run          (default: muxpay-landing)
#   VERCEL_SCOPE         team slug, when the project belongs to a team rather than to your own account
#   VERCEL_ORG_ID +      both set: use that project as it is and skip the link step (what CI does)
#   VERCEL_PROJECT_ID
#   VERCEL_CLI_VERSION   version of the Vercel CLI that npx runs                   (default: 69.10.0)
#   VERCEL_BIN           path of a Vercel CLI you already installed; then npx is not used
#
# What it does, in order: it checks the Node version and the tools, runs scripts/check-landing.mjs and prettier on the
# page, checks that you are signed in, links the folder to the project, deploys, and then asks the new URL for the landing in both
# languages, three documentation pages, the stylesheets, the image and the security headers. It stops at the first thing that is wrong and says what to do.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LANDING="$ROOT/apps/landing"
VERCEL_CLI_VERSION="${VERCEL_CLI_VERSION:-69.10.0}"
PROJECT="${VERCEL_PROJECT:-muxpay-landing}"
PROD=0
DRY=0

log() { printf '%s\n' "$*" >&2; }
step() { printf '\n== %s\n' "$*" >&2; }
die() {
  log "ERROR: $*"
  exit 1
}

for arg in "$@"; do
  case "$arg" in
    --prod) PROD=1 ;;
    --dry-run) DRY=1 ;;
    -h | --help)
      sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//' >&2
      exit 0
      ;;
    *) die "unknown option: $arg (use --dry-run, --prod or --help)" ;;
  esac
done

# 1. Tools ---------------------------------------------------------------------------------------------------------
step "Tools"
command -v node >/dev/null || die "node not found (the repository needs Node 24)"
command -v curl >/dev/null || die "curl not found"
node_major="$(node -p 'process.versions.node.split(".")[0]')"
((node_major >= 20)) || die "Node $node_major is too old for the Vercel CLI (need 20 or newer; the repository uses 24)"
if [[ -n "${VERCEL_BIN:-}" ]]; then
  [[ -x "$VERCEL_BIN" ]] || die "VERCEL_BIN is set but $VERCEL_BIN is not executable"
  vc=("$VERCEL_BIN")
else
  command -v npx >/dev/null || die "npx not found (it comes with Node)"
  vc=(npx --yes "vercel@$VERCEL_CLI_VERSION")
fi
if [[ -n "${VERCEL_SCOPE:-}" ]]; then vc+=(--scope "$VERCEL_SCOPE"); fi
log "node $(node -v), Vercel CLI: ${VERCEL_BIN:-vercel@$VERCEL_CLI_VERSION}, project: $PROJECT, target: $([[ $PROD == 1 ]] && echo production || echo preview)"

# 2. The page itself -----------------------------------------------------------------------------------------------
step "The page"
[[ -f "$LANDING/index.html" && -f "$LANDING/pt-br/index.html" && -f "$LANDING/vercel.json" ]] \
  || die "apps/landing is incomplete (index.html, pt-br/index.html and vercel.json are required)"
node "$ROOT/scripts/site/build.mjs" --check >&2 || die "the documentation pages are out of date with docs/sdk (run: node scripts/site/build.mjs)"
node "$ROOT/scripts/check-landing.mjs" >&2 || die "the landing check failed; fix what it lists and run again"
if [[ -x "$ROOT/node_modules/.bin/prettier" ]]; then
  "$ROOT/node_modules/.bin/prettier" --check "$LANDING" >&2 || die "prettier found formatting problems in apps/landing (run: npx prettier --write apps/landing)"
else
  log "prettier is not installed here (run npm ci); skipping the formatting check"
fi
if [[ -n "$(git -C "$ROOT" status --porcelain -- apps/landing 2>/dev/null)" ]]; then
  log "note: apps/landing has changes that are not committed; the deploy uploads the files as they are on disk"
fi

if [[ "$DRY" == 1 ]]; then
  step "Dry run: nothing was sent"
  log "Would run, from $LANDING:"
  if [[ -z "${VERCEL_ORG_ID:-}" || -z "${VERCEL_PROJECT_ID:-}" ]]; then
    log "  ${vc[*]} link --yes --project $PROJECT"
  fi
  log "  ${vc[*]} deploy --yes$([[ $PROD == 1 ]] && echo ' --prod')"
  log "and then request /, /pt-br/, /docs/, /docs/quickstart/, /pt-br/docs/, /styles.css, /docs.css, /assets/overview.png, /assets/logo-128.png, /favicon.ico and the security headers from the new URL."
  exit 0
fi

# 3. Sign-in -------------------------------------------------------------------------------------------------------
step "Sign-in"
if ! who="$("${vc[@]}" whoami 2>/dev/null)"; then
  die "not signed in to Vercel. Run 'npx vercel@$VERCEL_CLI_VERSION login' in your terminal, or export VERCEL_TOKEN, then run this again"
fi
log "signed in as: $who"

# 4. Link and deploy -----------------------------------------------------------------------------------------------
cd "$LANDING"
if [[ -z "${VERCEL_ORG_ID:-}" || -z "${VERCEL_PROJECT_ID:-}" ]]; then
  step "Link to the project '$PROJECT'"
  "${vc[@]}" link --yes --project "$PROJECT" >&2 || die "could not link the folder to the project '$PROJECT'"
fi

step "Deploy"
deploy_args=(deploy --yes)
if [[ "$PROD" == 1 ]]; then deploy_args+=(--prod); fi
output="$("${vc[@]}" "${deploy_args[@]}")" || die "the deploy failed (the Vercel CLI printed why above)"
url="$(printf '%s\n' "$output" | tail -n 1 | tr -d '[:space:]')"
[[ "$url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || die "the Vercel CLI did not print a deployment URL; it printed: $output"
log "deployed: $url"

# 5. Ask the new URL ------------------------------------------------------------------------------------------------
step "Check what went up"
body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

fetch() { # fetch <path>: prints the status, leaves the body in $body_file, retries while the deployment propagates
  local path="$1" status attempt
  for attempt in 1 2 3 4 5 6; do
    status="$(curl -sS -o "$body_file" -w '%{http_code}' --max-time 20 "$url$path" || true)"
    if [[ "$status" == 200 || "$status" == 401 || "$status" == 403 ]]; then break; fi
    sleep 4
  done
  printf '%s' "$status"
}

protected=0
check() { # check <path> <text the body must contain, or empty>
  local path="$1" needle="$2" status
  status="$(fetch "$path")"
  case "$status" in
    200)
      if [[ -n "$needle" ]] && ! grep -q -F -- "$needle" "$body_file"; then die "$path answered 200 but does not contain '$needle'"; fi
      log "  ok   $path"
      ;;
    401 | 403)
      protected=1
      log "  skip $path answered $status: this deployment is behind Vercel's Deployment Protection"
      ;;
    *) die "$path answered '$status' instead of 200" ;;
  esac
}

check "/" 'every payment, read back to the customer'
check "/pt-br/" 'Todo pagamento, ligado ao cliente'
check "/docs/" 'MuxPay SDK'
check "/docs/quickstart/" 'SDK quickstart'
check "/pt-br/docs/" 'Documentação do SDK do MuxPay'
check "/styles.css" ""
check "/docs.css" ""
check "/assets/overview.png" ""
check "/assets/logo-128.png" ""
check "/favicon.ico" ""
if [[ "$protected" == 0 ]]; then
  headers="$(curl -sS -I --max-time 20 "$url/")"
  for header in content-security-policy x-content-type-options x-frame-options referrer-policy; do
    printf '%s\n' "$headers" | grep -q -i "^$header:" || die "the response is missing the $header header (apps/landing/vercel.json)"
  done
  log "  ok   security headers"
fi

step "Done"
log "URL: $url"
if [[ "$protected" == 1 ]]; then
  log "Vercel answered 401 or 403 to a request without a session, so the pages were not read. A preview URL is protected by default;"
  log "open it in a browser signed in to Vercel, or switch the protection off for the project, and look at both languages."
elif [[ "$PROD" == 0 ]]; then
  log "This is a preview. Run with --prod to put it on the project's public domain."
fi
printf '%s\n' "$url"
