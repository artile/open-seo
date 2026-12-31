import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { verifyBudgetApproval } from "../src/server/mcp/budget-guard";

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

// Mock curl answers every Cloudflare and treg URL. It rejects a secret in argv,
// a readable token file and any Cloudflare write.
it.each([
  { name: "ready", d1: 200, cap: 2_000_000, status: 0 },
  { name: "blocked", d1: 401, cap: 0, status: 1 },
])(
  "check-permissions keeps secrets private and cleans up: $name",
  ({ d1, cap, status }) => {
    const root = mkdtempSync(join(tmpdir(), "cosmos-check-test-"));
    try {
      writeFileSync(
        join(root, "curl"),
        `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do [[ "$arg" != *test-secret* ]] || exit 2; done
[[ $1 == -q ]] || exit 4
cfg="" out="" url="" data=""
while (( $# > 0 )); do
  case "$1" in
    -K) cfg="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -d) data="$2"; shift 2 ;;
    -w|-H|--max-time) shift 2 ;;
    -q|-sS) shift ;;
    -*) exit 5 ;;
    *) url="$1"; shift ;;
  esac
done
[[ $(stat -c %a "$cfg" 2>/dev/null || stat -f %Lp "$cfg") == 600 ]]
[[ -z $data || $url == https://treg.to/mcp/ ]] || exit 6
code=200
case "$url" in
  */d1/database) code=${d1}
    body='{"success":true,"result":[]}'
    (( code == 200 )) || body='{"success":false,"errors":[{"code":10000}]}' ;;
  */tokens/verify) body='{"success":true,"result":{"status":"active"}}' ;;
  */access/service_tokens*) body='{"success":true,"result":[{"id":"uuid-1","client_id":"test-secret.access"}]}' ;;
  */zones\\?*) body='{"success":true,"result":[{"id":"0123456789abcdef0123456789abcdef"}]}' ;;
  https://treg.to/mcp/) body='{"result":{"structuredContent":{"balance_micro":1000000,"holds_micro":0,"identity":"agent@example.invalid"}}}' ;;
  https://treg.to/usage/me) body='{"daily_spend_cap_micro":${cap}}' ;;
  *) body='{"success":true,"result":[]}' ;;
esac
printf '%s' "$body" >"$out"
printf '%s' "$code"
`,
        { mode: 0o700 },
      );
      const ready = status === 0;
      const result = spawnSync("bash", ["deploy/cosmos/check-permissions.sh"], {
        encoding: "utf8",
        env: {
          // Required by the generated Cloudflare ProcessEnv type.
          DATAFORSEO_API_KEY: "",
          PORT: "",
          LOOPS_TRANSACTIONAL_VERIFY_EMAIL_ID: "",
          LOOPS_TRANSACTIONAL_RESET_PASSWORD_ID: "",
          HOME: root,
          TMPDIR: root,
          // The real node, not a version-manager shim that reads HOME.
          PATH: `${root}:${dirname(process.execPath)}:${process.env.PATH}`,
          COSMOS_CLOUDFLARE_ACCOUNT_ID: "1494c6f692bcb718f1c942d6801e83fe",
          COSMOS_CLOUDFLARE_API_TOKEN: "test-secret",
          TREG_API_KEY: "test-secret",
          OPTIMUS_DESK_OPERATOR_EMAILS: "test-secret@example.invalid",
          OPENSEO_BUDGET_APPROVAL_SECRET: ready
            ? "test-secret-test-secret-test-secret"
            : "",
          ACCESS_SERVICE_TOKEN_IDS: "uuid-1",
          ACCESS_ALLOWED_SERVICE_TOKENS: "test-secret.access",
        },
      });
      expect(result.status).toBe(status);
      expect(result.stdout + result.stderr).not.toContain("test-secret");
      for (const problem of [
        "OPENSEO_BUDGET_APPROVAL_SECRET: missing",
        "add Account → D1:Edit",
        "treg daily spend limit: $0/day",
      ]) {
        expect(result.stdout.includes(problem)).toBe(!ready);
      }
      expect(readdirSync(root)).toEqual(["curl"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// Answer fetch with the server's real verifier, so the script's signature
// format cannot drift from the server.
it("smoke-approval sees the server guard block replay and expiry", async () => {
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { params } = JSON.parse(z.string().parse(init.body));
    const approved = await verifyBudgetApproval({
      header: new Headers(init.headers).get("X-OpenSEO-Budget-Approval"),
      secret: "test-secret",
      userId: "cf-service-token:client.access",
      toolName: params.name,
      args: params.arguments,
    });
    return Response.json({
      result: approved ? {} : "BUDGET_CONFIRMATION_REQUIRED",
    });
  });
  vi.stubEnv("OPENSEO_CF_ACCESS_CLIENT_ID_ROOT", "client.access");
  vi.stubEnv("OPENSEO_CF_ACCESS_CLIENT_SECRET_ROOT", "test-secret");
  vi.stubEnv("OPENSEO_BUDGET_APPROVAL_SECRET", "test-secret");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});

  await import("../deploy/cosmos/smoke-approval.mjs");

  expect(log.mock.calls.flat()).toEqual([
    "PASS  signed call passes the guard",
    "PASS  replay is blocked",
    "PASS  expired approval is blocked",
  ]);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  log.mockRestore();
});

it.each([
  {
    name: "whitespace-only client id",
    gsc: {
      OPENSEO_GOOGLE_CLIENT_ID: "   ",
      OPENSEO_GOOGLE_CLIENT_SECRET: "secret-val",
      OPENSEO_BETTER_AUTH_SECRET: "a".repeat(32),
    },
    expectedStatus: 1,
  },
  {
    name: "whitespace-only client secret",
    gsc: {
      OPENSEO_GOOGLE_CLIENT_ID: "client-id",
      OPENSEO_GOOGLE_CLIENT_SECRET: " \t ",
      OPENSEO_BETTER_AUTH_SECRET: "a".repeat(32),
    },
    expectedStatus: 1,
  },
  {
    name: "31-char better auth secret padded with spaces",
    gsc: {
      OPENSEO_GOOGLE_CLIENT_ID: "client-id",
      OPENSEO_GOOGLE_CLIENT_SECRET: "secret-val",
      OPENSEO_BETTER_AUTH_SECRET: ` ${"a".repeat(31)} `,
    },
    expectedStatus: 1,
  },
  {
    name: "trailing LF in client secret rejected",
    gsc: {
      OPENSEO_GOOGLE_CLIENT_ID: "client-id",
      OPENSEO_GOOGLE_CLIENT_SECRET: "secret-val\n",
      OPENSEO_BETTER_AUTH_SECRET: "a".repeat(32),
    },
    expectedStatus: 1,
  },
  {
    name: "leading CR in client id rejected",
    gsc: {
      OPENSEO_GOOGLE_CLIENT_ID: "\rclient-id",
      OPENSEO_GOOGLE_CLIENT_SECRET: "secret-val",
      OPENSEO_BETTER_AUTH_SECRET: "a".repeat(32),
    },
    expectedStatus: 1,
  },
  {
    name: "valid padded values trimmed cleanly",
    gsc: {
      OPENSEO_GOOGLE_CLIENT_ID: " client-id ",
      OPENSEO_GOOGLE_CLIENT_SECRET: " secret-val ",
      OPENSEO_BETTER_AUTH_SECRET: ` ${"a".repeat(32)} `,
    },
    expectedStatus: 0,
  },
])(
  "deploy.sh trims and validates Google OAuth secrets: $name",
  ({ gsc, expectedStatus }) => {
    const root = mkdtempSync(join(tmpdir(), "cosmos-deploy-gsc-"));
    try {
      writeFileSync(
        join(root, "pnpm"),
        `#!/usr/bin/env bash
set -euo pipefail
exit 0
`,
        { mode: 0o700 },
      );
      const result = spawnSync(
        "bash",
        ["deploy/cosmos/deploy.sh", "--preflight"],
        {
          encoding: "utf8",
          env: {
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
            OPTIMUS_DESK_OPERATOR_EMAILS: "example@example.invalid",
            ...gsc,
          },
        },
      );
      expect(result.status).toBe(expectedStatus);
      expect(result.stdout + result.stderr).not.toContain("secret-val");
      expect(result.stdout + result.stderr).not.toContain("a".repeat(32));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
