// Post-deploy check of the signed budget approval on seo.warmdevs.com.
// Usage: spark run -- node deploy/cosmos/smoke-approval.mjs
// Signs one `run_rank_tracker` call for a project that does not exist, so it
// costs nothing. Expects: signed call passes the guard, its replay is blocked,
// an expired approval is blocked. Prints verdicts, never a secret.
import { createHash, createHmac, randomBytes } from "node:crypto";

const env = (name) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
};
const clientId = env("OPENSEO_CF_ACCESS_CLIENT_ID_ROOT");
const clientSecret = env("OPENSEO_CF_ACCESS_CLIENT_SECRET_ROOT");
const approvalSecret = env("OPENSEO_BUDGET_APPROVAL_SECRET");

const tool = "run_rank_tracker";
// Keys stay sorted: the server signs the canonical JSON of the arguments.
const args = {
  maxCostCredits: 1,
  projectId: "smoke-test-missing-project",
  trackerId: "00000000-0000-4000-8000-000000000000",
};

function approval(expUnixSec) {
  const nonce = randomBytes(16).toString("hex");
  const digest = createHash("sha256")
    .update(JSON.stringify(args))
    .digest("hex");
  const signature = createHmac("sha256", approvalSecret)
    .update(
      `v1|cf-service-token:${clientId}|${tool}|${digest}|${expUnixSec}|${nonce}`,
    )
    .digest("hex");
  return `v1.${expUnixSec}.${nonce}.${signature}`;
}

async function blocked(header) {
  const response = await fetch("https://seo.warmdevs.com/mcp", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "CF-Access-Client-Id": clientId,
      "CF-Access-Client-Secret": clientSecret,
      "X-OpenSEO-Budget-Approval": header,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  const body = await response.text();
  if (response.status !== 200 || !body.includes('"result"'))
    throw new Error(`No tool result (HTTP ${response.status}).`);
  return body.includes("BUDGET_CONFIRMATION_REQUIRED");
}

const now = Math.floor(Date.now() / 1000);
const signed = approval(now + 60);
let failed = false;
for (const [label, header, expectBlocked] of [
  ["signed call passes the guard", signed, false],
  ["replay is blocked", signed, true],
  ["expired approval is blocked", approval(now - 1), true],
]) {
  const ok = (await blocked(header)) === expectBlocked;
  failed ||= !ok;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
}
process.exitCode = failed ? 1 : 0;
