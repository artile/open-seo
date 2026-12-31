import { env } from "cloudflare:workers";
import type { JWTPayload } from "jose";
import { AppError } from "@/server/lib/errors";
import { getValidatedTeamDomain, verifyAccessToken } from "./accessToken";
import { classifyAccessVerificationError } from "./accessTokenErrors";
import { resolveSharedWorkspaceContext } from "./delegated";
import type { EnsuredUserContext } from "./types";

export async function resolveCloudflareAccessContext(
  headers: Headers,
): Promise<EnsuredUserContext> {
  const teamDomain = env.TEAM_DOMAIN
    ? getValidatedTeamDomain(env.TEAM_DOMAIN)
    : null;
  const policyAud = env.POLICY_AUD?.trim() || null;

  if (!teamDomain || !policyAud) {
    const missing = [
      teamDomain ? null : "TEAM_DOMAIN",
      policyAud ? null : "POLICY_AUD",
    ]
      .filter(Boolean)
      .join(" and ");
    throw new AppError(
      "AUTH_CONFIG_MISSING",
      `Missing Cloudflare Access configuration: set ${missing} on the deployment. See docs/SELF_HOSTING_CLOUDFLARE.md.`,
    );
  }

  const token = headers.get("cf-access-jwt-assertion");

  if (!token) {
    // With Access enabled in front of the deployment, every request carries
    // this header — its absence means Access is not actually protecting the
    // route, which is a setup problem, not a signed-out user.
    throw new AppError(
      "AUTH_CONFIG_MISSING",
      "No Cloudflare Access token on the request. Cloudflare Access is not enabled in front of this deployment — add an Access application covering this hostname in Zero Trust, or set AUTH_MODE=local_noauth if you intend to run without auth on a private network.",
    );
  }

  // Only the token verification itself is classified — anything thrown past
  // this block (user resolution, DB access) is an app fault, and classifying
  // it here would mislabel a DB outage as an auth-config problem.
  let payload: JWTPayload;
  try {
    payload = await verifyAccessToken(token, {
      teamDomain,
      audience: policyAud,
    });
  } catch (error) {
    // JOSE errors can include the JWT payload. Only log safe diagnostics.
    const code =
      error && typeof error === "object" && "code" in error
        ? error.code
        : undefined;
    console.error("Cloudflare Access token verification failed", {
      name: error instanceof Error ? error.name : "Error",
      code: typeof code === "string" ? code : undefined,
    });

    throw classifyAccessVerificationError(error);
  }

  const userId = typeof payload.sub === "string" ? payload.sub : null;
  const userEmail = typeof payload.email === "string" ? payload.email : null;

  if (userId && userEmail) {
    return resolveSharedWorkspaceContext(userId, userEmail);
  }

  // Only the verified JWT can identify a service. Client headers alone
  // never grant access to the shared workspace.
  const commonName =
    typeof payload.common_name === "string" ? payload.common_name.trim() : "";
  const allowed = env.ACCESS_ALLOWED_SERVICE_TOKENS?.split(",").some(
    (id) => id.trim() === commonName,
  );
  if (!commonName || !allowed) {
    throw new AppError("UNAUTHENTICATED");
  }

  return resolveSharedWorkspaceContext(
    `cf-service-token:${commonName}`,
    `${commonName}@service-token.cloudflareaccess.invalid`,
  );
}
