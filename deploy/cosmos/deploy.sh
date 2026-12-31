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
trim_ws() {
  local s=$1
  s=${s#"${s%%[![:space:]]*}"}
  s=${s%"${s##*[![:space:]]}"}
  printf '%s' "$s"
}
gsc_id_raw=${OPENSEO_GOOGLE_CLIENT_ID:-}
gsc_secret_raw=${OPENSEO_GOOGLE_CLIENT_SECRET:-}
gsc_auth_raw=${OPENSEO_BETTER_AUTH_SECRET:-}
if [[ -n $gsc_id_raw || -n $gsc_secret_raw || -n $gsc_auth_raw ]]; then
  for raw_key in OPENSEO_GOOGLE_CLIENT_ID OPENSEO_GOOGLE_CLIENT_SECRET OPENSEO_BETTER_AUTH_SECRET; do
    raw_val=${!raw_key:-}
    [[ $raw_val != *$'\n'* && $raw_val != *$'\r'* ]] || fail "Invalid newline characters in $raw_key."
  done
  gsc_id=$(trim_ws "$gsc_id_raw")
  gsc_secret=$(trim_ws "$gsc_secret_raw")
  gsc_auth=$(trim_ws "$gsc_auth_raw")
  [[ -n $gsc_id && -n $gsc_secret && -n $gsc_auth ]] || fail 'Partial or blank Google OAuth config: set non-blank OPENSEO_GOOGLE_CLIENT_ID, OPENSEO_GOOGLE_CLIENT_SECRET, and OPENSEO_BETTER_AUTH_SECRET together.'
  (( ${#gsc_auth} >= 32 )) || fail 'OPENSEO_BETTER_AUTH_SECRET must be at least 32 non-whitespace characters.'
  write_setting GOOGLE_CLIENT_ID "$gsc_id"
  write_setting GOOGLE_CLIENT_SECRET "$gsc_secret"
  write_setting BETTER_AUTH_SECRET "$gsc_auth"
fi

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

# Explicitly disable both workers.dev and Version Preview URLs on both workers
# (Alchemy beta.61 omits previews_enabled when setting enabled=false) and verify.
# Keep the Cloudflare API token out of curl argv via a 0600 config file inside $scratch.
cf_curl_cfg="$scratch/cf.curl"
: >"$cf_curl_cfg"
chmod 600 "$cf_curl_cfg"
printf 'header = "Authorization: Bearer %s"\n' "$COSMOS_CLOUDFLARE_API_TOKEN" >"$cf_curl_cfg"

printf '%s\n' 'Hardening workers.dev and preview routes…'
for script_name in open-seo-selfhost open-seo-selfhost-audit; do
  cf_status=$(curl -sS -K "$cf_curl_cfg" -o /dev/null -w '%{http_code}' \
    -X POST \
    -H 'Content-Type: application/json' \
    -d '{"enabled":false,"previews_enabled":false}' \
    "https://api.cloudflare.com/client/v4/accounts/${COSMOS_CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${script_name}/subdomain")
  [[ $cf_status == 200 ]] || fail "Failed to disable workers.dev/previews for ${script_name} (HTTP ${cf_status})."
  cf_check=$(curl -sS -K "$cf_curl_cfg" \
    "https://api.cloudflare.com/client/v4/accounts/${COSMOS_CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${script_name}/subdomain")
  node -e '
    const d = JSON.parse(process.argv[1]);
    if (!d?.success || d?.result?.enabled !== false || d?.result?.previews_enabled !== false) {
      process.exit(1);
    }
  ' "$cf_check" || fail "Verification failed: workers.dev or previews_enabled still active on ${script_name}."
done

# Ensure Cloudflare Access returns HTTP 401 (not 302 login redirect) for unauthenticated API/MCP callers.
printf '%s\n' 'Configuring Access service_auth_401_redirect…'
cf_apps=$(curl -sS -K "$cf_curl_cfg" \
  "https://api.cloudflare.com/client/v4/accounts/${COSMOS_CLOUDFLARE_ACCOUNT_ID}/access/apps?per_page=100")
app_id=$(node -e '
  const d = JSON.parse(process.argv[1]);
  const app = (d?.result ?? []).find(a =>
    a?.domain === "seo.warmdevs.com" ||
    (Array.isArray(a?.destinations) && a.destinations.some(x => x?.uri === "seo.warmdevs.com"))
  );
  if (app?.id) process.stdout.write(app.id);
' "$cf_apps")
[[ -n $app_id ]] || fail 'Access application for seo.warmdevs.com not found.'
app_json=$(curl -sS -K "$cf_curl_cfg" \
  "https://api.cloudflare.com/client/v4/accounts/${COSMOS_CLOUDFLARE_ACCOUNT_ID}/access/apps/${app_id}")
put_payload=$(node -e '
  const d = JSON.parse(process.argv[1]);
  const r = d?.result ?? {};
  const body = { ...r, service_auth_401_redirect: true };
  delete body.id; delete body.uid; delete body.aud; delete body.created_at; delete body.updated_at;
  process.stdout.write(JSON.stringify(body));
' "$app_json")
put_code=$(curl -sS -K "$cf_curl_cfg" -o /dev/null -w '%{http_code}' \
  -X PUT \
  -H 'Content-Type: application/json' \
  -d "$put_payload" \
  "https://api.cloudflare.com/client/v4/accounts/${COSMOS_CLOUDFLARE_ACCOUNT_ID}/access/apps/${app_id}")
[[ $put_code == 200 ]] || fail "Failed to enable service_auth_401_redirect on Access app (HTTP ${put_code})."
app_verify=$(curl -sS -K "$cf_curl_cfg" \
  "https://api.cloudflare.com/client/v4/accounts/${COSMOS_CLOUDFLARE_ACCOUNT_ID}/access/apps/${app_id}")
node -e '
  const d = JSON.parse(process.argv[1]);
  if (!d?.success || d?.result?.service_auth_401_redirect !== true) process.exit(1);
' "$app_verify" || fail 'Verification failed: service_auth_401_redirect is not true on Access app.'
printf '%s\n' 'Deployment and edge hardening completed.'
