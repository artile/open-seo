import type { AiVisibilityService } from "@/server/features/ai-visibility/services/AiVisibilityService";
import type { ToolContext } from "./context";
import { SEEDED_TRACKING_TOPICS } from "@/shared/ai-prompt-suggestions";
import { DEFAULT_AUDIT_PAGES } from "@/shared/audit-limits";
import { mcpResponse } from "./formatters";

const CONFIRM_HEADER = "X-OpenSEO-Confirm-Budget";

export function shouldGuardBudget(
  setting: string | undefined,
  accessMode: boolean,
  headers: Headers,
) {
  const value = setting?.trim().toLowerCase();
  if (headers.get(CONFIRM_HEADER) === "true") return false;
  if (value === "true" || value === "1") return true;
  return accessMode && value !== "off" && value !== "false" && value !== "0";
}

function checkVolume(
  tool: string,
  count: number,
  unit: string,
  limit: number,
  risk: string,
) {
  if (count <= limit) return;
  const message = `${tool} requested ${count} ${unit}, above the soft limit of ${limit}. ${risk}`;
  const recovery = `Reduce the batch or get the user's approval and retry this request with the HTTP header ${CONFIRM_HEADER}: true.`;
  return {
    ...mcpResponse({
      text: `${message} ${recovery}`,
      structuredContent: {
        status: "error",
        code: "BUDGET_CONFIRMATION_REQUIRED",
        tool,
        count,
        unit,
        limit,
        message,
        recovery,
      },
    }),
    isError: true,
  };
}

function checkPromptBudget(tool: string, count: number) {
  return checkVolume(
    tool,
    count,
    "prompts",
    10,
    "Each active prompt can incur a charge per engine on every check. Use estimate_ai_visibility_cost to price the batch.",
  );
}

// A check without a subset, or enabling a schedule, runs the entire
// tracker. Only read its size after project authorization. Pausing is free.
export async function checkAiBudget(
  context: Pick<ToolContext, "guardBudget">,
  tool: string,
  args: { projectId: string },
  service: Pick<typeof AiVisibilityService, "estimateCost">,
) {
  if (!context.guardBudget) return;
  const fullRun =
    tool === "run_ai_visibility_check" &&
    !("promptIds" in args && args.promptIds);
  const scheduling =
    tool === "set_ai_visibility_schedule" && "enabled" in args && args.enabled;
  if (!fullRun && !scheduling) return;
  const quote = await service.estimateCost({ projectId: args.projectId });
  return checkPromptBudget(tool, quote.promptCount);
}

// The SDK has validated the tool's specific schema. Free saves, estimates,
// and read-only reports do not need approval.
export function checkBudget(tool: string, args: unknown) {
  if (!args || typeof args !== "object") return;
  switch (tool) {
    case "get_keyword_metrics":
    case "find_serp_competitors":
    case "add_rank_tracking_keywords":
      if ("keywords" in args && Array.isArray(args.keywords))
        return checkVolume(
          tool,
          args.keywords.length,
          "keywords",
          25,
          "Bulk lookups can incur provider charges. Tracked keywords may also cost credits on each scheduled check.",
        );
      break;
    case "run_site_audit":
      return checkVolume(
        tool,
        "maxPages" in args && typeof args.maxPages === "number"
          ? args.maxPages
          : DEFAULT_AUDIT_PAGES,
        "pages",
        50,
        "Crawling and rendering more pages can increase compute and browser charges.",
      );
    case "save_project_website_setup":
      if ("suggestedTopics" in args && Array.isArray(args.suggestedTopics)) {
        // Saving a new setup starts weekly checks of the first three topics.
        const prompts = args.suggestedTopics
          .slice(0, SEEDED_TRACKING_TOPICS)
          .flatMap((topic: { prompts: string[] }) => topic.prompts);
        return checkPromptBudget(tool, prompts.length);
      }
      break;
    case "save_ai_visibility_tracker":
      if ("prompts" in args && Array.isArray(args.prompts))
        return checkPromptBudget(tool, args.prompts.length);
      break;
    case "run_ai_visibility_check":
      if ("promptIds" in args && Array.isArray(args.promptIds))
        return checkPromptBudget(tool, args.promptIds.length);
      break;
  }
}
