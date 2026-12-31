import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { resolveCloudflareAccessContext } from "./cloudflareAccess";
import { resolveSharedWorkspaceContext } from "./delegated";

const { workerEnv } = vi.hoisted(() => ({
  workerEnv: {
    TEAM_DOMAIN: "https://example.cloudflareaccess.com",
    POLICY_AUD: "open-seo-test",
    ACCESS_ALLOWED_SERVICE_TOKENS: undefined as string | undefined,
  },
}));
vi.mock("cloudflare:workers", () => ({ env: workerEnv }));
vi.mock("./delegated", () => ({
  resolveSharedWorkspaceContext: vi.fn(
    async (userId: string, userEmail: string) => ({ userId, userEmail }),
  ),
}));

let privateKey: CryptoKey;
beforeAll(async () => {
  const keys = await generateKeyPair("RS256");
  privateKey = keys.privateKey;
  const publicKey = await exportJWK(keys.publicKey);
  vi.stubGlobal("fetch", async () => Response.json({ keys: [publicKey] }));
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  workerEnv.ACCESS_ALLOWED_SERVICE_TOKENS = undefined;
});

async function authenticate(
  claims: JWTPayload,
  audience = workerEnv.POLICY_AUD,
) {
  const jwt = await new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(workerEnv.TEAM_DOMAIN)
    .setAudience(audience)
    .setExpirationTime("5m")
    .sign(privateKey);
  return resolveCloudflareAccessContext(
    new Headers({ "cf-access-jwt-assertion": jwt }),
  );
}

describe("Cloudflare Access identity", () => {
  it("keeps the signed user identity when both claims exist", async () => {
    await expect(
      authenticate({
        sub: "user",
        email: "user@example.com",
        common_name: "bot.access",
      }),
    ).resolves.toEqual({ userId: "user", userEmail: "user@example.com" });
  });

  it("maps an allowed Client ID to a stable shared-workspace identity", async () => {
    workerEnv.ACCESS_ALLOWED_SERVICE_TOKENS = "other.access, bot.access ,";
    await expect(
      authenticate({ sub: "", common_name: " bot.access " }),
    ).resolves.toEqual({
      userId: "cf-service-token:bot.access",
      userEmail: "bot.access@service-token.cloudflareaccess.invalid",
    });
  });

  it.each([undefined, " , ", "other.access", "Bot.access", "mybot.access"])(
    "denies a service without an exact allowlist match (%s)",
    async (list) => {
      workerEnv.ACCESS_ALLOWED_SERVICE_TOKENS = list;
      await expect(
        authenticate({ common_name: "bot.access" }),
      ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      expect(resolveSharedWorkspaceContext).not.toHaveBeenCalled();
    },
  );

  it("rejects an empty common name even with an empty list entry", async () => {
    workerEnv.ACCESS_ALLOWED_SERVICE_TOKENS = "bot.access,";
    await expect(authenticate({ common_name: " " })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("checks audience before the service allowlist", async () => {
    workerEnv.ACCESS_ALLOWED_SERVICE_TOKENS = "bot.access";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        authenticate({ common_name: "bot.access" }, "another-app"),
      ).rejects.toThrow(/audience mismatch/);
      expect(error).toHaveBeenCalledExactlyOnceWith(
        "Cloudflare Access token verification failed",
        {
          name: "JWTClaimValidationFailed",
          code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
        },
      );
      expect(resolveSharedWorkspaceContext).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("requires the assertion even with a matching client header", async () => {
    workerEnv.ACCESS_ALLOWED_SERVICE_TOKENS = "bot.access";
    await expect(
      resolveCloudflareAccessContext(
        new Headers({ "CF-Access-Client-Id": "bot.access" }),
      ),
    ).rejects.toMatchObject({ code: "AUTH_CONFIG_MISSING" });
  });
});
