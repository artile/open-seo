#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

fail() { printf '%s\n' "$1" >&2; exit 1; }
mode=${1:---preflight}
(( $# <= 1 )) || fail 'Expected one mode.'
case "$mode" in
  --dry-run|--preflight|--deploy) ;;
  *) fail 'Usage: spark run -- deploy/cosmos/deploy.sh [--preflight|--dry-run|--deploy]' ;;
esac

for key in COSMOS_CLOUDFLARE_ACCOUNT_ID COSMOS_CLOUDFLARE_API_TOKEN TREG_API_KEY OPTIMUS_DESK_OPERATOR_EMAILS; do
  [[ ${!key:-} =~ [^[:space:]] ]] || fail "Missing $key in cosmos/prod."
done
[[ $COSMOS_CLOUDFLARE_ACCOUNT_ID == 1494c6f692bcb718f1c942d6801e83fe ]] || fail 'Expected the cosmos Cloudflare account.'
team=${CF_ACCESS_TEAM_DOMAIN:-tao-zero-trust.cloudflareaccess.com}
[[ $team =~ ^[a-zA-Z0-9-]+\.cloudflareaccess\.com$ ]] || fail 'Expected a Cloudflare Access team hostname.'
[[ $OPTIMUS_DESK_OPERATOR_EMAILS =~ ^[[:space:]]*[^,@[:space:]]+@[^,@[:space:]]+([[:space:]]*,[[:space:]]*[^,@[:space:]]+@[^,@[:space:]]+)*[[:space:]]*$ ]] || fail 'Invalid operator email list.'

# Give Alchemy only the selected settings. Keep credentials out of argv,
# Vite's .env files, and the environment inherited by build tools.
tmp_root=$(cd -- "${TMPDIR:-/tmp}" && pwd -P)
scratch=$(mktemp -d "$tmp_root/openseo-selfhost.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 1' HUP INT TERM
env_file="$scratch/selfhost.env"
: >"$env_file"
chmod 600 "$env_file"
write_setting() {
  [[ $2 != *$'\n'* && $2 != *$'\r'* && $2 != *"'"* && $2 != *'\'* ]] || fail "Invalid characters in $1."
  printf "%s='%s'\n" "$1" "$2" >>"$env_file"
}
write_setting CLOUDFLARE_ACCOUNT_ID "$COSMOS_CLOUDFLARE_ACCOUNT_ID"
write_setting CLOUDFLARE_API_TOKEN "$COSMOS_CLOUDFLARE_API_TOKEN"
write_setting TREG_API_TOKEN "$TREG_API_KEY"
write_setting AUTH_MODE cloudflare_access
write_setting CUSTOM_DOMAIN seo.warmdevs.com
write_setting TEAM_DOMAIN "https://$team"
write_setting ACCESS_ALLOWED_EMAILS "$OPTIMUS_DESK_OPERATOR_EMAILS"
write_setting OPENSEO_TELEMETRY_DISABLED 1
for key in OPENSEO_BUDGET_APPROVAL_SECRET ACCESS_ALLOWED_SERVICE_TOKENS ACCESS_SERVICE_TOKEN_IDS POLICY_AUD OPENSEO_MCP_SOFT_BUDGET_GUARD; do
  if [[ -n ${!key:-} ]]; then write_setting "$key" "${!key}"; fi
done

runner=(pnpm)
if ! command -v pnpm >/dev/null; then runner=(corepack pnpm); fi
run_step() {
  local label=$1
  shift
  printf '%s…\n' "$label"
  # Provider errors can contain request data. Emit only fixed status messages.
  # Isolate Alchemy from stored profiles that could select another account.
  local home=$HOME
  if [[ $1 == alchemy ]]; then
    home=$scratch
    # Alchemy derives .alchemy/log/out from process.cwd(), independently of
    # HOME. Give it a private cwd and discard the file logger as well.
    for path in package.json node_modules deploy src dist drizzle wrangler.jsonc; do
      ln -s "$PWD/$path" "$scratch/$path"
    done
    cd -- "$scratch"
    mkdir -p .alchemy/log
    ln -s /dev/null .alchemy/log/out
  fi
  env -i PATH="$PATH" HOME="$home" CI=true AUTH_MODE=cloudflare_access \
    COREPACK_HOME="${COREPACK_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}/node/corepack}" \
    OPENSEO_TELEMETRY_DISABLED=1 ALCHEMY_TELEMETRY_DISABLED=1 WRANGLER_SEND_METRICS=false \
    "${runner[@]}" "$@" >/dev/null 2>&1 || fail "$label failed."
}
run_step 'Report widgets' build:report-widgets
run_step 'Self-host build' exec vite build --mode selfhost
run_step 'Type check' exec tsc --noEmit
if [[ $mode != --deploy ]]; then
  printf '%s\n' 'Preflight passed. No deployment requested.'
  exit 0
fi

run_step 'Deploy to cosmos' alchemy deploy deploy/alchemy/alchemy.run.ts \
  --env-file "$env_file" --stage selfhost --profile cosmos-open-seo --yes
printf '%s\n' 'Deployment completed.'
