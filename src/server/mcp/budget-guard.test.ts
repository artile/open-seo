import type * as DataForSeo from "@/server/lib/dataforseo";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleSelfHostedOpenSeoMcpRequest } from "./transport";
import {
  shouldGuardBudget,
  signBudgetApproval,
  verifyBudgetApproval,
  checkBudget,
  researchKeywordsCredits,
  type BudgetNonceDb,
} from "./budget-guard";

const mocks = vi.hoisted(() => ({
  env: {
    OPENSEO_BUDGET_APPROVAL_SECRET: "test-only",
    OPENSEO_MCP_SOFT_BUDGET_GUARD: undefined as string | undefined,
  },
  getProject: vi.fn(),
  fetchMetrics: vi.fn(),
}));
vi.mock("cloudflare:workers", () => ({
  env: mocks.env,
  waitUntil: vi.fn(),
  DurableObject: class {
    readonly ctx = null;
  },
}));
vi.mock("@/middleware/ensure-user/cloudflareAccess", () => ({
  resolveCloudflareAccessContext: async () => ({
    userId: "user",
    userEmail: "user@example.com",
    organizationId: "shared",
  }),
}));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: { getAccessibleProject: mocks.getProject },
}));
vi.mock("@/server/lib/dataforseo", async (importOriginal) => ({
  ...(await importOriginal<typeof DataForSeo>()),
  createDataforseoClient: () => ({}),
  fetchKeywordMetricsForList: mocks.fetchMetrics,
}));
vi.mock("@/server/lib/self-host-telemetry", () => ({
  incrementSelfHostMcpToolCallCount: vi.fn(),
}));

const projectId = "00000000-0000-4000-8000-000000000001";
const keywords = (count: number) =>
  Array.from({ length: count }, (_, i) => `keyword ${i}`);

async function call(
  name: string,
  args: Record<string, unknown>,
  approval?: string,
) {
  const request = new Request("https://open-seo.test/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(approval ? { "X-OpenSEO-Budget-Approval": approval } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: { projectId, ...args } },
    }),
  });
  const response = await handleSelfHostedOpenSeoMcpRequest(
    request,
    "cloudflare_access",
    mocks.env,
    { waitUntil() {}, passThroughOnException() {}, props: {} },
  );
  const body = await response.json<{ result: CallToolResult }>();
  return body.result;
}

describe("MCP soft budget guard", () => {
  beforeEach(() => {
    mocks.env.OPENSEO_MCP_SOFT_BUDGET_GUARD = undefined;
    mocks.getProject.mockResolvedValue({
      id: projectId,
      locationCode: 2840,
      languageCode: "en",
    });
    mocks.fetchMetrics.mockResolvedValue([]);
  });

  it.each([1, 25])("passes %i keywords to the provider", async (count) => {
    expect(
      await call("get_keyword_metrics", { keywords: keywords(count) }),
    ).toMatchObject({ structuredContent: { keywords: [] } });
    expect(mocks.fetchMetrics).toHaveBeenCalledOnce();
  });

  it.each([
    ["get_keyword_metrics", { keywords: keywords(26) }, 25],
    ["find_serp_competitors", { keywords: keywords(26) }, 25],
    [
      "add_rank_tracking_keywords",
      { trackerId: projectId, keywords: keywords(26) },
      25,
    ],
    ["run_site_audit", { url: "https://example.com", maxPages: 51 }, 50],
    [
      "save_ai_visibility_tracker",
      { prompts: keywords(11).map((text) => ({ text })) },
      10,
    ],
    [
      "run_ai_visibility_check",
      { maxCostUsd: 1, promptIds: keywords(11).map(() => crypto.randomUUID()) },
      10,
    ],
  ] as const)(
    "rejects oversized %s before starting work",
    async (tool, args, limit) => {
      const result = await call(tool, args, "false");
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          code: "BUDGET_CONFIRMATION_REQUIRED",
          tool,
          count: limit + 1,
          limit,
        },
      });
      expect(result.structuredContent).toHaveProperty(
        "message",
        expect.stringContaining(`soft limit of ${limit}`),
      );
      expect(result.content[0]).toHaveProperty(
        "text",
        expect.stringContaining("X-OpenSEO-Budget-Approval"),
      );
      expect(mocks.getProject).not.toHaveBeenCalled();
      expect(mocks.fetchMetrics).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["run_ai_visibility_check", { maxCostUsd: 0.1 }],
    ["set_ai_visibility_schedule", { enabled: true }],
    ["save_ai_visibility_tracker", { engines: ["chatgpt"] }],
    ["save_ai_visibility_tracker", { prompts: [{ text: "query" }] }],
    ["save_keywords", { keywords: keywords(26) }],
    [
      "add_rank_tracking_keywords",
      { trackerId: projectId, keywords: ["query"] },
    ],
    ["research_ai_visibility_prompts", { keyword: "query" }],
    ["complete_ai_research_setup", {}],
    ["research_project_website", { website: "https://example.com" }],
    ["run_rank_tracker", { trackerId: projectId, maxCostCredits: 10 }],
    [
      "set_rank_tracker_schedule",
      { trackerId: projectId, scheduleInterval: "weekly" },
    ],
    ["create_rank_tracker", { scheduleInterval: "daily" }],
    [
      "save_project_website_setup",
      {
        name: "Example",
        domain: "example.com",
        overview: "Website",
        competitors: [],
        suggestedTopics: [{ name: "Example", prompts: keywords(5) }],
      },
    ],
  ] as const)(
    "blocks uncapped, bulk or scheduled %s before work",
    async (tool, args) => {
      expect(await call(tool, args)).toMatchObject({
        isError: true,
        structuredContent: { code: "BUDGET_CONFIRMATION_REQUIRED", tool },
      });
      expect(mocks.getProject).not.toHaveBeenCalled();
    },
  );

  it("passes a signed call once, binding the original arguments", async () => {
    const args = { keywords: keywords(26), locationCode: 2840 };
    const header = await signBudgetApproval({
      secret: mocks.env.OPENSEO_BUDGET_APPROVAL_SECRET,
      userId: "user",
      toolName: "get_keyword_metrics",
      args: { ...args, projectId },
      expUnixSec: Math.floor(Date.now() / 1000) + 60,
      nonceHex: "aaaaaaaaaaaaaaaa",
    });
    expect(await call("get_keyword_metrics", args, "true")).toMatchObject({
      isError: true,
    });
    expect(
      await call(
        "get_keyword_metrics",
        { ...args, locationCode: 2826 },
        header,
      ),
    ).toMatchObject({ isError: true });
    expect(await call("get_keyword_metrics", args, header)).toMatchObject({
      structuredContent: { keywords: [] },
    });
    expect(await call("get_keyword_metrics", args, header)).toMatchObject({
      isError: true,
    });
    expect(mocks.fetchMetrics).toHaveBeenCalledOnce();
  });

  it("binds the header to arguments before Zod strips unknown keys", async () => {
    const args = { keywords: keywords(26), sortBy: undefined };
    const header = await signBudgetApproval({
      secret: mocks.env.OPENSEO_BUDGET_APPROVAL_SECRET,
      userId: "user",
      toolName: "get_keyword_metrics",
      args: { ...args, projectId, extra: "signed" },
      expUnixSec: Math.floor(Date.now() / 1000) + 60,
      nonceHex: "bbbbbbbbbbbbbbbb",
    });
    expect(await call("get_keyword_metrics", args, header)).toMatchObject({
      isError: true,
    });
    expect(
      await call("get_keyword_metrics", { ...args, extra: "signed" }, header),
    ).toMatchObject({ structuredContent: { keywords: [] } });
  });

  it.each([
    ["maxCostUsd", 0.5],
    ["maxBaselineCostUsd", 0.5],
    ["maxCostCredits", 500],
    ["maxEstimatedScheduledCheckCredits", 500],
  ] as const)("checks the %s cap independently of tool name", (key, limit) => {
    expect(checkBudget("example", { [key]: limit })).toBeUndefined();
    expect(checkBudget("example", { [key]: limit + 0.01 })).toMatchObject({
      isError: true,
      structuredContent: { limit },
    });
  });

  it("checks keyword and prompt arrays and permits stopping schedules", () => {
    expect(
      checkBudget("research_keywords", { seeds: keywords(26) }),
    ).toBeDefined();
    expect(
      checkBudget("create_rank_tracker", { keywords: keywords(26) }),
    ).toBeDefined();
    expect(
      checkBudget("create_ai_visibility_tracker", { prompts: keywords(11) }),
    ).toBeDefined();
    expect(
      checkBudget("set_site_audit_schedule", { scheduleInterval: "weekly" }),
    ).toBeDefined();
    expect(
      checkBudget("set_rank_tracker_schedule", { scheduleInterval: "manual" }),
    ).toBeUndefined();
    expect(
      checkBudget("set_ai_visibility_schedule", { enabled: false }),
    ).toBeUndefined();
    expect(
      checkBudget("run_ai_visibility_check", {
        maxCostUsd: 0.5,
        promptIds: keywords(10),
      }),
    ).toBeUndefined();
    expect(checkBudget("run_site_audit", { maxPages: 50 })).toBeUndefined();
  });
  it("allows an explicit operator override", async () => {
    mocks.env.OPENSEO_MCP_SOFT_BUDGET_GUARD = "off";
    expect(
      await call("get_keyword_metrics", { keywords: keywords(26) }),
    ).toMatchObject({ structuredContent: { keywords: [] } });
  });
  it("requires opt-in outside Access mode", () => {
    expect(shouldGuardBudget(undefined, false)).toBe(false);
    for (const setting of ["1", "true"])
      expect(shouldGuardBudget(setting, false)).toBe(true);
  });

  it("enforces the 500-credit ($0.50) cap on research_keywords and always gates save_ai_visibility_tracker", () => {
    const threeSeeds = [{ keyword: "a" }, { keyword: "b" }, { keyword: "c" }];
    const fourSeeds = [...threeSeeds, { keyword: "d" }];
    expect(researchKeywordsCredits({ seeds: threeSeeds })).toBe(447);
    expect(
      checkBudget("research_keywords", { seeds: threeSeeds }),
    ).toBeUndefined();
    expect(researchKeywordsCredits({ seeds: fourSeeds })).toBe(596);
    expect(
      checkBudget("research_keywords", { seeds: fourSeeds }),
    ).toMatchObject({
      isError: true,
      structuredContent: { limit: 500, unit: "credits" },
    });
    expect(
      checkBudget("research_keywords", {
        seeds: [{ keyword: "a" }, { keyword: "b" }],
        includeClickstreamData: true,
      }),
    ).toMatchObject({ isError: true });
    expect(
      checkBudget("save_ai_visibility_tracker", { projectId }),
    ).toMatchObject({ isError: true });
  });

  it("consumes nonces atomically in shared D1 across isolates", async () => {
    const rows = new Map<string, number>();
    const makeDb = (): BudgetNonceDb => ({
      async exec() {
        return { count: 1 };
      },
      prepare(query: string) {
        return {
          bind(...values: unknown[]) {
            return {
              async run() {
                if (query.startsWith("DELETE")) {
                  const now = Number(values[0]);
                  for (const [k, exp] of rows) {
                    if (exp <= now) rows.delete(k);
                  }
                  return { meta: { changes: 0 } };
                }
                if (query.startsWith("INSERT OR IGNORE")) {
                  const nonce = String(values[0]);
                  const exp = Number(values[1]);
                  if (rows.has(nonce)) return { meta: { changes: 0 } };
                  rows.set(nonce, exp);
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              },
            };
          },
        };
      },
    });
    const expUnixSec = Math.floor(Date.now() / 1000) + 60;
    const header = await signBudgetApproval({
      secret: "shared-secret",
      userId: "cf-service-token:abc.access",
      toolName: "run_site_audit",
      args: { projectId, maxPages: 100 },
      expUnixSec,
      nonceHex: "cccccccccccccccccccccccccccccccc",
    });
    expect(
      await verifyBudgetApproval({
        secret: "shared-secret",
        header,
        db: makeDb(),
        userId: "cf-service-token:abc.access",
        toolName: "run_site_audit",
        args: { projectId, maxPages: 100 },
      }),
    ).toBe(true);
    // Second isolate using the same shared D1 table must reject the replayed nonce.
    expect(
      await verifyBudgetApproval({
        secret: "shared-secret",
        header,
        db: makeDb(),
        userId: "cf-service-token:abc.access",
        toolName: "run_site_audit",
        args: { projectId, maxPages: 100 },
      }),
    ).toBe(false);
  });
});
