import type * as DataForSeo from "@/server/lib/dataforseo";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleSelfHostedOpenSeoMcpRequest } from "./transport";
import { shouldGuardBudget } from "./budget-guard";

const mocks = vi.hoisted(() => ({
  env: { OPENSEO_MCP_SOFT_BUDGET_GUARD: undefined as string | undefined },
  getProject: vi.fn(),
  fetchMetrics: vi.fn(),
  estimateCost: vi.fn(),
  runCheck: vi.fn(),
  setSchedule: vi.fn(),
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
vi.mock("@/server/features/ai-visibility/services/AiVisibilityService", () => ({
  AiVisibilityService: {
    estimateCost: mocks.estimateCost,
    runCheck: mocks.runCheck,
    setSchedule: mocks.setSchedule,
  },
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
  confirmation?: string,
) {
  const request = new Request("https://open-seo.test/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(confirmation ? { "X-OpenSEO-Confirm-Budget": confirmation } : {}),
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
    mocks.estimateCost.mockResolvedValue({ promptCount: 11 });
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
        expect.stringContaining("X-OpenSEO-Confirm-Budget: true"),
      );
      expect(mocks.getProject).not.toHaveBeenCalled();
      expect(mocks.fetchMetrics).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["run_ai_visibility_check", { maxCostUsd: 1 }],
    ["set_ai_visibility_schedule", { enabled: true }],
  ] as const)(
    "checks all saved prompts for %s after authorization",
    async (tool, args) => {
      expect(await call(tool, args)).toMatchObject({
        isError: true,
        structuredContent: { count: 11, limit: 10 },
      });
      expect(mocks.getProject).toHaveBeenCalledBefore(mocks.estimateCost);
      expect(mocks.runCheck).not.toHaveBeenCalled();
      expect(mocks.setSchedule).not.toHaveBeenCalled();
    },
  );

  it("counts the prompts seeded by a website setup", async () => {
    expect(
      await call("save_project_website_setup", {
        name: "Example",
        domain: "example.com",
        overview: "Website",
        competitors: [],
        suggestedTopics: keywords(3).map((name) => ({
          name,
          prompts: keywords(5).map((keyword) => `${name} ${keyword}`),
        })),
      }),
    ).toMatchObject({
      isError: true,
      structuredContent: { count: 15, limit: 10 },
    });
    expect(mocks.getProject).not.toHaveBeenCalled();
  });

  it("confirms one HTTP request only", async () => {
    const args = { keywords: keywords(26) };
    expect(await call("get_keyword_metrics", args, "true")).toMatchObject({
      structuredContent: { keywords: [] },
    });
    expect(await call("get_keyword_metrics", args)).toMatchObject({
      isError: true,
    });
    expect(mocks.fetchMetrics).toHaveBeenCalledOnce();
  });
  it("allows an explicit operator override", async () => {
    mocks.env.OPENSEO_MCP_SOFT_BUDGET_GUARD = "off";
    expect(
      await call("get_keyword_metrics", { keywords: keywords(26) }),
    ).toMatchObject({ structuredContent: { keywords: [] } });
  });
  it("requires opt-in outside Access mode", () => {
    expect(shouldGuardBudget(undefined, false, new Headers())).toBe(false);
    for (const setting of ["1", "true"])
      expect(shouldGuardBudget(setting, false, new Headers())).toBe(true);
  });
});
