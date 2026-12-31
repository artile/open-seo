import { sort } from "remeda";
import { sha256Hex } from "@/server/lib/audit/ids";
import { DEFAULT_AUDIT_PAGES } from "@/shared/audit-limits";
import { mcpResponse } from "./formatters";

export const BUDGET_APPROVAL_HEADER = "X-OpenSEO-Budget-Approval";
const encoder = new TextEncoder();
const ttl = 300;
const nonceLimit = 4096;
const usedNonces = new Map<string, number>();
const headerPattern =
  /^v1\.([1-9][0-9]{0,15})\.([0-9a-f]{16,64})\.([0-9a-f]{64})$/;

export function shouldGuardBudget(
  setting: string | undefined,
  accessMode: boolean,
) {
  const value = setting?.trim().toLowerCase();
  if (value === "true" || value === "1") return true;
  return accessMode && value !== "off" && value !== "false" && value !== "0";
}

// Emit keys directly. Rebuilding an object would reorder integer-like keys.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item: unknown) => canonicalJson(item ?? null)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries: [string, unknown][] = Object.entries(value);
    const fields = sort(entries, ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value);
}

type Call = { userId: string; toolName: string; args: unknown };
export type BudgetNonceDb = {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      run: () => Promise<{ meta?: { changes?: number } }>;
    };
  };
  exec?: (query: string) => Promise<unknown>;
};
export type BudgetGuard = {
  header: string | null;
  secret: string | undefined;
  db?: BudgetNonceDb;
};
const initializedNonceDbs = new WeakSet();

async function consumeNonceInDb(
  db: BudgetNonceDb,
  nonce: string,
  exp: number,
  now: number,
): Promise<boolean> {
  if (!initializedNonceDbs.has(db)) {
    const ddl =
      "CREATE TABLE IF NOT EXISTS mcp_budget_approval_nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)";
    if (db.exec) {
      await db.exec(ddl);
    } else {
      await db.prepare(ddl).bind().run();
    }
    initializedNonceDbs.add(db);
  }
  await db
    .prepare("DELETE FROM mcp_budget_approval_nonces WHERE expires_at <= ?")
    .bind(now)
    .run();
  const inserted = await db
    .prepare(
      "INSERT OR IGNORE INTO mcp_budget_approval_nonces (nonce, expires_at) VALUES (?, ?)",
    )
    .bind(nonce, exp)
    .run();
  return (inserted.meta?.changes ?? 0) === 1;
}

async function payload(call: Call, expUnixSec: number, nonceHex: string) {
  const digest = await sha256Hex(canonicalJson(call.args ?? {}));
  return encoder.encode(
    `v1|${call.userId}|${call.toolName}|${digest}|${expUnixSec}|${nonceHex}`,
  );
}

function importKey(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

// For trusted signers only. No MCP tool issues approvals.
export async function signBudgetApproval(
  input: Call & {
    secret: string;
    expUnixSec: number;
    nonceHex: string;
  },
) {
  const { secret, expUnixSec, nonceHex } = input;
  if (
    !secret.trim() ||
    !Number.isSafeInteger(expUnixSec) ||
    !/^[0-9a-f]{16,64}$/.test(nonceHex)
  )
    throw new Error("Invalid budget approval parameters.");
  const signature = await crypto.subtle.sign(
    "HMAC",
    await importKey(secret, "sign"),
    await payload(input, expUnixSec, nonceHex),
  );
  const hex = Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `v1.${expUnixSec}.${nonceHex}.${hex}`;
}

// Uses D1 (`db`) for globally atomic single-use nonces across Worker isolates
// whenever D1 is bound; falls back to an isolate-local Map only in unit tests.
export async function verifyBudgetApproval(input: Call & BudgetGuard) {
  const { secret, header, db } = input;
  if (!secret?.trim() || !header) return false;
  const match = headerPattern.exec(header);
  if (!match) return false;
  const [, expiry, nonce, hex] = match;
  const exp = Number(expiry);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(exp) || exp <= now || exp > now + ttl) return false;
  try {
    const signature = Uint8Array.from({ length: 32 }, (_, i) =>
      Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16),
    );
    const valid = await crypto.subtle.verify(
      "HMAC",
      await importKey(secret, "verify"),
      signature,
      await payload(input, exp, nonce),
    );
    if (!valid) return false;
  } catch {
    return false;
  }
  const checkedAt = Math.floor(Date.now() / 1000);
  if (exp <= checkedAt) return false;
  if (db) {
    try {
      const claimed = await consumeNonceInDb(db, nonce, exp, checkedAt);
      return claimed && exp > Math.floor(Date.now() / 1000);
    } catch {
      return false;
    }
  }
  // No await between replay check and insertion, even for concurrent calls.
  // Refuse new approvals at capacity instead of evicting a live nonce.
  for (const [key, deadline] of usedNonces) {
    if (deadline <= checkedAt) usedNonces.delete(key);
  }
  if (usedNonces.has(nonce) || usedNonces.size >= nonceLimit) return false;
  usedNonces.set(nonce, exp);
  return true;
}

function blocked(
  tool: string,
  risk: string,
  volume?: { count: number; unit: string; limit: number },
) {
  const message = volume
    ? `${tool} requested ${volume.count} ${volume.unit}, above the soft limit of ${volume.limit}. ${risk}`
    : `${tool} requires approval. ${risk}`;
  const recovery = `Reduce the scope or request a signed ${BUDGET_APPROVAL_HEADER} header for this exact call from the operator. Retry within five minutes.`;
  return {
    ...mcpResponse({
      text: `${message} ${recovery}`,
      structuredContent: {
        status: "error",
        code: "BUDGET_CONFIRMATION_REQUIRED",
        tool,
        ...volume,
        message,
        recovery,
      },
    }),
    isError: true,
  };
}

const fullSpendTools = new Set([
  "research_ai_visibility_prompts",
  "complete_ai_research_setup",
  "research_project_website",
  "run_rank_tracker",
  "add_rank_tracking_keywords",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function startsPaidSchedule(tool: string, args: Record<string, unknown>) {
  switch (tool) {
    case "set_ai_visibility_schedule":
      return args.enabled === true;
    case "set_rank_tracker_schedule":
    case "set_site_audit_schedule":
      return args.scheduleInterval !== "manual" && args.enabled !== false;
    case "create_rank_tracker":
      return (
        args.scheduleInterval !== undefined &&
        args.scheduleInterval !== "manual"
      );
    case "save_project_website_setup":
      return [
        "suggestedTopics",
        "schedule",
        "scheduleInterval",
        "scheduleTime",
      ].some((key) => args[key] !== undefined);
    default:
      return false;
  }
}

/** Highest published credit estimate for research_keywords (mirrors Executor guard). */
export function researchKeywordsCredits(args: Record<string, unknown>): number {
  if (!Array.isArray(args.seeds)) return Number.NaN;
  const base =
    args.resultLimit === undefined || args.resultLimit === 150 ? 54 : 110;
  const perSeed = (base + 95) * (args.includeClickstreamData === true ? 2 : 1);
  return args.seeds.reduce<number>((sum, seed) => {
    const hasLocation = isRecord(seed) && seed.locationName !== undefined;
    return sum + perSeed + (hasLocation ? 116 : 0);
  }, 0);
}

// Evaluate the validated arguments before any project, provider or workflow call.
export function checkBudget(tool: string, input: unknown) {
  const args = isRecord(input) ? input : {};
  if (tool === "research_keywords") {
    const estimatedCredits = researchKeywordsCredits(args);
    if (!(estimatedCredits <= 500))
      return blocked(
        tool,
        `Estimated worst-case cost (${Number.isFinite(estimatedCredits) ? estimatedCredits : "unknown"} credits) exceeds 500 credits ($0.50).`,
        Number.isFinite(estimatedCredits)
          ? { count: estimatedCredits, unit: "credits", limit: 500 }
          : undefined,
      );
  }
  for (const key of [
    "keywords",
    "seeds",
    "additionalKeywords",
    "suggestedKeywords",
    ...(tool === "update_ai_research_keywords" ? ["add", "remove"] : []),
  ]) {
    const list = args[key];
    if (Array.isArray(list) && list.length > 25)
      return blocked(
        tool,
        "Bulk keyword lookups or later tracking can incur provider charges.",
        { count: list.length, unit: "keywords", limit: 25 },
      );
  }
  const pages = args.maxPages ?? DEFAULT_AUDIT_PAGES;
  if (tool === "run_site_audit" && typeof pages === "number" && pages > 50)
    return blocked(
      tool,
      "Crawling and rendering more pages can increase compute and browser charges.",
      { count: pages, unit: "pages", limit: 50 },
    );
  for (const list of [args.prompts, args.promptIds]) {
    if (Array.isArray(list) && list.length > 10)
      return blocked(
        tool,
        "Each prompt can incur a charge per engine on every check.",
        { count: list.length, unit: "prompts", limit: 10 },
      );
  }
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "number") continue;
    if (/^max.*Usd$/.test(key) && value > 0.5)
      return blocked(
        tool,
        `${key} exceeds $0.50. The provider may charge up to the approved cap.`,
        { count: value, unit: "USD", limit: 0.5 },
      );
    if (/^max.*Credits$/.test(key) && value > 500)
      return blocked(
        tool,
        `${key} exceeds 500 credits. Charges can repeat on scheduled checks.`,
        { count: value, unit: "credits", limit: 500 },
      );
  }
  if (
    fullSpendTools.has(tool) ||
    (tool === "run_ai_visibility_check" && !args.promptIds)
  )
    return blocked(
      tool,
      "This can start uncapped research or charge for an entire tracker.",
    );
  if (
    tool === "save_ai_visibility_tracker" ||
    tool === "create_ai_visibility_tracker"
  )
    return blocked(
      tool,
      "Creating or updating an AI visibility tracker can start or increase recurring scheduled checks.",
    );
  if (startsPaidSchedule(tool, args))
    return blocked(tool, "Paid schedules can incur charges on every check.");
}
