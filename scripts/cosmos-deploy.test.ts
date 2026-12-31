import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// Replace pnpm for every step. This test never loads the stack or contacts
// Cloudflare, even when exercising the --deploy branch.
it.each(["--preflight", "--deploy", "--fail"])(
  "isolates credentials and cleans up %s",
  (mode) => {
    const root = mkdtempSync(join(tmpdir(), "cosmos-deploy-test-"));
    try {
      writeFileSync(
        join(root, "pnpm"),
        `#!/usr/bin/env bash
set -euo pipefail
[[ -z \${OPENSEO_BUDGET_APPROVAL_SECRET:-} && -z \${TREG_API_KEY:-} && -z \${UNRELATED_KEY:-} ]]
printf 'test-secret' >&2
if [[ $1 == alchemy ]]; then
  [[ "$PWD" == "$HOME" && $4 == --env-file && $5 == "$HOME/selfhost.env" ]]
  [[ -f deploy/alchemy/alchemy.run.ts && -d node_modules && -d drizzle ]]
  [[ $(stat -c %a .alchemy/log 2>/dev/null || stat -f %Lp .alchemy/log) == 700 && .alchemy/log/out -ef /dev/null ]]
  [[ $(stat -c %a "$5" 2>/dev/null || stat -f %Lp "$5") == 600 ]]
  grep -q "^OPENSEO_BUDGET_APPROVAL_SECRET='test-secret'$" "$5"
  ! grep -q UNRELATED_KEY "$5" || exit 1
  touch "$(dirname "$0")/invoked"
  [[ ! -f "$(dirname "$0")/fail" ]]
fi
`,
        { mode: 0o700 },
      );
      writeFileSync(
        join(root, "curl"),
        `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  [[ "$arg" != *test-secret* ]] || exit 2
done
cfg=""
method="GET"
url=""
body=""
want_code=0
while (( $# > 0 )); do
  case "$1" in
    -K) cfg="$2"; shift 2 ;;
    -X) method="$2"; shift 2 ;;
    -d) body="$2"; shift 2 ;;
    -w) want_code=1; shift 2 ;;
    -o|-H) shift 2 ;;
    -sS) shift ;;
    *) url="$1"; shift ;;
  esac
done
[[ -n "$cfg" && $(stat -c %a "$cfg" 2>/dev/null || stat -f %Lp "$cfg") == 600 ]]
if [[ "$url" == */subdomain && "$method" == "POST" ]]; then
  [[ "$body" == '{"enabled":false,"previews_enabled":false}' ]]
  printf '%s\n' "$url" >>"$(dirname "$0")/hardened"
  (( want_code )) && printf '200'
elif [[ "$url" == */subdomain ]]; then
  printf '{"success":true,"result":{"enabled":false,"previews_enabled":false}}'
elif [[ "$url" == */access/apps\\?per_page=100 ]]; then
  printf '{"success":true,"result":[{"id":"app-1","domain":"seo.warmdevs.com"}]}'
elif [[ "$url" == */access/apps/app-1 && "$method" == "PUT" ]]; then
  [[ "$body" == *'"service_auth_401_redirect":true'* ]]
  touch "$(dirname "$0")/access401"
  (( want_code )) && printf '200'
elif [[ "$url" == */access/apps/app-1 ]]; then
  if [[ -f "$(dirname "$0")/access401" ]]; then
    printf '{"success":true,"result":{"id":"app-1","name":"open-seo selfhost","domain":"seo.warmdevs.com","type":"self_hosted","service_auth_401_redirect":true}}'
  else
    printf '{"success":true,"result":{"id":"app-1","name":"open-seo selfhost","domain":"seo.warmdevs.com","type":"self_hosted","service_auth_401_redirect":false}}'
  fi
else
  exit 3
fi
`,
        { mode: 0o700 },
      );
      if (mode === "--fail") writeFileSync(join(root, "fail"), "");
      const result = spawnSync(
        "bash",
        ["deploy/cosmos/deploy.sh", mode === "--fail" ? "--deploy" : mode],
        {
          encoding: "utf8",
          env: {
            // Required by the generated Cloudflare ProcessEnv type.
            DATAFORSEO_API_KEY: "",
            PORT: "",
            LOOPS_TRANSACTIONAL_VERIFY_EMAIL_ID: "",
            LOOPS_TRANSACTIONAL_RESET_PASSWORD_ID: "",
            HOME: root,
            TMPDIR: root,
            PATH: `${root}:${process.env.PATH}`,
            COSMOS_CLOUDFLARE_ACCOUNT_ID: "1494c6f692bcb718f1c942d6801e83fe",
            COSMOS_CLOUDFLARE_API_TOKEN: "test-secret",
            TREG_API_KEY: "test-secret",
            OPENSEO_BUDGET_APPROVAL_SECRET: "test-secret",
            UNRELATED_KEY: "test-secret",
            OPTIMUS_DESK_OPERATOR_EMAILS: "example@example.invalid",
          },
        },
      );
      expect(result.status).toBe(mode === "--fail" ? 1 : 0);
      expect(result.stdout + result.stderr).not.toContain("test-secret");
      const files = readdirSync(root);
      expect(files.includes("invoked")).toBe(mode !== "--preflight");
      expect(files.includes("hardened")).toBe(mode === "--deploy");
      expect(files.includes("access401")).toBe(mode === "--deploy");
      expect(
        files.filter((file) => file.startsWith("openseo-selfhost.")),
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
