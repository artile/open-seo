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
      expect(
        files.filter((file) => file.startsWith("openseo-selfhost.")),
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
