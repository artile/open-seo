#!/usr/bin/env bash
# Read-only pre-deploy readiness matrix for OpenSEO on seo.warmdevs.com.
# Usage: spark run -- deploy/cosmos/check-permissions.sh
# Sends only GET requests to Cloudflare and treg, plus one free treg `balance` call.
# The treg member that owns TREG_API_KEY needs a daily spend limit above $0:
# at $0 every paid DataForSEO call answers 429 member_spend_cap_reached.
# Prints names and statuses. Never prints a secret value.
set +x
set -euo pipefail
umask 077

(( $# == 0 )) || { printf '%s\n' 'Usage: spark run -- deploy/cosmos/check-permissions.sh' >&2; exit 2; }
for tool in curl node mktemp; do
  command -v "$tool" >/dev/null || { printf 'Missing tool: %s\n' "$tool" >&2; exit 2; }
done

account=1494c6f692bcb718f1c942d6801e83fe
api=https://api.cloudflare.com/client/v4
tmp_root=$(cd -- "${TMPDIR:-/tmp}" && pwd -P)
scratch=$(mktemp -d "$tmp_root/openseo-check.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

problems=()
row() { printf '%-4s  %s\n' "$1" "$2"; }
pass() { row PASS "$1"; }
flunk() { row FAIL "$1: $2"; problems+=("$1: $2"); }
present() { [[ ${!1:-} =~ [^[:space:]] ]]; }

# curl reads the token from a 0600 file, so the token never reaches argv.
# file, secret name, header prefix
auth_config() {
  [[ ${!2:-} =~ ^[A-Za-z0-9._~+/=-]+$ ]] || return 1
  printf 'header = "%s%s"\n' "$3" "${!2}" >"$1"
}

# Run a fixed JS snippet on the last response body. `d` is the parsed JSON.
body_js() {
  node -e '
    const raw = require("node:fs").readFileSync(process.argv[1], "utf8");
    const event = raw.split("\n").find((line) => line.startsWith("data: "));
    const d = JSON.parse(event ? event.slice(6) : raw);
    new Function("d", process.argv[2])(d);
  ' "$scratch/body" "$1" 2>/dev/null
}

printf '%s\n' 'OpenSEO pre-deploy readiness (read-only)' '' 'Infisical secrets (cosmos/prod):'
for name in COSMOS_CLOUDFLARE_ACCOUNT_ID COSMOS_CLOUDFLARE_API_TOKEN TREG_API_KEY \
  OPTIMUS_DESK_OPERATOR_EMAILS OPENSEO_BUDGET_APPROVAL_SECRET \
  ACCESS_SERVICE_TOKEN_IDS ACCESS_ALLOWED_SERVICE_TOKENS; do
  value=${!name:-}
  if ! present "$name"; then
    flunk "$name" 'missing'
  elif [[ $name == COSMOS_CLOUDFLARE_ACCOUNT_ID && $value != "$account" ]]; then
    flunk "$name" "is not the cosmos account $account"
  elif [[ $name == OPENSEO_BUDGET_APPROVAL_SECRET ]] && (( ${#value} < 32 )); then
    flunk "$name" 'shorter than 32 characters'
  else
    pass "$name"
  fi
done
for slug in ROOT MR SALES CITATA; do
  for name in "OPENSEO_CF_ACCESS_CLIENT_ID_$slug" "OPENSEO_CF_ACCESS_CLIENT_SECRET_$slug"; do
    if present "$name"; then pass "$name"; else row WAIT "$name: missing (needed for Executor, not for deploy)"; fi
  done
done

# GET one Cloudflare path. Sets $status (HTTP) and $code ("ok" or the API error code).
cf_get() {
  : >"$scratch/body"
  status=$(curl -q -sS --max-time 30 -K "$scratch/cf.curl" -o "$scratch/body" \
    -w '%{http_code}' "$api$1" 2>/dev/null) || status=000
  code=$(body_js 'process.stdout.write(d.success ? "ok" : String(Number(d.errors?.[0]?.code) || "?"))') || code='?'
}

# label, path, permission that the path needs
cf_check() {
  cf_get "$2"
  if [[ $status == 200 && $code == ok ]]; then pass "$1"; return 0; fi
  if [[ $status == 401 || $status == 403 ]]; then
    flunk "$1" "HTTP $status code $code, add $3"
  else
    flunk "$1" "HTTP $status code $code, check did not complete ($3 not verified)"
  fi
  return 1
}

printf '\nCloudflare API token, account cosmos (read access):\n'
if ! auth_config "$scratch/cf.curl" COSMOS_CLOUDFLARE_API_TOKEN 'Authorization: Bearer '; then
  flunk 'Cloudflare checks' 'COSMOS_CLOUDFLARE_API_TOKEN is missing or malformed'
else
  cf_get "/accounts/$account/tokens/verify"
  if [[ $status == 200 && $code == ok ]] && body_js 'process.exit(d.result?.status === "active" ? 0 : 1)'; then
    pass 'Token is valid and active'
  else
    flunk 'Token verify' "HTTP $status code $code, token is not valid and active on this account"
  fi
  base="/accounts/$account"
  cf_check 'Workers scripts' "$base/workers/scripts" 'Account → Workers Scripts:Edit' || true
  cf_check 'D1 databases' "$base/d1/database" 'Account → D1:Edit' || true
  cf_check 'KV namespaces' "$base/storage/kv/namespaces" 'Account → Workers KV Storage:Edit' || true
  cf_check 'R2 buckets' "$base/r2/buckets" 'Account → Workers R2 Storage:Edit' || true
  cf_check 'Workflows' "$base/workflows" 'Account → Workers Scripts:Edit' || true
  cf_check 'Secrets Store (Alchemy state)' "$base/secrets_store/stores" 'Account → Secrets Store:Edit' || true
  cf_check 'Access Apps' "$base/access/apps" 'Account → Access: Apps and Policies:Edit' || true
  cf_check 'Access Policies' "$base/access/policies" 'Account → Access: Apps and Policies:Edit' || true
  if cf_check 'Access Service Tokens' "$base/access/service_tokens?per_page=100" 'Account → Access: Service Tokens:Read' &&
    present ACCESS_SERVICE_TOKEN_IDS && present ACCESS_ALLOWED_SERVICE_TOKENS; then
    # Compare inside node so that no configured ID reaches argv or output.
    if body_js '
      const list = (name) => process.env[name].split(",").map((v) => v.trim()).filter(Boolean);
      const byKey = new Map(d.result.flatMap((t) => [[t.id, t.client_id], [t.client_id, t.client_id]]));
      const edge = new Set(list("ACCESS_SERVICE_TOKEN_IDS").map((v) => byKey.get(v)));
      const worker = new Set(list("ACCESS_ALLOWED_SERVICE_TOKENS"));
      process.exit(!edge.has(undefined) && edge.size === worker.size && [...worker].every((v) => edge.has(v)) ? 0 : 1);
    '; then
      pass 'Edge and Worker token lists match existing Service Tokens'
    else
      flunk 'Service Token lists' 'ACCESS_SERVICE_TOKEN_IDS and ACCESS_ALLOWED_SERVICE_TOKENS must name the same existing tokens'
    fi
  fi
  if cf_check 'Zone warmdevs.com' "/zones?account.id=$account&name=warmdevs.com" 'Zone warmdevs.com → Zone:Read'; then
    zone=$(body_js 'const id = d.result?.[0]?.id; if (/^[0-9a-f]{32}$/.test(id)) process.stdout.write(id)') || zone=
    if [[ -z $zone ]]; then
      flunk 'Zone warmdevs.com' 'not visible to this token, add the zone to the token resources'
    else
      if cf_check 'DNS records' "/zones/$zone/dns_records?name=seo.warmdevs.com" 'Zone warmdevs.com → DNS:Edit'; then
        types=$(body_js 'process.stdout.write(d.result.map((r) => String(r.type).replace(/[^A-Z]/g, "")).join(","))') || types='?'
        row INFO "seo.warmdevs.com DNS record: ${types:-none (normal before the first deploy)}"
      fi
      cf_check 'Workers routes' "/zones/$zone/workers/routes" 'Zone warmdevs.com → Workers Routes:Edit' || true
    fi
  fi
fi

printf '\ntreg (free calls, no credits spent):\n'
if ! auth_config "$scratch/treg.curl" TREG_API_KEY 'Authorization: Bearer ' ||
  ! auth_config "$scratch/treg-rest.curl" TREG_API_KEY 'X-Treg-Token: '; then
  flunk 'treg balance' 'TREG_API_KEY is missing or malformed'
else
  : >"$scratch/body"
  status=$(curl -q -sS --max-time 30 -K "$scratch/treg.curl" -o "$scratch/body" -w '%{http_code}' \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"balance","arguments":{}}}' \
    https://treg.to/mcp/ 2>/dev/null) || status=000
  money=$(body_js '
    const s = d.result?.structuredContent;
    if (d.result?.isError || !Number.isFinite(s?.balance_micro) || !Number.isFinite(s?.holds_micro)) process.exit(1);
    const usd = (micro) => "$" + (micro / 1e6).toFixed(2);
    process.stdout.write(`${s.balance_micro > 0 ? "ok" : "empty"} balance ${usd(s.balance_micro)}, holds ${usd(s.holds_micro)}`);
  ') || money=
  if [[ $status != 200 || -z $money ]]; then
    flunk 'treg balance' "HTTP $status, no balance in the answer"
  elif [[ $money == empty* ]]; then
    flunk 'treg balance' "${money#empty }, top up at https://treg.to"
  else
    pass "treg ${money#ok }"
  fi
  identity=$(body_js 'process.stdout.write(String(d.result?.structuredContent?.identity ?? "").replace(/[^A-Za-z0-9@._+-]/g, "").slice(0, 80))') || identity=
  member=${identity:-the member that owns TREG_API_KEY}

  : >"$scratch/body"
  status=$(curl -q -sS --max-time 30 -K "$scratch/treg-rest.curl" -o "$scratch/body" -w '%{http_code}' \
    https://treg.to/usage/me 2>/dev/null) || status=000
  limit=$(body_js '
    const cap = d.daily_spend_cap_micro;
    if (cap === null) process.stdout.write("default");
    else if (cap === -1) process.stdout.write("none");
    else if (Number.isFinite(cap) && cap >= 0) process.stdout.write(cap === 0 ? "zero" : "$" + (cap / 1e6).toFixed(2));
    else process.exit(1);
  ') || limit=
  if [[ $status != 200 || -z $limit ]]; then
    flunk 'treg daily spend limit' "HTTP $status, limit not reported"
  elif [[ $limit == zero ]]; then
    flunk 'treg daily spend limit' "\$0/day for $member, raise it (SETUP-CHECKLIST.md step 1b)"
  elif [[ $limit == default ]]; then
    row INFO "treg daily spend limit for $member: team default (amount not reported)"
  elif [[ $limit == none ]]; then
    row INFO "treg daily spend limit for $member: no limit"
  else
    pass "treg daily spend limit $limit for $member"
  fi
fi

printf '\n%s\n' 'NOT CHECKED: Edit rights (GET proves read only), Workers Paid plan, treg auto top-up.'
if (( ${#problems[@]} )); then
  printf 'NOT READY. Fix %d item(s):\n' "${#problems[@]}"
  printf '  - %s\n' "${problems[@]}"
  exit 1
fi
printf '%s\n' 'READY. All required read checks passed.'
